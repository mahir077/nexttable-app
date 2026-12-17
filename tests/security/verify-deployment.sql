-- =====================================================================
-- NextTable — deployed-schema verification queries (Phase 1.2)
--
-- Run these against a database BEFORE and AFTER applying migrations
-- to prove which code is actually live. "The migration ran without
-- errors" is NOT evidence: re-applying migration 014 after 015 runs
-- cleanly yet silently downgrades the billing RPC from v4 to v3.
--
-- Canonical order: apply 001 → 016 strictly ascending, each once.
-- NEVER re-apply an older migration after a newer one.
-- =====================================================================

-- 1) Billing RPC version. v4 (migration 015) contains the NT006
--    billing-role gate; v3 (014) has NT004/NT005 but no NT006;
--    anything else predates the security work.
SELECT CASE
         WHEN prosrc LIKE '%NT006%' THEN 'v4 (015+) — EXPECTED'
         WHEN prosrc LIKE '%NT004%' THEN 'v3 (014) — DOWNGRADED or 015 not applied'
         ELSE 'v1/v2/unknown — INVESTIGATE BEFORE USE'
       END AS complete_order_payment_version
  FROM pg_proc
 WHERE proname = 'complete_order_payment';

-- 2) super_admins must have RLS enabled (015). Expect: true.
SELECT relname, relrowsecurity AS rls_enabled
  FROM pg_class
 WHERE relname = 'super_admins';

-- 3) Profile guards must carry the provisioning flag (015+).
--    Expect both rows: has_provisioning_flag = true.
--    false = 014 was re-applied after 015 (downgrade).
SELECT proname,
       prosrc LIKE '%nexttable.provisioning%' AS has_provisioning_flag
  FROM pg_proc
 WHERE proname IN ('guard_users_protected_columns',
                   'guard_user_orgs_protected_columns');

-- 4) bootstrap_registration grants. Expect authenticated +
--    service_role only — never PUBLIC or anon.
SELECT grantee, privilege_type
  FROM information_schema.routine_privileges
 WHERE routine_name = 'bootstrap_registration'
 ORDER BY grantee;

-- 5) complete_order_payment grants. Expect authenticated +
--    service_role only — never PUBLIC or anon.
SELECT grantee, privilege_type
  FROM information_schema.routine_privileges
 WHERE routine_name = 'complete_order_payment'
 ORDER BY grantee;

-- 6) Security triggers present (014/015/016). Expect 7 rows:
--    trg_users_protected_columns, trg_user_orgs_protected_columns,
--    trg_guard_orders_financial, trg_guard_orders_delete,
--    trg_guard_order_items, trg_order_items_recompute,
--    trg_guard_menu_item_pricing.
SELECT tgname
  FROM pg_trigger
 WHERE NOT tgisinternal
   AND tgname IN ('trg_users_protected_columns',
                  'trg_user_orgs_protected_columns',
                  'trg_guard_orders_financial',
                  'trg_guard_orders_delete',
                  'trg_guard_order_items',
                  'trg_order_items_recompute',
                  'trg_guard_menu_item_pricing')
 ORDER BY tgname;
