-- ============================================================
-- NextTable Migration 012: Staff roles, accountability,
-- split payments (2026-11-30)
-- ------------------------------------------------------------
-- 1) get_my_role() helper (users.role: owner|manager|cashier|
--    waiter|kitchen|staff).
-- 2) orders.paid_by — which staff member took the payment.
-- 3) order_payments — one row per tender, so a bill can be
--    split across cash/card/mobile (or several guests).
-- 4) activity_logs — who did what (payment completion is
--    logged by the RPC; the table is there for future events).
-- 5) complete_order_payment() v2 — accepts p_payments JSONB
--    [{method, amount}, ...], validates the tenders cover the
--    bill, records change due, sets paid_by, writes the
--    activity log. The v1 signature is dropped so there is
--    exactly one payment entry point.
-- Run AFTER 011.
-- ============================================================

-- ---------- helpers ----------
CREATE OR REPLACE FUNCTION public.get_my_role()
RETURNS TEXT LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT role FROM users
  WHERE auth_user_id = auth.uid()
  AND deleted_at IS NULL
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.is_org_manager()
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT COALESCE(get_my_role() IN ('owner', 'manager'), false);
$$;

-- ---------- paid_by ----------
ALTER TABLE orders ADD COLUMN IF NOT EXISTS paid_by UUID REFERENCES users(id);

-- ---------- order_payments ----------
CREATE TABLE IF NOT EXISTS order_payments (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id),
  order_id        UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  method          TEXT NOT NULL,             -- 'cash'|'card'|'mobile'|'online'
  amount          NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  received_by     UUID REFERENCES users(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_order_payments_org_order ON order_payments(organization_id, order_id);
ALTER TABLE order_payments ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "order_payments_select" ON order_payments;
CREATE POLICY "order_payments_select" ON order_payments FOR SELECT USING (organization_id = get_my_org_id() OR is_super_admin());
DROP POLICY IF EXISTS "order_payments_insert" ON order_payments;
CREATE POLICY "order_payments_insert" ON order_payments FOR INSERT WITH CHECK (organization_id = get_my_org_id());
DROP POLICY IF EXISTS "order_payments_delete" ON order_payments;
CREATE POLICY "order_payments_delete" ON order_payments FOR DELETE USING (organization_id = get_my_org_id() AND is_org_manager());

-- ---------- activity_logs ----------
CREATE TABLE IF NOT EXISTS activity_logs (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id),
  user_id         UUID REFERENCES users(id),
  action          TEXT NOT NULL,             -- e.g. 'order.paid'
  entity          TEXT,
  entity_id       UUID,
  details         JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_activity_logs_org_created ON activity_logs(organization_id, created_at DESC);
ALTER TABLE activity_logs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "activity_logs_select" ON activity_logs;
CREATE POLICY "activity_logs_select" ON activity_logs FOR SELECT
  USING (organization_id = get_my_org_id() AND (is_org_manager() OR is_super_admin()));
DROP POLICY IF EXISTS "activity_logs_insert" ON activity_logs;
CREATE POLICY "activity_logs_insert" ON activity_logs FOR INSERT WITH CHECK (organization_id = get_my_org_id());

-- ---------- complete_order_payment v2 ----------
DROP FUNCTION IF EXISTS public.complete_order_payment(UUID, UUID, TEXT, TEXT, NUMERIC, NUMERIC, NUMERIC);

CREATE OR REPLACE FUNCTION public.complete_order_payment(
  p_organization_id UUID,
  p_order_id        UUID,
  p_payment_method  TEXT    DEFAULT NULL,   -- legacy single tender
  p_discount_type   TEXT    DEFAULT NULL,
  p_discount_value  NUMERIC DEFAULT 0,
  p_discount_amount NUMERIC DEFAULT 0,
  p_final_total     NUMERIC DEFAULT NULL,
  p_payments        JSONB   DEFAULT NULL    -- [{method, amount}] split tenders
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order       orders%ROWTYPE;
  v_item        RECORD;
  v_cost        NUMERIC;
  v_out         NUMERIC;
  v_total_deducted NUMERIC := 0;
  v_now         TIMESTAMPTZ := now();
  v_required    NUMERIC;
  v_paid        NUMERIC := 0;
  v_change      NUMERIC := 0;
  v_tender      JSONB;
  v_method      TEXT;
  v_methods     TEXT;
  v_paid_by     UUID;
BEGIN
  IF p_organization_id IS NULL OR p_order_id IS NULL THEN
    RAISE EXCEPTION 'organization_id and order_id are required' USING ERRCODE = '22023';
  END IF;

  IF auth.uid() IS NOT NULL
     AND NOT is_super_admin()
     AND get_my_org_id() IS DISTINCT FROM p_organization_id THEN
    RAISE EXCEPTION 'order does not belong to your organization' USING ERRCODE = '42501';
  END IF;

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

  v_required := COALESCE(p_final_total, v_order.total, 0);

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

  -- Mark paid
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
                           THEN COALESCE(p_discount_amount, 0) ELSE discount_amount END,
    discount        = CASE WHEN p_discount_type IS NOT NULL AND p_discount_type <> 'none'
                           THEN COALESCE(p_discount_amount, 0) ELSE discount END,
    final_total     = CASE WHEN p_discount_type IS NOT NULL AND p_discount_type <> 'none'
                           THEN p_final_total ELSE COALESCE(final_total, total) END
  WHERE id = v_order.id;

  -- Stock deduction (unchanged from v1)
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

  -- Accountability log
  INSERT INTO activity_logs (organization_id, user_id, action, entity, entity_id, details)
  VALUES (p_organization_id, v_paid_by, 'order.paid', 'order', v_order.id,
          jsonb_build_object(
            'order_number', v_order.order_number,
            'total', v_required,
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

GRANT EXECUTE ON FUNCTION public.complete_order_payment(UUID, UUID, TEXT, TEXT, NUMERIC, NUMERIC, NUMERIC, JSONB)
  TO authenticated, service_role;

-- ============================================================
-- END 012
-- ============================================================
