-- =====================================================================
-- NextTable migration 016 — kitchen-edit snapshot integrity,
-- canonical identity convention, migration-ordering rules
-- (Phase 1.2, 2026-12-01)
--
-- WHY THIS MIGRATION EXISTS
--   Migration 015 made order_items price/quantity immutable so the
--   billing source data could not be rewritten. But the kitchen's
--   legitimate edit workflow changes QUANTITIES of existing lines,
--   and the only safe way to support that without destroying price
--   snapshots is to let the row itself be updated: price columns
--   stay locked, quantity may change on UNPAID orders. The kitchen
--   page was refactored in the same phase to diff-based editing
--   (update/delete/insert per row) instead of delete-all +
--   re-insert, which would have re-priced historical lines at the
--   current menu price under 015's insert guard.
--
-- CANONICAL MIGRATION ORDER (binding)
--   Migrations apply STRICTLY in ascending numeric order, each
--   exactly once: 001 → 002 → … → 016. NEVER re-apply an older
--   migration after a newer one: 014 and 015 both define
--   complete_order_payment() and the profile guards, so re-running
--   014 after 015 SILENTLY DOWNGRADES the billing RPC to v3
--   (losing the NT006 role gate) and restores 014's guard bodies.
--   This was verified experimentally in tests/security (Phase H1).
--   Use tests/security/verify-deployment.sql to identify the
--   deployed function version before and after any migration run.
--
-- CANONICAL IDENTITY CONVENTION (binding for all code paths)
--   * auth.users.id            — the Supabase Auth UUID.
--   * public.users.id          — the profile row id; users.auth_user_id
--                                links the profile to the auth UUID.
--   * user_organizations.user_id — ALWAYS public.users.id (the
--     profile id). History: 001 created it as a FK to users(id),
--     but 009 DROPPED that FK because parts of the app (the staff
--     API, the old signUp) were writing auth UUIDs there. The
--     database therefore enforces NEITHER convention today — but
--     the login-critical reader, /api/verify-user, resolves
--     memberships by PROFILE id, so auth-UUID rows are silently
--     invisible to it (proven in tests/security Phase H5).
--     bootstrap_registration (015) and verify-user follow the
--     profile-id convention; the staff API was fixed in Phase 1.2
--     to write staffRow.id. Existing auth-UUID rows need the
--     backfill in the OPTIONAL section below; only after that
--     cleanup may the FK be restored.
--   * orders.paid_by           — public.users.id.
--   * get_my_org_id()/get_my_role() resolve through public.users
--     by auth_user_id and do not depend on user_organizations.
--
-- WHAT THIS MIGRATION CHANGES (database only)
--   1. guard_order_items_integrity() re-issued: identical to 015
--      except the UPDATE branch now permits quantity changes on
--      unpaid orders (quantity must remain > 0). Price, subtotal,
--      menu, order, organization columns remain immutable for
--      non-privileged callers; subtotal is maintained by recompute.
--   Everything else from 014/015 is untouched.
--
-- OPTIONAL BACKFILL (NOT executed — read before use)
--   For installations where user_organizations rows were written
--   with auth UUIDs (possible only where the FK was dropped or
--   never enforced), the repair is:
--
--     UPDATE user_organizations uo
--        SET user_id = u.id
--       FROM users u
--      WHERE uo.user_id = u.auth_user_id
--        AND NOT EXISTS (SELECT 1 FROM users p WHERE p.id = uo.user_id);
--
--   Run it only after inspecting the mismatches:
--     SELECT uo.* FROM user_organizations uo
--       JOIN users u ON u.auth_user_id = uo.user_id
--      WHERE NOT EXISTS (SELECT 1 FROM users p WHERE p.id = uo.user_id);
--   After the backfill (and after removing any duplicates it may
--   create where both conventions were written for the same user),
--   the dropped FK can optionally be restored:
--     ALTER TABLE user_organizations
--       ADD CONSTRAINT user_organizations_user_id_fkey
--       FOREIGN KEY (user_id) REFERENCES users(id);
-- =====================================================================

CREATE OR REPLACE FUNCTION public.guard_order_items_integrity()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_order_status text;
  v_order_org    uuid;
  v_menu_price   numeric;
BEGIN
  SELECT status, organization_id INTO v_order_status, v_order_org
    FROM public.orders WHERE id = COALESCE(NEW.order_id, OLD.order_id);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'order_items: parent order not found' USING ERRCODE = '23503';
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF public.is_privileged_writer() THEN RETURN OLD; END IF;
    IF v_order_status = 'paid' THEN
      RAISE EXCEPTION 'order_items: items of a paid order cannot be removed'
        USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
  END IF;

  -- NEW is present (INSERT / UPDATE)
  IF NEW.organization_id IS DISTINCT FROM v_order_org THEN
    RAISE EXCEPTION 'order_items: organization_id must match the parent order'
      USING ERRCODE = '42501';
  END IF;

  IF public.is_privileged_writer() THEN RETURN NEW; END IF;

  IF TG_OP = 'INSERT' THEN
    IF v_order_status = 'paid' THEN
      RAISE EXCEPTION 'order_items: cannot add items to a paid order'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.quantity IS NULL OR NEW.quantity <= 0 THEN
      RAISE EXCEPTION 'order_items: quantity must be positive' USING ERRCODE = '22023';
    END IF;
    IF NEW.menu_item_id IS NULL THEN
      RAISE EXCEPTION 'order_items: menu_item_id is required' USING ERRCODE = '22023';
    END IF;
    SELECT price INTO v_menu_price
      FROM public.menu_items
     WHERE id = NEW.menu_item_id AND organization_id = NEW.organization_id;
    IF v_menu_price IS NULL THEN
      RAISE EXCEPTION 'order_items: menu item not found in this organization'
        USING ERRCODE = '23503';
    END IF;
    NEW.item_price := v_menu_price;
    NEW.unit_price := v_menu_price;
    NEW.subtotal   := v_menu_price * NEW.quantity;
    RETURN NEW;
  END IF;

  -- UPDATE (non-privileged): identity and price columns immutable.
  -- Phase 1.2: quantity MAY change on unpaid orders — quantities are
  -- visible line items, prices stay snapshotted, and totals are
  -- recomputed from the locked prices, so money cannot be hidden.
  IF NEW.order_id       IS DISTINCT FROM OLD.order_id
     OR NEW.organization_id IS DISTINCT FROM OLD.organization_id
     OR NEW.menu_item_id IS DISTINCT FROM OLD.menu_item_id
     OR NEW.item_price   IS DISTINCT FROM OLD.item_price
     OR NEW.unit_price   IS DISTINCT FROM OLD.unit_price
     OR NEW.subtotal     IS DISTINCT FROM OLD.subtotal THEN
    RAISE EXCEPTION 'order_items: price and identity fields cannot be changed'
      USING ERRCODE = '42501';
  END IF;
  IF NEW.quantity IS DISTINCT FROM OLD.quantity THEN
    IF v_order_status = 'paid' THEN
      RAISE EXCEPTION 'order_items: items of a paid order cannot be changed'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.quantity IS NULL OR NEW.quantity <= 0 THEN
      RAISE EXCEPTION 'order_items: quantity must be positive' USING ERRCODE = '22023';
    END IF;
    -- keep the row's own subtotal consistent with the locked price
    NEW.subtotal := COALESCE(NULLIF(OLD.unit_price, 0), OLD.item_price) * NEW.quantity;
  END IF;
  RETURN NEW;
END;
$$;
