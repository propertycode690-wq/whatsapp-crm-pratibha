import { Router } from 'express';
import { sendSuccess } from '../common/responses/apiResponse';
import type { AppEnv } from '../config/env';
import { createAuthRouter } from '../modules/auth/auth.routes';
import type { AuthService } from '../modules/auth/auth.service';
import { createCustomersRouter } from '../modules/customers/customers.routes';
import type { CustomersService } from '../modules/customers/customers.service';
import { createLeadsRouter } from '../modules/leads/leads.routes';
import type { LeadsService } from '../modules/leads/leads.service';
import { createContactsRouter } from '../modules/contacts/contacts.routes';
import type { ContactsService } from '../modules/contacts/contacts.service';
import { createUsersRouter } from '../modules/users/users.routes';
import type { UsersService } from '../modules/users/users.service';
import { createQuotaRouter } from '../modules/quota/quota.routes';
import type { QuotaService } from '../modules/quota/quota.service';
import { createWalletRouter } from '../modules/wallet/wallet.routes';
import type { WalletService } from '../modules/wallet/wallet.service';
import { createBillingRouter } from '../modules/billing/billing.routes';
import type { BillingService } from '../modules/billing/billing.service';
import { createChannelsRouter } from '../modules/channels/channels.routes';
import type { ChannelsService } from '../modules/channels/channels.service';
import { createWebhooksRouter } from '../modules/webhooks/webhooks.routes';
import type { WebhooksService } from '../modules/webhooks/webhooks.service';
import { createNotificationsRouter } from '../modules/notifications/notifications.routes';
import type { NotificationsService } from '../modules/notifications/notifications.service';
import { createSettingsRouter } from '../modules/settings/settings.routes';
import type { SettingsService } from '../modules/settings/settings.service';
import {
  createConversationsRouter,
  createMessagesRouter,
} from '../modules/conversations/conversations.routes';
import type { ConversationsService } from '../modules/conversations/conversations.service';
import { createTemplatesRouter } from '../modules/templates/templates.routes';
import type { TemplatesService } from '../modules/templates/templates.service';
import {
  createAudiencesRouter,
  createCampaignsRouter,
} from '../modules/campaigns/campaigns.routes';
import type { CampaignsService } from '../modules/campaigns/campaigns.service';
import { createAutomationsRouter } from '../modules/automations/automations.routes';
import type { AutomationsService } from '../modules/automations/automations.service';
import { createAppointmentsRouter } from '../modules/appointments/appointments.routes';
import type { AppointmentsService } from '../modules/appointments/appointments.service';
import { createPaymentsRouter } from '../modules/payments/payments.routes';
import type { PaymentsService } from '../modules/payments/payments.service';
import { createReportsRouter } from '../modules/reports/reports.routes';
import type { ReportsService } from '../modules/reports/reports.service';
import { createAiAgentRouter } from '../modules/ai-agent/aiAgent.routes';
import type { AiAgentService } from '../modules/ai-agent/aiAgent.service';
import {
  createExternalIntegrationsRouter,
  createInstagramRouter,
  createLeadSourcesRouter,
  createMetaAdsRouter,
} from '../modules/integrations/integrations.routes';
import type { IntegrationsService } from '../modules/integrations/integrations.service';
import {
  createGoogleBusinessRouter,
  createGooglePlacesRouter,
} from '../modules/google/google.routes';
import type { GoogleService } from '../modules/google/google.service';
import { createIngestRouter } from '../modules/ingest/ingest.routes';
import type { IngestService } from '../modules/ingest/ingest.service';
import { createExternalContactsRouter } from '../modules/external-contacts/externalContacts.routes';
import type { ExternalContactsService } from '../modules/external-contacts/externalContacts.service';

import { SubscriptionService } from "../modules/subscriptions/subscription.service";
import { createEnforceSubscription } from "../middleware/enforceSubscription";
import { getPrismaClient } from "../config/database";
import { getEnv } from "../config/env";

export interface CreateApiV1RouterOptions {
  subscriptionService?: SubscriptionService;
  env?: AppEnv;
  authService?: AuthService;
  customersService?: CustomersService;
  usersService?: UsersService;
  leadsService?: LeadsService;
  contactsService?: ContactsService;
  walletService?: WalletService;
  quotaService?: QuotaService;
  billingService?: BillingService;
  channelsService?: ChannelsService;
  webhooksService?: WebhooksService;
  notificationsService?: NotificationsService;
  settingsService?: SettingsService;
  conversationsService?: ConversationsService;
  handoverService?: import('../modules/handover/handover.service').HandoverService;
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
}

export function createApiV1Router(options: CreateApiV1RouterOptions = {}): Router {
  const router = Router();

  // Subscription expiry guard (DB-backed, applies to every tenant-user JWT request).
  // Test apps with fully mocked services opt in by passing subscriptionService.
  const resolvedEnv = options.env ?? getEnv();
  if (options.subscriptionService || resolvedEnv.NODE_ENV !== 'test') {
    router.use(
      createEnforceSubscription(
        options.subscriptionService ?? new SubscriptionService(getPrismaClient),
        resolvedEnv
      )
    );
  }

  router.get('/', (_req, res) => {
    sendSuccess(res, {
      service: 'whatsappcrm-backend',
      version: 'v1',
      status: 'active',
      docs: '/api/docs',
    });
  });

  router.use('/auth', createAuthRouter({ env: options.env, authService: options.authService }));
  router.use(
    '/customers',
    createCustomersRouter({ env: options.env, customersService: options.customersService })
  );
  router.use('/users', createUsersRouter({ env: options.env, usersService: options.usersService }));
  router.use('/leads', createLeadsRouter({ env: options.env, leadsService: options.leadsService }));
  router.use(
    '/contacts',
    createContactsRouter({ env: options.env, contactsService: options.contactsService })
  );
  router.use('/quota', createQuotaRouter({ env: options.env, quotaService: options.quotaService }));
  router.use(
    '/wallet',
    createWalletRouter({ env: options.env, walletService: options.walletService })
  );
  router.use(
    '/billing',
    createBillingRouter({ env: options.env, billingService: options.billingService })
  );
  router.use(
    '/channels',
    createChannelsRouter({ env: options.env, channelsService: options.channelsService })
  );
  router.use(
    '/webhooks',
    createWebhooksRouter({ env: options.env, webhooksService: options.webhooksService })
  );
  router.use(
    '/notifications',
    createNotificationsRouter({
      env: options.env,
      notificationsService: options.notificationsService,
    })
  );
  router.use(
    '/settings',
    createSettingsRouter({ env: options.env, settingsService: options.settingsService })
  );
  router.use(
    '/conversations',
    createConversationsRouter({
      handoverService: options.handoverService,
      env: options.env,
      conversationsService: options.conversationsService,
    })
  );
  router.use(
    '/messages',
    createMessagesRouter({
      env: options.env,
      conversationsService: options.conversationsService,
    })
  );
  router.use(
    '/templates',
    createTemplatesRouter({ env: options.env, templatesService: options.templatesService })
  );
  router.use(
    '/campaigns',
    createCampaignsRouter({ env: options.env, campaignsService: options.campaignsService })
  );
  router.use(
    '/audiences',
    createAudiencesRouter({ env: options.env, campaignsService: options.campaignsService })
  );
  router.use(
    '/automations',
    createAutomationsRouter({ env: options.env, automationsService: options.automationsService })
  );
  router.use(
    '/appointments',
    createAppointmentsRouter({
      env: options.env,
      appointmentsService: options.appointmentsService,
    })
  );
  router.use(
    '/payments',
    createPaymentsRouter({ env: options.env, paymentsService: options.paymentsService })
  );
  router.use(
    '/reports',
    createReportsRouter({ env: options.env, reportsService: options.reportsService })
  );
  router.use(
    '/ai-agent',
    createAiAgentRouter({ env: options.env, aiAgentService: options.aiAgentService })
  );
  router.use(
    '/lead-sources',
    createLeadSourcesRouter({
      env: options.env,
      integrationsService: options.integrationsService,
    })
  );
  router.use(
    '/meta-ads',
    createMetaAdsRouter({ env: options.env, integrationsService: options.integrationsService })
  );
  router.use(
    '/external-integrations',
    createExternalIntegrationsRouter({
      env: options.env,
      integrationsService: options.integrationsService,
      ingestService: options.ingestService,
    })
  );
  router.use(
    '/instagram',
    createInstagramRouter({ env: options.env, integrationsService: options.integrationsService })
  );
  router.use(
    '/google-business',
    createGoogleBusinessRouter({ env: options.env, googleService: options.googleService })
  );
  router.use(
    '/google-places',
    createGooglePlacesRouter({ env: options.env, googleService: options.googleService })
  );
  router.use(
    '/ingest',
    createIngestRouter({ env: options.env, ingestService: options.ingestService })
  );
  router.use(
    '/external/contacts',
    createExternalContactsRouter({
      env: options.env,
      externalContactsService: options.externalContactsService,
    })
  );

  return router;
}
