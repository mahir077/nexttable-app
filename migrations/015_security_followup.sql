-- ============================================================
-- NextTable Migration 015: Phase 1.1 security follow-up (2026-12-01)
-- ------------------------------------------------------------
-- Closes the gaps found in review of migration 014.
-- Run AFTER 014. Idempotent: safe to re-run.
--
-- P0-1  public.super_admins had NO row-level security and no
--       policies at all (005 enabled RLS on 17 tables, this
--       was not one of them). With ordinary table privileges
--       any authenticated — or even anonymous — caller could
--       INSERT their own row and become platform super admin
--       (is_super_admin() reads this table). Reproduced in
--       tests/security Phase W1/W2. Fixed: RLS on, privileges
--       revoked from PUBLIC/anon/authenticated, service_role
--       keeps full access for server-side administration, and
--       is_super_admin() keeps working because it is
--       SECURITY DEFINER (owner context bypasses RLS).
--
-- P0-2  Migration 014 made the payment RPC compute the bill
--       from order_items + tax_amount, but those source rows
--       were still freely writable by any org member: item
--       prices could be rewritten (a 600 bill then settled
--       for 3 through the legitimate RPC — Phase W3),
--       tax_amount could be set to -550 (settled for 50 —
--       W6), orders could be flipped straight to 'paid' (W4),
--       negative items could be inserted even into PAID
--       orders (W5). Fixed with data guards:
--       * order_items: for non-privileged callers the price
--         is FORCED to the menu item's current price at
--         insert (trusted pricing), price/quantity/menu/order
--         columns are immutable afterwards, quantities must
--         be positive, the item's organization must match the
--         order's, and paid orders accept no item changes.
--       * orders: payment-owned columns (status -> 'paid',
--         final_total, discount*, tax*, payment_method,
--         paid_at, paid_by, channel fields) cannot be written
--         by non-privileged callers; paid orders are immutable
--         and cannot be deleted by them; subtotal/total are
--         recomputed from the items on every item change and
--         on any direct totals update, so client-sent totals
--         are never authoritative.
--       * menu_items: price/cost changes and menu-item
--         creation require owner/manager — the same roles the
--         app itself gives the Menu module to (Sidebar) — so
--         the "lower the menu price, order, restore" bypass
--         of the forced snapshot price is closed for staff.
--       * CHECK constraints (NOT VALID, so existing data can
--         never block the migration) reject negative amounts
--         for every writer, including server code.
--       Legitimate flows preserved by design: POS order
--       creation (prices equal menu prices already), kitchen
--       order edits (delete + re-insert items, status flow),
--       kitchen item status updates, table moves, order
--       rejection/cancellation, manager menu edits, the
--       Foodpanda webhook and staff API (service role), and
--       the payment RPC (which flags its own writes).
--
-- P0-3  complete_order_payment v4: the billing RPC now also
--       enforces the app's own billing roles. The Sidebar
--       gives Billing to owner/manager/cashier/staff only;
--       kitchen and waiter accounts could nevertheless settle
--       bills by calling the RPC directly (Phase W7). v4
--       rejects other roles with NT006. Super admins and the
--       service role are unaffected.
--
-- P1    Registration actually completes: AuthContext.signUp
--       created an organization and a membership but NEVER a
--       public.users profile, so get_my_org_id() returned
--       NULL and /api/verify-user answered isUser=false for
--       every self-registered owner (Phase W8). New
--       bootstrap_registration() RPC creates organization +
--       owner profile + membership atomically (idempotent),
--       signUp() now calls it, and 014's direct-insert policy
--       exceptions are reverted — provisioning goes through
--       the RPC or the service role, not raw client inserts.
--       The 014 guard functions are re-issued here with one
--       addition: a transaction-local provisioning flag that
--       only server-side definer functions can set.
-- ============================================================

-- ---------- shared caller helpers ----------

CREATE OR REPLACE FUNCTION public.is_privileged_writer()
RETURNS BOOLEAN
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_claim TEXT := current_setting('request.jwt.claim.role', true);
BEGIN
  IF v_claim = 'service_role' THEN RETURN true; END IF;
  IF (v_claim IS NULL OR v_claim = '')
     AND current_user IN ('postgres', 'service_role') THEN RETURN true; END IF;
  RETURN public.is_super_admin();
END;
$$;

CREATE OR REPLACE FUNCTION public.caller_flag(p_name TEXT)
RETURNS BOOLEAN
LANGUAGE sql STABLE
AS $$
  SELECT COALESCE(current_setting(p_name, true), '') = 'on';
$$;

-- ---------- P0-1: super_admins lockdown ----------

ALTER TABLE public.super_admins ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.super_admins FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.super_admins TO service_role;
-- No policies are created on purpose: with RLS enabled the
-- table is default-deny for every role except the owner
-- (postgres — used by is_super_admin()'s definer read and by
-- seed SQL) and service_role (granted above).

-- ---------- P0-2: order totals recompute ----------

CREATE OR REPLACE FUNCTION public.recompute_order_totals(p_order_id UUID)
RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_status TEXT;
  v_sub    NUMERIC;
  v_tax    NUMERIC;
  v_disc   NUMERIC;
  v_cnt    INTEGER;
BEGIN
  SELECT status, COALESCE(tax_amount, 0), COALESCE(discount_amount, 0)
    INTO v_status, v_tax, v_disc
  FROM public.orders WHERE id = p_order_id;
  IF NOT FOUND OR v_status = 'paid' THEN RETURN; END IF;

  SELECT COALESCE(SUM(COALESCE(NULLIF(oi.unit_price, 0), oi.item_price, 0) * oi.quantity), 0),
         COUNT(*)
    INTO v_sub, v_cnt
  FROM public.order_items oi WHERE oi.order_id = p_order_id;
  IF v_cnt = 0 THEN RETURN; END IF;

  PERFORM set_config('nexttable.recompute', 'on', true);
  UPDATE public.orders
     SET subtotal = v_sub,
         total = v_sub + v_tax - v_disc,
         updated_at = now()
   WHERE id = p_order_id;
  PERFORM set_config('nexttable.recompute', '', true);
END;
$$;

CREATE OR REPLACE FUNCTION public.trg_recompute_after_item_change()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  PERFORM public.recompute_order_totals(COALESCE(NEW.order_id, OLD.order_id));
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_order_items_recompute ON public.order_items;
CREATE TRIGGER trg_order_items_recompute
  AFTER INSERT OR UPDATE OR DELETE ON public.order_items
  FOR EACH ROW EXECUTE FUNCTION public.trg_recompute_after_item_change();

-- ---------- P0-2: orders guard ----------

CREATE OR REPLACE FUNCTION public.guard_orders_financial()
RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_sub NUMERIC;
  v_cnt INTEGER;
BEGIN
  IF public.is_privileged_writer()
     OR public.caller_flag('nexttable.payment_rpc')
     OR public.caller_flag('nexttable.recompute') THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status = 'paid' THEN
      RAISE EXCEPTION 'orders cannot be created as paid' USING ERRCODE = '42501';
    END IF;
    -- Payment-owned fields start empty; only the payment RPC
    -- may set them.
    NEW.paid_at := NULL;
    NEW.paid_by := NULL;
    NEW.payment_method := NULL;
    NEW.final_total := NULL;
    NEW.discount := 0;
    NEW.discount_amount := 0;
    NEW.discount_type := NULL;
    NEW.discount_value := 0;
    NEW.tax_amount := 0;
    NEW.tax_rate := 0;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF OLD.status = 'paid' THEN
      RAISE EXCEPTION 'paid orders cannot be deleted' USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
  END IF;

  -- UPDATE
  IF OLD.status = 'paid' THEN
    RAISE EXCEPTION 'paid orders are immutable' USING ERRCODE = '42501';
  END IF;
  IF NEW.status = 'paid' THEN
    RAISE EXCEPTION 'orders can only be marked paid through the payment function'
      USING ERRCODE = '42501';
  END IF;
  IF NEW.organization_id IS DISTINCT FROM OLD.organization_id
     OR NEW.tax_amount      IS DISTINCT FROM OLD.tax_amount
     OR NEW.tax_rate        IS DISTINCT FROM OLD.tax_rate
     OR NEW.discount_amount IS DISTINCT FROM OLD.discount_amount
     OR NEW.discount_type   IS DISTINCT FROM OLD.discount_type
     OR NEW.discount_value  IS DISTINCT FROM OLD.discount_value
     OR NEW.discount        IS DISTINCT FROM OLD.discount
     OR NEW.final_total     IS DISTINCT FROM OLD.final_total
     OR NEW.payment_method  IS DISTINCT FROM OLD.payment_method
     OR NEW.paid_at         IS DISTINCT FROM OLD.paid_at
     OR NEW.paid_by         IS DISTINCT FROM OLD.paid_by
     OR NEW.channel         IS DISTINCT FROM OLD.channel
     OR NEW.external_order_id IS DISTINCT FROM OLD.external_order_id THEN
    RAISE EXCEPTION 'protected order fields cannot be changed' USING ERRCODE = '42501';
  END IF;

  -- Totals are derived, never client-authored: if this order
  -- has items, override whatever subtotal/total was sent.
  SELECT COALESCE(SUM(COALESCE(NULLIF(oi.unit_price, 0), oi.item_price, 0) * oi.quantity), 0),
         COUNT(*)
    INTO v_sub, v_cnt
  FROM public.order_items oi WHERE oi.order_id = OLD.id;
  IF v_cnt > 0 THEN
    NEW.subtotal := v_sub;
    NEW.total := v_sub + COALESCE(OLD.tax_amount, 0) - COALESCE(OLD.discount_amount, 0);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_orders_financial ON public.orders;
CREATE TRIGGER trg_guard_orders_financial
  BEFORE INSERT OR UPDATE ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.guard_orders_financial();

DROP TRIGGER IF EXISTS trg_guard_orders_delete ON public.orders;
CREATE TRIGGER trg_guard_orders_delete
  BEFORE DELETE ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.guard_orders_financial();

-- ---------- P0-2: order_items guard ----------

CREATE OR REPLACE FUNCTION public.guard_order_items_integrity()
RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_order_id UUID := COALESCE(NEW.order_id, OLD.order_id);
  v_ostatus  TEXT;
  v_oorg     UUID;
  v_price    NUMERIC;
BEGIN
  SELECT status, organization_id INTO v_ostatus, v_oorg
  FROM public.orders WHERE id = v_order_id;

  IF TG_OP = 'INSERT' THEN
    IF NOT FOUND THEN
      RAISE EXCEPTION 'order not found' USING ERRCODE = 'P0002';
    END IF;
    IF NEW.organization_id IS DISTINCT FROM v_oorg THEN
      RAISE EXCEPTION 'item organization must match its order' USING ERRCODE = '42501';
    END IF;
    IF public.is_privileged_writer() OR public.caller_flag('nexttable.payment_rpc') THEN
      RETURN NEW;
    END IF;
    IF v_ostatus = 'paid' THEN
      RAISE EXCEPTION 'cannot add items to a paid order' USING ERRCODE = '42501';
    END IF;
    IF NEW.quantity IS NULL OR NEW.quantity <= 0 THEN
      RAISE EXCEPTION 'quantity must be positive' USING ERRCODE = '22023';
    END IF;
    IF NEW.menu_item_id IS NULL THEN
      RAISE EXCEPTION 'menu_item_id is required' USING ERRCODE = '22023';
    END IF;
    -- Trusted pricing: the snapshot is the menu item's price,
    -- whatever the client sent.
    SELECT price INTO v_price FROM public.menu_items
     WHERE id = NEW.menu_item_id AND organization_id = NEW.organization_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'menu item not found in this organization' USING ERRCODE = 'P0002';
    END IF;
    NEW.item_price := v_price;
    NEW.unit_price := v_price;
    NEW.subtotal := v_price * NEW.quantity;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF v_ostatus = 'paid'
       AND NOT (public.is_privileged_writer() OR public.caller_flag('nexttable.payment_rpc')) THEN
      RAISE EXCEPTION 'items of a paid order cannot be removed' USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
  END IF;

  -- UPDATE
  IF public.is_privileged_writer() OR public.caller_flag('nexttable.payment_rpc') THEN
    RETURN NEW;
  END IF;
  IF v_ostatus = 'paid' THEN
    RAISE EXCEPTION 'items of a paid order are immutable' USING ERRCODE = '42501';
  END IF;
  IF NEW.item_price      IS DISTINCT FROM OLD.item_price
     OR NEW.unit_price   IS DISTINCT FROM OLD.unit_price
     OR NEW.subtotal     IS DISTINCT FROM OLD.subtotal
     OR NEW.quantity     IS DISTINCT FROM OLD.quantity
     OR NEW.menu_item_id IS DISTINCT FROM OLD.menu_item_id
     OR NEW.order_id     IS DISTINCT FROM OLD.order_id
     OR NEW.organization_id IS DISTINCT FROM OLD.organization_id THEN
    RAISE EXCEPTION 'protected order item fields cannot be changed' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_order_items ON public.order_items;
CREATE TRIGGER trg_guard_order_items
  BEFORE INSERT OR UPDATE OR DELETE ON public.order_items
  FOR EACH ROW EXECUTE FUNCTION public.guard_order_items_integrity();

-- ---------- P0-2: menu price guard (Menu = owner/manager) ----------

CREATE OR REPLACE FUNCTION public.guard_menu_item_pricing()
RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF public.is_privileged_writer() THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF COALESCE(public.get_my_role(), '') NOT IN ('owner', 'manager') THEN
    IF TG_OP = 'INSERT' THEN
      RAISE EXCEPTION 'only owner/manager can create menu items' USING ERRCODE = '42501';
    END IF;
    IF NEW.price IS DISTINCT FROM OLD.price OR NEW.cost IS DISTINCT FROM OLD.cost THEN
      RAISE EXCEPTION 'only owner/manager can change menu prices' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_menu_item_pricing ON public.menu_items;
CREATE TRIGGER trg_guard_menu_item_pricing
  BEFORE INSERT OR UPDATE ON public.menu_items
  FOR EACH ROW EXECUTE FUNCTION public.guard_menu_item_pricing();

-- ---------- P0-2: amount sanity constraints (all writers) ----------

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'order_items_quantity_positive') THEN
    ALTER TABLE public.order_items
      ADD CONSTRAINT order_items_quantity_positive CHECK (quantity > 0) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'order_items_prices_nonneg') THEN
    ALTER TABLE public.order_items
      ADD CONSTRAINT order_items_prices_nonneg CHECK (item_price >= 0 AND unit_price >= 0) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_amounts_nonneg') THEN
    ALTER TABLE public.orders
      ADD CONSTRAINT orders_amounts_nonneg
      CHECK (COALESCE(subtotal, 0) >= 0 AND COALESCE(tax_amount, 0) >= 0 AND COALESCE(total, 0) >= 0) NOT VALID;
  END IF;
END;
$$;

-- ---------- P1: re-issue the 014 guards with a provisioning flag ----------

CREATE OR REPLACE FUNCTION public.guard_users_protected_columns()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_claim_role TEXT := current_setting('request.jwt.claim.role', true);
BEGIN
  IF v_claim_role = 'service_role' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF (v_claim_role IS NULL OR v_claim_role = '')
     AND current_user IN ('postgres', 'service_role') THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF public.is_super_admin() THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  -- Server-side provisioning (bootstrap_registration) only.
  IF public.caller_flag('nexttable.provisioning') THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF TG_OP = 'INSERT' THEN
    RAISE EXCEPTION 'direct profile creation is not allowed'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.organization_id IS DISTINCT FROM OLD.organization_id
     OR NEW.role          IS DISTINCT FROM OLD.role
     OR NEW.auth_user_id  IS DISTINCT FROM OLD.auth_user_id
     OR NEW.is_active     IS DISTINCT FROM OLD.is_active
     OR NEW.deleted_at    IS DISTINCT FROM OLD.deleted_at THEN
    RAISE EXCEPTION 'protected profile fields cannot be changed'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.guard_user_orgs_protected_columns()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_claim_role TEXT := current_setting('request.jwt.claim.role', true);
BEGIN
  IF v_claim_role = 'service_role' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF (v_claim_role IS NULL OR v_claim_role = '')
     AND current_user IN ('postgres', 'service_role') THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF public.is_super_admin() THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF public.caller_flag('nexttable.provisioning') THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.user_id = auth.uid()
       AND EXISTS (SELECT 1 FROM public.organizations o
                   WHERE o.id = NEW.organization_id
                     AND o.owner_id = auth.uid()) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'direct membership creation is not allowed'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.organization_id IS DISTINCT FROM OLD.organization_id
     OR NEW.user_id         IS DISTINCT FROM OLD.user_id
     OR NEW.role            IS DISTINCT FROM OLD.role
     OR NEW.is_active       IS DISTINCT FROM OLD.is_active THEN
    RAISE EXCEPTION 'protected membership fields cannot be changed'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

-- ---------- P1: provisioning RPC + revert 014 policy exceptions ----------

CREATE OR REPLACE FUNCTION public.bootstrap_registration(
  p_org_name    TEXT,
  p_owner_name  TEXT,
  p_owner_email TEXT
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_uid     UUID := auth.uid();
  v_org     UUID;
  v_profile UUID;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'authentication required' USING ERRCODE = '42501';
  END IF;

  -- Idempotent: an existing profile means registration is done.
  SELECT organization_id INTO v_org FROM public.users
   WHERE auth_user_id = v_uid AND deleted_at IS NULL
   LIMIT 1;
  IF v_org IS NOT NULL THEN
    RETURN v_org;
  END IF;

  IF COALESCE(trim(p_org_name), '') = '' THEN
    RAISE EXCEPTION 'organization name is required' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('nexttable.provisioning', 'on', true);

  INSERT INTO public.organizations (name, display_name, owner_id, subscription_status, is_active)
  VALUES (p_org_name, p_org_name, v_uid, 'trial', true)
  RETURNING id INTO v_org;

  INSERT INTO public.users (auth_user_id, organization_id, name, email, role, is_active)
  VALUES (v_uid, v_org, NULLIF(trim(COALESCE(p_owner_name, '')), ''),
          NULLIF(trim(COALESCE(p_owner_email, '')), ''), 'owner', true)
  RETURNING id INTO v_profile;

  INSERT INTO public.user_organizations (user_id, organization_id, role, is_active)
  VALUES (v_profile, v_org, 'owner', true);

  PERFORM set_config('nexttable.provisioning', '', true);
  RETURN v_org;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.bootstrap_registration(TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bootstrap_registration(TEXT, TEXT, TEXT) TO authenticated, service_role;

-- Provisioning now goes through bootstrap_registration() (or
-- the service role), so the direct-insert exceptions added in
-- 014 are removed again.
DROP POLICY IF EXISTS "org_insert" ON public.organizations;
CREATE POLICY "org_insert" ON public.organizations
  FOR INSERT WITH CHECK (is_super_admin());

DROP POLICY IF EXISTS "user_orgs_insert" ON public.user_organizations;
CREATE POLICY "user_orgs_insert" ON public.user_organizations
  FOR INSERT WITH CHECK (organization_id = get_my_org_id() OR is_super_admin());

-- ---------- P0-3: billing RPC v4 (role gate + payment flag) ----------

CREATE OR REPLACE FUNCTION public.complete_order_payment(
  p_organization_id UUID,
  p_order_id        UUID,
  p_payment_method  TEXT    DEFAULT NULL,
  p_discount_type   TEXT    DEFAULT NULL,
  p_discount_value  NUMERIC DEFAULT 0,
  p_discount_amount NUMERIC DEFAULT 0,
  p_final_total     NUMERIC DEFAULT NULL,
  p_payments        JSONB   DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_order       orders%ROWTYPE;
  v_item        RECORD;
  v_cost        NUMERIC;
  v_out         NUMERIC;
  v_total_deducted NUMERIC := 0;
  v_now         TIMESTAMPTZ := now();
  v_items_total NUMERIC := 0;
  v_item_count  INTEGER := 0;
  v_base        NUMERIC;
  v_discount    NUMERIC := 0;
  v_required    NUMERIC;
  v_paid        NUMERIC := 0;
  v_change      NUMERIC := 0;
  v_tender      JSONB;
  v_methods     TEXT;
  v_paid_by     UUID;
  v_claim_role  TEXT := current_setting('request.jwt.claim.role', true);
BEGIN
  IF p_organization_id IS NULL OR p_order_id IS NULL THEN
    RAISE EXCEPTION 'organization_id and order_id are required' USING ERRCODE = '22023';
  END IF;

  IF auth.uid() IS NULL AND COALESCE(v_claim_role, '') <> 'service_role' THEN
    RAISE EXCEPTION 'authentication required' USING ERRCODE = '42501';
  END IF;

  IF auth.uid() IS NOT NULL
     AND NOT is_super_admin()
     AND get_my_org_id() IS DISTINCT FROM p_organization_id THEN
    RAISE EXCEPTION 'order does not belong to your organization' USING ERRCODE = '42501';
  END IF;

  -- P0-3: billing is an owner/manager/cashier/staff function in
  -- the app's own role model (Sidebar). Kitchen and waiter
  -- accounts cannot settle bills, even by calling directly.
  IF auth.uid() IS NOT NULL AND NOT is_super_admin() THEN
    IF COALESCE(get_my_role(), '') NOT IN ('owner', 'manager', 'cashier', 'staff') THEN
      RAISE EXCEPTION 'your role cannot take payments' USING ERRCODE = 'NT006';
    END IF;
  END IF;

  -- From here on this transaction IS the payment path; the
  -- order guards let its writes through.
  PERFORM set_config('nexttable.payment_rpc', 'on', true);

  SELECT * INTO v_order
  FROM orders
  WHERE id = p_order_id AND organization_id = p_organization_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'order not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_order.status = 'paid' THEN
    RAISE EXCEPTION 'order already paid' USING ERRCODE = 'NT001';
  END IF;
  IF v_order.status = 'cancelled' THEN
    RAISE EXCEPTION 'order is cancelled' USING ERRCODE = 'NT002';
  END IF;

  SELECT COALESCE(SUM(COALESCE(NULLIF(oi.unit_price, 0), oi.item_price, 0) * oi.quantity), 0), COUNT(*)
    INTO v_items_total, v_item_count
  FROM order_items oi
  WHERE oi.order_id = v_order.id
    AND oi.organization_id = p_organization_id;

  IF v_item_count > 0 THEN
    v_base := v_items_total + COALESCE(v_order.tax_amount, 0);
  ELSE
    v_base := COALESCE(v_order.total, 0);
  END IF;

  IF p_discount_type IS NOT NULL AND p_discount_type <> 'none' THEN
    IF p_discount_type = 'percentage' THEN
      IF COALESCE(p_discount_value, 0) < 0 OR p_discount_value > 100 THEN
        RAISE EXCEPTION 'discount percentage out of range' USING ERRCODE = '22023';
      END IF;
      v_discount := ROUND(v_base * COALESCE(p_discount_value, 0) / 100, 2);
    ELSIF p_discount_type = 'fixed' THEN
      IF COALESCE(p_discount_value, 0) < 0 THEN
        RAISE EXCEPTION 'discount amount cannot be negative' USING ERRCODE = '22023';
      END IF;
      v_discount := COALESCE(p_discount_value, 0);
    ELSE
      RAISE EXCEPTION 'unknown discount type' USING ERRCODE = '22023';
    END IF;
    IF v_discount > v_base THEN
      v_discount := v_base;
    END IF;
    IF p_discount_amount IS NOT NULL
       AND ABS(COALESCE(p_discount_amount, 0) - v_discount) > 0.01 THEN
      RAISE EXCEPTION 'discount mismatch: client %, server %', p_discount_amount, v_discount
        USING ERRCODE = 'NT004';
    END IF;
  END IF;

  v_required := v_base - v_discount;

  IF p_final_total IS NOT NULL AND ABS(p_final_total - v_required) > 0.01 THEN
    RAISE EXCEPTION 'final total mismatch: client %, server %', p_final_total, v_required
      USING ERRCODE = 'NT005';
  END IF;

  SELECT id INTO v_paid_by FROM users
  WHERE auth_user_id = auth.uid() AND organization_id = p_organization_id
  LIMIT 1;

  IF p_payments IS NOT NULL AND jsonb_array_length(p_payments) > 0 THEN
    FOR v_tender IN SELECT * FROM jsonb_array_elements(p_payments) LOOP
      IF COALESCE((v_tender->>'amount')::numeric, 0) <= 0 THEN
        RAISE EXCEPTION 'each payment amount must be positive' USING ERRCODE = '22023';
      END IF;
      v_paid := v_paid + (v_tender->>'amount')::numeric;
    END LOOP;
  ELSE
    IF p_payment_method IS NULL OR p_payment_method = '' THEN
      RAISE EXCEPTION 'payment_method is required' USING ERRCODE = '22023';
    END IF;
    v_paid := v_required;
  END IF;

  IF v_paid < v_required - 0.001 THEN
    RAISE EXCEPTION 'insufficient payment: received %, required %', v_paid, v_required
      USING ERRCODE = 'NT003';
  END IF;
  v_change := v_paid - v_required;

  IF p_payments IS NOT NULL AND jsonb_array_length(p_payments) > 0 THEN
    FOR v_tender IN SELECT * FROM jsonb_array_elements(p_payments) LOOP
      INSERT INTO order_payments (organization_id, order_id, method, amount, received_by)
      VALUES (p_organization_id, v_order.id,
              COALESCE(NULLIF(v_tender->>'method', ''), 'cash'),
              (v_tender->>'amount')::numeric, v_paid_by);
    END LOOP;
    SELECT string_agg(DISTINCT m, '+') INTO v_methods
    FROM (SELECT value->>'method' AS m FROM jsonb_array_elements(p_payments)) s;
  ELSE
    INSERT INTO order_payments (organization_id, order_id, method, amount, received_by)
    VALUES (p_organization_id, v_order.id, p_payment_method, v_required, v_paid_by);
    v_methods := p_payment_method;
  END IF;

  UPDATE orders SET
    status         = 'paid',
    payment_method = v_methods,
    paid_at        = v_now,
    paid_by        = v_paid_by,
    updated_at     = v_now,
    discount_type   = CASE WHEN p_discount_type IS NOT NULL AND p_discount_type <> 'none'
                           THEN p_discount_type ELSE discount_type END,
    discount_value  = CASE WHEN p_discount_type IS NOT NULL AND p_discount_type <> 'none'
                           THEN COALESCE(p_discount_value, 0) ELSE discount_value END,
    discount_amount = CASE WHEN p_discount_type IS NOT NULL AND p_discount_type <> 'none'
                           THEN v_discount ELSE discount_amount END,
    discount        = CASE WHEN p_discount_type IS NOT NULL AND p_discount_type <> 'none'
                           THEN v_discount ELSE discount END,
    final_total     = v_required
  WHERE id = v_order.id;

  FOR v_item IN
    SELECT oi.menu_item_id, oi.quantity, mi.cost
    FROM order_items oi
    LEFT JOIN menu_items mi ON mi.id = oi.menu_item_id
    WHERE oi.order_id = v_order.id
      AND oi.organization_id = p_organization_id
      AND oi.menu_item_id IS NOT NULL
  LOOP
    v_cost := COALESCE(v_item.cost, 0);
    v_out  := v_cost * COALESCE(v_item.quantity, 0);
    IF v_out = 0 THEN CONTINUE; END IF;

    INSERT INTO stock_movements (
      organization_id, menu_item_id, movement_type, quantity,
      unit_cost, total_value, reference_type, reference_id, movement_date, notes
    ) VALUES (
      p_organization_id, v_item.menu_item_id, 'sale', v_item.quantity,
      v_cost, v_out, 'order', v_order.id, v_now,
      'Sale - Order ' || COALESCE(v_order.order_number, v_order.id::text)
    );

    INSERT INTO stock_summary (
      organization_id, menu_item_id, total_in_value, total_out_value, current_value, last_updated
    ) VALUES (
      p_organization_id, v_item.menu_item_id, 0, v_out, 0, v_now
    )
    ON CONFLICT (organization_id, menu_item_id) DO UPDATE SET
      total_out_value = stock_summary.total_out_value + EXCLUDED.total_out_value,
      current_value   = GREATEST(0, stock_summary.current_value - EXCLUDED.total_out_value),
      last_updated    = v_now;

    v_total_deducted := v_total_deducted + v_out;
  END LOOP;

  IF v_order.table_id IS NOT NULL THEN
    UPDATE tables SET status = 'available', updated_at = v_now
    WHERE id = v_order.table_id AND organization_id = p_organization_id;
  END IF;

  INSERT INTO activity_logs (organization_id, user_id, action, entity, entity_id, details)
  VALUES (p_organization_id, v_paid_by, 'order.paid', 'order', v_order.id,
          jsonb_build_object(
            'order_number', v_order.order_number,
            'total', v_required,
            'stored_total', v_order.total,
            'computed_base', v_base,
            'discount', v_discount,
            'paid', v_paid,
            'change_due', v_change,
            'methods', v_methods
          ));

  RETURN jsonb_build_object(
    'success', true,
    'order_id', v_order.id,
    'order_number', v_order.order_number,
    'paid_at', v_now,
    'paid', v_paid,
    'change_due', v_change,
    'stock_deducted', v_total_deducted
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.complete_order_payment(UUID, UUID, TEXT, TEXT, NUMERIC, NUMERIC, NUMERIC, JSONB)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.complete_order_payment(UUID, UUID, TEXT, TEXT, NUMERIC, NUMERIC, NUMERIC, JSONB)
  TO authenticated, service_role;

-- ============================================================
-- END 015
-- ============================================================
