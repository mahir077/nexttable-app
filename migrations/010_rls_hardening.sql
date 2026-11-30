-- ============================================================
-- NextTable Migration 010: RLS Hardening (2026-11-30)
-- ------------------------------------------------------------
-- Previously this lived in the repo root as security-fixes.sql
-- with the note "Run this tomorrow morning" — it was unclear
-- whether it had ever been applied to the live database.
-- These statements remove the old permissive "allow all"
-- policies that bypass organization filtering. The org-scoped
-- policies from 005_rls.sql remain in force.
--
-- Idempotent (DROP POLICY IF EXISTS). Run AFTER 009.
-- After running, the verification query at the bottom should
-- show ONLY *_org_* policies for the listed tables.
-- ============================================================

DROP POLICY IF EXISTS "Enable all access for categories" ON categories;
DROP POLICY IF EXISTS "Enable all access for floors" ON floors;
DROP POLICY IF EXISTS "Enable all access for order_items" ON order_items;
DROP POLICY IF EXISTS "Allow all operations on restaurant_settings" ON restaurant_settings;
DROP POLICY IF EXISTS "Allow all on stock_summary" ON stock_summary;
DROP POLICY IF EXISTS "Enable all access for tables" ON tables;
DROP POLICY IF EXISTS "Enable all access for menu_items" ON menu_items;
DROP POLICY IF EXISTS "Enable all access for orders" ON orders;

-- Make sure RLS is actually enabled on every tenant table
-- (a table with policies but RLS disabled is still wide open
-- for the roles the policies were meant to restrict).
ALTER TABLE organizations        ENABLE ROW LEVEL SECURITY;
ALTER TABLE floors               ENABLE ROW LEVEL SECURITY;
ALTER TABLE tables               ENABLE ROW LEVEL SECURITY;
ALTER TABLE categories           ENABLE ROW LEVEL SECURITY;
ALTER TABLE menu_items           ENABLE ROW LEVEL SECURITY;
ALTER TABLE restaurant_settings  ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoice_settings     ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders               ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items          ENABLE ROW LEVEL SECURITY;
ALTER TABLE reservations         ENABLE ROW LEVEL SECURITY;
ALTER TABLE suppliers            ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchases            ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_items       ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_movements      ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_summary        ENABLE ROW LEVEL SECURITY;

-- stock_summary policies: 005 created policies for every tenant
-- table EXCEPT this one. With RLS enabled and no policy, the
-- logged-in user's Stock page and Reports would read zero rows
-- (default deny). Mirror the standard org-scoped pattern.
DROP POLICY IF EXISTS "stock_summary_select" ON stock_summary;
CREATE POLICY "stock_summary_select" ON stock_summary FOR SELECT USING (organization_id = get_my_org_id() OR is_super_admin());
DROP POLICY IF EXISTS "stock_summary_insert" ON stock_summary;
CREATE POLICY "stock_summary_insert" ON stock_summary FOR INSERT WITH CHECK (organization_id = get_my_org_id());
DROP POLICY IF EXISTS "stock_summary_update" ON stock_summary;
CREATE POLICY "stock_summary_update" ON stock_summary FOR UPDATE USING (organization_id = get_my_org_id());
DROP POLICY IF EXISTS "stock_summary_delete" ON stock_summary;
CREATE POLICY "stock_summary_delete" ON stock_summary FOR DELETE USING (organization_id = get_my_org_id());

-- VERIFY (run manually after applying):
-- SELECT tablename, policyname, cmd FROM pg_policies
-- WHERE schemaname = 'public' ORDER BY tablename, policyname;
-- Expected: no policy with "all" / "Enable all" in its name.
