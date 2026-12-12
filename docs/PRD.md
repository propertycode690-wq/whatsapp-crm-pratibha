# Product Requirements Document (PRD) — WhatsApp CRM

## 1. Product Overview
A multi-tenant SaaS WhatsApp CRM enabling businesses (`customers`) to capture leads, manage WhatsApp conversations, run template-based bulk campaigns and event automations, deploy an AI Sales Agent, and meter messaging/AI usage via a prepaid customer wallet.

## 2. Verified Implemented Functionality (Frontend Standalone)
All features below are verified in `whatsappcrm-frontend/src` using Zustand + `localStorage` + mock data:
- **Public Marketing Site:** Landing, Contact, Business Info, Privacy, Refund, and Terms pages (`pages/public/*`).
- **Authentication & RBAC UI:** Email/password & Quick Access demo login (`LoginPage.jsx`), route/role guard (`RoleRouteGuard.jsx`), role-filtered `Sidebar.jsx` and `Topbar.jsx` (`Ctrl+K` quick search).
- **Dashboards:** Role-specific dashboards for `SUPER_ADMIN`, `CUSTOMER_ADMIN`, and `AGENT` (`SimpleDashboard.jsx`).
- **CRM Directory:** Lead CRUD, stage management, assignment/self-claim, duplicate detection & merge modal, CSV export (`SimpleLeads.jsx`), and read-only Contacts directory (`Contacts.jsx`).
- **WhatsApp Inbox & Templates:** Conversation list, 24h window indicator, message composer, simulated delivery ticks (`sent` → `delivered` → `read`), internal notes, STOP opt-out, AI handover (`SimpleInbox.jsx`), and template builder/preview (`TemplatesLibrary.jsx`).
- **Campaigns & Automations:** 5-step campaign wizard, client-side CSV importer (`CsvCustomerImporter.jsx`), wallet hold/release simulation (`CampaignsPage.jsx`), and 6-tab automation hub (`AutomationsPage.jsx`: Rules, Birthday, Appointments, Payments, Festival, History).
- **AI Sales Agent & Integrations:** ChatGPT/Kimi config, knowledge base CRUD, spend cap (`SalesAgent.jsx`), Lead Source Hub (`LeadSourceHub.jsx`), Meta Ads (`MetaAds.jsx`), External Software (`ExternalSoftwareIntegrations.jsx`), Google Business/Finder (`GoogleScraper.jsx`), Instagram Comments (`Comments.jsx`), and Meta Tech Partner Onboarding (`MetaTechPartnerOnboarding.jsx`).
- **Wallet & Billing:** Customer recharge simulator, usage simulator, auto-recharge settings (`CustomerWallet.jsx`), and Super Admin global billing, manual Credit/Debit, and category pricing (`SuperAdminBilling.jsx`).

## 3. Planned Functionality (Backend — Not Yet Implemented)
- Real JWT authentication with Argon2id password hashing and refresh token rotation.
- Multi-tenant MySQL + Prisma persistence replacing `localStorage` and mock data.
- Live Meta WhatsApp Business Cloud API, Embedded Signup, and signed webhooks (`X-Hub-Signature-256`).
- Real-time Inbox, delivery ticks, and notifications over Socket.IO.
- BullMQ background queues for scheduled campaigns, automations, retries, and CSV jobs.
- Verified payment gateway (Stripe/Razorpay) webhooks for wallet recharges.
- Official Google Places API & Google Business Profile OAuth integration.
- Live LLM provider proxy (OpenAI / Moonshot Kimi) and transactional SMTP emails.

## 4. Open / Unverified Requirements
1. Payment gateway choice (Stripe, Razorpay, or both) and tax/GST invoicing rules.
2. Whether Telegram messaging in `SimpleInbox.jsx` / `Integrations.jsx` is required for Phase 1 launch or deferred.
3. Whether White-Label Branding (`Settings.jsx`) should remain global (`SUPER_ADMIN`) or become per-tenant.
4. Priority list of external Clinic/Accounting/ERP adapters beyond generic webhooks.
