# Database Design Proposal (`DATABASE_DESIGN_PROPOSAL.md`)

**Target Engine (`PROPOSED`):** MySQL 8.0 + Prisma ORM (`prisma/schema.prisma` owned solely by Developer A). No database or schema exists yet.

---

## 1. Core Architectural Rules
1. **Tenant Ownership:** Every tenant-owned table includes `customerId` (FK → `customers.id`), indexed as the leading column in composite indexes `(customerId, ...)`.
2. **ID Normalization:** Use `UUID` (`CHAR(36)`) primary keys in MySQL, preserving optional display/legacy codes (`workspaceCode`, `TXN-*`, `INV-*`). Resolve mock inconsistencies by separating tenant `customerId` from end-client `contactId` on `appointments` and `payment_invoices`.
3. **Financial Precision & Immutability:** `walletBalance`, `reservedBalance`, `amount`, and `unitPrice` use `DECIMAL(12,4)` / `DECIMAL(10,4)`. `wallet_transactions` and `audit_logs` are append-only (never updated or soft-deleted).
4. **Soft Deletes:** Core tables (`customers`, `users`, `leads`, `contacts`, `whatsapp_templates`, `campaigns`, `automations`, `external_integrations`, `ai_knowledge_items`) use `deletedAt DATETIME NULL`.
5. **Encrypted Secrets:** Third-party tokens/keys (`accessTokenEncrypted`, `botTokenEncrypted`, `apiKeyEncrypted`) use AES-256-GCM.

---

## 2. Proposed Entities & Relationships
- **Tenancy & Auth (Phase 3):**
  - `customers` (`id`, `workspaceCode` UNIQUE, `companyName`, `planTier`, `status`, `walletBalance`, `reservedBalance`, `monthlySpendCap`, `autoRecharge*`, `resellingConfig`, `brandingConfig`)
  - `roles`, `permissions`, `role_permissions`
  - `users` (`id`, `customerId` FK nullable for `SUPER_ADMIN`, `roleId` FK, `email` UNIQUE, `passwordHash`, `status`)
  - `refresh_tokens` (`id`, `userId` FK, `tokenHash` UNIQUE, `familyId`, `expiresAt`, `revokedAt`)
  - `audit_logs` (`id`, `customerId` FK nullable, `actorUserId` FK, `action`, `resourceType`, `resourceId`, `beforeState`, `afterState`)
- **CRM Core (Phase 5):**
  - `leads` (`id`, `customerId` FK, `assignedTo` FK → `users.id` nullable, `phone`, `email`, `stage`, `source`, `consentStatus`, `nextFollowupAt`; indexes `(customerId, phone)`, `(customerId, email)`, `(customerId, stage)`)
  - `lead_notes` (`id`, `customerId` FK, `leadId` FK, `userId` FK, `content`)
  - `contacts` (`id`, `customerId` FK, `leadId` FK nullable, `assignedTo` FK nullable, `channel`, `label`) & `contact_orders`
- **WhatsApp & Campaigns (Phase 6–7):**
  - `channel_accounts` (`id`, `customerId` FK, `channelType`, `wabaId`, `phoneNumberId`, `accessTokenEncrypted`, `status`)
  - `conversations` (`id`, `customerId` FK, `channelAccountId` FK, `leadId` FK nullable, `assignedTo` FK nullable, `optedOut`, `aiPaused`, `lastInboundAt`; UNIQUE `(customerId, channel, externalContactId)`)
  - `messages` (`id`, `customerId` FK, `conversationId` FK, `externalMessageId` UNIQUE, `senderType`, `status`, `isInternalNote`)
  - `whatsapp_templates` (`id`, `customerId` FK, `name`, `category`, `language`, `status`; UNIQUE `(customerId, name, language)`)
  - `audience_groups`, `audience_contacts` (UNIQUE `(customerId, phone)`)
  - `campaigns` (`id`, `customerId` FK, `templateId` FK, `status`, `stats`) & `campaign_recipients`
- **Automations & Billing (Phase 7):**
  - `automations`, `automation_executions` (index `(customerId, duplicateKey)`), `festival_campaigns`
  - `appointments` (`customerId` tenant FK + `contactId` FK) & `payment_invoices` (`customerId` tenant FK + `contactId` FK) & `payment_reminder_rules`
  - `message_pricing` (`category` PK, `unitPrice`) & `wallet_transactions` (`id`, `customerId` FK, `campaignId` FK nullable, `type`, `category`, `amount`, `balanceAfter`, `status`, `gatewayReference` UNIQUE nullable)
- **AI, Integrations & System (Phase 8):**
  - `ai_agent_configs` (1:1 `customerId`), `ai_knowledge_items`, `ai_activity_logs`
  - `lead_sources`, `meta_ads_workspaces`, `external_integrations`, `external_sync_logs`, `google_business_profiles`, `google_places_searches`, `instagram_comment_rules`, `meta_tech_partner_applications`, `notifications`, `import_export_jobs`.
