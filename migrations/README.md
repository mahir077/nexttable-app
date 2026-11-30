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
