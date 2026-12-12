# Business Rules — WhatsApp CRM

All rules below are verified in the existing frontend implementation (`whatsappcrm-frontend/src`).

## 1. Role & Tenant Access Rules (`RoleRouteGuard.jsx`, `crmUtils.js`)
- **Active Roles:** `SUPER_ADMIN`, `ADMIN` / `CUSTOMER_ADMIN`, `AGENT` / `CUSTOMER_SUPPORT` / `SUPPORT`.
- **Route Isolation:** `RoleRouteGuard` blocks URL role-prefix tampering (`rolePath` must match `getRolePath(role)`) and checks `ROLE_ROUTE_ALLOWLIST`.
- **Tenant Scoping (`resolveScopedCustomerId`):**
  - `SUPER_ADMIN` can view/filter across all `customers` (`'All'` or specific `cust-*`).
  - `CUSTOMER_ADMIN` and `AGENT` are locked to their assigned `customerId` (failing closed to `'__unassigned__'`).
- **Agent Record Scoping:**
  - `SimpleLeads` / `AgentDashboard`: Agents see only leads where `assigned_to === user.id` or unassigned triage leads (`!assigned_to`), and can only self-claim (cannot assign to other agents).
  - `SimpleInbox`: Agents see only `assigned_to === user.id` conversations; `Templates`, `Campaigns`, and `Automations` tabs are hidden.
  - `Contacts` / `Reports`: Read-only / self-only for Agents; CSV export is disabled for Agents.

## 2. Lead Deduplication (`crmUtils.js: detectDuplicateLead`)
- Duplicate matching checks normalized phone digits and lowercase email **within the same `customerId`**.
- When a duplicate is found on lead creation, `DuplicateReviewModal` offers **Merge** (when an existing lead matches), **Skip**, or **Create Anyway** (`forceCreate: true`).

## 3. Wallet, Pricing & Campaign Holds (`useStore.js`, `useWhatsAppCampaignStore.js`)
- **6 Billed Categories (`mockMessagePricing`):** `Marketing` ($0.045), `Utility` ($0.018), `Authentication` ($0.012), `Service` ($0.008), `AI_Chat` ($0.015), `LeadFinder_Search` ($0.25). Only `SUPER_ADMIN` can edit pricing.
- **Health Thresholds (`mockWalletConfig`):** Critical/Insufficient `<= $25`, Low `<= $150`, Healthy `> $150`.
- **Campaign Reserve Workflow:** Launching a `Running` WhatsApp campaign calls `holdCustomerWalletBalance` (moves `estimatedCost` from `walletBalance` to `reservedBalance`). If balance is insufficient, the campaign is saved as `Paused` and a notification is dispatched. On completion, `releaseCustomerWalletHold` deducts actual delivered cost and refunds unused hold.
- **Auto-Recharge & Caps:** Configurable `autoRechargeEnabled`, `autoRechargeThreshold` (min $10), `autoRechargeAmount` (min $10), `monthlySpendCap` (min $50), and `autoPauseOnZeroBalance`.

## 4. Messaging, Automations & Guardrails
- **24-Hour Service Window (`SimpleInbox.jsx`):** Tracks `lastInboundAt`; freeform messages outside the 24h window require an approved template in production.
- **Opt-Out Compliance:** Inbound `STOP`/`unsubscribe` keywords or manual opt-out toggle sets `optedOut = true` and updates lead `consentStatus = 'Opted Out'`, blocking outbound messages and excluding recipients from campaigns.
- **Quiet Hours (`useWhatsAppAutomationStore.js`):** Automation engine checks `21:00–09:00` quiet hours, template approval status, opt-out status, invalid phone, and `duplicateKey` before execution.
- **Instagram Comment Guardrail (`Comments.jsx`):** Enforces a 7-day per-user auto-reply cooldown.
