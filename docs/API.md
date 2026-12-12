# API Architecture — WhatsApp CRM

## 1. Current Verified State (Mock Stub)
- `whatsappcrm-frontend/src/services/api.js` is a **UI-only mock stub** with zero network requests:
  - `api.get()` matches only `/leads`, `/users`, `/messages/conversations`, `/reports/daily` and returns static arrays from `src/mock/mockData.js`.
  - `api.post()`, `api.put()`, `api.patch()`, `api.delete()` echo `{ success: true, data }`.
  - `socket` exports (`connectSocket`, `subscribeToRoom`, etc.) are no-ops.
- `src/hooks/useCrmMutations.js`, `useManagerActions.js`, and `useTeamLeaderActions.js` target `services/api.js` and are largely unused by the active `Simple*` pages.

## 2. Planned Backend API Contract (`/api/v1` — Express + TypeScript + Swagger — Not Yet Implemented)
Standard response envelope: `{ success: boolean, data: T, meta?: { page, limit, total, totalPages }, error?: { code, message, details } }`.

| Domain | Planned Endpoints | Auth & Tenant Rule |
|---|---|---|
| **Auth** | `POST /auth/login`, `POST /auth/refresh`, `POST /auth/logout`, `GET /auth/me`, `PATCH /auth/profile`, `POST /auth/change-password` | Public (`login`/`refresh`); JWT + HttpOnly refresh rotation. |
| **Customers** | `GET/POST /customers`, `GET/PATCH /customers/:id`, `PATCH /customers/:id/status`, `PATCH /customers/:id/reselling` | `SUPER_ADMIN` only (`GET /customers/current` for `CUSTOMER_ADMIN`). |
| **Users** | `GET/POST /users`, `PATCH /users/:id`, `PATCH /users/:id/status`, `DELETE /users/:id` | `SUPER_ADMIN`, `CUSTOMER_ADMIN` (`AGENT` in own tenant only). |
| **Leads & Contacts** | `GET/POST /leads`, `PATCH/DELETE /leads/:id`, `PATCH /leads/:id/assign`, `POST /leads/:id/merge`, `GET /leads/export`, `GET /contacts`, `GET /contacts/:id`, `GET /contacts/export` | All 3 roles (`AGENT` scoped to assigned/triage; no export). |
| **Inbox & Channels** | `GET /channels`, `POST /channels/whatsapp/connect\|disconnect`, `GET/PATCH /conversations`, `GET/POST /conversations/:id/messages`, `POST /messages/:id/retry` | All 3 roles (`AGENT` assigned only; connect `ADMIN`+). Socket.IO `message:new`, `message:status`. |
| **Templates & Campaigns** | `GET/POST /templates`, `PATCH/DELETE /templates/:id`, `POST /templates/:id/submit`, `GET/POST /campaigns`, `POST /campaigns/:id/send\|pause\|resume\|cancel`, `POST /audiences/import-csv` | `SUPER_ADMIN`, `CUSTOMER_ADMIN`. |
| **Automations & AI** | `GET/POST/PATCH/DELETE /automations`, `POST /automations/:id/test`, `GET/PATCH /appointments`, `GET/PATCH /payments`, `GET/PUT /ai-agent`, `POST/DELETE /ai-agent/knowledge` | `SUPER_ADMIN`, `CUSTOMER_ADMIN`. |
| **Wallet & Billing** | `GET /wallet`, `POST /wallet/recharge-intent`, `POST /wallet/webhook`, `PUT /wallet/automation-settings`, `GET /wallet/transactions`, `GET /billing/overview`, `POST /billing/adjust`, `PUT /billing/pricing` | `CUSTOMER_ADMIN` (`/wallet/*`), `SUPER_ADMIN` (`/billing/*`). Gateway webhook verified before credit. |
| **Integrations & Webhooks** | `GET/PUT /lead-sources/:id`, `GET/PUT /meta-ads`, `GET/PUT /external-integrations/:id`, `POST /external-integrations/:id/sync`, `GET/POST /google-business`, `POST /google-places/search`, `GET/POST/DELETE /instagram/comment-rules`, `GET/POST /webhooks/meta` | `SUPER_ADMIN`, `CUSTOMER_ADMIN`; Meta webhooks verified via `X-Hub-Signature-256`. |
| **Reports, Notifications & Settings** | `GET /notifications`, `PATCH /notifications/:id/read`, `GET /reports/agents`, `GET /reports/agents/export`, `GET/PUT /settings/branding` | Role/tenant scoped; branding write `SUPER_ADMIN` only. |
