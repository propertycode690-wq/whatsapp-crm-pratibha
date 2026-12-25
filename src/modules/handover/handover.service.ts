import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { ACTIVE_ROLES, DASHBOARD_TIERS, type ActiveRole, type DashboardTier } from '../../common/constants/roles';
import { BadRequestError, ForbiddenError, NotFoundError } from '../../common/errors/AppError';
import { isWhatsAppUserId } from '../../common/utils/whatsappRecipient';
import { getPrismaClient } from '../../config/database';
import { realtimeEmitter } from '../../realtime/socket';

export const HANDOVER_REASONS = [
  'customer_request', // customer asked for a human
  'ai_detected', // AI flagged a situation needing a person
  'ai_unresolved', // AI repeatedly could not answer
  'ai_failures', // AI/provider repeatedly failed
  'manual', // an agent/admin requested it
] as const;
export type HandoverReason = (typeof HANDOVER_REASONS)[number];

export const REASON_LABELS: Record<HandoverReason, string> = {
  customer_request: 'Customer asked for a human',
  ai_detected: 'AI detected a situation needing a human',
  ai_unresolved: 'AI could not resolve repeated questions',
  ai_failures: 'AI failed repeatedly',
  manual: 'Handover requested by team member',
};

/** Consecutive unresolved AI answers before an automatic handover. */
export const AI_UNRESOLVED_THRESHOLD = 2;
/** Consecutive AI generation/delivery failures before an automatic handover. */
export const AI_FAILURE_THRESHOLD = 3;
/** Minutes a handover may stay unassigned before admins are reminded once. */
export const UNASSIGNED_REMINDER_MINUTES = 15;

export const requestHandoverDtoSchema = z
  .object({ note: z.string().trim().max(500).optional() })
  .strict();
export const assignHandoverDtoSchema = z
  .object({ assignedTo: z.string().uuid('Valid user ID is required') })
  .strict();

export interface HandoverActor {
  userId: string;
  role: ActiveRole;
  dashboardTier: DashboardTier;
  tenantCustomerId: string | null;
}

export interface HandoverRequest {
  customerId: string;
  conversationId: string;
  reason: HandoverReason;
  note?: string | null;
  requestedByUserId?: string | null;
}

export interface HandoverOutcome {
  created: boolean;
  status: 'Pending' | 'Assigned' | 'AlreadyActive';
  conversation?: Record<string, unknown>;
}

const isAdminTier = (a: HandoverActor) =>
  a.role === ACTIVE_ROLES.SUPER_ADMIN || a.dashboardTier === DASHBOARD_TIERS.CUSTOMER_ADMIN;

export class HandoverService {
  constructor(private readonly getPrisma: () => PrismaClient = getPrismaClient) {}

  private async contactLabel(conv: { customerId: string; externalContactId: string; leadId: string | null }) {
    const prisma = this.getPrisma();
    const [lead, contact] = await Promise.all([
      conv.leadId
        ? prisma.lead.findFirst({ where: { id: conv.leadId, customerId: conv.customerId }, select: { name: true } })
        : Promise.resolve(null),
      prisma.contact.findFirst({
        where: { customerId: conv.customerId, phone: conv.externalContactId, deletedAt: null },
        select: { name: true },
      }),
    ]);
    return (
      contact?.name ||
      lead?.name ||
      (isWhatsAppUserId(conv.externalContactId) ? 'WhatsApp user' : conv.externalContactId)
    );
  }

  private route(conversationId: string) {
    // The frontend prefixes the role path (e.g. /admin or /agent) when navigating.
    return `/inbox?conversationId=${conversationId}`;
  }

  private emit(customerId: string, event: string, payload: unknown) {
    try {
      realtimeEmitter.emitToTenant(customerId, event, payload);
    } catch {
      // realtime is best-effort
    }
  }

  private async notifyAdmins(
    conv: { id: string; customerId: string; externalContactId: string; leadId: string | null },
    type: string,
    title: string,
    detail: string,
    status: string
  ) {
    const name = await this.contactLabel(conv);
    await this.getPrisma().notification.create({
      data: {
        customerId: conv.customerId,
        userId: null,
        targetRole: 'CUSTOMER_ADMIN',
        type,
        title,
        message: `${name} · Conversation #${conv.id.slice(0, 8)} · ${detail} · Status: ${status} · ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`,
        route: this.route(conv.id),
      },
    });
  }

  private async notifyUser(
    userId: string,
    conv: { id: string; customerId: string; externalContactId: string; leadId: string | null },
    type: string,
    title: string,
    detail: string
  ) {
    const name = await this.contactLabel(conv);
    await this.getPrisma().notification.create({
      data: {
        customerId: conv.customerId,
        userId,
        targetRole: 'AGENT',
        type,
        title,
        message: `${name} · Conversation #${conv.id.slice(0, 8)} · ${detail}`,
        route: this.route(conv.id),
      },
    });
  }

  private async findScoped(conversationId: string, actor: HandoverActor) {
    const prisma = this.getPrisma();
    const tenant = actor.tenantCustomerId;
    if (actor.role !== ACTIVE_ROLES.SUPER_ADMIN && !tenant) {
      throw new ForbiddenError('Tenant context is required');
    }
    const conv = await prisma.conversation.findFirst({
      where: {
        id: conversationId,
        ...(tenant ? { customerId: tenant } : {}),
        ...(actor.dashboardTier === DASHBOARD_TIERS.AGENT
          ? { OR: [{ assignedTo: actor.userId }, { assignedTo: null }] }
          : {}),
      },
    });
    if (!conv) throw new NotFoundError('Conversation not found');
    return conv;
  }

  /**
   * Idempotent: only the first request for a conversation (status None -> Pending/Assigned) wins
   * the atomic claim, so duplicate triggers never create a second notification.
   * Stops AI replies (aiPaused) and preserves the whole conversation.
   */
  async requestHandover(req: HandoverRequest): Promise<HandoverOutcome> {
    const prisma = this.getPrisma();
    const existing = await prisma.conversation.findFirst({
      where: { id: req.conversationId, customerId: req.customerId },
    });
    if (!existing) throw new NotFoundError('Conversation not found');

    // A previously-assigned active human keeps the conversation.
    let keepAssignee: string | null = null;
    if (existing.assignedTo) {
      const u = await prisma.user.findFirst({
        where: { id: existing.assignedTo, customerId: req.customerId, deletedAt: null, status: 'Active' },
        select: { id: true },
      });
      keepAssignee = u?.id ?? null;
    }
    const now = new Date();
    const claim = await prisma.conversation.updateMany({
      where: { id: req.conversationId, customerId: req.customerId, handoverStatus: 'None' },
      data: {
        aiPaused: true,
        handoverStatus: keepAssignee ? 'Assigned' : 'Pending',
        handoverReason: req.reason,
        handoverNote: req.note?.slice(0, 500) ?? null,
        handoverRequestedAt: now,
        handoverRequestedBy: req.requestedByUserId ?? null,
        handoverReminderSentAt: null,
        aiFailureCount: 0,
      },
    });
    if (claim.count !== 1) {
      return { created: false, status: 'AlreadyActive' };
    }

    const conv = await prisma.conversation.findFirst({ where: { id: req.conversationId, customerId: req.customerId } });
    const status = keepAssignee ? 'Assigned' : 'Pending';
    // The claim above already stopped the AI; a notification problem must not undo it.
    try {
      await this.notifyAdmins(
        existing,
        'HANDOVER_REQUESTED',
        'Human handover requested',
        REASON_LABELS[req.reason],
        keepAssignee ? 'Assigned' : 'Pending assignment'
      );
      if (keepAssignee && keepAssignee !== req.requestedByUserId) {
        await this.notifyUser(keepAssignee, existing, 'HANDOVER_ASSIGNED', 'Conversation needs you', REASON_LABELS[req.reason]);
      }
    } catch {
      // best-effort
    }
    this.emit(req.customerId, 'conversation:updated', conv);
    this.emit(req.customerId, 'handover:requested', { conversationId: req.conversationId, reason: req.reason, status });
    return { created: true, status, conversation: conv as unknown as Record<string, unknown> };
  }

  /** Manual request by an authorized Agent/Admin. */
  async manualRequest(conversationId: string, note: string | undefined, actor: HandoverActor) {
    const conv = await this.findScoped(conversationId, actor);
    return this.requestHandover({
      customerId: conv.customerId,
      conversationId,
      reason: 'manual',
      note,
      requestedByUserId: actor.userId,
    });
  }

  /** Admin/Manager assigns or reassigns a handover conversation to a workspace agent. */
  async assign(conversationId: string, assigneeId: string, actor: HandoverActor) {
    if (!isAdminTier(actor)) throw new ForbiddenError('Only Admins can assign conversations');
    const prisma = this.getPrisma();
    const conv = await this.findScoped(conversationId, actor);

    const assignee = await prisma.user.findFirst({
      where: { id: assigneeId, customerId: conv.customerId, deletedAt: null, status: 'Active' },
      select: { id: true, name: true },
    });
    if (!assignee) throw new BadRequestError('Assignee must be an active user of this workspace');

    return this.setAssignee(conv, assignee.id, actor, 'assigned');
  }

  /** A user takes the conversation themselves. Agents may only take unassigned/own conversations. */
  async takeOver(conversationId: string, actor: HandoverActor) {
    const conv = await this.findScoped(conversationId, actor); // agents already limited to own/unassigned
    return this.setAssignee(conv, actor.userId, actor, 'took over');
  }

  private async setAssignee(
    conv: { id: string; customerId: string; assignedTo: string | null; handoverStatus: string; externalContactId: string; leadId: string | null },
    assigneeId: string,
    actor: HandoverActor,
    verb: string
  ) {
    const prisma = this.getPrisma();
    if (conv.assignedTo === assigneeId && conv.handoverStatus === 'Assigned') {
      return { changed: false, conversation: conv };
    }
    const previous = conv.assignedTo;
    const wasNone = conv.handoverStatus === 'None';
    const updated = await prisma.conversation.update({
      where: { id: conv.id },
      data: {
        assignedTo: assigneeId,
        aiPaused: true,
        handoverStatus: 'Assigned',
        ...(wasNone
          ? { handoverReason: 'manual', handoverRequestedAt: new Date(), handoverRequestedBy: actor.userId }
          : {}),
        handoverReminderSentAt: null,
      },
      include: { assignedUser: { select: { id: true, name: true, email: true } } },
    });

    if (assigneeId !== actor.userId) {
      await this.notifyUser(assigneeId, conv, 'HANDOVER_ASSIGNED', 'Conversation assigned to you', `Assigned by a team admin`);
    }
    if (previous && previous !== assigneeId && previous !== actor.userId) {
      await this.notifyUser(previous, conv, 'HANDOVER_REASSIGNED', 'Conversation reassigned', 'It was moved to another team member');
    }
    if (!isAdminTier(actor)) {
      await this.notifyAdmins(conv, 'HANDOVER_ASSIGNED', `Handover ${verb} by an agent`, 'Agent took ownership', 'Assigned');
    }
    this.emit(conv.customerId, 'conversation:updated', updated);
    this.emit(conv.customerId, 'handover:assigned', { conversationId: conv.id, assignedTo: assigneeId });
    return { changed: true, conversation: updated };
  }

  /** Hands the conversation back to the AI. Admin/Manager, or the currently assigned agent. */
  async resumeAi(conversationId: string, actor: HandoverActor) {
    const conv = await this.findScoped(conversationId, actor);
    if (!isAdminTier(actor) && conv.assignedTo !== actor.userId) {
      throw new ForbiddenError('Only an Admin or the assigned agent can resume AI');
    }
    const updated = await this.getPrisma().conversation.update({
      where: { id: conv.id },
      data: {
        aiPaused: false,
        handoverStatus: 'None',
        handoverReason: null,
        handoverNote: null,
        handoverRequestedAt: null,
        handoverRequestedBy: null,
        handoverReminderSentAt: null,
        aiFailureCount: 0,
      },
      include: { assignedUser: { select: { id: true, name: true, email: true } } },
    });
    this.emit(conv.customerId, 'conversation:updated', updated);
    return updated;
  }

  /**
   * Tracks consecutive AI problems for a conversation and triggers handover at the threshold.
   * `kind` 'unresolved' = AI said it cannot answer; 'failure' = generation/delivery error.
   */
  async recordAiProblem(customerId: string, conversationId: string, kind: 'unresolved' | 'failure') {
    const prisma = this.getPrisma();
    const before = await prisma.conversation.findFirst({
      where: { id: conversationId, customerId },
      select: { aiFailureCount: true, handoverStatus: true },
    });
    if (!before || before.handoverStatus !== 'None') return null;
    const count = (before.aiFailureCount ?? 0) + 1;
    const threshold = kind === 'unresolved' ? AI_UNRESOLVED_THRESHOLD : AI_FAILURE_THRESHOLD;
    if (count < threshold) {
      await prisma.conversation.updateMany({ where: { id: conversationId, customerId }, data: { aiFailureCount: count } });
      return null;
    }
    return this.requestHandover({
      customerId,
      conversationId,
      reason: kind === 'unresolved' ? 'ai_unresolved' : 'ai_failures',
    });
  }

  async resetAiProblems(customerId: string, conversationId: string) {
    await this.getPrisma().conversation.updateMany({
      where: { id: conversationId, customerId, aiFailureCount: { gt: 0 }, handoverStatus: 'None' },
      data: { aiFailureCount: 0 },
    });
  }

  /** One reminder per handover that stayed unassigned past the threshold. Idempotent. */
  async runUnassignedReminders(now: Date = new Date()): Promise<number> {
    const prisma = this.getPrisma();
    const cutoff = new Date(now.getTime() - UNASSIGNED_REMINDER_MINUTES * 60_000);
    const stale = await prisma.conversation.findMany({
      where: {
        handoverStatus: 'Pending',
        handoverReminderSentAt: null,
        handoverRequestedAt: { lte: cutoff },
      },
      select: { id: true, customerId: true, externalContactId: true, leadId: true, handoverReason: true },
      take: 200,
    });
    let sent = 0;
    for (const c of stale) {
      const claim = await prisma.conversation.updateMany({
        where: { id: c.id, handoverStatus: 'Pending', handoverReminderSentAt: null },
        data: { handoverReminderSentAt: now },
      });
      if (claim.count !== 1) continue;
      sent += 1;
      await this.notifyAdmins(
        c,
        'HANDOVER_UNASSIGNED',
        'Handover still unassigned',
        `Waiting over ${UNASSIGNED_REMINDER_MINUTES} min — ${REASON_LABELS[(c.handoverReason as HandoverReason) ?? 'manual'] ?? 'human requested'}`,
        'Pending assignment'
      );
    }
    return sent;
  }
}
