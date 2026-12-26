import type { Prisma, PrismaClient } from '@prisma/client';
import { MetaGraphClient, MetaGraphError } from '../../common/services/metaGraphClient';
import { decryptSecret } from '../../common/utils/crypto';
import { getPrismaClient } from '../../config/database';
import { getEnv, type AppEnv } from '../../config/env';
import { IngestService, normalizePhoneE164, parseExplicitConsent } from '../ingest/ingest.service';
import { LeadAssignmentService } from '../leads/leadAssignment.service';
import { normalizeBusinessPhoneDigits, renderReplyWithWhatsAppLink } from './whatsappLink';

/** Meta only allows a Private Reply within 7 days of the comment. */
export const PRIVATE_REPLY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Standard Instagram messaging window: 24h after the user's last message. */
export const DM_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Existing per-commenter cooldown so one person cannot trigger a reply storm. */
export const COMMENTER_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const PROCESSING_STALE_MS = 10 * 60 * 1000;
export const MAX_EVENT_ATTEMPTS = 5;

export interface InstagramCommentEvent {
  igAccountId: string;
  commentId: string;
  mediaId?: string;
  commenterUsername?: string;
  commenterId?: string;
  text: string;
  /** When the comment was created (webhook entry.time). Unknown => treated as now. */
  commentCreatedAt?: Date;
}

export interface InstagramMessageEvent {
  igAccountId: string;
  senderId: string;
  messageId: string;
  text?: string;
  /** Attachment-only / sticker / unsupported payload */
  unsupported?: boolean;
  timestamp?: Date;
}

export type InstagramOutcome =
  | 'ignored'
  | 'duplicate'
  | 'replied'
  | `skipped:${string}`
  | `failed:${'permission' | 'permanent'}`;

export interface InstagramLogger {
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
  info(obj: unknown, msg?: string): void;
}

const noopLogger: InstagramLogger = { warn: () => {}, error: () => {}, info: () => {} };

type ErrorClass = 'retryable' | 'permission' | 'permanent';

export function classifyInstagramError(err: unknown): ErrorClass {
  if (err instanceof MetaGraphError) {
    const code = err.metaCode;
    // 10 / 200-299: missing permission or capability (instagram_manage_comments / _messages);
    // 190 / 102: token invalid or expired.
    if (code === 10 || code === 190 || code === 102 || (code !== undefined && code >= 200 && code <= 299)) {
      return 'permission';
    }
    if (err.statusCode === 401 || err.statusCode === 403) return 'permission';
    if (err.statusCode === 429 || err.statusCode >= 500) return 'retryable';
    if (code !== undefined && [1, 2, 4, 17, 32, 613].includes(code)) return 'retryable';
    return 'permanent';
  }
  return 'retryable'; // network errors, timeouts, aborts
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Whole-word, case-insensitive keyword match (so "price" does not fire on "priceless"). */
export function keywordMatches(text: string, keyword: string): boolean {
  const kw = keyword.trim();
  if (!kw) return false;
  const re = new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegExp(kw)}($|[^\\p{L}\\p{N}])`, 'iu');
  return re.test(text);
}

interface RuleRow {
  id: string;
  keyword: string;
  publicReply: string | null;
  privateReply: string;
  trigger: string;
  createdAt: Date;
}

export function pickRule<T extends RuleRow>(rules: T[], text: string, kind: 'comment' | 'dm'): T | null {
  const candidates = rules
    .filter((r) => r.trigger === 'both' || r.trigger === kind)
    .filter((r) => keywordMatches(text, r.keyword));
  if (candidates.length === 0) return null;
  // most specific (longest keyword) wins; oldest rule breaks ties => deterministic
  candidates.sort(
    (a, b) => b.keyword.length - a.keyword.length || a.createdAt.getTime() - b.createdAt.getTime()
  );
  return candidates[0] ?? null;
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: string }).code === 'P2002';
}

const clip = (s: string, n = 128) => (s.length > n ? s.slice(0, n) : s);

/** The workspace's own WhatsApp business number (digits) used to build/validate wa.me links. */
export async function resolveWorkspaceBusinessPhone(
  prisma: PrismaClient,
  customerId: string
): Promise<string | null> {
  const channel = await prisma.channelAccount.findFirst({
    where: { customerId, channelType: 'WhatsApp', status: 'connected' },
    orderBy: { updatedAt: 'desc' },
    select: { phoneOrUsername: true },
  });
  const fromChannel = normalizeBusinessPhoneDigits(channel?.phoneOrUsername ?? null);
  if (fromChannel) return fromChannel;
  const customer = await prisma.customer.findFirst({
    where: { id: customerId, deletedAt: null },
    select: { whatsappNumber: true },
  });
  return normalizeBusinessPhoneDigits(customer?.whatsappNumber ?? null);
}

export class InstagramService {
  constructor(
    private readonly getPrisma: () => PrismaClient = getPrismaClient,
    private readonly env: AppEnv = getEnv(),
    private readonly metaClient: MetaGraphClient = new MetaGraphClient(env),
    private readonly ingestService?: IngestService,
    private readonly assignmentService: LeadAssignmentService = new LeadAssignmentService(getPrisma),
    private readonly logger: InstagramLogger = noopLogger
  ) {}

  // ---------------------------------------------------------------------------------------
  // Workspace resolution (tenant safety)
  // ---------------------------------------------------------------------------------------

  private decryptCredentials(src: { credentialsEncrypted: unknown }): { accessToken?: string; pageId?: string } {
    if (src.credentialsEncrypted && typeof src.credentialsEncrypted === 'object') {
      const cipher = (src.credentialsEncrypted as { encrypted?: unknown }).encrypted;
      if (typeof cipher === 'string' && cipher) {
        try {
          return JSON.parse(decryptSecret(cipher, this.env)) as { accessToken?: string; pageId?: string };
        } catch {
          return {};
        }
      }
    }
    return {};
  }

  /**
   * Finds the single workspace that owns this Instagram business account. If the account is
   * claimed by more than one workspace the event is refused rather than guessed.
   */
  async resolveWorkspaceByInstagramAccount(
    igAccountId: string
  ): Promise<{ customerId: string; accessToken: string } | null> {
    const prisma = this.getPrisma();
    const sources = await prisma.leadSource.findMany({ where: { sourceKey: 'meta_ads', enabled: true } });
    const owners = sources.filter((s) => {
      const meta = s.metadata && typeof s.metadata === 'object' ? (s.metadata as { instagramAccountId?: string }) : {};
      return meta.instagramAccountId === igAccountId;
    });
    if (owners.length === 0) return null;
    if (new Set(owners.map((o) => o.customerId)).size > 1) {
      this.logger.error({ igAccountId }, 'Instagram account is linked to multiple workspaces; event refused');
      return null;
    }
    const src = owners[0]!;
    const token = this.decryptCredentials(src).accessToken;
    if (!token) return null;
    return { customerId: src.customerId, accessToken: token };
  }

  /** The workspace's own WhatsApp business number (digits) used to build/validate wa.me links. */
  async resolveBusinessPhone(customerId: string): Promise<string | null> {
    return resolveWorkspaceBusinessPhone(this.getPrisma(), customerId);
  }

  // ---------------------------------------------------------------------------------------
  // Idempotent event claim
  // ---------------------------------------------------------------------------------------

  /** Returns the log row to work on, or null if this event was already handled / is in flight. */
  private async claimEvent(params: {
    customerId: string;
    eventKey: string;
    eventType: 'comment' | 'dm';
    ruleId: string;
    actor: string;
    postId?: string | null;
    keyword: string;
  }): Promise<{ id: string; publicReplyId: string | null; attempts: number } | null> {
    const prisma = this.getPrisma();
    try {
      const row = await prisma.instagramCommentLog.create({
        data: {
          customerId: params.customerId,
          ruleId: params.ruleId,
          commenter: clip(params.actor),
          postId: params.postId ?? null,
          keyword: clip(params.keyword),
          status: 'Processing',
          eventType: params.eventType,
          eventKey: params.eventKey,
          attempts: 1,
        },
      });
      return { id: row.id, publicReplyId: null, attempts: 1 };
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
    }

    const existing = await prisma.instagramCommentLog.findFirst({
      where: { customerId: params.customerId, eventKey: params.eventKey },
    });
    if (!existing) return null;

    const stale =
      existing.status === 'Processing' && Date.now() - existing.updatedAt.getTime() > PROCESSING_STALE_MS;
    const retryable = existing.status.startsWith('Failed (retryable)');
    if (!stale && !retryable) return null; // Replied / Skipped / permanently failed / being processed

    if (existing.attempts >= MAX_EVENT_ATTEMPTS) {
      await prisma.instagramCommentLog.updateMany({
        where: { id: existing.id, status: existing.status },
        data: { status: 'Failed (gave up after retries)' },
      });
      return null;
    }
    const claimed = await prisma.instagramCommentLog.updateMany({
      where: { id: existing.id, customerId: params.customerId, status: existing.status },
      data: { status: 'Processing', attempts: { increment: 1 } },
    });
    if (claimed.count !== 1) return null;
    return { id: existing.id, publicReplyId: existing.publicReplyId ?? null, attempts: existing.attempts + 1 };
  }

  private async finish(logId: string, status: string, extra: Prisma.InstagramCommentLogUpdateInput = {}) {
    await this.getPrisma().instagramCommentLog.update({
      where: { id: logId },
      data: { status: clip(status), ...extra },
    });
  }

  /** Records a Graph failure. Retryable failures are re-thrown so the webhook job is retried. */
  private async failEvent(logId: string, err: unknown, ctx: Record<string, unknown>): Promise<InstagramOutcome> {
    const kind = classifyInstagramError(err);
    const msg = err instanceof Error ? err.message.replace(/\s+/g, ' ').slice(0, 70) : 'Graph API error';
    const label =
      kind === 'retryable' ? 'Failed (retryable)' : kind === 'permission' ? 'Failed (permission)' : 'Failed';
    await this.finish(logId, `${label}: ${msg}`);
    this.logger.error({ ...ctx, err: msg, kind }, 'Instagram automation delivery failed');
    if (kind === 'retryable') throw err;
    return kind === 'permission' ? 'failed:permission' : 'failed:permanent';
  }

  // ---------------------------------------------------------------------------------------
  // Comment automation
  // ---------------------------------------------------------------------------------------

  async handleComment(evt: InstagramCommentEvent): Promise<InstagramOutcome> {
    const prisma = this.getPrisma();
    const ws = await this.resolveWorkspaceByInstagramAccount(evt.igAccountId);
    if (!ws) {
      this.logger.warn({ igAccountId: evt.igAccountId }, 'No active Meta Page/IG account matched comment webhook');
      return 'ignored';
    }
    // never respond to the business's own comments (reply loops)
    if (evt.commenterId && evt.commenterId === evt.igAccountId) return 'ignored';

    const rules = await prisma.instagramCommentRule.findMany({
      where: { customerId: ws.customerId, enabled: true },
    });
    const rule = pickRule(rules as unknown as RuleRow[], evt.text, 'comment');
    if (!rule) return 'ignored';

    const commenter = evt.commenterUsername || evt.commenterId || 'instagram_user';
    const claim = await this.claimEvent({
      customerId: ws.customerId,
      eventKey: `comment:${evt.commentId}`,
      eventType: 'comment',
      ruleId: rule.id,
      actor: commenter,
      postId: evt.mediaId,
      keyword: rule.keyword,
    });
    if (!claim) return 'duplicate';

    const now = Date.now();

    // 7-day Private Reply window (Meta rejects later replies; also stops stale webhook replays)
    const createdAt = evt.commentCreatedAt?.getTime() ?? now;
    if (now - createdAt > PRIVATE_REPLY_WINDOW_MS) {
      await this.finish(claim.id, 'Skipped (7-day reply window expired)');
      return 'skipped:window_expired';
    }

    // per-commenter cooldown (existing guardrail)
    const cooldown = await prisma.instagramCommentLog.findFirst({
      where: {
        customerId: ws.customerId,
        commenter: clip(commenter),
        guardrailExpiresAt: { gt: new Date(now) },
        id: { not: claim.id },
      },
      select: { id: true },
    });
    if (cooldown) {
      await this.finish(claim.id, 'Skipped (24h Guardrail)');
      return 'skipped:cooldown';
    }

    const phone = await this.resolveBusinessPhone(ws.customerId);
    const privateText = renderReplyWithWhatsAppLink(rule.privateReply, phone);
    const publicText = rule.publicReply ? renderReplyWithWhatsAppLink(rule.publicReply, phone) : null;
    if (!privateText.ok || (publicText && !publicText.ok)) {
      const reasons = !privateText.ok ? privateText.reasons : publicText && !publicText.ok ? publicText.reasons : [];
      this.logger.warn({ customerId: ws.customerId, ruleId: rule.id, reasons }, 'Instagram reply blocked by link validation');
      await this.finish(claim.id, 'Skipped (invalid WhatsApp link)');
      return 'skipped:invalid_link';
    }

    try {
      let publicReplyId = claim.publicReplyId;
      if (publicText?.ok && !publicReplyId) {
        const res = await this.metaClient.replyToInstagramComment({
          commentId: evt.commentId,
          message: publicText.text,
          pageAccessToken: ws.accessToken,
        });
        publicReplyId = res.id ?? 'sent';
        // persisted immediately so a retry never posts the public reply twice
        await prisma.instagramCommentLog.update({ where: { id: claim.id }, data: { publicReplyId: clip(publicReplyId) } });
      }
      await this.metaClient.sendInstagramPrivateReply({
        igAccountId: evt.igAccountId,
        commentId: evt.commentId,
        message: privateText.text,
        pageAccessToken: ws.accessToken,
      });
    } catch (err) {
      return this.failEvent(claim.id, err, { customerId: ws.customerId, commentId: evt.commentId });
    }

    await this.finish(claim.id, 'Replied', { guardrailExpiresAt: new Date(Date.now() + COMMENTER_COOLDOWN_MS) });
    return 'replied';
  }

  // ---------------------------------------------------------------------------------------
  // Direct-message keyword automation
  // ---------------------------------------------------------------------------------------

  async handleDirectMessage(evt: InstagramMessageEvent): Promise<InstagramOutcome> {
    const prisma = this.getPrisma();
    if (evt.unsupported || !evt.text || !evt.text.trim()) return 'ignored'; // stickers, media-only, etc.
    if (evt.senderId === evt.igAccountId) return 'ignored';

    const ws = await this.resolveWorkspaceByInstagramAccount(evt.igAccountId);
    if (!ws) {
      this.logger.warn({ igAccountId: evt.igAccountId }, 'No active Meta Page/IG account matched messaging webhook');
      return 'ignored';
    }

    const rules = await prisma.instagramCommentRule.findMany({
      where: { customerId: ws.customerId, enabled: true },
    });
    const rule = pickRule(rules as unknown as RuleRow[], evt.text, 'dm');
    if (!rule) return 'ignored';

    const claim = await this.claimEvent({
      customerId: ws.customerId,
      eventKey: `dm:${evt.messageId}`,
      eventType: 'dm',
      ruleId: rule.id,
      actor: evt.senderId,
      keyword: rule.keyword,
    });
    if (!claim) return 'duplicate';

    const sentAt = evt.timestamp?.getTime() ?? Date.now();
    if (Date.now() - sentAt > DM_WINDOW_MS) {
      await this.finish(claim.id, 'Skipped (24h messaging window expired)');
      return 'skipped:window_expired';
    }

    const phone = await this.resolveBusinessPhone(ws.customerId);
    const reply = renderReplyWithWhatsAppLink(rule.privateReply, phone);
    if (!reply.ok) {
      this.logger.warn({ customerId: ws.customerId, ruleId: rule.id, reasons: reply.reasons }, 'Instagram DM reply blocked by link validation');
      await this.finish(claim.id, 'Skipped (invalid WhatsApp link)');
      return 'skipped:invalid_link';
    }

    try {
      await this.metaClient.sendInstagramDirectMessage({
        igAccountId: evt.igAccountId,
        recipientId: evt.senderId,
        message: reply.text,
        pageAccessToken: ws.accessToken,
      });
    } catch (err) {
      return this.failEvent(claim.id, err, { customerId: ws.customerId, messageId: evt.messageId });
    }
    await this.finish(claim.id, 'Replied');
    return 'replied';
  }

  // ---------------------------------------------------------------------------------------
  // Instagram / Facebook Lead Ads
  // ---------------------------------------------------------------------------------------

  /** Extract explicit WhatsApp opt-in status and raw Meta Lead Ads consent evidence when present. */
  private extractConsentEvidence(
    mappedData: Record<string, unknown>,
    fieldData: Array<{ name: string; values: string[] }>,
    createdTime?: string
  ): {
    status: 'Opted_In' | 'Opted_Out';
    fieldName: string | null;
    rawValue: string | null;
    consentText: string | null;
    consentTimestamp: string | null;
  } | null {
    const parsedTimestamp =
      typeof createdTime === 'string' &&
      createdTime.trim().length > 0 &&
      !Number.isNaN(new Date(createdTime).getTime())
        ? new Date(createdTime).toISOString()
        : null;

    const explicitConsentText =
      typeof mappedData.consentText === 'string' && mappedData.consentText.trim().length > 0
        ? mappedData.consentText.trim()
        : null;

    // Collect every explicit answer; when answers conflict an explicit opt-out always wins.
    let firstOptIn: ReturnType<InstagramService['extractConsentEvidence']> = null;
    for (const f of fieldData) {
      if (/(opt[\s_-]?in|consent|whatsapp[\s_-]*(updates|messages|contact))/i.test(f.name)) {
        const rawValue = typeof f.values?.[0] === 'string' ? f.values[0].trim() : '';
        const parsed = parseExplicitConsent(rawValue);
        if (parsed) {
          const fieldName = f.name.trim();
          const evidence = {
            status: parsed,
            fieldName,
            rawValue: rawValue || null,
            consentText: explicitConsentText ?? (rawValue ? `${fieldName}: ${rawValue}` : null),
            consentTimestamp: parsedTimestamp,
          };
          if (parsed === 'Opted_Out') return evidence;
          if (!firstOptIn) firstOptIn = evidence;
        }
      }
    }
    if (firstOptIn) return firstOptIn;

    const mapped = parseExplicitConsent(mappedData.whatsappOptIn);
    if (mapped) {
      return {
        status: mapped,
        fieldName: null,
        rawValue:
          typeof mappedData.whatsappOptIn === 'string' && mappedData.whatsappOptIn.trim()
            ? mappedData.whatsappOptIn.trim()
            : null,
        consentText: explicitConsentText,
        consentTimestamp: parsedTimestamp,
      };
    }

    return null;
  }

  async processLeadGen(leadGen: {
    pageId?: string;
    adId?: string;
    formId?: string;
    leadgenId: string;
  }): Promise<'ignored' | 'duplicate' | 'created' | 'merged'> {
    if (!this.ingestService) throw new Error('InstagramService requires an IngestService for lead ads');
    if (!leadGen.pageId) {
      this.logger.warn({ leadgenId: leadGen.leadgenId }, 'Ignoring Meta leadgen webhook missing pageId');
      return 'ignored';
    }
    const prisma = this.getPrisma();
    const sources = await prisma.leadSource.findMany({ where: { sourceKey: 'meta_ads', enabled: true } });

    let target:
      | { customerId: string; sourceId: string; mapping: Record<string, unknown>; token: string | null; metadata: Record<string, unknown> }
      | null = null;
    for (const src of sources) {
      const creds = this.decryptCredentials(src);
      const mapping =
        src.fieldMapping && typeof src.fieldMapping === 'object'
          ? (src.fieldMapping as Record<string, unknown> & { pageId?: string })
          : {};
      const configured = String(src.externalAccountId || creds.pageId || mapping.pageId || '').trim();
      if (configured && configured === leadGen.pageId) {
        target = {
          customerId: src.customerId,
          sourceId: src.id,
          mapping,
          token: creds.accessToken ?? null,
          metadata: src.metadata && typeof src.metadata === 'object' ? (src.metadata as Record<string, unknown>) : {},
        };
        break;
      }
    }
    if (!target) {
      this.logger.warn({ pageId: leadGen.pageId, leadgenId: leadGen.leadgenId }, 'No enabled meta_ads LeadSource matched webhook pageId');
      return 'ignored';
    }
    if (!target.token) {
      this.logger.warn({ customerId: target.customerId, pageId: leadGen.pageId }, 'Meta leadgen accessToken unavailable');
      return 'ignored';
    }

    // Graph errors propagate: the lead-ingest queue retries with backoff (idempotent via receipt).
    const details = await this.metaClient.fetchMetaLeadGenDetails({
      leadgenId: leadGen.leadgenId,
      accessToken: target.token,
    });

    const fieldMap = new Map<string, string>();
    const raw: Record<string, unknown> = {};
    for (const item of details.field_data ?? []) {
      if (item.name && item.values?.[0]) {
        fieldMap.set(item.name.toLowerCase(), item.values[0]);
        raw[item.name] = item.values[0];
      }
    }
    const mapped: Record<string, unknown> = { ...raw };
    for (const [srcKey, targetField] of Object.entries(target.mapping)) {
      if (typeof targetField !== 'string' || srcKey === 'pageId') continue;
      const val = raw[srcKey] ?? fieldMap.get(srcKey.toLowerCase());
      if (val !== undefined) mapped[targetField] = val;
    }

    const phone = normalizePhoneE164(
      String(mapped.phone || fieldMap.get('phone_number') || fieldMap.get('phone') || fieldMap.get('mobile') || '')
    );
    if (!phone) {
      this.logger.warn({ customerId: target.customerId, leadgenId: leadGen.leadgenId }, 'Meta lead has no valid phone number; skipped');
      return 'ignored';
    }

    const name = String(mapped.name || fieldMap.get('full_name') || fieldMap.get('name') || 'Meta Lead Ads Prospect');
    const email = (typeof mapped.email === 'string' && mapped.email) || fieldMap.get('email') || null;
    const country = (typeof mapped.country === 'string' && mapped.country) || fieldMap.get('country') || null;
    const platform = String(details.platform || '').toLowerCase();
    const source = platform.includes('ig') || platform.includes('instagram') ? 'Instagram Lead Ads' : 'Facebook Lead Ads';
    const consentEvidence = this.extractConsentEvidence(
      mapped,
      details.field_data ?? [],
      details.created_time
    );

    const result = await this.ingestService.processInboundEvent({
      // Trusted server-side marker: this payload was fetched from Meta's Graph API for a verified leadgen event.
      consentSource: 'meta_lead_ads',
      customerId: target.customerId,
      leadSourceId: target.sourceId,
      dto: {
        externalEventId: `meta_leadgen_${leadGen.leadgenId}`,
        eventType: 'lead.created',
        data: {
          name,
          phone,
          email,
          country,
          source,
          externalLeadId: leadGen.leadgenId,
          externalCampaignId: details.campaign_id ?? null,
          externalCampaignName: details.campaign_name ?? null,
          externalFormId: details.form_id ?? leadGen.formId ?? null,
          externalAdId: details.ad_id ?? leadGen.adId ?? null,
          platform: source,
          ...(consentEvidence
            ? {
                whatsappOptIn: consentEvidence.status === 'Opted_In',
                ...(consentEvidence.consentText ? { consentText: consentEvidence.consentText } : {}),
                ...(consentEvidence.fieldName ? { consentField: consentEvidence.fieldName } : {}),
                ...(consentEvidence.rawValue ? { consentRawValue: consentEvidence.rawValue } : {}),
                ...(consentEvidence.consentTimestamp
                  ? { consentTimestamp: consentEvidence.consentTimestamp }
                  : {}),
              }
            : {}),
        },
      },
    });
    if (result.duplicate) return 'duplicate';

    const summary = (result as { summary?: { leadCreated?: boolean; leadId?: string } }).summary ?? {};
    await prisma.leadSource
      .update({
        where: { id: target.sourceId },
        data: {
          ...(summary.leadCreated ? { receivedCount: { increment: 1 } } : {}),
          lastSyncAt: new Date(),
          lastTestStatus: 'Success',
        },
      })
      .catch(() => {});

    // Automatic owner assignment (balanced round-robin) for brand-new leads only.
    if (summary.leadCreated && summary.leadId && target.metadata.autoAssignLeads !== false) {
      await this.assignmentService
        .assignRoundRobin({ customerId: target.customerId, leadId: summary.leadId })
        .catch((err) => this.logger.warn({ err, leadId: summary.leadId }, 'Lead auto-assignment failed'));
    }
    return summary.leadCreated ? 'created' : 'merged';
  }
}
