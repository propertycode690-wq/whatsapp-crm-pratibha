# Backend Implementation Roadmap (`BACKEND_IMPLEMENTATION_ROADMAP.md`)

**Team Model (`PROPOSED`):** 2 Developers working in parallel (`Dev A`: Platform, Prisma migrations, Auth, Security, Wallet/Webhooks; `Dev B`: CRM & Domain Modules, Zod DTOs, BullMQ workers, Supertest suites). **Only Dev A edits `prisma/schema.prisma` and generates migrations.**

---

## 10-Phase Dependency-Aware Roadmap
1. **Phase 1 — Existing Frontend & Architecture Verification *(Phase 0 Audit Complete)*:** Frontend QA complete (`FRONTEND_QA_AUDIT.md`); pre-integration scoping fixes (`LeadSourceHub`, `WhatsAppConnectModal`) queued before Phase 9.
2. **Phase 2 — Backend Foundation:** Initialize `whatsappcrm-backend/package.json` & `tsconfig.json`, Zod `.env` validation (`PORT=4000`, `API_PREFIX=/api/v1`, `CORS_ORIGINS=http://localhost:3000`), Pino, Helmet, CORS, `/health` (liveness), `/ready` (DB/Redis readiness), Swagger (`/api/docs`), shared `src/types/`, and Vitest/Supertest smoke tests.
3. **Phase 3 — Database Design & Prisma Setup:** MySQL 8.0 + `prisma/schema.prisma` (Dev A) + initial migrations + idempotent `seed.ts` (`roles`, `permissions`, `message_pricing`, initial `SUPER_ADMIN`).
4. **Phase 4 — Authentication, Roles & Tenant Isolation:** Argon2id login, 15m JWT access + 14d rotating `HttpOnly`/`Secure`/`SameSite=Strict` refresh cookie + reuse revocation + CSRF check, `authenticateJwt`, `requireRoles`, `enforceTenantScope` (`req.tenantId`), and Supertest IDOR suite.
5. **Phase 5 — Core CRM Modules:** `customers`, `users`, `leads` (pagination, duplicate check/merge, assignment), `contacts`, CSV import/export.
6. **Phase 6 — WhatsApp Integration:** `channel_accounts`, `whatsapp_templates`, Meta Embedded Signup token exchange, `X-Hub-Signature-256` webhook verification, BullMQ outbound message queue.
7. **Phase 7 — Campaigns, Automation & Billing:** `campaigns` (BullMQ bulk dispatch), `automations` (rules, quiet hours, appointments, payments, festivals), atomic `wallet_transactions` (`FOR UPDATE` holds/releases), verified payment gateway webhook.
8. **Phase 8 — Realtime Updates, Reports & Integrations:** Socket.IO live inbox/notifications, agent reports, AI Sales Agent proxy, `lead_sources`, `meta_ads`, `external_integrations`, official Google Places/Business APIs, `instagram_comment_rules`, SMTP.
9. **Phase 9 — Frontend API Integration:** Wire `whatsappcrm-frontend/src/services/api.js` and Zustand stores module-by-module via feature flags without altering locked UI/JSX/CSS.
10. **Phase 10 — Regression Testing & Final QA:** Full Supertest + 3-role Playwright E2E regression + `npm run build` before any approved deployment.

---

## Exact Next Steps (Awaiting Explicit User Approval)
1. Approve **Phase 2 (Backend Foundation)** initialization in `F:\whatsapp-crm\whatsappcrm-backend`.
2. Confirm the 4 open business decisions in `PRD.md` / `BACKEND_INITIAL_AUDIT.md` (Payment gateway, Telegram scope, Branding scope, External connector priority) before Phases 6–8.
