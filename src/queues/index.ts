import { Queue, Worker, type ConnectionOptions, type Job } from 'bullmq';
import type { Logger } from 'pino';
import type { AppEnv } from '../config/env';
import { checkRedisReadiness, createBullRedisConnection } from '../config/redis';

export interface OutboundMessageJobData {
  customerId: string;
  conversationId: string;
  messageId: string;
  channel: string;
}

export interface CampaignDispatchJobData {
  customerId: string;
  campaignId: string;
}

export interface AutomationRunJobData {
  customerId: string;
  automationId: string;
  recipientPhone: string;
  recipientName: string;
  scheduledJobId?: string;
  variables?: Record<string, string>;
  workflowResumeNodeId?: string;
  replyText?: string;
  buttonPayload?: string;
  isTest?: boolean;
}

export interface MetaLeadGenJobData {
  pageId?: string;
  adId?: string;
  formId?: string;
  leadgenId: string;
}

export interface GooglePlacesSearchJobData {
  customerId: string;
  searchId: string;
  externalJobId: string;
  extractEmails?: boolean;
  chargedAmount?: number;
}

export interface MetaWebhookEventJobData {
  eventId: string;
}

export interface MetaAdsSyncJobData {
  customerId?: string;
  startDate?: string;
  endDate?: string;
  datePreset?: string;
}

export interface QueueJobMeta {
  attemptsMade: number;
  maxAttempts: number;
  isFinalAttempt: boolean;
}

export interface QueueHandlers {
  onMessageJob?: (data: OutboundMessageJobData, meta?: QueueJobMeta) => Promise<void>;
  onCampaignJob?: (data: CampaignDispatchJobData) => Promise<void>;
  onAutomationJob?: (data: AutomationRunJobData) => Promise<void>;
  onMetaLeadGenJob?: (data: MetaLeadGenJobData) => Promise<void>;
  onMetaWebhookEventJob?: (data: MetaWebhookEventJobData) => Promise<void>;
  onMetaAdsSyncJob?: (data: MetaAdsSyncJobData) => Promise<void>;
  onSheetsSyncJob?: () => Promise<void>;
  onGoogleSearchJob?: (data: GooglePlacesSearchJobData) => Promise<void>;
}

let messageQueue: Queue<OutboundMessageJobData> | null = null;
let campaignQueue: Queue<CampaignDispatchJobData> | null = null;
let automationQueue: Queue<AutomationRunJobData> | null = null;
let leadIngestQueue: Queue<MetaLeadGenJobData> | null = null;
let metaWebhookQueue: Queue<MetaWebhookEventJobData> | null = null;
let metaAdsSyncQueue: Queue<MetaAdsSyncJobData> | null = null;
let sheetsSyncQueue: Queue<Record<string, unknown>> | null = null;
let googleSearchQueue: Queue<GooglePlacesSearchJobData> | null = null;
const activeWorkers: Worker[] = [];
let registeredHandlers: QueueHandlers = {};
let queueLogger: Logger | null = null;
let configuredNodeEnv: AppEnv['NODE_ENV'] = 'development';

export function registerQueueHandlers(handlers: QueueHandlers): void {
  registeredHandlers = { ...registeredHandlers, ...handlers };
}

export function clearQueueHandlers(): void {
  registeredHandlers = {};
}

export function getQueueStatus() {
  return {
    bullMqActive: Boolean(messageQueue && campaignQueue && automationQueue),
    workerCount: activeWorkers.length,
    nodeEnv: configuredNodeEnv,
  };
}

function attachWorkerLifecycleLogging<T>(worker: Worker<T>, queueName: string, logger: Logger): void {
  worker.on('completed', (job) => {
    logger.debug({ queue: queueName, jobId: job.id }, 'BullMQ job completed');
  });

  worker.on('failed', (job, err) => {
    logger.error(
      {
        queue: queueName,
        jobId: job?.id,
        attemptsMade: job?.attemptsMade,
        maxAttempts: job?.opts?.attempts,
        err: err?.message || String(err),
      },
      'BullMQ job failed'
    );
  });

  worker.on('error', (err) => {
    logger.error({ queue: queueName, err: err?.message || String(err) }, 'BullMQ worker error');
  });
}

export async function initQueuesAndWorkers(env: AppEnv, logger: Logger): Promise<boolean> {
  queueLogger = logger;
  configuredNodeEnv = env.NODE_ENV;

  if (!env.REDIS_URL) {
    if (env.NODE_ENV === 'production') {
      throw new Error('REDIS_URL is required in production so background jobs are never lost.');
    }
    logger.warn('REDIS_URL not set; BullMQ queues disabled (dev/test in-process async runner only)');
    return false;
  }

  const readiness = await checkRedisReadiness(env);
  if (readiness.status !== 'connected') {
    const message = `Redis readiness check failed (${readiness.status}): ${readiness.detail}`;
    if (env.NODE_ENV === 'production') {
      throw new Error(message);
    }
    logger.warn(`${message}; falling back to dev/test in-process async runner`);
    return false;
  }

  const queueConn = createBullRedisConnection(env) as unknown as ConnectionOptions | null;
  const workerConn = createBullRedisConnection(env) as unknown as ConnectionOptions | null;
  if (!queueConn || !workerConn) return false;

  messageQueue = new Queue<OutboundMessageJobData>('message-outbound', {
    connection: queueConn,
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: 'exponential', delay: 2000 },
      removeOnComplete: { count: 100 },
      removeOnFail: { count: 500 },
    },
  });

  campaignQueue = new Queue<CampaignDispatchJobData>('campaign-dispatch', {
    connection: queueConn,
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: 'exponential', delay: 3000 },
      removeOnComplete: { count: 100 },
      removeOnFail: { count: 500 },
    },
  });

  automationQueue = new Queue<AutomationRunJobData>('automation-runner', {
    connection: queueConn,
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: 'exponential', delay: 2000 },
      removeOnComplete: { count: 100 },
      removeOnFail: { count: 500 },
    },
  });

  leadIngestQueue = new Queue<MetaLeadGenJobData>('lead-ingest', {
    connection: queueConn,
    defaultJobOptions: {
      attempts: 5,
      backoff: { type: 'exponential', delay: 2000 },
      removeOnComplete: { count: 200 },
      removeOnFail: { count: 500 },
    },
  });

  metaWebhookQueue = new Queue<MetaWebhookEventJobData>('meta-webhook-events', {
    connection: queueConn,
    defaultJobOptions: {
      attempts: 5,
      backoff: { type: 'exponential', delay: 2000 },
      removeOnComplete: { count: 500 },
      removeOnFail: { count: 1000 },
    },
  });

  sheetsSyncQueue = new Queue<Record<string, unknown>>('sheets-sync', {
    connection: queueConn,
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: 'exponential', delay: 5000 },
      removeOnComplete: { count: 50 },
      removeOnFail: { count: 200 },
    },
  });

  metaAdsSyncQueue = new Queue<MetaAdsSyncJobData>('meta-ads-sync', {
    connection: queueConn,
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: 'exponential', delay: 5000 },
      removeOnComplete: { count: 100 },
      removeOnFail: { count: 200 },
    },
  });

  googleSearchQueue = new Queue<GooglePlacesSearchJobData>('google-places-search', {
    connection: queueConn,
    defaultJobOptions: {
      attempts: 2,
      backoff: { type: 'exponential', delay: 3000 },
      removeOnComplete: { count: 100 },
      removeOnFail: { count: 200 },
    },
  });

  const msgWorker = new Worker<OutboundMessageJobData>(
    'message-outbound',
    async (job: Job<OutboundMessageJobData>) => {
      if (registeredHandlers.onMessageJob) {
        const maxAttempts = job.opts.attempts ?? 1;
        const attemptsMade = job.attemptsMade + 1;
        await registeredHandlers.onMessageJob(job.data, {
          attemptsMade,
          maxAttempts,
          isFinalAttempt: attemptsMade >= maxAttempts,
        });
      } else {
        logger.debug({ jobId: job.id, data: job.data }, 'Processed outbound message job (no handler registered)');
      }
    },
    { connection: workerConn }
  );

  const campWorker = new Worker<CampaignDispatchJobData>(
    'campaign-dispatch',
    async (job: Job<CampaignDispatchJobData>) => {
      if (registeredHandlers.onCampaignJob) {
        await registeredHandlers.onCampaignJob(job.data);
      } else {
        logger.debug({ jobId: job.id, data: job.data }, 'Processed campaign dispatch job (no handler registered)');
      }
    },
    { connection: workerConn }
  );

  const autoWorker = new Worker<AutomationRunJobData>(
    'automation-runner',
    async (job: Job<AutomationRunJobData>) => {
      if (registeredHandlers.onAutomationJob) {
        await registeredHandlers.onAutomationJob(job.data);
      } else {
        logger.debug({ jobId: job.id, data: job.data }, 'Processed automation runner job (no handler registered)');
      }
    },
    { connection: workerConn }
  );

  const leadIngestWorker = new Worker<MetaLeadGenJobData>(
    'lead-ingest',
    async (job: Job<MetaLeadGenJobData>) => {
      if (registeredHandlers.onMetaLeadGenJob) {
        await registeredHandlers.onMetaLeadGenJob(job.data);
      } else {
        logger.debug({ jobId: job.id, data: job.data }, 'Processed lead-ingest job (no handler registered)');
      }
    },
    { connection: workerConn }
  );

  const metaWebhookWorker = new Worker<MetaWebhookEventJobData>(
    'meta-webhook-events',
    async (job: Job<MetaWebhookEventJobData>) => {
      if (registeredHandlers.onMetaWebhookEventJob) {
        await registeredHandlers.onMetaWebhookEventJob(job.data);
      } else {
        logger.debug(
          { jobId: job.id, data: job.data },
          'Processed meta-webhook-events job (no handler registered)'
        );
      }
    },
    { connection: workerConn }
  );

  const sheetsSyncWorker = new Worker<Record<string, unknown>>(
    'sheets-sync',
    async (job: Job<Record<string, unknown>>) => {
      if (registeredHandlers.onSheetsSyncJob) {
        await registeredHandlers.onSheetsSyncJob();
      } else {
        logger.debug({ jobId: job.id }, 'Processed sheets-sync tick (no handler registered)');
      }
    },
    { connection: workerConn }
  );

  const metaAdsSyncWorker = new Worker<MetaAdsSyncJobData>(
    'meta-ads-sync',
    async (job: Job<MetaAdsSyncJobData>) => {
      if (registeredHandlers.onMetaAdsSyncJob) {
        await registeredHandlers.onMetaAdsSyncJob(job.data ?? {});
      } else {
        logger.debug({ jobId: job.id, data: job.data }, 'Processed meta-ads-sync job (no handler registered)');
      }
    },
    { connection: workerConn }
  );

  const googleSearchWorker = new Worker<GooglePlacesSearchJobData>(
    'google-places-search',
    async (job: Job<GooglePlacesSearchJobData>) => {
      if (registeredHandlers.onGoogleSearchJob) {
        await registeredHandlers.onGoogleSearchJob(job.data);
      } else {
        logger.debug({ jobId: job.id, data: job.data }, 'Processed google-places-search job (no handler registered)');
      }
    },
    { connection: workerConn }
  );

  attachWorkerLifecycleLogging(msgWorker, 'message-outbound', logger);
  attachWorkerLifecycleLogging(campWorker, 'campaign-dispatch', logger);
  attachWorkerLifecycleLogging(autoWorker, 'automation-runner', logger);
  attachWorkerLifecycleLogging(leadIngestWorker, 'lead-ingest', logger);
  attachWorkerLifecycleLogging(metaWebhookWorker, 'meta-webhook-events', logger);
  attachWorkerLifecycleLogging(sheetsSyncWorker, 'sheets-sync', logger);
  attachWorkerLifecycleLogging(metaAdsSyncWorker, 'meta-ads-sync', logger);
  attachWorkerLifecycleLogging(googleSearchWorker, 'google-places-search', logger);
  activeWorkers.push(
    msgWorker,
    campWorker,
    autoWorker,
    leadIngestWorker,
    metaWebhookWorker,
    sheetsSyncWorker,
    metaAdsSyncWorker,
    googleSearchWorker
  );

  await Promise.all([
    msgWorker.waitUntilReady(),
    campWorker.waitUntilReady(),
    autoWorker.waitUntilReady(),
    leadIngestWorker.waitUntilReady(),
    metaWebhookWorker.waitUntilReady(),
    sheetsSyncWorker.waitUntilReady(),
    metaAdsSyncWorker.waitUntilReady(),
    googleSearchWorker.waitUntilReady(),
  ]);

  await sheetsSyncQueue.upsertJobScheduler(
    'scheduled-sheets-sync',
    { every: 5 * 60 * 1000 },
    { name: 'scheduled-sheets-sync', data: {} }
  );

  await metaAdsSyncQueue.upsertJobScheduler(
    'scheduled-meta-ads-sync',
    { every: 15 * 60 * 1000 },
    { name: 'scheduled-meta-ads-sync', data: {} }
  );

  logger.info('Redis verified and BullMQ queues/workers ready');
  return true;
}

function assertQueueAvailableInProduction(queueName: string): void {
  if (configuredNodeEnv === 'production') {
    const err = new Error(`BullMQ queue "${queueName}" is unavailable because Redis is not initialized.`);
    queueLogger?.error({ queue: queueName, err: err.message }, 'Refusing silent job drop in production');
    throw err;
  }
}

export async function enqueueMessageJob(data: OutboundMessageJobData): Promise<{ queued: boolean }> {
  if (messageQueue) {
    await messageQueue.add('send-outbound', data);
    return { queued: true };
  }
  assertQueueAvailableInProduction('message-outbound');
  if (registeredHandlers.onMessageJob) {
    const handler = registeredHandlers.onMessageJob;
    setImmediate(() => {
      handler(data, { attemptsMade: 1, maxAttempts: 1, isFinalAttempt: true }).catch((err) => {
        queueLogger?.error({ err, data }, 'In-process message job failed');
      });
    });
  }
  return { queued: false };
}

export async function enqueueCampaignJob(
  data: CampaignDispatchJobData,
  options?: { delayMs?: number }
): Promise<{ queued: boolean; delayed?: boolean }> {
  const delayMs = options?.delayMs && options.delayMs > 0 ? Math.round(options.delayMs) : 0;
  if (campaignQueue) {
    await campaignQueue.add(
      'dispatch-campaign',
      data,
      delayMs > 0 ? { delay: delayMs } : undefined
    );
    return { queued: true, ...(delayMs > 0 ? { delayed: true } : {}) };
  }
  assertQueueAvailableInProduction('campaign-dispatch');
  if (registeredHandlers.onCampaignJob) {
    const handler = registeredHandlers.onCampaignJob;
    const run = () => {
      handler(data).catch((err) => {
        queueLogger?.error({ err, data }, 'In-process campaign job failed');
      });
    };
    if (delayMs > 0 && configuredNodeEnv !== 'test') {
      setTimeout(run, Math.min(delayMs, 2_147_483_647));
    } else {
      setImmediate(run);
    }
    return { queued: false, ...(delayMs > 0 ? { delayed: true } : {}) };
  }
  return { queued: false };
}

export async function enqueueAutomationJob(
  data: AutomationRunJobData,
  options?: { delayMs?: number }
): Promise<{ queued: boolean; delayed?: boolean }> {
  const delayMs = options?.delayMs && options.delayMs > 0 ? Math.round(options.delayMs) : 0;
  if (automationQueue) {
    await automationQueue.add(
      'run-automation',
      data,
      delayMs > 0 ? { delay: delayMs } : undefined
    );
    return { queued: true, ...(delayMs > 0 ? { delayed: true } : {}) };
  }
  assertQueueAvailableInProduction('automation-runner');
  if (registeredHandlers.onAutomationJob) {
    const handler = registeredHandlers.onAutomationJob;
    const run = () => {
      handler(data).catch((err) => {
        queueLogger?.error({ err, data }, 'In-process automation job failed');
      });
    };
    if (delayMs > 0 && configuredNodeEnv !== 'test') {
      setTimeout(run, Math.min(delayMs, 2_147_483_647));
    } else {
      setImmediate(run);
    }
    return { queued: false, ...(delayMs > 0 ? { delayed: true } : {}) };
  }
  return { queued: false };
}

export async function enqueueMetaLeadGenJob(data: MetaLeadGenJobData): Promise<{ queued: boolean }> {
  if (leadIngestQueue) {
    await leadIngestQueue.add('meta-leadgen', data, {
      jobId: `meta_leadgen_${data.leadgenId}`,
    });
    return { queued: true };
  }
  assertQueueAvailableInProduction('lead-ingest');
  if (registeredHandlers.onMetaLeadGenJob) {
    const handler = registeredHandlers.onMetaLeadGenJob;
    setImmediate(() => {
      handler(data).catch((err) => {
        queueLogger?.error({ err, data }, 'In-process Meta leadgen job failed');
      });
    });
  }
  return { queued: false };
}

export async function enqueueGoogleSearchJob(data: GooglePlacesSearchJobData): Promise<{ queued: boolean }> {
  if (googleSearchQueue) {
    await googleSearchQueue.add('poll-google-search', data, {
      jobId: `google_search_${data.searchId}`,
    });
    return { queued: true };
  }
  assertQueueAvailableInProduction('google-places-search');
  if (registeredHandlers.onGoogleSearchJob) {
    const handler = registeredHandlers.onGoogleSearchJob;
    setImmediate(() => {
      handler(data).catch((err) => {
        queueLogger?.error({ err, data }, 'In-process Google search job failed');
      });
    });
  }
  return { queued: false };
}

export async function enqueueMetaWebhookEventJob(
  data: MetaWebhookEventJobData
): Promise<{ queued: boolean; inlineFallback: boolean }> {
  if (metaWebhookQueue) {
    await metaWebhookQueue.add('process-meta-webhook', data, {
      jobId: `meta_webhook_${data.eventId}`,
    });
    return { queued: true, inlineFallback: false };
  }
  assertQueueAvailableInProduction('meta-webhook-events');
  if (registeredHandlers.onMetaWebhookEventJob) {
    const handler = registeredHandlers.onMetaWebhookEventJob;
    setImmediate(() => {
      handler(data).catch((err) => {
        queueLogger?.error({ err, data }, 'In-process Meta webhook event job failed');
      });
    });
    return { queued: false, inlineFallback: false };
  }
  return { queued: false, inlineFallback: true };
}

export async function enqueueMetaAdsSyncJob(
  data: MetaAdsSyncJobData
): Promise<{ queued: boolean }> {
  if (metaAdsSyncQueue) {
    const suffix = data.customerId ? `_${data.customerId}` : '';
    await metaAdsSyncQueue.add('sync-meta-ads', data, {
      jobId: `meta_ads_sync${suffix}_${Date.now()}`,
    });
    return { queued: true };
  }
  assertQueueAvailableInProduction('meta-ads-sync');
  if (registeredHandlers.onMetaAdsSyncJob) {
    const handler = registeredHandlers.onMetaAdsSyncJob;
    setImmediate(() => {
      handler(data).catch((err) => {
        queueLogger?.error({ err, data }, 'In-process Meta Ads sync job failed');
      });
    });
  }
  return { queued: false };
}

export async function shutdownQueues(): Promise<void> {
  await Promise.allSettled(activeWorkers.map((w) => w.close()));
  await Promise.allSettled([
    messageQueue?.close(),
    campaignQueue?.close(),
    automationQueue?.close(),
    leadIngestQueue?.close(),
    metaWebhookQueue?.close(),
    metaAdsSyncQueue?.close(),
    sheetsSyncQueue?.close(),
    googleSearchQueue?.close(),
  ]);
  activeWorkers.length = 0;
  messageQueue = null;
  campaignQueue = null;
  automationQueue = null;
  leadIngestQueue = null;
  metaWebhookQueue = null;
  metaAdsSyncQueue = null;
  sheetsSyncQueue = null;
  googleSearchQueue = null;
  queueLogger = null;
}
