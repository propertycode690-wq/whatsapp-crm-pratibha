# Changelog — WhatsApp CRM

## [Frontend Complete / Pre-Backend] — 2026-12-04
- Completed read-only Backend Architecture & Implementation Blueprint (`Node.js + Express + TypeScript + MySQL + Prisma + Redis + BullMQ + Socket.IO`).
- Completed Frontend-to-Backend Data Flow Validation across all active screens, stores, forms, and workflows.
- Executed live Playwright QA across 44 routes (`Public`, `SUPER_ADMIN`, `CUSTOMER_ADMIN`, `AGENT`) at `1440×900` and `375×812` with `0` console errors, `0` page errors, and `0` horizontal overflow; documented results in `whatsappcrm-frontend/FRONTEND_QA_AUDIT.md`.
- Added workspace documentation (`AGENTS.md`, `README.md`, `docs/*`) and Antigravity `.agents/rules/` + `.agents/skills/` configuration.

## [Frontend Polishing & Merge Resolution] — 2026-12-02
- Polished `Wallet & Billing` summary cards, `SimpleLeads.jsx` Global Directory cards/hover/consent badge placement, and `WhatsAppTemplateEditorModal.jsx` mobile layout & opacity.
- Resolved `origin/main` merge conflict in `SimpleLeads.jsx` while preserving `Contacts.jsx`, `CustomerAdminDashboard.jsx`, and `AutomationsPage.jsx` responsive updates.
- Verified production build (`npm run build`).
