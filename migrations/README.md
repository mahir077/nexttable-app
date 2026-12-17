# NextTable — Canonical Migration Chain

**This folder is the single source of truth for the database schema.**
Run the files in this order on a fresh Supabase project (SQL Editor or psql):

| Order | File | Contents |
|---|---|---|
| 1 | `001_foundation.sql` | organizations, tenants, users, user_organizations, super_admins |
| 2 | `002_restaurant.sql` | floors, tables, categories, menu_items, restaurant_settings, invoice_settings |
| 3 | `003_orders.sql` | orders, order_items, reservations |
| 4 | `004_inventory.sql` | suppliers, purchases, purchase_items, stock_movements, stock_summary (view) |
| 5 | `005_rls.sql` | RLS helpers + org-scoped policies |
| 6 | `006_create_restaurant_with_owner.sql` | signup RPC |
| 7 | `007_seed_super_admin.sql` | seed |
| 8 | `008_grant_super_admins_service_role.sql` | grants |
| 9 | `009_schema_alignment.sql` | **2026-11-30:** adds every column/table the current code uses but 001–008 never created (orders/order_items drift, invoice_settings toggles, stock_summary view→table, client_subscriptions, …). Idempotent — safe on live too. |
| 10 | `010_rls_hardening.sql` | **2026-11-30:** removes legacy permissive "allow all" policies (formerly root `security-fixes.sql`), ensures RLS is enabled on all tenant tables, and adds the `stock_summary` policies that 005 missed. Idempotent. |
| 11 | `011_billing_payment_rpc.sql` | **2026-11-30:** `complete_order_payment()` — atomic billing: order paid + stock deduction + table release in one transaction, with an already-paid guard against double billing. The Billing page calls this RPC. |
| 12 | `012_staff_roles_and_split_payment.sql` | **2026-11-30:** staff roles (`get_my_role()`), `orders.paid_by`, `order_payments` (split tenders), `activity_logs`, and `complete_order_payment()` v2 (split payment + change due + payment audit log). Replaces the v1 function signature. |
| 13 | `013_foodpanda_integration.sql` | **2026-11-30:** Foodpanda-ready layer — `orders.channel`/`external_order_id` (unique, idempotent intake), `channel_settings`, `channel_menu_map`, `integration_outbox` + triggers queueing status/availability events. See `docs/FOODPANDA_INTEGRATION.md`. |
| 14 | `014_security_hardening.sql` | **2026-12-01:** P0 security hardening — protected-column triggers on `users`/`user_organizations` (no self-promotion / cross-tenant moves), `is_active` enforced in `get_my_org_id()`/`get_my_role()`, billing RPC v3 (unauthenticated calls refused, EXECUTE revoked from PUBLIC/anon, payable amount computed server-side from order_items + validated discounts). Tests: `tests/security/`. |
| 15 | `015_security_followup.sql` | **2026-12-01:** Phase 1.1 follow-up — `super_admins` RLS lockdown (was wide open), order/order_items data guards (menu-forced item prices, paid-order immutability, totals always recomputed from items, negative-amount CHECKs), menu price guard (owner/manager), billing RPC v4 (billing roles owner/manager/cashier/staff enforced — NT006), `bootstrap_registration()` RPC completing sign-up (org + owner profile + membership atomically) and 014's direct-insert exceptions reverted. Tests: `tests/security/` Phases W+G. |
| 16 | `016_kitchen_edit_and_identity.sql` | **2026-12-01:** Phase 1.2 — order_items guard re-issued so QUANTITY can change on unpaid orders (prices stay locked; kitchen diff-edit keeps historical price snapshots), canonical identity convention + migration-ordering rules documented, optional (commented) membership backfill + FK restoration. Tests: `tests/security/` Phase H. |

> **⚠️ ORDERING RULE (binding):** apply migrations strictly ascending, each exactly once (001 → … → 016). **Never re-apply an older migration after a newer one** — 014 and 015 both define `complete_order_payment()` and the profile guards, so re-running 014 after 015 *silently downgrades* the billing RPC to v3 and restores 014's guard bodies (proven in `tests/security` Phase H1). "It ran without SQL errors" is not evidence of safety. Before/after any migration run, verify the deployed code with `tests/security/verify-deployment.sql`.

## Legacy / do-not-run folders

- `docs/supabase-migrations/` — historical one-off fixes from earlier development.
  Their useful contents have been merged into 009/010. **Do not run them on a
  fresh setup** (numbering overlaps and `003` there redefines `super_admins`
  in a way that conflicts with `001`).
- Root-level `security-fixes.sql`, `supabase-rls-tables.sql`,
  `supabase-seed-floors-tables.sql` — superseded by 010 and the chain above.
  Kept only for history.

## Rule for future changes

New schema change = new numbered file in **this** folder only, idempotent
where it may also run against live. Never edit an already-applied migration.
