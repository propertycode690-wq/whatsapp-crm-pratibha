# System Architecture — WhatsApp CRM

## 1. Verified Current Architecture (Frontend-Only)
- **Entry & Routing:** `whatsappcrm-frontend/src/main.jsx` → `src/App.jsx` (`PublicLayout`, `/login`, `RoleRouteGuard` → `PageLayout`).
- **Dead / Unmounted Legacy Code:** `src/routes/AppRoutes.jsx` and 37 unrouted files (`pages/admin/*`, `pages/service-user/*`, `pages/team-member/*`, `pages/manager/*`, `pages/team-leader/*`, `pages/counselor/*`, `pages/support/*`, `pages/super-admin/*`) are inactive.
- **State Layer (7 Zustand Stores + ~34 `localStorage` Keys):**
  - `useStore.js` (`useAppStore`) — Auth, customers, users, leads, contacts, wallet, pricing, notifications, lead sources, Meta Ads, external integrations, Google Business/Finder, Meta Tech Partner, branding.
  - `useWhatsAppStore.js` — Channel accounts, conversations, messages.
  - `useWhatsAppTemplateStore.js` — Message templates.
  - `useWhatsAppCampaignStore.js` — Bulk/manual campaigns and recipient telemetry.
  - `useWhatsAppAutomationStore.js` — Rules, execution history, festivals, appointments, payments.
  - `useWhatsAppAudienceStore.js` — Audience groups and contacts.
  - `useWhatsAppSalesAgentStore.js` — AI provider config, knowledge base, chat, activity logs.
- **Service Stub:** `src/services/api.js` returns static mock arrays from `src/mock/mockData.js` and echoes mutations with zero network calls.

## 2. Planned Target Backend Architecture (`whatsappcrm-backend/`)
- **Pattern:** Modular Monolith using **Node.js (20 LTS) + Express.js + TypeScript**.
- **Data & Cache:** **MySQL 8.0** via **Prisma ORM**; **Redis 7** for rate limiting, caching, and **BullMQ** job queues.
- **Real-Time:** **Socket.IO** (with Redis adapter) for live Inbox messages, delivery status ticks, and notifications.
- **Auth & Security:** JWT access tokens + rotated refresh tokens, Argon2id hashing, Express middleware (`authenticateJwt`, `requireRoles`, `enforceTenantScope`), Zod/DTO validation, AES-256-GCM encryption for third-party API tokens, Swagger/OpenAPI docs.
- **Deployment Topology:** Nginx (TLS + static `whatsappcrm-frontend/dist`) → PM2 (Express API + BullMQ Worker) → MySQL 8.0 + Redis 7.
