-- ============================================================
-- NextTable Migration 011: Atomic billing payment RPC (2026-11-30)
-- ------------------------------------------------------------
-- WHY: Billing used to complete a payment from the browser in
-- three separate steps: (1) update the order, (2) insert stock
-- movements + update stock_summary, (3) release the table.
-- Step 2 failures were swallowed (console.error only), so a
-- sale could complete with stock never deducted, two cashiers
-- could double-bill the same order and double-deduct stock,
-- and the read-then-write stock_summary update raced.
--
-- complete_order_payment() does all of it in ONE transaction:
--   * locks the order row (FOR UPDATE) and refuses to pay an
--     already-paid order -> no double billing, no double deduct
--   * marks the order paid (paid_at drives Dashboard stats)
--   * inserts one 'sale' stock movement per order item, priced
--     from menu_items.cost exactly as the old client code did
--   * upserts stock_summary atomically (no read-modify-write)
--   * releases the dine-in table
-- Any failure rolls the whole payment back.
--
-- Run AFTER 010.
-- ============================================================

CREATE OR REPLACE FUNCTION public.complete_order_payment(
  p_organization_id UUID,
  p_order_id        UUID,
  p_payment_method  TEXT,
  p_discount_type   TEXT    DEFAULT NULL,   -- 'percentage' | 'fixed' | NULL/'none'
  p_discount_value  NUMERIC DEFAULT 0,
  p_discount_amount NUMERIC DEFAULT 0,
  p_final_total     NUMERIC DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order          orders%ROWTYPE;
  v_item           RECORD;
  v_cost           NUMERIC;
  v_out            NUMERIC;
  v_total_deducted NUMERIC := 0;
  v_now            TIMESTAMPTZ := now();
BEGIN
  IF p_organization_id IS NULL OR p_order_id IS NULL THEN
    RAISE EXCEPTION 'organization_id and order_id are required' USING ERRCODE = '22023';
  END IF;
  IF p_payment_method IS NULL OR p_payment_method = '' THEN
    RAISE EXCEPTION 'payment_method is required' USING ERRCODE = '22023';
  END IF;

  -- Authorization: when called by a logged-in user (not the
  -- service role), the order's organization must be theirs.
  IF auth.uid() IS NOT NULL
     AND NOT is_super_admin()
     AND get_my_org_id() IS DISTINCT FROM p_organization_id THEN
    RAISE EXCEPTION 'order does not belong to your organization' USING ERRCODE = '42501';
  END IF;

  -- Lock the order row: a concurrent second payment waits here,
  -- then sees status = 'paid' below and is rejected.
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

  -- 1) Mark paid
  UPDATE orders SET
    status         = 'paid',
    payment_method = p_payment_method,
    paid_at        = v_now,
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

  -- 2) Stock deduction: one movement per item + atomic summary upsert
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
    IF v_out = 0 THEN
      CONTINUE;
    END IF;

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

  -- 3) Release the table (dine-in)
  IF v_order.table_id IS NOT NULL THEN
    UPDATE tables SET status = 'available', updated_at = v_now
    WHERE id = v_order.table_id AND organization_id = p_organization_id;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'order_id', v_order.id,
    'order_number', v_order.order_number,
    'paid_at', v_now,
    'stock_deducted', v_total_deducted
  );
END;
$$;

-- The browser (authenticated role) may call it; the function
-- itself enforces organization ownership above.
GRANT EXECUTE ON FUNCTION public.complete_order_payment(UUID, UUID, TEXT, TEXT, NUMERIC, NUMERIC, NUMERIC)
  TO authenticated, service_role;

-- ============================================================
-- END 011
-- ============================================================
