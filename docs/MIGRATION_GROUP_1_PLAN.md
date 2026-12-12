# Migration Group 1 Plan (`MIGRATION_GROUP_1_PLAN.md`)

**Target Database:** XAMPP MariaDB `10.4.32` (`localhost:3306`) — `whatsapp_crm` (dev) & `whatsapp_crm_test` (test)  
**Prisma Version:** `6.19.3` (`provider = "mysql"`)  
**Status:** Preparation complete; **stopped before running any migration**.

---

## 1. Exact Tables in Migration Group 1 (9 Tables)
1. `Customer` — Multi-tenant workspace root (`workspaceCode` UNIQUE, `walletBalance`/`reservedBalance` `Decimal(12,4)`, `brandingConfig` tenant override)
2. `Role` — Preserves all 6 frontend role identifiers (`SUPER_ADMIN`, `ADMIN`, `CUSTOMER_ADMIN`, `AGENT`, `CUSTOMER_SUPPORT`, `SUPPORT`) + `dashboardTier`
3. `Permission` — Module/action RBAC catalog (`@@unique([module, action])`)
4. `RolePermission` — Role-to-permission join (`@@unique([roleId, permissionId])`)
5. `User` — Staff/Admin/Agent accounts (`email` UNIQUE, `customerId` nullable for `SUPER_ADMIN`, `roleId` FK)
6. `RefreshToken` — Rotated refresh token families (`tokenHash` UNIQUE, `familyId`, `revokedAt`)
7. `AuditLog` — Immutable security/admin audit trail (no `deletedAt`)
8. `MessagePricing` — Platform-wide 6-category unit pricing (`Decimal(10,4)`)
9. `WalletTransaction` — Immutable financial ledger (`Decimal(12,4)`, `gatewayReference` UNIQUE)

*(Note: `Campaign` is in Group 3, so `WalletTransaction.campaignId` must either omit its FK constraint until Group 3 or be added in Group 3's migration when creating Group 1-only tables.)*

---

## 2. Dependency & Creation Order
1. **Independent Tables:** `Customer`, `Role`, `Permission`, `MessagePricing`
2. **First-Order Dependent Tables:** `RolePermission` (→ `Role`, `Permission`), `User` (→ `Customer`, `Role`)
3. **Second-Order Dependent Tables:** `RefreshToken` (→ `User`), `AuditLog` (→ `Customer`, `User`), `WalletTransaction` (→ `Customer`, `User`, `MessagePricing`; `campaignId` nullable without FK until Group 3)

---

## 3. Pre-Migration Checklist (Required Before Execution)
- [ ] Start **MySQL (MariaDB 10.4.32)** and **Apache** (for phpMyAdmin) in XAMPP Control Panel on port `3306`.
- [ ] In phpMyAdmin, create `whatsapp_crm` and `whatsapp_crm_test` with collation `utf8mb4_unicode_ci`.
- [ ] Create dedicated non-root user `whatsapp_crm_user`@`localhost` with privileges on `whatsapp_crm.*`, `whatsapp_crm_test.*`, and shadow DB privileges (`CREATE`, `ALTER`, `DROP`, `INDEX`, `REFERENCES`).
- [ ] Configure `DATABASE_URL` in `whatsappcrm-backend/.env` using `whatsapp_crm_user` (never `root`).
- [ ] Confirm `PlatformSetting` deferral: `PlatformSetting` is currently in `prisma/schema.prisma` for Group 4 (or can be included in Group 1 if needed for global branding defaults at Phase 4).

---

## 4. Rollback & Backup Strategy
- **Pre-Migration Backup:** Run `C:\xampp\mysql\bin\mysqldump.exe -u <user> -p whatsapp_crm > backup_pre_group1.sql` (or phpMyAdmin Export) before applying any migration.
- **How to Migrate Only Group 1 (Without Creating Groups 2–4 Tables):**
  - Generate the baseline SQL migration containing **only** the 9 Group 1 `CREATE TABLE` statements in `prisma/migrations/0001_group1_core/migration.sql` (plus `_prisma_migrations` tracking), apply via `npx prisma migrate deploy`, and verify tables in phpMyAdmin.
- **Rollback Plan (Group 1 Only):**
  - If rollback is required in dev, restore `backup_pre_group1.sql` or drop Group 1 tables in reverse dependency order (`WalletTransaction`, `AuditLog`, `RefreshToken`, `User`, `RolePermission`, `MessagePricing`, `Permission`, `Role`, `Customer`).
