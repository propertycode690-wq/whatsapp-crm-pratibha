import http from 'node:http';
import { createApp } from './app';
import { MetaGraphClient } from './common/services/metaGraphClient';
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
import { IngestService } from './modules/ingest/ingest.service';
import { InstagramService } from './modules/instagram/instagram.service';
import { LeadAssignmentService } from './modules/leads/leadAssignment.service';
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

const instagramService = new InstagramService(
  getPrismaClient,
  env,
  metaClient,
  ingestService,
  new LeadAssignmentService(getPrismaClient),
  logger
);

// Retryable Graph failures throw => the webhook event is marked failed and retried; every event is
// idempotent (InstagramCommentLog.eventKey), so a retry never replies twice.
webhooksService.setInstagramCommentHandler(async (comment) => {
  await instagramService.handleComment(comment);
});

webhooksService.setInstagramMessageHandler(async (message) => {
  await instagramService.handleDirectMessage(message);
});

async function processMetaLeadGenJob(leadGen: {
  pageId?: string;
  adId?: string;
  formId?: string;
  leadgenId: string;
}): Promise<void> {
  await instagramService.processLeadGen(leadGen);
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
  onMetaAdsSyncJob: async (data) => {
    if (data.customerId) {
      await integrationsService.syncAdsCampaigns(
        {
          userId: 'system-scheduler',
          role: 'CUSTOMER_ADMIN',
          tenantCustomerId: data.customerId,
        },
        {
          startDate: data.startDate,
          endDate: data.endDate,
          datePreset: data.datePreset as never,
        }
      );
      return;
    }
    await integrationsService.runScheduledMetaAdsSync();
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
