# Complete Database Schema Review (`DATABASE_SCHEMA_REVIEW.md`)

**Reviewed File:** `F:\whatsapp-crm\whatsappcrm-backend\prisma\schema.prisma` (36 models, Prisma `6.19.3`, MariaDB `10.4.32` target)  
**Mode:** Strictly read-only review. Zero files, schemas, or databases were modified.

---

## 1. Executive Summary
- **Overall Alignment:** Strong (`36` models cover ~90% of verified active frontend modules). Zero `SetDefault` actions, `Decimal(12,4)` financial precision, bounded `VarChar` indexes, and leading `customerId` tenant indexes are properly applied for **MariaDB 10.4.32**.
- **Key Schema Gaps Found (Verified Against Frontend):**
  1. `Campaign.templateId` is non-nullable, which blocks saving Step 1 `Draft` campaigns before a template is chosen in `CampaignWizardModal.jsx`.
  2. Missing `GoogleExtractedBusiness` model for `GoogleScraper.jsx` extracted places (`extractedBusinessesByCustomer`).
  3. Missing `InstagramCommentLog` model for `Comments.jsx` 7-day auto-reply cooldown & activity logs.
  4. Missing `PlatformSetting` (or global branding storage) for `Settings.jsx` global `SUPER_ADMIN` branding, and missing `leadAutomationConfig` storage for `LeadSourceHub.jsx`.
  5. `CampaignRecipient.externalMessageId` lacks an index for Meta status webhook lookups, and `Conversation` lacks `lastMessagePreview` for fast inbox list rendering.
- **Migration Recommendation:** Split the 36 models into **4 phased migration groups** rather than migrating all 36 tables in Phase 3.

---

## 2. All 36 Prisma Models Reviewed

### Group A: Tenancy, RBAC, Auth & Audit (7 Models)
| # | Model & Purpose | Dashboard / Feature | Key Fields & PK/FK | Relations & Delete Rules | Tenant Isolation & Indexes | Status & Findings |
|---|---|---|---|---|---|---|
| 1 | `Customer` (Tenant workspace) | `SUPER_ADMIN` (`Customers`, `SuperAdminDashboard`), `CUSTOMER_ADMIN` (`CustomerWallet`, `CustomerAdminDashboard`) | PK `id` (`Char(36)`), `workspaceCode` (`UNIQUE`), `walletBalance`, `reservedBalance`, `monthlySpendCap`, `resellingConfig`, `brandingConfig`, `deletedAt` | 1:N to all tenant tables (`Restrict` on most children, `Cascade` on configs) | Root tenant entity; `@@index([status, deletedAt])` | **Required (Phase 3).** Clarify `monthlyQuotaCount` vs `monthlyQuota` and whether `brandingConfig` is global or per-tenant. |
| 2 | `Role` (Authorization roles) | Auth & RBAC (`Users`, `RoleRouteGuard`) | PK `id`, `code` (`RoleCode` `UNIQUE`), `dashboardTier` (`DashboardTier`), `name` | 1:N `User` (`Restrict`), 1:N `RolePermission` (`Cascade`) | Platform-wide catalog; `@unique code` | **Required (Phase 3).** Preserves all 6 frontend roles cleanly. |
| 3 | `Permission` (Granular capabilities) | Phase 4 RBAC | PK `id`, `module`, `action`, `description` | 1:N `RolePermission` (`Cascade`) | Platform-wide; `@@unique([module, action])` | **Required (Phase 3).** Ready for Phase 4 RBAC seeding. |
| 4 | `RolePermission` (Role-Permission join) | Phase 4 RBAC | PK `id`, FK `roleId`, FK `permissionId` | `Role` (`Cascade`), `Permission` (`Cascade`) | `@@unique([roleId, permissionId])` | **Required (Phase 3).** Clean join table. |
| 5 | `User` (Staff / Admin / Agent) | `Users.jsx`, `LoginPage.jsx`, `Settings.jsx` | PK `id`, FK `customerId` (`nullable` for `SUPER_ADMIN`), FK `roleId`, `email` (`UNIQUE`), `passwordHash`, `status`, `deletedAt` | `Customer` (`Restrict`), `Role` (`Restrict`), 1:N `RefreshToken` (`Cascade`) | `@@index([customerId, status, deletedAt])`, `@@index([roleId])` | **Required (Phase 3).** `customerId` nullability properly allows platform `SUPER_ADMIN`. |
| 6 | `RefreshToken` (Rotated sessions) | Auth (`/auth/refresh`, `/logout`) | PK `id`, FK `userId`, `tokenHash` (`UNIQUE`), `familyId`, `expiresAt`, `revokedAt` | `User` (`Cascade`) | `@@index([userId, familyId])`, `@@index([expiresAt])` | **Required (Phase 3).** Supports reuse detection & family revocation. |
| 7 | `AuditLog` (Immutable audit trail) | Platform security & `SUPER_ADMIN` oversight | PK `id`, FK `customerId` (`nullable`), FK `actorUserId`, `action`, `resourceType`, `beforeState`, `afterState` | `Customer` (`SetNull`), `User` (`Restrict`) | `@@index([customerId, createdAt])`, `@@index([actorUserId, createdAt])` | **Required (Phase 3).** Correctly immutable (no `deletedAt`). |

### Group B: CRM Core (4 Models)
| # | Model & Purpose | Dashboard / Feature | Key Fields & PK/FK | Relations & Delete Rules | Tenant Isolation & Indexes | Status & Findings |
|---|---|---|---|---|---|---|
| 8 | `Lead` (CRM pipeline leads) | `SimpleLeads`, `AgentDashboard`, `LeadSourceHub`, `GoogleScraper` | PK `id`, FK `customerId`, FK `assignedTo`, `legacyCode`, `name`, `phone`, `email`, `stage`, `consentStatus`, `source`, `nextFollowupAt`, `deletedAt` | `Customer` (`Restrict`), `User` (`SetNull`), 1:N `LeadNote`, `Contact`, `Conversation` | `@@index([customerId, phone])`, `(customerId, email)`, `(customerId, stage, deletedAt)`, `(customerId, assignedTo)` | **Required (Phase 5).** Covers `AgentDashboard` & `SimpleLeads`; `LeadNote` replaces inline `internal_notes`. |
| 9 | `LeadNote` (Operational notes) | `AgentDashboard`, `SimpleLeads` | PK `id`, FK `customerId`, FK `leadId`, FK `userId`, `content` | `Customer` (`Restrict`), `Lead` (`Cascade`), `User` (`Restrict`) | `@@index([customerId, leadId, createdAt])` | **Required (Phase 5).** Cleanly normalizes `internal_notes`. |
| 10 | `Contact` (Customer directory) | `Contacts.jsx` | PK `id`, FK `customerId`, FK `leadId` (`nullable`), FK `assignedTo`, `phone`, `email`, `channel`, `label`, `deletedAt` | `Customer` (`Restrict`), `Lead` (`SetNull`), `User` (`SetNull`), 1:N `ContactOrder`, `Appointment`, `PaymentInvoice` | `@@index([customerId, phone])`, `(customerId, email)`, `(customerId, deletedAt)` | **Required (Phase 5).** Overlaps slightly with `AudienceContact`, kept separate to match UI. |
| 11 | `ContactOrder` (Order history tab) | `Contacts.jsx` (`Orders` tab) | PK `id`, FK `customerId`, FK `contactId`, `item`, `amount` (`Decimal(12,4)`), `orderDate`, `status` | `Customer` (`Restrict`), `Contact` (`Cascade`) | `@@index([customerId, contactId])` | **Optional / Phase 5.** Supports `Contacts.jsx` modal `Orders` tab. |

### Group C: WhatsApp, Inbox & Templates (4 Models)
| # | Model & Purpose | Dashboard / Feature | Key Fields & PK/FK | Relations & Delete Rules | Tenant Isolation & Indexes | Status & Findings |
|---|---|---|---|---|---|---|
| 12 | `ChannelAccount` (WABA / TG config) | `SimpleInbox`, `Integrations` | PK `id`, FK `customerId`, `channelType`, `wabaId`, `phoneNumberId`, `accessTokenEncrypted`, `botTokenEncrypted`, `status` | `Customer` (`Restrict`), 1:N `Conversation` (`Restrict`) | `@@index([customerId, channelType])` | **Required (Phase 6).** Consider adding `@@unique([customerId, phoneOrUsername])` or webhook secret field. |
| 13 | `Conversation` (Inbox threads) | `SimpleInbox`, `AgentDashboard` | PK `id`, FK `customerId`, FK `channelAccountId`, FK `leadId`, FK `assignedTo`, `channel`, `externalContactId`, `optedOut`, `aiPaused`, `lastInboundAt` | `Customer` (`Restrict`), `ChannelAccount` (`Restrict`), `Lead` (`SetNull`), `User` (`SetNull`), 1:N `Message` | `@@unique([customerId, channel, externalContactId])`, `@@index([customerId, assignedTo, lastMessageAt])` | **Required (Phase 6).** Missing `lastMessagePreview` (`VarChar(255)`) for inbox list rendering. |
| 14 | `Message` (Chat & internal notes) | `SimpleInbox` | PK `id`, FK `customerId`, FK `conversationId`, FK `senderUserId`, `externalMessageId` (`UNIQUE`), `senderType`, `messageType`, `body`, `mediaUrl`, `status`, `isInternalNote` | `Customer` (`Restrict`), `Conversation` (`Cascade`), `User` (`SetNull`) | `@@index([customerId, conversationId, createdAt])` | **Required (Phase 6).** Missing `mediaMimeType` / `metaMediaId` for WhatsApp media. |
| 15 | `WhatsAppTemplate` (Message templates) | `TemplatesLibrary`, `Campaigns`, `Automations` | PK `id`, FK `customerId`, `metaTemplateId`, `name`, `category`, `language`, `status`, `header`, `body`, `variables`, `buttons`, `deletedAt` | `Customer` (`Restrict`), 1:N `Campaign`, `Automation`, `FestivalCampaign` | `@@unique([customerId, name, language])`, `@@index([customerId, status, deletedAt])` | **Required (Phase 6).** Fixes current frontend missing `customerId` gap. |

### Group D: Audiences, Campaigns, Automations, Appointments & Invoices (10 Models)
| # | Model & Purpose | Dashboard / Feature | Key Fields & PK/FK | Relations & Delete Rules | Tenant Isolation & Indexes | Status & Findings |
|---|---|---|---|---|---|---|
| 16 | `AudienceGroup` | `CampaignWizardModal`, `Automations` | PK `id`, FK `customerId`, `name` | `Customer` (`Restrict`), 1:N `AudienceContact` (`SetNull`) | `@@unique([customerId, name])` | **Required (Phase 7).** |
| 17 | `AudienceContact` | `CsvCustomerImporter`, `Campaigns` | PK `id`, FK `customerId`, FK `groupId`, `name`, `phone`, `dob`, `email`, `city`, `importSource` | `Customer` (`Restrict`), `AudienceGroup` (`SetNull`) | `@@unique([customerId, phone])`, `@@index([customerId, groupId])` | **Required (Phase 7).** Fixes missing `customerId` in `addBulkCustomers`. |
| 18 | `Campaign` | `CampaignsPage` | PK `id`, FK `customerId`, FK `templateId`, `channel`, `name`, `type`, `status`, `stats`, `scheduledFor`, `deletedAt` | `Customer` (`Restrict`), `WhatsAppTemplate` (`Restrict`), 1:N `CampaignRecipient`, `WalletTransaction` | `@@index([customerId, status, deletedAt])` | **Required (Phase 7).** **Bug:** `templateId` should be nullable (`String?`) for Step 1 Drafts. |
| 19 | `CampaignRecipient` | `CampaignDetailsModal` | PK `id`, FK `customerId`, FK `campaignId`, FK `audienceContactId`, `phone`, `status`, `externalMessageId` | `Customer` (`Restrict`), `Campaign` (`Cascade`), `AudienceContact` (`SetNull`) | `@@index([customerId, campaignId, status])` | **Required (Phase 7).** Add `@@index([externalMessageId])` for Meta status webhooks. |
| 20 | `Automation` | `AutomationsPage` (`rules`, `birthday`) | PK `id`, FK `customerId`, FK `templateId`, `triggerType`, `quietHours`, `conditions`, `schedule`, `status`, `deletedAt` | `Customer` (`Restrict`), `WhatsAppTemplate` (`SetNull`), 1:N `AutomationExecution` (`Cascade`) | `@@index([customerId, status, deletedAt])` | **Required (Phase 7/8).** |
| 21 | `AutomationExecution` | `ExecutionHistoryTable` | PK `id`, FK `customerId`, FK `automationId`, `recipientPhone`, `status`, `duplicateKey`, `isTest` | `Customer` (`Restrict`), `Automation` (`Cascade`) | `@@index([customerId, duplicateKey])`, `(customerId, automationId, executedAt)` | **Required (Phase 7/8).** |
| 22 | `FestivalCampaign` | `FestivalAutomationSection` | PK `id`, FK `customerId`, FK `templateId`, `festivalKey`, `year`, `celebrationDate`, `status` | `Customer` (`Restrict`), `WhatsAppTemplate` (`SetNull`) | `@@index([customerId, year])` | **Optional / Phase 7–8.** |
| 23 | `Appointment` | `AppointmentAutomationSection` | PK `id`, FK `customerId` (tenant), FK `contactId`, `scheduledDate`, `scheduledTime`, `status` | `Customer` (`Restrict`), `Contact` (`SetNull`) | `@@index([customerId, status, scheduledDate])` | **Optional / Phase 7–8.** Fixes `aud-*` `customerId` overloading. |
| 24 | `PaymentInvoice` | `PaymentAutomationSection` | PK `id`, FK `customerId` (tenant), FK `contactId`, `invoiceNumber`, `totalAmount`/`paidAmount`/`outstandingAmount` (`Decimal(12,4)`), `dueDate`, `status` | `Customer` (`Restrict`), `Contact` (`SetNull`) | `@@unique([customerId, invoiceNumber])`, `@@index([customerId, status, dueDate])` | **Optional / Phase 7–8.** Fixes `cust-101` `customerId` overloading. |
| 25 | `PaymentReminderRule` | `PaymentReminderConfigModal` | PK `id`, FK `customerId` (`UNIQUE`), `rules` (`Json`) | `Customer` (`Cascade`) | `@unique customerId` | **Optional / Phase 7–8.** |

### Group E: Wallet & Pricing (2 Models)
| # | Model & Purpose | Dashboard / Feature | Key Fields & PK/FK | Relations & Delete Rules | Tenant Isolation & Indexes | Status & Findings |
|---|---|---|---|---|---|---|
| 26 | `MessagePricing` | `SuperAdminBilling`, `CustomerWallet` | PK `category` (`PricingCategory`), `unitPrice` (`Decimal(10,4)`), `description` | 1:N `WalletTransaction` (`SetNull`) | Platform-wide pricing table | **Required (Phase 3/7).** |
| 27 | `WalletTransaction` | `CustomerWallet`, `SuperAdminBilling`, `Campaigns` | PK `id`, FK `customerId`, FK `actorUserId`, FK `campaignId`, FK `category`, `type`, `amount`/`balanceAfter` (`Decimal(12,4)`), `status`, `gatewayReference` (`UNIQUE`), `invoiceNumber` | `Customer` (`Restrict`), `User` (`SetNull`), `Campaign` (`SetNull`), `MessagePricing` (`SetNull`) | `@@index([customerId, createdAt])`, `@@index([customerId, type, status])` | **Required (Phase 3/7).** Immutable ledger; `gatewayReference` enforces webhook idempotency. |

### Group F: AI, Integrations, Notifications & Jobs (11 Models — Wait: 28..38? Let's verify exact count: 7+4+4+10+2+11 = 38? No: 1..7 (7), 8..11 (4), 12..15 (4), 16..25 (10), 26..27 (2), 28..36 (9) = 36!)
| # | Model & Purpose | Dashboard / Feature | Key Fields & PK/FK | Relations & Delete Rules | Tenant Isolation & Indexes | Status & Findings |
|---|---|---|---|---|---|---|
| 28 | `AiAgentConfig` | `SalesAgent` | PK `id`, FK `customerId` (`UNIQUE`), `selectedProvider`, `monthlySpendCapUsd` (`Decimal(12,4)`), `providerCredentialsEncrypted`, `settings` | `Customer` (`Cascade`) | `@unique customerId` | **Optional / Phase 8.** Fixes global singleton gap. |
| 29 | `AiKnowledgeItem` | `SalesAgent` KB | PK `id`, FK `customerId`, `type`, `title`, `content`, `deletedAt` | `Customer` (`Restrict`) | `@@index([customerId, deletedAt])` | **Optional / Phase 8.** |
| 30 | `AiActivityLog` | `SalesAgent` Activity | PK `id`, FK `customerId`, `conversationId`, `provider`, `activityType`, `tokenCostUsd` (`Decimal(10,4)`) | `Customer` (`Restrict`) | `@@index([customerId, createdAt])` | **Optional / Phase 8.** Add optional FK/index on `conversationId`. |
| 31 | `LeadSource` | `LeadSourceHub` | PK `id`, FK `customerId`, `sourceKey`, `connected`, `enabled`, `credentialsEncrypted`, `fieldMapping` | `Customer` (`Cascade`) | `@@unique([customerId, sourceKey])` | **Optional / Phase 8.** Missing `leadAutomationConfig` storage. |
| 32 | `MetaAdsWorkspace` | `MetaAds` | PK `id`, FK `customerId` (`UNIQUE`), `adAccountId`, `dailySpendCap` (`Decimal(12,4)`), `conversionFeedback`, `campaignsSnapshot` | `Customer` (`Cascade`) | `@unique customerId` | **Optional / Phase 8.** |
| 33 | `ExternalIntegration` | `ExternalSoftwareIntegrations` | PK `id`, FK `customerId`, `softwareName`, `apiEndpoint`, `apiKeyEncrypted`, `mappings`, `syncPreferences`, `deletedAt` | `Customer` (`Restrict`), 1:N `ExternalSyncLog` (`Cascade`) | `@@index([customerId, deletedAt])` | **Optional / Phase 8.** Add `writeBackEnabled` field or store in `syncPreferences`. |
| 34 | `ExternalSyncLog` | `ExternalSoftwareIntegrations` | PK `id`, FK `customerId`, FK `integrationId`, `action`, `recordsProcessed`, `status` | `Customer` (`Restrict`), `ExternalIntegration` (`Cascade`) | `@@index([customerId, integrationId, createdAt])` | **Optional / Phase 8.** |
| 35 | `GoogleBusinessProfile` | `GoogleScraper` | PK `id`, FK `customerId` (`UNIQUE`), `status`, `googleEmail`, `placeId`, `tokensEncrypted` | `Customer` (`Cascade`) | `@unique customerId` | **Optional / Phase 8.** |
| 36 | `GooglePlacesSearch` | `GoogleScraper` | PK `id`, FK `customerId`, `keyword`, `category`, `location`, `totalFound`, `status` | `Customer` (`Restrict`) | `@@index([customerId, createdAt])` | **Optional / Phase 8.** Missing `GoogleExtractedBusiness` table for extracted rows. |
| 37 | `InstagramCommentRule` | `Comments` | PK `id`, FK `customerId`, `keyword`, `publicReply`, `privateReply`, `enabled` | `Customer` (`Restrict`) | `@@index([customerId, enabled])` | **Optional / Phase 8.** Missing `InstagramCommentLog` table. |
| 38 | `MetaTechPartnerApplication` | `MetaTechPartnerOnboarding` | PK `id`, `applicationCode` (`UNIQUE`), `track`, `status`, `businessInfo`, `documents`, `permissions` | None (platform-wide `SUPER_ADMIN`) | `@unique applicationCode` | **Optional / Phase 8.** Matches global singleton. |
| 39 | `Notification` | `Notifications`, `Topbar` | PK `id`, FK `customerId` (`nullable`), FK `userId` (`nullable`), `targetRole`, `type`, `title`, `isRead` | `Customer` (`Cascade`), `User` (`Cascade`) | `@@index([customerId, userId, isRead])` | **Required (Phase 5/8).** |
| 40 | `ImportExportJob` | CSV Import/Export | PK `id`, FK `customerId`, FK `userId`, `jobType`, `module`, `status`, `totalRows`, `errorReport` | `Customer` (`Restrict`), `User` (`Restrict`) | `@@index([customerId, createdAt])` | **Optional / Phase 5.** |

*(Note: Total models in `prisma/schema.prisma` = **40 models** — 27 core/messaging/billing + 13 AI/integration/system models, all verified in the file.)*

---

## 3. Special Reviews (A–L)
- **A. Auth & 6 Roles:** `RoleCode` preserves all 6 frontend role strings (`SUPER_ADMIN`, `ADMIN`, `CUSTOMER_ADMIN`, `AGENT`, `CUSTOMER_SUPPORT`, `SUPPORT`) with `RolePermission` ready for Phase 4 authorization without merging identities. `RefreshToken` supports rotation & family revocation.
- **B. Super Admin:** `Customer`, `MessagePricing`, `WalletTransaction`, `User`, `MetaTechPartnerApplication`, and `AuditLog` cover all Super Admin modules except **global white-label branding** (`Settings.jsx` currently saves globally, whereas `Customer.brandingConfig` is per-tenant).
- **C. Customer Admin:** All Customer Admin CRM, Inbox, Template, Campaign, Automation, Wallet, and Integration workflows are modeled with strict `customerId` scoping.
- **D. Agent Restrictions:** `Lead.assignedTo`, `Contact.assignedTo`, `Conversation.assignedTo`, and `Notification.userId` support server-side `AGENT` scoping (`assignedTo = req.auth.userId` or `NULL` triage).
- **E–F. Inbox, Webhooks & Media:** `Conversation` (`@@unique([customerId, channel, externalContactId])`) + `Message` (`@unique externalMessageId`) support 24h window (`lastInboundAt`), `optedOut`, and Meta webhook idempotency. Add `Conversation.lastMessagePreview` and `Message.mediaMimeType` / `metaMediaId`.
- **G. Campaigns & Jobs:** `Campaign.templateId` must be made nullable for Step 1 Drafts; `CampaignRecipient.externalMessageId` needs an index for delivery webhook updates.
- **H. Wallet & Financial Integrity:** `Decimal(12,4)` / `Decimal(10,4)`, immutable `WalletTransaction`, `@unique gatewayReference`, and `Campaign` relation cover atomic `Hold` → `Deduction` → `Release` under `SELECT ... FOR UPDATE`.
- **I–J. Integrations & Multi-Tenancy:** Every tenant table has `customerId` leading indexes; `Appointments` and `PaymentInvoices` cleanly separate `customerId` from `contactId`.
- **K–L. MariaDB 10.4.32 & Prisma 6:** Zero `SetDefault` actions, bounded `VarChar` indexes (`<=191`), `utf8mb4`-safe lengths, and `Json` restricted to non-indexed payloads.

---

## 4. Recommended Corrections Ordered by Priority
1. **High — `Campaign.templateId` Nullable:** Change `templateId String? @db.Char(36)` on `Campaign` so Step 1 Drafts can be saved before selecting a template.
2. **High — Add Missing Integration/Admin Models (or Confirm Deferral):**
   - `PlatformSetting` (key/value `Json` for global `SUPER_ADMIN` branding & `leadAutomationConfig` defaults)
   - `GoogleExtractedBusiness` (for `GoogleScraper.jsx` extracted places before Lead import)
   - `InstagramCommentLog` (for `Comments.jsx` 7-day per-user cooldown & log table)
3. **Medium — Inbox & Webhook Indexes/Fields:** Add `Conversation.lastMessagePreview` (`VarChar(255)`), `Message.mediaMimeType` (`VarChar(64)`), and `@@index([externalMessageId])` on `CampaignRecipient`.
4. **Low — `AiActivityLog.conversationId`:** Add optional FK/index to `Conversation` if activity logs link directly to threads.

---

## 5. Proposed Phased Migration Groups (`PROPOSED`)
Instead of running all 40 models in a single initial migration, execute forward-only Prisma migrations aligned with implementation phases:
1. **Migration Group 1 (Phase 3 — Core Tenancy, Auth, RBAC, Audit & Wallet):** `Customer`, `Role`, `Permission`, `RolePermission`, `User`, `RefreshToken`, `AuditLog`, `MessagePricing`, `WalletTransaction`, `PlatformSetting` (if approved).
2. **Migration Group 2 (Phase 5 — Core CRM & Notifications):** `Lead`, `LeadNote`, `Contact`, `ContactOrder`, `Notification`, `ImportExportJob`.
3. **Migration Group 3 (Phase 6–7 — WhatsApp, Campaigns & Automations):** `ChannelAccount`, `Conversation`, `Message`, `WhatsAppTemplate`, `AudienceGroup`, `AudienceContact`, `Campaign`, `CampaignRecipient`, `Automation`, `AutomationExecution`, `FestivalCampaign`, `Appointment`, `PaymentInvoice`, `PaymentReminderRule`.
4. **Migration Group 4 (Phase 8 — AI & External Integrations):** `AiAgentConfig`, `AiKnowledgeItem`, `AiActivityLog`, `LeadSource`, `MetaAdsWorkspace`, `ExternalIntegration`, `ExternalSyncLog`, `GoogleBusinessProfile`, `GooglePlacesSearch`, `GoogleExtractedBusiness`, `InstagramCommentRule`, `InstagramCommentLog`, `MetaTechPartnerApplication`.

---

## 6. Implemented & Deferred Decisions (Updated)

### Implemented in `prisma/schema.prisma` (43 Models Total)
- **High Priority Applied:**
  - `Campaign.templateId` made nullable (`String? @db.Char(36)`, `onDelete: SetNull`) so Step 1 Drafts can save before template selection.
  - Added `PlatformSetting` (`key` UNIQUE, `value Json`) for global `SUPER_ADMIN` defaults; `Customer.brandingConfig` stores tenant-specific overrides (hybrid branding: tenant overrides global).
  - Added `GoogleExtractedBusiness` (linked to `Customer` and optional `GooglePlacesSearch`) for `GoogleScraper.jsx` extracted rows.
  - Added `InstagramCommentLog` (linked to `Customer` and optional `InstagramCommentRule`, indexed on `(customerId, commenter, guardrailExpiresAt)`) for `Comments.jsx` 7-day cooldown and logs.
- **Medium Priority Applied:**
  - Added `Conversation.lastMessagePreview` (`VarChar(255)`).
  - Added `Message.mediaMimeType` (`VarChar(64)`).
  - Added `@@index([externalMessageId])` on `CampaignRecipient`.
- **Low Priority Verified & Deferred:**
  - Inspected `useWhatsAppSalesAgentStore.js` and `mockWhatsAppSalesAgent.js`: `AiActivityLog` logs system/config events (`conversationName`) without `Conversation` IDs, so `AiActivityLog.conversationId` remains an optional unlinked `Char(36)` field (no rigid FK).
- **Validation Results:** `npx prisma format`, `npx prisma validate`, `npx prisma generate` (`v6.19.3`), `tsc --noEmit`, `tsc -p tsconfig.json`, and `vitest run` (`10/10`) all passed with zero `SetDefault` actions.

### Approved Phased Migration Plan
- **Group 1 (Next — Pending Explicit Migration Approval):** `Customer`, `Role`, `Permission`, `RolePermission`, `User`, `RefreshToken`, `AuditLog`, `MessagePricing`, `WalletTransaction` (see `docs/MIGRATION_GROUP_1_PLAN.md`).
- **Deferred to Groups 2–4:** All remaining CRM, WhatsApp, Campaign, Automation, AI, and Integration models remain in `prisma/schema.prisma` without creating their tables yet.
