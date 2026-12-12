# Backend Module Requirements & Architecture (`BACKEND_MODULE_REQUIREMENTS.md`)

**Approved Stack (`PROPOSED`):** Node.js + Express.js + TypeScript + MySQL 8 + Prisma ORM + JWT + Argon2id + Zod + Pino + Helmet + CORS + Swagger/OpenAPI + Vitest + Supertest + Redis + BullMQ + Socket.IO (Modular Monolith, `/api/v1`).

---

## 1. Proposed Backend Folder Structure (`whatsappcrm-backend/`)
```text
whatsappcrm-backend/
├── prisma/                  # schema.prisma, migrations/, seed.ts (Dev A sole owner)
├── src/
│   ├── config/              # Zod-validated env, Prisma client, Redis, Swagger config
│   ├── common/              # AppError, asyncHandler, { success, data, meta, error }, Pino, AES-256-GCM
│   ├── middleware/          # authenticateJwt, requireRoles, enforceTenantScope, validateDto, errorHandler
│   ├── types/               # Express Request.auth, req.tenantId, shared DTOs
│   ├── modules/             # auth, customers, users, leads, contacts, inbox, templates, campaigns, automations, wallet, ai, integrations, reports, notifications
│   ├── jobs/                # BullMQ queues & workers (whatsapp-send, campaigns, automations, sync)
│   ├── integrations/        # Meta Cloud API, Payment Gateway, Google Places/Business, LLM, SMTP
│   ├── realtime/            # Socket.IO server & tenant/agent rooms
│   ├── app.ts               # Express wiring, /health, /ready, /api/docs, /api/v1
│   └── server.ts            # HTTP + Socket.IO startup & graceful shutdown
└── tests/                   # Vitest unit tests & Supertest API/IDOR integration suites
```

## 2. Backend Modules, Auth & Multi-Tenant Rules
- **Auth & Security (`auth`):** Argon2id hashing; 15m JWT access token (`Authorization: Bearer`); 14d rotating `HttpOnly`/`Secure`/`SameSite=Strict` refresh cookie scoped to `/api/v1/auth` with family reuse revocation, CSRF origin/header check, and `/logout` / `/logout-all`.
- **Tenant Context (`customerId` / `req.tenantId`):** `enforceTenantScope` sets `req.tenantId = req.auth.customerId` for `CUSTOMER_ADMIN` and `AGENT` (ignoring any client-supplied `customerId`). `SUPER_ADMIN` may omit `customerId` (`null` for global queries) or supply an explicit validated `customerId` (logged to `audit_logs`).
- **Core CRM (`customers`, `users`, `leads`, `contacts`, `reports`, `notifications`):** Server-side pagination/filtering, `leads` duplicate detection & merge (`409` or `forceCreate`), `AGENT` assigned/triage scoping, CSV import/export with formula-injection escaping.
- **Messaging & Campaigns (`inbox`, `templates`, `campaigns`, `automations`):** Meta Embedded Signup, `X-Hub-Signature-256` webhook verification, 24h window & opt-out enforcement, BullMQ throttled sending, Quiet Hours (`21:00–09:00`), Socket.IO `message:new` & `message:status`.
- **Wallet & Billing (`wallet`):** `DECIMAL(12,4)` ledger with `SELECT ... FOR UPDATE` inside `prisma.$transaction`, campaign Hold/Deduction/Release, verified payment gateway webhook credit, `SUPER_ADMIN` Credit/Debit & category pricing.
- **AI & Integrations (`ai`, `integrations`):** Encrypted LLM/CRM keys, spend cap enforcement, official Google Places/Business APIs, Lead Sources, Meta Ads CAPI, Instagram comment rules (7-day Redis cooldown), Meta Tech Partner onboarding, SMTP.

## 3. Dependency Installation Plan (`PROPOSED` — Not Installed Yet)
- **Runtime:** `express`, `cors`, `helmet`, `zod`, `swagger-ui-express`, `axios` (outbound Meta/Google/LLM/webhook HTTP), `@prisma/client`, `argon2`, `jsonwebtoken`, `cookie-parser`, `ioredis`, `bullmq`, `socket.io`, `pino`, `pino-http`.
- **Dev/Test:** `typescript`, `tsx` (dev watcher), `prisma` (CLI), `vitest` (unit tests), `supertest` (HTTP/RBAC/IDOR tests), `@types/*`.

## 4. Frontend Mock Migration & Testing Strategy
- **Mock Migration:** Keep `src/mock/*`, `localStorage`, and Zustand stores untouched through Phases 1–8. In Phase 9, swap `src/services/api.js` to Axios + Socket.IO and cut over stores module-by-module via feature flags.
- **Testing:** Vitest unit tests (wallet math, duplicate rules, Zod DTOs) + Supertest API tests (RBAC `403`, cross-tenant IDOR `403`/`404`, webhook signatures) + Phase 10 Playwright 3-role regression.
