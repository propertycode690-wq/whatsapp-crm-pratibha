# WhatsApp CRM Backend (`whatsappcrm-backend`)

Express.js + TypeScript modular monolith backend for WhatsApp CRM.

## Current Status — Phase 1 Foundation
- **Implemented:** Express app, TypeScript strict config, Zod environment validation, Pino structured logging with redaction, Helmet + CORS allowlist, centralized error/404 handling, `GET /health`, `GET /ready` (truthfully reports MySQL & Redis as `not_configured` until Phases 3/6), Swagger UI at `/api/docs`, and Vitest + Supertest smoke tests.
- **Not Yet Implemented (Later Phases):** MySQL/Prisma schema & migrations, JWT authentication, RBAC/tenant middleware, CRM modules, WhatsApp Cloud API, Redis/BullMQ, Socket.IO.

## Role Mapping Proposal (Verified from Frontend `src/App.jsx`)
The frontend recognizes 6 active role keys mapped onto 3 dashboard tiers:
- **Super Admin Tier (`/super-admin/*`):** `SUPER_ADMIN`
- **Customer Admin Tier (`/admin/*`):** `ADMIN`, `CUSTOMER_ADMIN`
- **Agent Tier (`/agent/*`):** `AGENT`, `CUSTOMER_SUPPORT`, `SUPPORT`

*(Pending explicit approval before Phase 4 RBAC database seeding on whether `ADMIN`/`CUSTOMER_ADMIN` and `AGENT`/`CUSTOMER_SUPPORT`/`SUPPORT` remain distinct DB role aliases or canonicalized enums.)*

## Local Commands
```bash
npm install
npm run dev      # http://localhost:4000 (Swagger: http://localhost:4000/api/docs)
npm run build    # Compiles TypeScript -> dist/
npm test         # Runs Vitest + Supertest suite
```

## Documentation
See [docs/](./docs/) for Phase 0 audit reports, architecture, database proposal, API contracts, and 10-phase roadmap.
