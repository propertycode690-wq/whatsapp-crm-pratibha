# Database Architecture — WhatsApp CRM

## 1. Current Verified Persistence (Frontend-Only)
There is **no active MySQL database or Prisma schema** in `whatsappcrm-backend/` yet. All runtime data is persisted in browser `localStorage` across ~34 keys managed by 7 Zustand stores:
- `useStore.js`: `user`, `role`, `demo_customer_account`, `demo_branding`, `demo_customers`, `demo_wallet_transactions`, `demo_message_pricing`, `demo_leads`, `demo_contacts`, `demo_lead_sources`, `demo_lead_sources_by_customer`, `demo_lead_automation`, `demo_users`, `demo_notifications`, `demo_meta_ads_by_customer`, `demo_external_integrations`, `demo_external_sync_logs`, `demo_external_sync_preview`, `demo_google_business_profiles`, `demo_extracted_businesses`, `demo_scraper_executions`, `demo_meta_tech_partner`.
- `useWhatsAppStore.js`: `whatsapp_crm_dev1_store_v2`
- `useWhatsAppTemplateStore.js`: `whatsapp_crm_templates_dev1_v1`
- `useWhatsAppCampaignStore.js`: `whatsapp_crm_campaigns_dev1_v2`
- `useWhatsAppAutomationStore.js`: 8 `whatsapp_crm_*_dev1_v1` keys
- `useWhatsAppAudienceStore.js`: `whatsapp_crm_audiences_dev1_v1`
- `useWhatsAppSalesAgentStore.js`: 4 `whatsapp_crm_sales_agent_*` keys

### Known Seeded Data Inconsistencies (Verified)
- `initialWhatsAppTemplates` and `initialWhatsAppAudiences` lack `customerId` on seeded items.
- `initialWhatsAppAppointments` uses `aud-001..aud-016` (contact ID) in `customerId` instead of a tenant ID (`cust-*`).
- `initialWhatsAppPayments` uses `cust-101..cust-113` (end-client ID) in `customerId` instead of a tenant ID (`cust-*`).

## 2. Planned Target Schema (MySQL 8.0 + Prisma ORM — Not Yet Implemented)
- **Tenancy & Auth:** `customers` (`UUID` PK, `workspace_code` UNIQUE, `wallet_balance DECIMAL(12,4)`, `reserved_balance DECIMAL(12,4)`), `roles`, `permissions`, `role_permissions`, `users` (`customer_id` FK), `refresh_tokens`, `audit_logs` (immutable).
- **CRM:** `leads` (`customer_id` FK, `assigned_to` FK, indexes on `(customer_id, phone)`, `(customer_id, email)`), `lead_notes`, `contacts`, `contact_orders`.
- **Messaging & Campaigns:** `channel_accounts` (AES-256-GCM encrypted tokens), `conversations`, `messages` (`external_message_id` UNIQUE), `whatsapp_templates`, `audience_groups`, `audience_contacts`, `campaigns`, `campaign_recipients`.
- **Automations & Billing:** `automations`, `automation_executions`, `festival_campaigns`, `appointments` (separate `customer_id` tenant FK + `contact_id` FK), `payment_invoices` (separate `customer_id` tenant FK + `contact_id` FK), `payment_reminder_rules`, `message_pricing`, `wallet_transactions` (immutable, `SELECT ... FOR UPDATE`).
- **AI & Integrations:** `ai_agent_configs`, `ai_knowledge_items`, `ai_activity_logs`, `lead_sources`, `external_integrations`, `external_sync_logs`, `meta_ads_workspaces`, `google_business_profiles`, `google_places_searches`, `instagram_comment_rules`, `meta_tech_partner_applications`, `notifications`, `import_export_jobs`.
- **Soft Deletes:** Core tables use `deleted_at`; `wallet_transactions` and `audit_logs` are append-only.
