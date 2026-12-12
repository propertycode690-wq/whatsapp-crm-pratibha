/**
 * Authorization Roles vs. Dashboard Grouping
 *
 * 1. Authorization Roles (`ACTIVE_ROLES`):
 *    All 6 role identifiers verified in `whatsappcrm-frontend/src/App.jsx` and `useStore.js`
 *    are preserved individually without merging or finalizing permissions yet.
 *    Phase 4 RBAC will enforce fine-grained authorization against these exact identifiers.
 *
 * 2. Dashboard Grouping (`DASHBOARD_TIERS` / `ROLE_TO_DASHBOARD_TIER`):
 *    Represents the 3 UI dashboard layouts rendered by `SimpleDashboard.jsx`
 *    (`SuperAdminDashboard`, `CustomerAdminDashboard`, `AgentDashboard`).
 *    Grouping two roles into the same UI dashboard tier does NOT imply identical
 *    backend authorization permissions.
 */
export const ACTIVE_ROLES = {
  SUPER_ADMIN: 'SUPER_ADMIN',
  ADMIN: 'ADMIN',
  CUSTOMER_ADMIN: 'CUSTOMER_ADMIN',
  AGENT: 'AGENT',
  CUSTOMER_SUPPORT: 'CUSTOMER_SUPPORT',
  SUPPORT: 'SUPPORT',
} as const;

export type ActiveRole = (typeof ACTIVE_ROLES)[keyof typeof ACTIVE_ROLES];

export const DASHBOARD_TIERS = {
  SUPER_ADMIN: 'SUPER_ADMIN',
  CUSTOMER_ADMIN: 'CUSTOMER_ADMIN',
  AGENT: 'AGENT',
} as const;

export type DashboardTier = (typeof DASHBOARD_TIERS)[keyof typeof DASHBOARD_TIERS];

export const ROLE_TO_DASHBOARD_TIER: Record<ActiveRole, DashboardTier> = {
  SUPER_ADMIN: DASHBOARD_TIERS.SUPER_ADMIN,
  ADMIN: DASHBOARD_TIERS.CUSTOMER_ADMIN,
  CUSTOMER_ADMIN: DASHBOARD_TIERS.CUSTOMER_ADMIN,
  AGENT: DASHBOARD_TIERS.AGENT,
  CUSTOMER_SUPPORT: DASHBOARD_TIERS.AGENT,
  SUPPORT: DASHBOARD_TIERS.AGENT,
};
