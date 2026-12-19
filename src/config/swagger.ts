import type { AppEnv } from './env';

export function buildOpenApiSpec(env: Pick<AppEnv, 'PORT' | 'API_PREFIX'>) {
  return {
    openapi: '3.0.3',
    info: {
      title: 'WhatsApp CRM Backend API',
      version: '0.1.0',
      description:
        'Phase 1 Express + TypeScript modular monolith foundation. Health and readiness endpoints are active; database, authentication, and CRM modules are scheduled for later phases.',
    },
    servers: [
      {
        url: `http://localhost:${env.PORT}`,
        description: 'Local development server',
      },
    ],
    tags: [
      { name: 'System', description: 'Liveness, readiness, and API metadata endpoints' },
      { name: 'Auth', description: 'JWT login, HttpOnly refresh token rotation, and profile management' },
      { name: 'Customers', description: 'Tenant workspace management (Super Admin & Customer Admin)' },
      { name: 'Users', description: 'Tenant-scoped user and agent management' },
      { name: 'Leads', description: 'Tenant-scoped lead management, assignment, merge, and CSV export' },
      { name: 'Contacts', description: 'Tenant-scoped contact directory and CSV export' },
      { name: 'Wallet', description: 'Tenant wallet balance, transactions, recharge intent, and gateway webhook' },
      { name: 'Billing', description: 'Platform billing overview, manual adjustments, and message pricing (Super Admin)' },
      { name: 'Channels', description: 'WhatsApp Business Cloud API channel connections' },
      { name: 'Webhooks', description: 'Meta WhatsApp webhook challenge and signed inbound events' },
      { name: 'Notifications', description: 'Role and tenant-scoped notification inbox' },
      { name: 'Settings', description: 'Platform branding and configuration' },
      { name: 'Inbox', description: 'Tenant-scoped conversations and messages' },
      { name: 'Templates', description: 'WhatsApp message templates management' },
      { name: 'Campaigns', description: 'Audiences and WhatsApp broadcast campaigns' },
      { name: 'Operations', description: 'Automations, appointments, payment invoices, and reports' },
      { name: 'Integrations', description: 'AI Agent, Lead Sources, Meta Ads, External CRMs, Google, and Instagram' },
    ],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
        },
        apiKeyAuth: {
          type: 'apiKey',
          in: 'header',
          name: 'X-API-Key',
          description: 'Workspace API key generated from External Software Integrations (wcrm_live_...)',
        },
      },
    },
    paths: {
      '/health': {
        get: {
          tags: ['System'],
          summary: 'Application liveness check',
          description: 'Confirms Express server is running without requiring MySQL or Redis.',
          responses: {
            '200': {
              description: 'Server is alive',
              content: {
                'application/json': {
                  example: {
                    success: true,
                    data: {
                      status: 'ok',
                      service: 'whatsappcrm-backend',
                      environment: 'development',
                      uptimeSeconds: 12.34,
                      timestamp: '2026-12-04T11:15:00.000Z',
                    },
                  },
                },
              },
            },
          },
        },
      },
      '/ready': {
        get: {
          tags: ['System'],
          summary: 'Dependency readiness check',
          description:
            'Truthfully reports readiness of configured dependencies (PostgreSQL and Redis). Returns 200 when PostgreSQL is connected, or 503 if unavailable.',
          responses: {
            '200': {
              description: 'PostgreSQL is connected and ready',
              content: {
                'application/json': {
                  example: {
                    success: true,
                    data: {
                      ready: true,
                      dependencies: {
                        postgres: { status: 'connected', detail: 'PostgreSQL connection verified.' },
                        redis: {
                          status: 'not_configured',
                          detail: 'Redis/BullMQ is scheduled for a later phase and not required yet.',
                        },
                      },
                      timestamp: '2026-12-04T11:15:00.000Z',
                    },
                  },
                },
              },
            },
            '503': {
              description: 'PostgreSQL is unavailable or not configured',
              content: {
                'application/json': {
                  example: {
                    success: true,
                    data: {
                      ready: false,
                      dependencies: {
                        postgres: {
                          status: 'not_configured',
                          detail: 'DATABASE_URL is not configured.',
                        },
                        redis: {
                          status: 'not_configured',
                          detail: 'Redis/BullMQ is scheduled for a later phase and not required yet.',
                        },
                      },
                      timestamp: '2026-12-04T11:15:00.000Z',
                    },
                  },
                },
              },
            },
          },
        },
      },
      [env.API_PREFIX]: {
        get: {
          tags: ['System'],
          summary: 'Versioned API metadata',
          responses: {
            '200': {
              description: 'API version metadata',
            },
          },
        },
      },
      [`${env.API_PREFIX}/auth/login`]: {
        post: {
          tags: ['Auth'],
          summary: 'Authenticate user and issue JWT + HttpOnly refresh cookie',
          responses: { '200': { description: 'Authenticated' }, '401': { description: 'Invalid credentials' } },
        },
      },
      [`${env.API_PREFIX}/auth/refresh`]: {
        post: {
          tags: ['Auth'],
          summary: 'Rotate HttpOnly refresh token and issue new access token',
          responses: { '200': { description: 'Token rotated' }, '401': { description: 'Invalid or reused token' } },
        },
      },
      [`${env.API_PREFIX}/auth/logout`]: {
        post: {
          tags: ['Auth'],
          summary: 'Revoke refresh token and clear cookie',
          responses: { '200': { description: 'Logged out' } },
        },
      },
      [`${env.API_PREFIX}/auth/me`]: {
        get: {
          tags: ['Auth'],
          security: [{ bearerAuth: [] }],
          summary: 'Get authenticated user profile',
          responses: { '200': { description: 'Authenticated user profile' }, '401': { description: 'Unauthorized' } },
        },
      },
      [`${env.API_PREFIX}/auth/profile`]: {
        patch: {
          tags: ['Auth'],
          security: [{ bearerAuth: [] }],
          summary: 'Update own profile fields',
          responses: { '200': { description: 'Profile updated' }, '400': { description: 'Validation error' } },
        },
      },
      [`${env.API_PREFIX}/auth/change-password`]: {
        post: {
          tags: ['Auth'],
          security: [{ bearerAuth: [] }],
          summary: 'Change own password and revoke active refresh sessions',
          responses: { '200': { description: 'Password changed' }, '401': { description: 'Incorrect current password' } },
        },
      },
      [`${env.API_PREFIX}/customers`]: {
        get: {
          tags: ['Customers'],
          security: [{ bearerAuth: [] }],
          summary: 'List customer workspaces (SUPER_ADMIN)',
          responses: { '200': { description: 'Paginated customers' }, '403': { description: 'Forbidden' } },
        },
        post: {
          tags: ['Customers'],
          security: [{ bearerAuth: [] }],
          summary: 'Create customer workspace (SUPER_ADMIN)',
          responses: { '201': { description: 'Customer created' } },
        },
      },
      [`${env.API_PREFIX}/customers/current`]: {
        get: {
          tags: ['Customers'],
          security: [{ bearerAuth: [] }],
          summary: 'Get current tenant workspace (CUSTOMER_ADMIN/ADMIN)',
          responses: { '200': { description: 'Current workspace' } },
        },
      },
      [`${env.API_PREFIX}/users`]: {
        get: {
          tags: ['Users'],
          security: [{ bearerAuth: [] }],
          summary: 'List tenant-scoped users',
          responses: { '200': { description: 'Paginated users' } },
        },
        post: {
          tags: ['Users'],
          security: [{ bearerAuth: [] }],
          summary: 'Create tenant user or agent',
          responses: { '201': { description: 'User created' } },
        },
      },
      [`${env.API_PREFIX}/leads`]: {
        get: {
          tags: ['Leads'],
          security: [{ bearerAuth: [] }],
          summary: 'List tenant-scoped leads',
          responses: { '200': { description: 'Paginated leads' } },
        },
        post: {
          tags: ['Leads'],
          security: [{ bearerAuth: [] }],
          summary: 'Create lead',
          responses: { '201': { description: 'Lead created' } },
        },
      },
      [`${env.API_PREFIX}/leads/export`]: {
        get: {
          tags: ['Leads'],
          security: [{ bearerAuth: [] }],
          summary: 'Export leads CSV (Admin/Super Admin only)',
          responses: { '200': { description: 'CSV export' }, '403': { description: 'Forbidden' } },
        },
      },
      [`${env.API_PREFIX}/contacts`]: {
        get: {
          tags: ['Contacts'],
          security: [{ bearerAuth: [] }],
          summary: 'List tenant-scoped contacts',
          responses: { '200': { description: 'Paginated contacts' } },
        },
        post: {
          tags: ['Contacts'],
          security: [{ bearerAuth: [] }],
          summary: 'Create contact',
          responses: { '201': { description: 'Contact created' } },
        },
      },
      [`${env.API_PREFIX}/wallet`]: {
        get: {
          tags: ['Wallet'],
          security: [{ bearerAuth: [] }],
          summary: 'Get tenant wallet summary and message pricing',
          responses: { '200': { description: 'Wallet summary' } },
        },
      },
      [`${env.API_PREFIX}/wallet/transactions`]: {
        get: {
          tags: ['Wallet'],
          security: [{ bearerAuth: [] }],
          summary: 'List immutable wallet transactions',
          responses: { '200': { description: 'Paginated transactions' } },
        },
      },
      [`${env.API_PREFIX}/wallet/webhook`]: {
        post: {
          tags: ['Wallet'],
          summary: 'Verified payment gateway webhook',
          responses: { '200': { description: 'Webhook processed idempotently' }, '401': { description: 'Invalid signature' } },
        },
      },
      [`${env.API_PREFIX}/billing/overview`]: {
        get: {
          tags: ['Billing'],
          security: [{ bearerAuth: [] }],
          summary: 'Platform billing overview (SUPER_ADMIN)',
          responses: { '200': { description: 'Billing overview' }, '403': { description: 'Forbidden' } },
        },
      },
      [`${env.API_PREFIX}/billing/adjust`]: {
        post: {
          tags: ['Billing'],
          security: [{ bearerAuth: [] }],
          summary: 'Atomic Credit/Debit wallet adjustment (SUPER_ADMIN)',
          responses: { '201': { description: 'Adjustment recorded' }, '400': { description: 'Insufficient balance' } },
        },
      },
      [`${env.API_PREFIX}/billing/pricing`]: {
        put: {
          tags: ['Billing'],
          security: [{ bearerAuth: [] }],
          summary: 'Update category unit price (SUPER_ADMIN)',
          responses: { '200': { description: 'Pricing updated' } },
        },
      },
      [`${env.API_PREFIX}/channels`]: {
        get: {
          tags: ['Channels'],
          security: [{ bearerAuth: [] }],
          summary: 'List connected channels for tenant',
          responses: { '200': { description: 'Channel list' } },
        },
      },
      [`${env.API_PREFIX}/channels/whatsapp/connect`]: {
        post: {
          tags: ['Channels'],
          security: [{ bearerAuth: [] }],
          summary: 'Connect WhatsApp Business Cloud API channel (AES-256-GCM encrypted)',
          responses: { '200': { description: 'Channel connected' } },
        },
      },
      [`${env.API_PREFIX}/channels/whatsapp/disconnect`]: {
        post: {
          tags: ['Channels'],
          security: [{ bearerAuth: [] }],
          summary: 'Disconnect WhatsApp channel',
          responses: { '200': { description: 'Channel disconnected' } },
        },
      },
      [`${env.API_PREFIX}/webhooks/meta`]: {
        get: {
          tags: ['Webhooks'],
          summary: 'Meta webhook verification challenge',
          responses: { '200': { description: 'Challenge echoed' }, '403': { description: 'Invalid token' } },
        },
        post: {
          tags: ['Webhooks'],
          summary: 'Receive signed Meta WhatsApp webhook events',
          responses: { '200': { description: 'Events processed' }, '401': { description: 'Invalid signature' } },
        },
      },
      [`${env.API_PREFIX}/notifications`]: {
        get: {
          tags: ['Notifications'],
          security: [{ bearerAuth: [] }],
          summary: 'List role and tenant-scoped notifications',
          responses: { '200': { description: 'Notifications list + unreadCount' } },
        },
      },
      [`${env.API_PREFIX}/settings/branding`]: {
        get: {
          tags: ['Settings'],
          security: [{ bearerAuth: [] }],
          summary: 'Get platform branding configuration',
          responses: { '200': { description: 'Branding settings' } },
        },
        put: {
          tags: ['Settings'],
          security: [{ bearerAuth: [] }],
          summary: 'Update platform branding (SUPER_ADMIN only)',
          responses: { '200': { description: 'Branding updated' }, '403': { description: 'Forbidden' } },
        },
      },
      [`${env.API_PREFIX}/conversations`]: {
        get: {
          tags: ['Inbox'],
          security: [{ bearerAuth: [] }],
          summary: 'List tenant-scoped conversations',
          responses: { '200': { description: 'Paginated conversations' } },
        },
      },
      [`${env.API_PREFIX}/conversations/{id}/messages`]: {
        get: {
          tags: ['Inbox'],
          security: [{ bearerAuth: [] }],
          summary: 'List messages in conversation',
          responses: { '200': { description: 'Paginated messages' } },
        },
        post: {
          tags: ['Inbox'],
          security: [{ bearerAuth: [] }],
          summary: 'Send message or internal note',
          responses: { '201': { description: 'Message queued/created' } },
        },
      },
      [`${env.API_PREFIX}/templates`]: {
        get: {
          tags: ['Templates'],
          security: [{ bearerAuth: [] }],
          summary: 'List WhatsApp templates',
          responses: { '200': { description: 'Paginated templates' } },
        },
        post: {
          tags: ['Templates'],
          security: [{ bearerAuth: [] }],
          summary: 'Create WhatsApp template',
          responses: { '201': { description: 'Template created' } },
        },
      },
      [`${env.API_PREFIX}/campaigns`]: {
        get: {
          tags: ['Campaigns'],
          security: [{ bearerAuth: [] }],
          summary: 'List campaigns',
          responses: { '200': { description: 'Paginated campaigns' } },
        },
        post: {
          tags: ['Campaigns'],
          security: [{ bearerAuth: [] }],
          summary: 'Create campaign',
          responses: { '201': { description: 'Campaign created' } },
        },
      },
      [`${env.API_PREFIX}/audiences/import-csv`]: {
        post: {
          tags: ['Campaigns'],
          security: [{ bearerAuth: [] }],
          summary: 'Import audience contacts into group',
          responses: { '201': { description: 'Contacts imported' } },
        },
      },
      [`${env.API_PREFIX}/automations`]: {
        get: { tags: ['Operations'], security: [{ bearerAuth: [] }], summary: 'List automations', responses: { '200': { description: 'OK' } } },
        post: { tags: ['Operations'], security: [{ bearerAuth: [] }], summary: 'Create automation', responses: { '201': { description: 'Created' } } },
      },
      [`${env.API_PREFIX}/appointments`]: {
        get: { tags: ['Operations'], security: [{ bearerAuth: [] }], summary: 'List appointments', responses: { '200': { description: 'OK' } } },
        post: { tags: ['Operations'], security: [{ bearerAuth: [] }], summary: 'Create appointment', responses: { '201': { description: 'Created' } } },
      },
      [`${env.API_PREFIX}/payments`]: {
        get: { tags: ['Operations'], security: [{ bearerAuth: [] }], summary: 'List payment invoices', responses: { '200': { description: 'OK' } } },
        post: { tags: ['Operations'], security: [{ bearerAuth: [] }], summary: 'Create payment invoice', responses: { '201': { description: 'Created' } } },
      },
      [`${env.API_PREFIX}/reports/agents`]: {
        get: { tags: ['Operations'], security: [{ bearerAuth: [] }], summary: 'Agent performance report', responses: { '200': { description: 'OK' } } },
      },
      [`${env.API_PREFIX}/ai-agent`]: {
        get: { tags: ['Integrations'], security: [{ bearerAuth: [] }], summary: 'Get AI Sales Agent config and knowledge', responses: { '200': { description: 'OK' } } },
        put: { tags: ['Integrations'], security: [{ bearerAuth: [] }], summary: 'Update AI Sales Agent config', responses: { '200': { description: 'OK' } } },
      },
      [`${env.API_PREFIX}/lead-sources`]: {
        get: { tags: ['Integrations'], security: [{ bearerAuth: [] }], summary: 'List tenant lead sources', responses: { '200': { description: 'OK' } } },
      },
      [`${env.API_PREFIX}/meta-ads`]: {
        get: { tags: ['Integrations'], security: [{ bearerAuth: [] }], summary: 'Get Meta Ads workspace', responses: { '200': { description: 'OK' } } },
        put: { tags: ['Integrations'], security: [{ bearerAuth: [] }], summary: 'Update Meta Ads workspace', responses: { '200': { description: 'OK' } } },
      },
      [`${env.API_PREFIX}/external-integrations`]: {
        get: { tags: ['Integrations'], security: [{ bearerAuth: [] }], summary: 'List external integrations', responses: { '200': { description: 'OK' } } },
        post: { tags: ['Integrations'], security: [{ bearerAuth: [] }], summary: 'Create external integration', responses: { '201': { description: 'Created' } } },
      },
      [`${env.API_PREFIX}/instagram/comment-rules`]: {
        get: { tags: ['Integrations'], security: [{ bearerAuth: [] }], summary: 'List Instagram comment rules', responses: { '200': { description: 'OK' } } },
        post: { tags: ['Integrations'], security: [{ bearerAuth: [] }], summary: 'Create Instagram comment rule', responses: { '201': { description: 'Created' } } },
      },
      [`${env.API_PREFIX}/google-business`]: {
        get: { tags: ['Integrations'], security: [{ bearerAuth: [] }], summary: 'Get Google Business profile', responses: { '200': { description: 'OK' } } },
        put: { tags: ['Integrations'], security: [{ bearerAuth: [] }], summary: 'Update Google Business profile', responses: { '200': { description: 'OK' } } },
      },
      [`${env.API_PREFIX}/google-places/search`]: {
        post: { tags: ['Integrations'], security: [{ bearerAuth: [] }], summary: 'Run official Google Places search', responses: { '201': { description: 'Search queued' } } },
      },
      [`${env.API_PREFIX}/external/contacts`]: {
        post: {
          tags: ['Contacts', 'Integrations'],
          security: [{ apiKeyAuth: [] }],
          summary: 'Unified external software push sync for contacts, appointments, memberships, and payments',
          description:
            'Receives 1–500 contacts per request. Only name and phone are required; all other contact fields and nested arrays (appointments, memberships, payments) are optional. Performs tenant-scoped upserts using normalized phone (Contact) and externalId (nested records) without granting WhatsApp consent.',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                example: {
                  contacts: [
                    {
                      name: 'Rahul Sharma',
                      phone: '+919876543210',
                      email: 'rahul@example.com',
                      organization: 'ABC Clinic',
                      label: 'Patient',
                      source: 'Clinic Software',
                      externalId: 'PAT-1001',
                      dateOfBirth: '1995-05-12',
                      description: 'Regular patient',
                      preferredLanguage: 'en',
                      timezone: 'Asia/Kolkata',
                      address: 'Indore, Madhya Pradesh',
                      appointments: [
                        {
                          externalId: 'APT-501',
                          bookingId: 'BK-501',
                          serviceName: 'Dental Checkup',
                          appointmentDate: '2026-12-22',
                          appointmentTime: '10:30',
                          staffName: 'Dr. Sharma',
                          location: 'Branch A',
                          status: 'CONFIRMED',
                        },
                      ],
                      memberships: [
                        {
                          externalId: 'MEM-101',
                          planName: 'Premium',
                          startDate: '2026-12-01',
                          expiryDate: '2027-12-01',
                          status: 'ACTIVE',
                        },
                      ],
                      payments: [
                        {
                          externalId: 'PAY-201',
                          invoiceNo: 'INV-1001',
                          amount: 2500,
                          currency: 'INR',
                          dueDate: '2026-12-25',
                          paymentLink: 'https://example.com/pay/1001',
                          status: 'PENDING',
                        },
                      ],
                    },
                  ],
                },
              },
            },
          },
          responses: {
            '200': { description: 'Batch processed (updates or partial success)' },
            '201': { description: 'All contacts created successfully' },
            '400': { description: 'Invalid request envelope' },
            '401': { description: 'Missing, invalid, or revoked X-API-Key' },
            '429': { description: 'Rate limit exceeded' },
          },
        },
      },
    },
  };
}
