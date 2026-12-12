# Known Issues — WhatsApp CRM

All issues below are **verified** via source inspection and live Playwright QA (`whatsappcrm-frontend/FRONTEND_QA_AUDIT.md`).

## Critical
1. **`LeadSourceHub.jsx` Tenant Mismatch:** Reads flat `leadSources` (`cust-001` only) while mutations update `leadSourcesByCustomer[tenant]`. Non-`cust-001` Customer Admins see stale `cust-001` data.
2. **`WhatsAppConnectModal.jsx` & `WhatsAppDisconnectModal.jsx` Omit `customerId`:** Mutate `'cust-001'` by default instead of the active tenant.
3. **Seeded WhatsApp Mock Data ID Collisions:** `mockWhatsAppTemplates` and `mockWhatsAppAudiences` lack `customerId`; `mockWhatsAppAppointments` (`aud-*`) and `mockWhatsAppPayments` (`cust-101..113`) overload `customerId` with end-contact IDs.

## High
4. **`Comments.jsx` Unpersisted:** Uses 100% local `useState` with hardcoded `@ApexDigitalHQ`; changes are lost on reload.
5. **`MetaAds.jsx` Campaign Edits Lost:** `toggleCampaignStatus` and `handleSaveBudget` mutate local state only, not `updateMetaAdsWorkspace`.
6. **`Integrations.jsx` & `ExternalSoftwareIntegrations.jsx` Local State:** Telegram config (`Integrations.jsx`), `apiKey`, and `writeBackEnabled` (`ExternalSoftwareIntegrations.jsx`) are not persisted.
7. **Global `TemplatesLibrary.jsx` & `useWhatsAppSalesAgentStore.js`:** Not filtered/keyed by `customerId`.
8. **Static Dashboard Metrics:** `CustomerAdminDashboard.jsx` charts/feeds are static properties on the mock customer; `Reports.jsx` hardcodes `isLoading = false`.

## Medium
9. **`GoogleScraper.jsx` Duplicate Check:** Calls `detectDuplicateLead` without `customerId: activeCustomerId` (checks across tenants).
10. **`SimpleLeads.jsx` / `Contacts.jsx` UX Gaps:** `SimpleLeads` ignores `{ ok: false, error }` from `addCrmLead`; `Contacts.jsx` is read-only; `DuplicateReviewModal` hides Merge when only a Contact matches.
11. **Stale `useMemo` Deps:** `CampaignsPage.jsx` and `AutomationsPage.jsx` omit `isSuperAdmin` and `scopedTenantId` in `useMemo` dependencies.
12. **Password No-Ops:** `Users.jsx` collects `password` on create without passing it to `addUser`; `Settings.jsx` password modal clears without saving.
13. **`useStore.login()` Token Deletion:** Explicitly calls `localStorage.removeItem('token')` and `refreshToken` (must change during API cutover).

## Low
14. **Dead Legacy Code:** `src/routes/AppRoutes.jsx`, `src/lib/mockApi.js`, and 37 unrouted page files remain in `src/`.
15. **Bundle Size & Test Coverage:** `dist/assets/index-*.js` is `2,195.90 kB` (>500 kB warning); `0%` automated unit/E2E test coverage in `package.json`.
