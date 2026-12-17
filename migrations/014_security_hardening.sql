-- ============================================================
-- NextTable Migration 014: P0 security hardening (2026-12-01)
-- ------------------------------------------------------------
-- Fixes four CONFIRMED audit findings. Run AFTER 013.
-- Idempotent: safe to re-run.
--
-- P0-A  Privilege escalation through public.users /
--       public.user_organizations. The 005 policies let any
--       authenticated user UPDATE their own users row with no
--       column restrictions (role, organization_id, is_active
--       were all self-editable — and get_my_org_id() reads
--       users.organization_id, so changing it moved the user
--       into another tenant), INSERT a profile into ANY
--       organization with role='owner', and insert/update
--       user_organizations rows with an arbitrary role.
--       RLS cannot restrict columns, so BEFORE triggers now
--       guard the protected columns for non-privileged
--       callers, and the UPDATE policies gain WITH CHECK.
--       Legitimate writers are unaffected: the staff API uses
--       the service role, onboarding uses SECURITY DEFINER
--       functions (owner context), seeds run as postgres,
--       and the browser only ever SELECTs its own users row
--       (AuthContext) or performs the self-registration
--       bootstrap insert into user_organizations for an
--       organization it owns (organizations.owner_id).
--
-- P0-A2 Deactivated staff kept data access: get_my_org_id()
--       and get_my_role() ignored users.is_active. Both now
--       require is_active = true, so deactivation takes
--       effect for data access immediately (existing tokens
--       still expire on their own schedule; the staff API
--       also bans the auth user, blocking refresh).
--
-- P0-B  complete_order_payment() is SECURITY DEFINER and no
--       migration ever revoked the default PUBLIC EXECUTE
--       grant (011/012 only ADDED grants). The function's
--       own org check is skipped when auth.uid() IS NULL,
--       i.e. for anonymous callers. Fixed in depth: EXECUTE
--       revoked from PUBLIC/anon, and the new function body
--       refuses unauthenticated calls outright (a JWT role
--       of service_role remains allowed for server-side use).
--
-- P0-C  Client-controlled billing amount: v2 trusted
--       p_final_total as the amount due and stored the
--       client-supplied discount verbatim. v3 (below)
--       computes the payable amount on the server from
--       trusted data — order_items price snapshots plus the
--       order's stored tax_amount — and applies the EXISTING
--       billing rules for discounts (percentage of the bill
--       base or fixed amount, capped at the bill base, as
--       computed by src/app/billing/page.tsx). Client-sent
--       p_discount_amount / p_final_total are now VALIDATED
--       against the server computation (0.01 tolerance for
--       float rounding) instead of being trusted; a mismatch
--       aborts the payment (NT004 / NT005). Split tenders,
--       change due, stock deduction, table release and the
--       already-paid guard behave exactly as in v2. If the
--       order row's stored total disagrees with the computed
--       base, the computed base wins and the discrepancy is
--       recorded in the activity log for audit.
-- ============================================================

-- ---------- P0-A: protected-column guards ----------

-- Caller detection for both guards: PostgREST stamps every
-- request with the request.jwt.claim.role GUC ('authenticated',
-- 'anon', 'service_role'). A SECURITY DEFINER guard cannot use
-- current_user (it would see the function owner), so the claim
-- is the reliable signal. With no claim (SQL editor, migrations,
-- seeds, definer-function internals) the postgres/service_role
-- execution context is privileged.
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
  -- Super admins manage staff through the admin tooling.
  IF public.is_super_admin() THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF TG_OP = 'INSERT' THEN
    -- No browser flow inserts into public.users directly:
    -- profiles are provisioned by the staff API (service
    -- role), the onboarding RPC (definer), or seed SQL.
    RAISE EXCEPTION 'direct profile creation is not allowed'
      USING ERRCODE = '42501';
  END IF;

  -- UPDATE: identity/privilege columns are immutable for
  -- non-privileged callers; name/email stay editable.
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

DROP TRIGGER IF EXISTS trg_guard_users_protected ON public.users;
CREATE TRIGGER trg_guard_users_protected
  BEFORE INSERT OR UPDATE ON public.users
  FOR EACH ROW EXECUTE FUNCTION public.guard_users_protected_columns();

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

  IF TG_OP = 'INSERT' THEN
    -- The one legitimate browser insert is self-registration:
    -- the caller adds THEMSELVES as owner of an organization
    -- they own (AuthContext signUp). Everything else is
    -- provisioning and must go through privileged paths.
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

DROP TRIGGER IF EXISTS trg_guard_user_orgs_protected ON public.user_organizations;
CREATE TRIGGER trg_guard_user_orgs_protected
  BEFORE INSERT OR UPDATE ON public.user_organizations
  FOR EACH ROW EXECUTE FUNCTION public.guard_user_orgs_protected_columns();

-- Defense in depth: UPDATE policies gain the WITH CHECK they
-- were missing (previously the USING clause doubled as the
-- check, which still allowed changing organization_id/role).
DROP POLICY IF EXISTS "users_update" ON public.users;
CREATE POLICY "users_update" ON public.users
  FOR UPDATE
  USING (auth_user_id = auth.uid() OR is_super_admin())
  WITH CHECK (auth_user_id = auth.uid() OR is_super_admin());

DROP POLICY IF EXISTS "user_orgs_update" ON public.user_organizations;
CREATE POLICY "user_orgs_update" ON public.user_organizations
  FOR UPDATE
  USING (organization_id = get_my_org_id() OR is_super_admin())
  WITH CHECK (organization_id = get_my_org_id() OR is_super_admin());

-- Self-registration: the app's sign-up flow (AuthContext) creates
-- an organization the caller owns, then their owner membership.
-- The 005 policies made that impossible (org_insert was
-- super-admin only; user_orgs_insert required an existing
-- profile). These NARROW exceptions allow creating only your
-- OWN tenant — joining or touching someone else's stays blocked
-- (and the triggers above still guard the role/org columns).
CREATE OR REPLACE FUNCTION public.is_my_owned_org(p_org_id UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public AS $$
  SELECT EXISTS (SELECT 1 FROM public.organizations o
                 WHERE o.id = p_org_id AND o.owner_id = auth.uid());
$$;

DROP POLICY IF EXISTS "org_insert" ON public.organizations;
CREATE POLICY "org_insert" ON public.organizations
  FOR INSERT
  WITH CHECK (is_super_admin() OR owner_id = auth.uid());

DROP POLICY IF EXISTS "user_orgs_insert" ON public.user_organizations;
CREATE POLICY "user_orgs_insert" ON public.user_organizations
  FOR INSERT
  WITH CHECK (
    organization_id = get_my_org_id()
    OR is_super_admin()
    OR (user_id = auth.uid() AND public.is_my_owned_org(organization_id))
  );

-- ---------- P0-A2: deactivated users lose data access ----------

CREATE OR REPLACE FUNCTION public.get_my_org_id()
RETURNS UUID LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public AS $$
  SELECT organization_id FROM public.users
  WHERE auth_user_id = auth.uid()
  AND is_active = true
  AND deleted_at IS NULL
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.get_my_role()
RETURNS TEXT LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public AS $$
  SELECT role FROM public.users
  WHERE auth_user_id = auth.uid()
  AND is_active = true
  AND deleted_at IS NULL
  LIMIT 1;
$$;

-- ---------- P0-B + P0-C: billing RPC v3 ----------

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

  -- P0-B: unauthenticated execution is refused outright.
  -- A caller is either a logged-in user (auth.uid() set) or
  -- the service role acting server-side (JWT role claim).
  IF auth.uid() IS NULL AND COALESCE(v_claim_role, '') <> 'service_role' THEN
    RAISE EXCEPTION 'authentication required' USING ERRCODE = '42501';
  END IF;

  -- Authorization for logged-in callers: the order's
  -- organization must be theirs. get_my_org_id() also
  -- requires an active profile (migration 014).
  IF auth.uid() IS NOT NULL
     AND NOT is_super_admin()
     AND get_my_org_id() IS DISTINCT FROM p_organization_id THEN
    RAISE EXCEPTION 'order does not belong to your organization' USING ERRCODE = '42501';
  END IF;

  -- Lock the order row: a concurrent second payment waits
  -- here, then sees status = 'paid' below and is rejected.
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

  -- P0-C: the payable amount is computed HERE, from trusted
  -- data: the order_items price snapshots (frozen when the
  -- order was taken) plus the order's stored tax_amount.
  -- The client-supplied totals are never trusted.
  SELECT COALESCE(SUM(oi.item_price * oi.quantity), 0), COUNT(*)
    INTO v_items_total, v_item_count
  FROM order_items oi
  WHERE oi.order_id = v_order.id
    AND oi.organization_id = p_organization_id;

  IF v_item_count > 0 THEN
    v_base := v_items_total + COALESCE(v_order.tax_amount, 0);
  ELSE
    -- Item-less orders (manual entries) fall back to the
    -- stored total; there is nothing more trusted to use.
    v_base := COALESCE(v_order.total, 0);
  END IF;

  -- Discount: existing billing rules (billing page), computed
  -- server-side. 'percentage' = % of the bill base, 'fixed' =
  -- flat amount; the result is capped at the bill base.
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
    -- A client-computed discount that disagrees with the
    -- server computation means a stale or tampered client.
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

  -- Resolve who is taking this payment (public.users row)
  SELECT id INTO v_paid_by FROM users
  WHERE auth_user_id = auth.uid() AND organization_id = p_organization_id
  LIMIT 1;

  -- Normalize tenders: split array, or single legacy method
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

  -- Record tenders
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

  -- Mark paid with the SERVER-computed amounts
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

  -- Stock deduction (unchanged from v1/v2)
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

  -- Release table
  IF v_order.table_id IS NOT NULL THEN
    UPDATE tables SET status = 'available', updated_at = v_now
    WHERE id = v_order.table_id AND organization_id = p_organization_id;
  END IF;

  -- Accountability log (stored_total recorded so a stored vs
  -- computed discrepancy stays auditable)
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

-- P0-B: close the default PUBLIC execute grant for good.
REVOKE EXECUTE ON FUNCTION public.complete_order_payment(UUID, UUID, TEXT, TEXT, NUMERIC, NUMERIC, NUMERIC, JSONB)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.complete_order_payment(UUID, UUID, TEXT, TEXT, NUMERIC, NUMERIC, NUMERIC, JSONB)
  TO authenticated, service_role;

-- The v1 (7-argument) signature was dropped in 012; revoke
-- defensively in case a database still carries it.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'complete_order_payment'
             AND pronargs = 7 AND pronamespace = 'public'::regnamespace) THEN
    EXECUTE 'REVOKE EXECUTE ON FUNCTION public.complete_order_payment(UUID, UUID, TEXT, TEXT, NUMERIC, NUMERIC, NUMERIC) FROM PUBLIC, anon';
  END IF;
END;
$$;

-- ============================================================
-- END 014
-- ============================================================
