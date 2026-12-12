# Phase 0 — Backend Initial Audit (`BACKEND_INITIAL_AUDIT.md`)

**Audit Mode:** Strictly read-only inspection of `F:\whatsapp-crm`. Zero application code, schemas, dependencies, or `.env` files were modified.

---

## 1. Repository & Directory Status (`VERIFIED`)
- **Project Root (`F:\whatsapp-crm`):** Monorepo on branch `main` (`origin` → `What-s-App-CRM-22.git`). Contains `.agents/` (4 workspace rules + 9 skills), `whatsappcrm-frontend/`, `whatsappcrm-backend/`, `.gitignore`, and `whatsappcrm-frontend-backup.bundle`.
- **Existing Frontend (`F:\whatsapp-crm\whatsappcrm-frontend`):**
  - Complete React `18.2.0` + Vite `5.0.8` + JavaScript (`158 .jsx`, `28 .js`, `0 .ts/.tsx`) + Tailwind CSS `3.3.6` + React Router v6 (`^6.20.0`) + Zustand (`^5.0.11`) + TanStack Query (`^5.90.21`) + TanStack Table (`^8.21.3`).
  - `src/main.jsx` mounts `src/App.jsx`, which enforces the **3 active roles** (`SUPER_ADMIN`, `ADMIN`/`CUSTOMER_ADMIN`, `AGENT`/`CUSTOMER_SUPPORT`/`SUPPORT`) via `RoleRouteGuard.jsx` and `PageLayout.jsx`.
  - `src/routes/AppRoutes.jsx` and 37 unrouted legacy pages (`pages/admin/*`, `pages/service-user/*`, `pages/team-member/*`, `pages/manager/*`, `pages/team-leader/*`, `pages/counselor/*`, `pages/support/*`, `pages/super-admin/*`) are **inactive dead code**.
  - `src/services/api.js` is a 43-line UI-only mock stub returning static `mockData.js` arrays with zero Axios, `fetch()`, or Socket.IO connections.
  - All active pages read/write 7 Zustand stores (`useStore.js` + 6 `useWhatsApp*.js` stores) persisted to ~34 `localStorage` keys (except `Comments.jsx`, `MetaAds.jsx` campaign edits, and `Integrations.jsx` Telegram state, which use component-local `useState`).
- **Backend Directory (`F:\whatsapp-crm\whatsappcrm-backend`):**
  - Contains **zero** source code, `package.json`, `tsconfig.json`, `src/`, or `prisma/` files. Only `README.md` and `docs/*.md` currently reside here.

## 2. Existing Documentation & Rules Verified
- `whatsappcrm-frontend/AGENTS.md`, `whatsappcrm-backend/README.md`, `whatsappcrm-backend/docs/{PRD,ARCHITECTURE,DATABASE,API,BUSINESS_RULES,TASKS,CHANGELOG,KNOWN_ISSUES,HANDOVER}.md`, and `.agents/rules/{00-workspace-core,10-frontend-ui-guardrails,20-backend-architecture,30-security-and-testing}.md` are aligned on:
  - **Approved Backend Stack (`PROPOSED`):** Node.js + Express.js + TypeScript + MySQL 8 + Prisma ORM + JWT + Argon2id + Zod + Pino + Helmet + CORS + Swagger/OpenAPI + Vitest + Supertest + Redis/BullMQ + Socket.IO (Modular Monolith, `/api/v1`).
  - **Frontend Protection:** Locked UI/JSX/CSS/Tailwind/routes; no Next.js, React Native, JS→TS rewrite, or Zustand replacement.

## 3. Verified Pre-Integration Gaps (`KNOWN_ISSUES.md`)
1. `LeadSourceHub.jsx` reads flat `leadSources` (`cust-001`) while writing `leadSourcesByCustomer[tenant]`.
2. `WhatsAppConnectModal.jsx` and `WhatsAppDisconnectModal.jsx` omit `customerId` (default `'cust-001'`).
3. Seeded `mockWhatsAppTemplates` / `mockWhatsAppAudiences` lack `customerId`; `mockWhatsAppAppointments` (`aud-*`) and `mockWhatsAppPayments` (`cust-101..113`) overload `customerId` with contact IDs.
4. `Comments.jsx`, `MetaAds.jsx` campaign edits, and `Integrations.jsx` Telegram config use unpersisted local `useState`.
5. `TemplatesLibrary.jsx` and `useWhatsAppSalesAgentStore.js` lack tenant (`customerId`) filtering.

## 4. Open Business Decisions Requiring Owner Approval (`NEEDS CONFIRMATION`)
1. **Payment Gateway & Tax:** Stripe, Razorpay, or both + GST/VAT invoice rules for `CustomerWallet`.
2. **Telegram Scope:** Include Telegram Bot transport in initial backend delivery or defer.
3. **Branding Scope:** Keep White-Label Branding global (`SUPER_ADMIN`) or make it per-tenant (`customerId`).
4. **External Software Connectors:** Priority order for Clinic/Accounting/ERP adapters vs. generic webhooks.
