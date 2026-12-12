# Three-Dashboard Complete Inventory (`THREE_DASHBOARD_INVENTORY.md`)

Verified from `whatsappcrm-frontend/src/App.jsx`, `src/pages/SimpleDashboard.jsx`, `src/components/layout/Sidebar.jsx`, and `src/lib/crmUtils.js`.

---

## Dashboard 1: Super Admin Dashboard
- **Component:** `SuperAdminDashboard` (`src/pages/SuperAdminDashboard.jsx`) via `SimpleDashboard.jsx`
- **User Role:** `SUPER_ADMIN` (`Super Admin`) — Path prefix: `/super-admin/*`
- **Dashboard Capabilities:** Global platform KPIs (active tenants, total wallet balances, monthly recurring reselling revenue, low-balance alerts), tenant table with `searchQuery`, `statusFilter` (`All|Active|Inactive|Suspended`), and `softwareFilter`, plus `mockCustomerActivityFeed`.
- **Accessible Pages & Subpages:**
  - `/super-admin/dashboard` (`SuperAdminDashboard`)
  - `/super-admin/customers` (`Customers.jsx`: Tenant CRUD, status toggle, reselling plan modal, pagination)
  - `/super-admin/billing` (`SuperAdminBilling.jsx`: Customer Wallets, Pricing Configuration, Recharge & Ledger, Manual Credit/Debit modal, `BillingStatementModal`)
  - `/super-admin/users` (`Users.jsx`: `ADMIN` & `AGENT` CRUD across tenants)
  - `/super-admin/leads` & `/my-leads` (`SimpleLeads.jsx`: cross-tenant leads, `AdvancedLeadModal`, `DuplicateReviewModal`, CSV export)
  - `/super-admin/contacts` (`Contacts.jsx`: cross-tenant read-only directory, detail modal, CSV export)
  - `/super-admin/inbox` (`SimpleInbox.jsx`: Inbox + `?tab=templates|campaigns|automations`)
  - `/super-admin/sales-agent` (`SalesAgent.jsx`), `/integrations` (`Integrations.jsx`), `/lead-sources` (`LeadSourceHub.jsx`), `/meta-ads` (`MetaAds.jsx`), `/external-integrations` (`ExternalSoftwareIntegrations.jsx`), `/google-scraper` (`GoogleScraper.jsx`), `/comments` (`Comments.jsx`)
  - `/super-admin/meta-onboarding` / `/meta-partner` (`MetaTechPartnerOnboarding.jsx`)
  - `/super-admin/reports` (`Reports.jsx`), `/notifications` (`Notifications.jsx`), `/settings` (`Settings.jsx` + White-Label Branding)

---

## Dashboard 2: Customer Admin Dashboard
- **Component:** `CustomerAdminDashboard` (`src/pages/CustomerAdminDashboard.jsx`) via `SimpleDashboard.jsx`
- **User Role:** `ADMIN` / `CUSTOMER_ADMIN` (`Customer Admin`) — Path prefix: `/admin/*`
- **Dashboard Capabilities:** Workspace KPIs (wallet balance, wallet health, leads, conversions, spend), `chartMode` toggle (`conversions` vs `messages` on `customer.monthlyPerformance`), `recentLeads` table, `recentActivity` feed, and quick links.
- **Accessible Pages & Subpages:**
  - `/admin/dashboard` (`CustomerAdminDashboard`)
  - `/admin/wallet` (`CustomerWallet.jsx`: Quick recharge + `Simulated Payment Gateway` modal, usage deduction simulator, WL-6 auto-recharge & spend cap settings, `WalletTransactionsPanel`, `BillingStatementModal`)
  - `/admin/users` (`Users.jsx`: workspace `AGENT` CRUD + status toggle)
  - `/admin/leads` & `/my-leads` (`SimpleLeads.jsx`: tenant-scoped CRUD, stage, assign, duplicate merge, CSV export)
  - `/admin/contacts` (`Contacts.jsx`: tenant-scoped directory, detail modal, CSV export)
  - `/admin/inbox` (`SimpleInbox.jsx`: tenant-scoped Inbox + `?tab=templates|campaigns|automations`)
  - `/admin/sales-agent`, `/integrations`, `/lead-sources`, `/meta-ads`, `/external-integrations`, `/google-scraper`, `/comments`
  - `/admin/reports`, `/notifications`, `/settings` (profile & password modal; branding hidden)
- **Blocked by `RoleRouteGuard`:** `/customers`, `/billing`, `/meta-onboarding`, `/super-admin/*`.

---

## Dashboard 3: Agent Dashboard
- **Component:** `AgentDashboard` (`src/pages/AgentDashboard.jsx`) via `SimpleDashboard.jsx`
- **User Role:** `AGENT` / `CUSTOMER_SUPPORT` / `SUPPORT` (`Agent`) — Path prefix: `/agent/*`
- **Dashboard Capabilities:** Agent KPIs, `Assigned Leads` vs `Incoming Triage Queue` tabs, search, quick stage `<select>`, self-claim lead button, `Add Operational Note` portal modal, Open Chat action, and static AI Auto-Reply telemetry sidebar.
- **Accessible Pages & Subpages:**
  - `/agent/dashboard` (`AgentDashboard`)
  - `/agent/leads` & `/my-leads` (`SimpleLeads.jsx`: assigned + unassigned triage leads only; self-claim only)
  - `/agent/inbox` (`SimpleInbox.jsx`: assigned conversations only; `Templates`, `Campaigns`, `Automations` tabs hidden)
  - `/agent/contacts` (`Contacts.jsx`: assigned/related contacts, read-only, CSV export hidden)
  - `/agent/reports` (`Reports.jsx`: own agent row only, CSV export hidden)
  - `/agent/notifications` (`Notifications.jsx`: own/agent-targeted alerts)
  - `/agent/settings` (`Settings.jsx`: own profile & password modal)
- **Blocked by `RoleRouteGuard`:** `/users`, `/wallet`, `/customers`, `/billing`, `/sales-agent`, `/integrations`, `/lead-sources`, `/meta-ads`, `/external-integrations`, `/google-scraper`, `/comments`, `/meta-onboarding`.
