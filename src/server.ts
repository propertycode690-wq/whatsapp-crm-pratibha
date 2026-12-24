import http from 'node:http';
import { createApp } from './app';
import { MetaGraphClient } from './common/services/metaGraphClient';
import { decryptSecret } from './common/utils/crypto';
import { HandoverService } from './modules/handover/handover.service';
import { SubscriptionService } from './modules/subscriptions/subscription.service';
import { QuotaService } from './modules/quota/quota.service';
import { disconnectDatabase, getPrismaClient } from './config/database';
import { getEnv } from './config/env';
import { createLogger } from './config/logger';
import { disconnectRedis } from './config/redis';
import { AiAgentService } from './modules/ai-agent/aiAgent.service';
import { AppointmentsService } from './modules/appointments/appointments.service';
import { LeadsService } from './modules/leads/leads.service';
import { AutomationsService } from './modules/automations/automations.service';
import { CampaignsService } from './modules/campaigns/campaigns.service';
import { TelegramDispatchService } from './modules/campaigns/telegramDispatch.service';
import { GoogleService } from './modules/google/google.service';
import { IngestService, normalizePhoneE164 } from './modules/ingest/ingest.service';
import { IntegrationsService } from './modules/integrations/integrations.service';
import { PaymentsService } from './modules/payments/payments.service';
import { WalletService } from './modules/wallet/wallet.service';
import { WebhooksService } from './modules/webhooks/webhooks.service';
import { WhatsAppDispatchService } from './modules/whatsapp/whatsappDispatch.service';
import {
  enqueueCampaignJob,
  enqueueMetaLeadGenJob,
  initQueuesAndWorkers,
  registerQueueHandlers,
  shutdownQueues,
} from './queues';
import { closeSocketServer, initSocketServer } from './realtime/socket';

const env = getEnv();
const logger = createLogger(env);

const metaClient = new MetaGraphClient(env);
const walletService = new WalletService(getPrismaClient, env);
const whatsappDispatch = new WhatsAppDispatchService(
  getPrismaClient,
  env,
  metaClient,
  walletService
);
const aiAgentService = new AiAgentService(
  getPrismaClient,
  env,
  undefined,
  whatsappDispatch
);
const automationsService = new AutomationsService(getPrismaClient, whatsappDispatch);
const telegramDispatch = new TelegramDispatchService(getPrismaClient, env);
const campaignsService = new CampaignsService(getPrismaClient, whatsappDispatch, {
  telegramDispatch,
});
const appointmentsService = new AppointmentsService(getPrismaClient, automationsService);
const leadsService = new LeadsService(getPrismaClient, automationsService);
const paymentsService = new PaymentsService(getPrismaClient, automationsService);
const integrationsService = new IntegrationsService(
  getPrismaClient,
  env,
  fetch,
  automationsService
);
const googleService = new GoogleService(getPrismaClient, env, { walletService });
const ingestService = new IngestService(getPrismaClient, env, automationsService);
const webhooksService = new WebhooksService(getPrismaClient, env);

webhooksService.setInboundMessageHandler(async (payload) => {
  await aiAgentService.handleInboundWhatsAppMessage(payload);
});

webhooksService.setInboundTelegramMessageHandler(async (payload) => {
  await aiAgentService.handleInboundTelegramMessage(payload);
});

webhooksService.setInboundReplyHandler(async (payload) => {
  await automationsService.cancelPendingFollowUpsForLead(payload);
});

webhooksService.setMetaLeadGenHandler(async (leadGen) => {
  await enqueueMetaLeadGenJob(leadGen);
});

webhooksService.setInstagramCommentHandler(async (comment) => {
  const prisma = getPrismaClient();
  const metaSources = await prisma.leadSource.findMany({
    where: { sourceKey: 'meta_ads', enabled: true },
  });

  let targetCustomerId: string | null = null;
  let pageAccessToken: string | null = null;
  for (const src of metaSources) {
    const meta =
      src.metadata && typeof src.metadata === 'object'
        ? (src.metadata as { instagramAccountId?: string })
        : {};
    if (meta.instagramAccountId !== comment.igAccountId) continue;

    targetCustomerId = src.customerId;
    if (src.credentialsEncrypted && typeof src.credentialsEncrypted === 'object') {
      const cipher = (src.credentialsEncrypted as { encrypted?: unknown }).encrypted;
      if (typeof cipher === 'string' && cipher) {
        try {
          const creds = JSON.parse(decryptSecret(cipher, env)) as { accessToken?: string };
          pageAccessToken = creds.accessToken || null;
        } catch {
          pageAccessToken = null;
        }
      }
    }
    break;
  }

  if (!targetCustomerId || !pageAccessToken) {
    logger.warn({ igAccountId: comment.igAccountId }, 'No active Meta Page/IG account matched comment webhook');
    return;
  }

  const rules = await prisma.instagramCommentRule.findMany({
    where: { customerId: targetCustomerId, enabled: true },
  });
  const lowerText = comment.text.toLowerCase();
  const matched = rules.find((r) => lowerText.includes(r.keyword.toLowerCase()));
  if (!matched) return;

  const now = new Date();
  const recentLog = await prisma.instagramCommentLog.findFirst({
    where: {
      customerId: targetCustomerId,
      commenter: comment.commenterUsername || 'instagram_user',
      guardrailExpiresAt: { gt: now },
    },
    select: { id: true },
  });
  if (recentLog) {
    await prisma.instagramCommentLog.create({
      data: {
        customerId: targetCustomerId,
        ruleId: matched.id,
        commenter: comment.commenterUsername || 'instagram_user',
        postId: comment.mediaId ?? null,
        keyword: matched.keyword,
        status: 'Skipped (24h Guardrail)',
      },
    });
    return;
  }

  let status = 'Replied';
  try {
    if (matched.publicReply) {
      await metaClient.replyToInstagramComment({
        commentId: comment.commentId,
        message: matched.publicReply,
        pageAccessToken,
      });
    }
    await metaClient.sendInstagramPrivateReply({
      igAccountId: comment.igAccountId,
      commentId: comment.commentId,
      message: matched.privateReply,
      pageAccessToken,
    });
  } catch (err) {
    status = `Failed: ${err instanceof Error ? err.message.slice(0, 100) : 'Graph API error'}`;
  }

  await prisma.instagramCommentLog.create({
    data: {
      customerId: targetCustomerId,
      ruleId: matched.id,
      commenter: comment.commenterUsername || 'instagram_user',
      postId: comment.mediaId ?? null,
      keyword: matched.keyword,
      status,
      guardrailExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    },
  });
});

async function processMetaLeadGenJob(leadGen: {
  pageId?: string;
  adId?: string;
  formId?: string;
  leadgenId: string;
}): Promise<void> {
  if (!leadGen.pageId) {
    logger.warn({ leadgenId: leadGen.leadgenId }, 'Ignoring Meta leadgen webhook missing pageId');
    return;
  }

  const prisma = getPrismaClient();
  const metaSources = await prisma.leadSource.findMany({
    where: { sourceKey: 'meta_ads', enabled: true },
  });

  let targetCustomerId: string | null = null;
  let targetSourceId: string | null = null;
  let targetMapping: Record<string, unknown> = {};
  let accessToken: string | null = null;

  for (const src of metaSources) {
    let creds: { accessToken?: string; pageId?: string } = {};
    if (src.credentialsEncrypted && typeof src.credentialsEncrypted === 'object') {
      const cipher = (src.credentialsEncrypted as { encrypted?: unknown }).encrypted;
      if (typeof cipher === 'string' && cipher) {
        try {
          creds = JSON.parse(decryptSecret(cipher, env)) as {
            accessToken?: string;
            pageId?: string;
          };
        } catch {
          creds = {};
        }
      }
    }
    const mapping =
      src.fieldMapping && typeof src.fieldMapping === 'object'
        ? (src.fieldMapping as Record<string, unknown> & { pageId?: string })
        : {};
    const configuredPageId = String(src.externalAccountId || creds.pageId || mapping.pageId || '').trim();
    if (configuredPageId && configuredPageId === leadGen.pageId) {
      targetCustomerId = src.customerId;
      targetSourceId = src.id;
      targetMapping = mapping;
      accessToken = creds.accessToken || null;
      break;
    }
  }

  if (!targetCustomerId) {
    logger.warn(
      { pageId: leadGen.pageId, leadgenId: leadGen.leadgenId },
      'No enabled meta_ads LeadSource matched webhook pageId'
    );
    return;
  }
  if (!accessToken) {
    const creds = await whatsappDispatch.resolveWorkspaceCredentials(targetCustomerId);
    accessToken = creds?.accessToken || null;
  }
  if (!accessToken) {
    logger.warn({ targetCustomerId, pageId: leadGen.pageId }, 'Meta leadgen accessToken unavailable');
    return;
  }

  const details = await metaClient.fetchMetaLeadGenDetails({
    leadgenId: leadGen.leadgenId,
    accessToken,
  });

  const fieldMap = new Map<string, string>();
  const rawFieldDataObj: Record<string, unknown> = {};
  for (const item of details.field_data ?? []) {
    if (item.name && item.values?.[0]) {
      fieldMap.set(item.name.toLowerCase(), item.values[0]);
      rawFieldDataObj[item.name] = item.values[0];
    }
  }

  const mappedData: Record<string, unknown> = { ...rawFieldDataObj };
  for (const [srcKey, targetField] of Object.entries(targetMapping)) {
    if (typeof targetField !== 'string' || srcKey === 'pageId') continue;
    const val = rawFieldDataObj[srcKey] ?? fieldMap.get(srcKey.toLowerCase());
    if (val !== undefined) {
      mappedData[targetField] = val;
    }
  }

  const rawPhone = String(
    mappedData.phone ||
      fieldMap.get('phone_number') ||
      fieldMap.get('phone') ||
      fieldMap.get('mobile') ||
      ''
  );
  const phone = normalizePhoneE164(rawPhone);
  if (!phone) return;

  const name = String(
    mappedData.name ||
      fieldMap.get('full_name') ||
      fieldMap.get('name') ||
      'Meta Lead Ads Prospect'
  );
  const email =
    (typeof mappedData.email === 'string' && mappedData.email) || fieldMap.get('email') || null;
  const country =
    (typeof mappedData.country === 'string' && mappedData.country) ||
    fieldMap.get('country') ||
    null;

  const platformStr = String(details.platform || '').toLowerCase();
  const isInstagram = platformStr.includes('ig') || platformStr.includes('instagram');
  const resolvedSource = isInstagram ? 'Instagram Lead Ads' : 'Facebook Lead Ads';

  const result = await ingestService.processInboundEvent({
    customerId: targetCustomerId,
    leadSourceId: targetSourceId,
    dto: {
      externalEventId: `meta_leadgen_${leadGen.leadgenId}`,
      eventType: 'lead.created',
      data: {
        name,
        phone,
        email,
        country,
        source: resolvedSource,
        externalLeadId: leadGen.leadgenId,
        externalCampaignId: details.campaign_id ?? null,
        externalCampaignName: details.campaign_name ?? null,
        externalFormId: details.form_id ?? leadGen.formId ?? null,
        externalAdId: details.ad_id ?? leadGen.adId ?? null,
        platform: resolvedSource,
      },
    },
  });

  if (targetSourceId && !result.duplicate) {
    const summary = (result as { summary?: { leadCreated?: boolean } }).summary;
    await prisma.leadSource
      .update({
        where: { id: targetSourceId },
        data: {
          ...(summary?.leadCreated ? { receivedCount: { increment: 1 } } : {}),
          lastSyncAt: new Date(),
          lastTestStatus: 'Success',
        },
      })
      .catch(() => {});
  }
}

registerQueueHandlers({
  onMessageJob: async (data, meta) => {
    if (data.channel === 'Telegram') {
      await telegramDispatch.dispatchQueuedMessage(data.messageId);
      return;
    }
    await whatsappDispatch.dispatchQueuedMessage(data.messageId, {
      isFinalAttempt: meta?.isFinalAttempt,
    });
  },
  onCampaignJob: async (data) => {
    await campaignsService.processCampaignDispatch(data.campaignId);
  },
  onAutomationJob: async (data) => {
    await automationsService.runAutomationJob(data);
  },
  onMetaLeadGenJob: async (data) => {
    await processMetaLeadGenJob(data);
  },
  onMetaWebhookEventJob: async (data) => {
    await webhooksService.processPersistedWebhookEvent(data.eventId);
  },
  onSheetsSyncJob: async () => {
    await integrationsService.runScheduledGoogleSheetsSync();
  },
  onGoogleSearchJob: async (data) => {
    await googleService.processSearchJob(data);
  },
});

const app = createApp({
  env,
  walletService,
  webhooksService,
  aiAgentService,
  automationsService,
  campaignsService,
  appointmentsService,
  leadsService,
  paymentsService,
  integrationsService,
  googleService,
  ingestService,
});

const server = http.createServer(app);

initSocketServer(server, env, logger);

const subscriptionService = new SubscriptionService(getPrismaClient);
const handoverService = new HandoverService(getPrismaClient);
const quotaService = new QuotaService(getPrismaClient);
const schedulerTimer = setInterval(() => {
  campaignsService.runDueScheduledCampaigns().catch((err) => {
    logger.warn({ err }, 'Scheduled campaign poller error');
  });
  automationsService.processDueScheduledJobs().catch((err) => {
    logger.warn({ err }, 'Scheduled automation poller error');
  });
  handoverService.runUnassignedReminders().catch((err) => {
    logger.warn({ err }, 'Handover reminder sweep error');
  });
  quotaService
    .settleStaleReservations()
    .then(() => quotaService.resumeQuotaPausedCampaigns((data) => enqueueCampaignJob(data)))
    .catch((err) => {
      logger.warn({ err }, 'Quota sweep error');
    });
  subscriptionService.runExpirySweep().catch((err) => {
    logger.warn({ err }, 'Subscription expiry sweep error');
  });
}, 60_000);
schedulerTimer.unref();

async function startServer() {
  try {
    await initQueuesAndWorkers(env, logger);
  } catch (err) {
    logger.fatal({ err }, 'Failed to initialize required Redis/BullMQ queues');
    clearInterval(schedulerTimer);
    await Promise.allSettled([closeSocketServer(), disconnectRedis(), disconnectDatabase()]);
    process.exit(1);
  }

  server.listen(env.PORT, () => {
    logger.info(
      { port: env.PORT, apiPrefix: env.API_PREFIX, nodeEnv: env.NODE_ENV },
      `WhatsApp CRM backend listening on http://localhost:${env.PORT}`
    );
  });
}

void startServer();

function shutdown(signal: string) {
  logger.info({ signal }, 'Shutting down HTTP server gracefully');
  clearInterval(schedulerTimer);
  server.close(async (err) => {
    try {
      await closeSocketServer();
      await shutdownQueues();
      await Promise.allSettled([disconnectRedis(), disconnectDatabase()]);
    } catch (dbErr) {
      logger.error({ err: dbErr }, 'Error disconnecting services during shutdown');
    }
    if (err) {
      logger.error({ err }, 'Error during HTTP server shutdown');
      process.exit(1);
    }
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
