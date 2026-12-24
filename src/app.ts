import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';
import swaggerUi from 'swagger-ui-express';
import { getEnv, type AppEnv } from './config/env';
import { createHttpLogger, createLogger } from './config/logger';
import { buildOpenApiSpec } from './config/swagger';
import { createErrorHandler, notFoundHandler } from './middleware/errorHandler';
import type { AiAgentService } from './modules/ai-agent/aiAgent.service';
import type { AppointmentsService } from './modules/appointments/appointments.service';
import type { AuthService } from './modules/auth/auth.service';
import type { AutomationsService } from './modules/automations/automations.service';
import type { BillingService } from './modules/billing/billing.service';
import type { CampaignsService } from './modules/campaigns/campaigns.service';
import type { ChannelsService } from './modules/channels/channels.service';
import type { ContactsService } from './modules/contacts/contacts.service';
import type { ConversationsService } from './modules/conversations/conversations.service';
import type { CustomersService } from './modules/customers/customers.service';
import type { GoogleService } from './modules/google/google.service';
import type { IngestService } from './modules/ingest/ingest.service';
import type { ExternalContactsService } from './modules/external-contacts/externalContacts.service';
import type { IntegrationsService } from './modules/integrations/integrations.service';
import type { LeadsService } from './modules/leads/leads.service';
import type { NotificationsService } from './modules/notifications/notifications.service';
import type { PaymentsService } from './modules/payments/payments.service';
import type { ReportsService } from './modules/reports/reports.service';
import type { SettingsService } from './modules/settings/settings.service';
import type { TemplatesService } from './modules/templates/templates.service';
import type { UsersService } from './modules/users/users.service';
import type { WalletService } from './modules/wallet/wallet.service';
import type { WebhooksService } from './modules/webhooks/webhooks.service';
import { createHealthRouter, type ReadinessChecker } from './routes/health.routes';
import { createApiV1Router } from './routes/index';

export interface CreateAppOptions {
  subscriptionService?: import('./modules/subscriptions/subscription.service').SubscriptionService;
  env?: AppEnv;
  checkReadiness?: ReadinessChecker;
  authService?: AuthService;
  customersService?: CustomersService;
  usersService?: UsersService;
  leadsService?: LeadsService;
  contactsService?: ContactsService;
  walletService?: WalletService;
  quotaService?: import('./modules/quota/quota.service').QuotaService;
  billingService?: BillingService;
  channelsService?: ChannelsService;
  webhooksService?: WebhooksService;
  notificationsService?: NotificationsService;
  settingsService?: SettingsService;
  conversationsService?: ConversationsService;
  handoverService?: import('./modules/handover/handover.service').HandoverService;
  templatesService?: TemplatesService;
  campaignsService?: CampaignsService;
  automationsService?: AutomationsService;
  appointmentsService?: AppointmentsService;
  paymentsService?: PaymentsService;
  reportsService?: ReportsService;
  aiAgentService?: AiAgentService;
  integrationsService?: IntegrationsService;
  googleService?: GoogleService;
  ingestService?: IngestService;
  externalContactsService?: ExternalContactsService;
  registerTestRoutes?: (app: Express) => void;
}

export function createApp(options: CreateAppOptions = {}): Express {
  const env = options.env ?? getEnv();
  const logger = createLogger(env);
  const app = express();

  const allowedOrigins = env.CORS_ORIGINS.map((o) => o.replace(/\/+$/, ''));
  const allowsWhatcrmmNetlify = allowedOrigins.includes('https://whatcrmm.netlify.app');
  const isOriginAllowed = (origin: string): boolean => {
    const normalized = origin.replace(/\/+$/, '');
    if (allowedOrigins.includes(normalized)) return true;
    if (allowsWhatcrmmNetlify && /^https:\/\/[a-z0-9-]+--whatcrmm\.netlify\.app$/i.test(normalized)) {
      return true;
    }
    return false;
  };

  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(helmet());
  app.use(
    cors({
      origin(origin, callback) {
        if (!origin || isOriginAllowed(origin)) {
          callback(null, true);
          return;
        }
        callback(new Error('CORS origin not allowed'));
      },
      credentials: true,
    })
  );
  app.use(cookieParser());
  app.use(
    express.json({
      limit: '2mb',
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
      },
    })
  );
  app.use(express.urlencoded({ extended: true, limit: '2mb' }));
  app.use(createHttpLogger(logger));

  const openApiSpec = buildOpenApiSpec(env);
  app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

  app.use(createHealthRouter(env, options.checkReadiness));
  app.use(
    env.API_PREFIX,
    createApiV1Router({
      env,
      subscriptionService: options.subscriptionService,
      authService: options.authService,
      customersService: options.customersService,
      usersService: options.usersService,
      leadsService: options.leadsService,
      contactsService: options.contactsService,
      walletService: options.walletService,
      quotaService: options.quotaService,
      billingService: options.billingService,
      channelsService: options.channelsService,
      webhooksService: options.webhooksService,
      notificationsService: options.notificationsService,
      settingsService: options.settingsService,
      conversationsService: options.conversationsService,
      handoverService: options.handoverService,
      templatesService: options.templatesService,
      campaignsService: options.campaignsService,
      automationsService: options.automationsService,
      appointmentsService: options.appointmentsService,
      paymentsService: options.paymentsService,
      reportsService: options.reportsService,
      aiAgentService: options.aiAgentService,
      integrationsService: options.integrationsService,
      googleService: options.googleService,
      ingestService: options.ingestService,
      externalContactsService: options.externalContactsService,
    })
  );

  if (options.registerTestRoutes) {
    options.registerTestRoutes(app);
  }

  app.use(notFoundHandler);
  app.use(createErrorHandler(logger, env.NODE_ENV));

  return app;
}
