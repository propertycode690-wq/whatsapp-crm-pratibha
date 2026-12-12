# Developer Handover Guide — WhatsApp CRM

## 1. Starting Point for New Engineers
1. **Frontend (`whatsappcrm-frontend/`):** Already complete and **UI-locked**. Run `npm install && npm run dev` (port `3000`) and log in via the Quick Access buttons on `/login` (`Super Admin`, `Customer Admin`, `Agent`).
2. **Active vs. Legacy Code:** Only inspect routes mounted in `whatsappcrm-frontend/src/App.jsx`. Ignore `src/routes/AppRoutes.jsx` and the 37 unmounted legacy pages.
3. **Backend (`whatsappcrm-backend/`):** Currently empty. After Phase 1 verification/fixes, begin with **Phase 2 (Backend Foundation)** — Express + TypeScript + Prisma/MySQL + Redis + Swagger, followed by Phase 3 (Database/Migrations) and Phase 4 (Auth/RBAC/Tenancy).

## 2. Key Files to Know
- **Routing & RBAC:** `whatsappcrm-frontend/src/App.jsx`, `src/components/auth/RoleRouteGuard.jsx`, `src/lib/crmUtils.js` (`ROLE_ROUTE_ALLOWLIST`, `resolveScopedCustomerId`, `detectDuplicateLead`).
- **Stores:** `src/store/useStore.js` (core CRM, tenants, wallet, integrations) and `src/store/useWhatsApp*.js` (inbox, templates, campaigns, automations, audiences, AI sales agent).
- **API Cutover Target:** `src/services/api.js` (currently a mock stub; swap internals to Axios + Socket.IO once backend endpoints are live).
- **QA Baseline:** `whatsappcrm-frontend/FRONTEND_QA_AUDIT.md` and `docs/KNOWN_ISSUES.md`.

## 3. Recommended First Backend Task
Initialize `whatsappcrm-backend/` with Express + TypeScript + Prisma (`MySQL 8.0`) + Redis + Swagger, implement `customers`, `users`, `roles`, `permissions`, `refresh_tokens`, `audit_logs`, `POST /api/v1/auth/login|refresh|logout`, and `authenticateJwt`, `requireRoles`, `enforceTenantScope` Express middleware with Supertest cross-tenant isolation tests.
