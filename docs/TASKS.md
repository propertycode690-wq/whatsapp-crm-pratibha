# Tasks & Implementation Roadmap — WhatsApp CRM

## 1. Verified Completed Tasks
- [x] Complete React 18 + Vite 5 + JavaScript frontend (`whatsappcrm-frontend`) across 44 active views (`Public`, `SUPER_ADMIN`, `CUSTOMER_ADMIN`, `AGENT`).
- [x] Production build verified (`npm run build` → `2979` modules, `exit code 0`).
- [x] Live Playwright QA completed across all 3 active roles (`whatsappcrm-frontend/FRONTEND_QA_AUDIT.md`).
- [x] Backend architecture, DB ER schema, API contracts, and data-flow validation documented.

## 2. Immediate Pre-Integration Fixes (Frontend — Pending Approval)
- [ ] Fix `LeadSourceHub.jsx` to read `leadSourcesByCustomer[scopedTenantId]` instead of flat `leadSources`.
- [ ] Pass `scopedTenantId` in `WhatsAppConnectModal.jsx` and `WhatsAppDisconnectModal.jsx`.
- [ ] Persist `Comments.jsx`, `MetaAds.jsx` campaign edits, and `Integrations.jsx` Telegram settings.
- [ ] Scope `TemplatesLibrary.jsx` and `useWhatsAppSalesAgentStore.js` by `customerId`.
- [ ] Fix `GoogleScraper.jsx` `detectDuplicateLead` call to pass `customerId: activeCustomerId`.
- [ ] Add `Vitest` + `Playwright` automated regression suite.

## 3. Planned 10-Phase Development Roadmap (`whatsappcrm-backend/` & Integration)
- [ ] **Phase 1 — Existing Frontend and Architecture Verification:** Complete remaining pre-integration scoping fixes above and finalize `/api/v1/*` contracts. *(Audit complete; fixes pending approval.)*
- [ ] **Phase 2 — Backend Foundation (Planned):** Initialize `whatsappcrm-backend/` with Node.js + Express.js + TypeScript, environment validation, Pino logging, Swagger/OpenAPI, Redis connection, and `/api/v1/health`.
- [ ] **Phase 3 — Database Design and Migrations (Planned):** Implement Prisma MySQL 8.0 schema (`customers`, `users`, `roles`, `permissions`, `leads`, `contacts`, `conversations`, `messages`, `wallet_transactions`, `audit_logs`, etc.) with `customer_id` leading indexes and idempotent seed script.
- [ ] **Phase 4 — Authentication, Roles and Tenant Isolation (Planned):** Implement Argon2id login, JWT access + rotated refresh tokens, `authenticateJwt`, `requireRoles`, `enforceTenantScope` Express middleware, and Supertest cross-tenant IDOR tests.
- [ ] **Phase 5 — Core CRM Modules (Planned):** Implement `customers`, `users`, `leads` (pagination, duplicate check/merge, assignment), `contacts`, and CSV import/export.
- [ ] **Phase 6 — WhatsApp Integration (Planned):** Implement `channel_accounts`, `whatsapp_templates`, Meta Embedded Signup token exchange, `X-Hub-Signature-256` webhook verification, and BullMQ outbound message queue.
- [ ] **Phase 7 — Campaigns, Automation and Billing (Planned):** Implement `campaigns` (BullMQ bulk dispatch), `automations` (rules, quiet hours, appointments, payments, festivals), `message_pricing`, atomic `wallet_transactions` (`FOR UPDATE` holds/releases), and verified payment gateway webhooks.
- [ ] **Phase 8 — Realtime Updates, Reports and Integrations (Planned):** Implement Socket.IO live inbox/notifications, agent reports, AI Sales Agent proxy, `lead_sources`, `meta_ads`, `external_integrations`, official Google Business/Places API, `instagram_comment_rules`, and SMTP emails.
- [ ] **Phase 9 — Frontend API Integration (Planned):** Wire `whatsappcrm-frontend/src/services/api.js` and `useStore.js` auth/modules incrementally via feature flags without altering locked UI/JSX/CSS.
- [ ] **Phase 10 — Regression Testing and Final QA (Planned):** Run full 3-role Playwright E2E QA, backend Supertest suite, load/security checks, and production build verification before any approved deployment.
