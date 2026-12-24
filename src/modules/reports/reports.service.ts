import type { PrismaClient } from '@prisma/client';
import { buildCsv } from '../../common/utils/csv';
import { getPrismaClient } from '../../config/database';

export class ReportsService {
  constructor(private readonly getPrisma: () => PrismaClient = getPrismaClient) {}

  async getDailySummary(customerId: string | null) {
    const prisma = this.getPrisma();
    const tenantWhere = customerId ? { customerId } : {};

    const [totalLeads, convertedLeads, totalMessages, activeConversations] = await Promise.all([
      prisma.lead.count({ where: { ...tenantWhere, deletedAt: null } }),
      prisma.lead.count({ where: { ...tenantWhere, stage: 'Converted', deletedAt: null } }),
      prisma.message.count({ where: tenantWhere }),
      prisma.conversation.count({ where: tenantWhere }),
    ]);

    return {
      totalLeads,
      convertedLeads,
      conversionRate: totalLeads > 0 ? Number(((convertedLeads / totalLeads) * 100).toFixed(2)) : 0,
      totalMessages,
      activeConversations,
    };
  }

  async getAgentReports(customerId: string | null) {
    const prisma = this.getPrisma();
    const agents = await prisma.user.findMany({
      where: {
        deletedAt: null,
        ...(customerId ? { customerId } : {}),
        role: { code: { in: ['AGENT', 'CUSTOMER_SUPPORT', 'SUPPORT'] } },
      },
      select: {
        id: true,
        name: true,
        email: true,
        status: true,
        _count: {
          select: {
            assignedLeads: true,
            assignedConversations: true,
            sentMessages: true,
          },
        },
      },
      orderBy: { name: 'asc' },
    });

    return agents.map((a) => ({
      agentId: a.id,
      name: a.name,
      email: a.email,
      status: a.status,
      assignedLeads: a._count.assignedLeads,
      assignedConversations: a._count.assignedConversations,
      messagesSent: a._count.sentMessages,
    }));
  }

  async getAgentSelfReport(
    userId: string,
    customerId: string | null,
    dateStr?: string
  ) {
    const prisma = this.getPrisma();
    const agent = await prisma.user.findFirst({
      where: {
        id: userId,
        deletedAt: null,
        ...(customerId ? { customerId } : {}),
      },
      select: {
        id: true,
        name: true,
        email: true,
        status: true,
        role: { select: { code: true } },
      },
    });

    if (!agent) {
      return null;
    }

    let dateRange: { gte: Date; lt: Date } | undefined;
    if (dateStr && /^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      const start = new Date(`${dateStr}T00:00:00.000Z`);
      const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
      dateRange = { gte: start, lt: end };
    }

    const tenantScope = customerId ? { customerId } : {};

    const [assignedLeads, convertedLeads, followupsDue, assignedConversations, messagesSent] =
      await Promise.all([
        prisma.lead.count({
          where: {
            ...tenantScope,
            assignedTo: userId,
            deletedAt: null,
            ...(dateRange ? { createdAt: dateRange } : {}),
          },
        }),
        prisma.lead.count({
          where: {
            ...tenantScope,
            assignedTo: userId,
            stage: 'Converted',
            deletedAt: null,
            ...(dateRange ? { createdAt: dateRange } : {}),
          },
        }),
        prisma.lead.count({
          where: {
            ...tenantScope,
            assignedTo: userId,
            deletedAt: null,
            OR: [{ stage: 'Follow_up' }, { nextFollowupAt: { not: null } }],
            ...(dateRange ? { createdAt: dateRange } : {}),
          },
        }),
        prisma.conversation.count({
          where: {
            ...tenantScope,
            assignedTo: userId,
          },
        }),
        prisma.message.count({
          where: {
            ...tenantScope,
            senderUserId: userId,
            senderType: 'Agent',
            isInternalNote: false,
            ...(dateRange ? { createdAt: dateRange } : {}),
          },
        }),
      ]);

    return {
      agentId: agent.id,
      name: agent.name,
      email: agent.email,
      role: agent.role?.code || 'AGENT',
      status: agent.status,
      assignedLeads,
      convertedLeads,
      followupsDue,
      assignedConversations,
      messagesSent,
    };
  }

  async exportAgentReportsCsv(customerId: string | null): Promise<string> {
    const rows = await this.getAgentReports(customerId);
    return buildCsv(
      ['AgentID', 'Name', 'Email', 'Status', 'AssignedLeads', 'AssignedConversations', 'MessagesSent'],
      rows.map((r) => [
        r.agentId,
        r.name,
        r.email,
        r.status,
        r.assignedLeads,
        r.assignedConversations,
        r.messagesSent,
      ])
    );
  }

  async getOverviewReports(customerId: string | null) {
    const prisma = this.getPrisma();
    const tenantWhere = customerId ? { customerId } : {};

    const [
      totalMessages,
      outboundMessages,
      inboundMessages,
      failedMessages,
      campaigns,
      automations,
      executions,
      leads,
      walletTxs,
      customers,
    ] = await Promise.all([
      prisma.message.count({ where: tenantWhere }),
      prisma.message.count({ where: { ...tenantWhere, senderType: 'Agent', isInternalNote: false } }),
      prisma.message.count({ where: { ...tenantWhere, senderType: 'Customer' } }),
      prisma.message.count({ where: { ...tenantWhere, status: 'failed' } }),
      prisma.campaign.findMany({
        where: { ...tenantWhere, deletedAt: null },
        select: { id: true, name: true, status: true, totalRecipients: true, stats: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),
      prisma.automation.findMany({
        where: { ...tenantWhere, deletedAt: null },
        select: { id: true, name: true, type: true, status: true },
      }),
      prisma.automationExecution.findMany({
        where: tenantWhere,
        select: { id: true, automationId: true, status: true, executedAt: true },
        orderBy: { executedAt: 'desc' },
        take: 500,
      }),
      prisma.lead.findMany({
        where: { ...tenantWhere, deletedAt: null },
        select: { source: true, stage: true },
      }),
      prisma.walletTransaction.findMany({
        where: { ...tenantWhere, type: 'Deduction', status: 'Success' },
        select: { amount: true, category: true },
      }),
      prisma.customer.findMany({
        where: { ...(customerId ? { id: customerId } : {}), deletedAt: null },
        select: { walletBalance: true, monthlySpend: true },
      }),
    ]);

    let campaignSent = 0;
    let campaignDelivered = 0;
    let campaignRead = 0;
    let campaignFailed = 0;
    let campaignRecipients = 0;

    const campaignRows = campaigns.map((c) => {
      const s = (c.stats && typeof c.stats === 'object' ? c.stats : {}) as Record<string, number>;
      const sent = Number(s.sent ?? 0);
      const delivered = Number(s.delivered ?? 0);
      const read = Number(s.read ?? 0);
      const failed = Number(s.failed ?? 0);
      campaignSent += sent;
      campaignDelivered += delivered;
      campaignRead += read;
      campaignFailed += failed;
      campaignRecipients += Number(c.totalRecipients ?? 0);
      return {
        id: c.id,
        name: c.name,
        status: c.status,
        totalRecipients: c.totalRecipients,
        sent,
        delivered,
        read,
        failed,
        deliveryRate: sent > 0 ? Number(((delivered / sent) * 100).toFixed(1)) : 0,
        createdAt: c.createdAt,
      };
    });

    const execSuccess = executions.filter((e) => e.status === 'Success').length;
    const execFailed = executions.filter((e) => e.status === 'Failed').length;
    const execSkipped = executions.filter((e) => e.status === 'Skipped').length;

    const sourceBreakdown: Record<string, number> = {};
    for (const l of leads) {
      const src = l.source || 'Direct';
      sourceBreakdown[src] = (sourceBreakdown[src] || 0) + 1;
    }

    const totalDeducted = walletTxs.reduce((acc, t) => acc + Number(t.amount ?? 0), 0);
    const totalWalletBalance = customers.reduce((acc, c) => acc + Number(c.walletBalance ?? 0), 0);

    return {
      messageUsage: {
        totalMessages,
        outboundMessages,
        inboundMessages,
        failedMessages,
        totalDeducted: Number(totalDeducted.toFixed(4)),
        walletBalance: Number(totalWalletBalance.toFixed(4)),
      },
      campaigns: {
        totalCampaigns: campaigns.length,
        completedCampaigns: campaigns.filter((c) => c.status === 'Completed').length,
        runningCampaigns: campaigns.filter((c) => c.status === 'Running').length,
        totalRecipients: campaignRecipients,
        sent: campaignSent,
        delivered: campaignDelivered,
        read: campaignRead,
        failed: campaignFailed,
        rows: campaignRows,
      },
      automations: {
        totalRules: automations.length,
        activeRules: automations.filter((a) => a.status === 'Active').length,
        totalExecutions: executions.length,
        succeeded: execSuccess,
        failed: execFailed,
        skipped: execSkipped,
        rules: automations,
      },
      leadSources: Object.entries(sourceBreakdown).map(([source, count]) => ({ source, count })),
    };
  }
}
