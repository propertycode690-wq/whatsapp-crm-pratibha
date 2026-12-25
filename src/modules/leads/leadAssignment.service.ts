import type { PrismaClient } from '@prisma/client';
import { DASHBOARD_TIERS } from '../../common/constants/roles';
import { getPrismaClient } from '../../config/database';

export interface LeadAssignmentResult {
  assignedTo: string | null;
  reason: 'assigned' | 'already_assigned' | 'no_eligible_agents' | 'lead_not_found';
}

/**
 * Automatic lead-owner assignment for inbound leads (e.g. Instagram Lead Ads).
 *
 * Strategy: balanced round-robin. Among the workspace's ACTIVE agents (agent dashboard tier), pick
 * the one that currently owns the fewest leads; ties go to the lowest user id, so a fresh workspace
 * cycles through agents in a fixed order. Everything runs inside a transaction that locks the
 * tenant's Customer row, so two simultaneous leads cannot both read the same counts, and the final
 * write only applies while the lead is still unassigned (idempotent; never overrides a human).
 * Only users of the SAME workspace are ever considered.
 */
export class LeadAssignmentService {
  constructor(private readonly getPrisma: () => PrismaClient = getPrismaClient) {}

  async assignRoundRobin(params: { customerId: string; leadId: string }): Promise<LeadAssignmentResult> {
    const prisma = this.getPrisma();

    const result = await prisma.$transaction(async (tx) => {
      if (typeof tx.$queryRaw === 'function') {
        await tx.$queryRaw`SELECT "id" FROM "Customer" WHERE "id" = ${params.customerId}::uuid FOR UPDATE`;
      }

      const lead = await tx.lead.findFirst({
        where: { id: params.leadId, customerId: params.customerId, deletedAt: null },
        select: { id: true, assignedTo: true, name: true },
      });
      if (!lead) return { assignedTo: null, reason: 'lead_not_found' as const, leadName: '' };
      if (lead.assignedTo) {
        return { assignedTo: lead.assignedTo, reason: 'already_assigned' as const, leadName: lead.name };
      }

      const agents = await tx.user.findMany({
        where: {
          customerId: params.customerId,
          status: 'Active',
          deletedAt: null,
          role: { dashboardTier: DASHBOARD_TIERS.AGENT as never },
        },
        select: { id: true },
        orderBy: { id: 'asc' },
      });
      const firstAgent = agents[0];
      if (!firstAgent) {
        return { assignedTo: null, reason: 'no_eligible_agents' as const, leadName: lead.name };
      }

      let chosen = firstAgent.id;
      let chosenLoad = Number.POSITIVE_INFINITY;
      for (const agent of agents) {
        const load = await tx.lead.count({
          where: { customerId: params.customerId, assignedTo: agent.id, deletedAt: null },
        });
        if (load < chosenLoad) {
          chosen = agent.id;
          chosenLoad = load;
        }
      }

      const claimed = await tx.lead.updateMany({
        where: { id: lead.id, customerId: params.customerId, assignedTo: null },
        data: { assignedTo: chosen },
      });
      if (claimed.count !== 1) {
        return { assignedTo: null, reason: 'already_assigned' as const, leadName: lead.name };
      }
      return { assignedTo: chosen, reason: 'assigned' as const, leadName: lead.name };
    });

    if (result.reason === 'assigned' && result.assignedTo) {
      await prisma.notification
        .create({
          data: {
            customerId: params.customerId,
            userId: result.assignedTo,
            targetRole: 'AGENT',
            type: 'info',
            title: 'New lead assigned to you',
            message: `${result.leadName || 'A new lead'} was assigned to you automatically.`,
            route: '/leads',
          },
        })
        .catch(() => {});
    }

    return { assignedTo: result.assignedTo, reason: result.reason };
  }
}
