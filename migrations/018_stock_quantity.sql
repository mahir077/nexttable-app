-- ============================================================
-- Migration 018: stock quantity truth
-- Sale deducts current_quantity (was value-only, and skipped
-- entirely when making cost was 0). Same billing RPC v4 body
-- otherwise — role gate NT006 etc. unchanged.
-- ============================================================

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
     AND NOT (p_organization_id = ANY (public.my_org_ids())) THEN
    RAISE EXCEPTION 'order does not belong to your organization' USING ERRCODE = '42501';
  END IF;

  -- P0-3: billing is an owner/manager/cashier/staff function in
  -- the app's own role model (Sidebar). Kitchen and waiter
  -- accounts cannot settle bills, even by calling directly.
  IF auth.uid() IS NOT NULL AND NOT is_super_admin() THEN
    IF COALESCE(public.my_role_for(p_organization_id), '') NOT IN ('owner', 'manager', 'cashier', 'staff') THEN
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

    INSERT INTO stock_movements (
      organization_id, menu_item_id, movement_type, quantity,
      unit_cost, total_value, reference_type, reference_id, movement_date, notes
    ) VALUES (
      p_organization_id, v_item.menu_item_id, 'sale', v_item.quantity,
      v_cost, v_out, 'order', v_order.id, v_now,
      'Sale - Order ' || COALESCE(v_order.order_number, v_order.id::text)
    );

    INSERT INTO stock_summary (
      organization_id, menu_item_id, current_quantity, total_in_value, total_out_value, current_value, last_updated
    ) VALUES (
      p_organization_id, v_item.menu_item_id, -COALESCE(v_item.quantity, 0), 0, v_out, 0, v_now
    )
    ON CONFLICT (organization_id, menu_item_id) DO UPDATE SET
      current_quantity = COALESCE(stock_summary.current_quantity, 0) - COALESCE(v_item.quantity, 0),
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
