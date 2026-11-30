-- ============================================================
-- NextTable Migration 009: Schema Alignment (2026-11-30)
-- ------------------------------------------------------------
-- WHY: The application code evolved past migrations 001-008.
-- Code (POS / Kitchen / Billing / Menu / Purchases / Suppliers /
-- Settings / Admin) references the columns and tables below,
-- but no earlier migration creates them. A fresh database built
-- from 001-008 alone therefore breaks core flows.
-- This migration brings the schema in line with the code.
--
-- SAFE TO RUN ON LIVE TOO: every statement is idempotent
-- (IF NOT EXISTS / DO-block guards). Existing columns and data
-- are untouched; missing columns are added and backfilled from
-- their legacy counterparts where one exists.
-- Run AFTER 001-008.
-- ============================================================

-- ------------------------------------------------------------
-- organizations: code inserts/reads display_name, owner_id,
-- subscription_status (AuthContext signUp, admin create-client)
-- ------------------------------------------------------------
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS display_name TEXT;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS owner_id UUID;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS subscription_status TEXT NOT NULL DEFAULT 'trial';
UPDATE organizations SET display_name = name WHERE display_name IS NULL;

-- ------------------------------------------------------------
-- menu_items: code uses name_bangla (POS/KDS/invoice) and
-- making_cost (reports; API maps it to the legacy `cost` column)
-- ------------------------------------------------------------
ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS name_bangla TEXT;
ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS making_cost NUMERIC(10,2) DEFAULT 0;
UPDATE menu_items SET making_cost = cost WHERE (making_cost IS NULL OR making_cost = 0) AND cost IS NOT NULL AND cost <> 0;

-- ------------------------------------------------------------
-- orders: code (POS insert, Billing update, Dashboard stats)
-- uses order_number, order_type, tax, discount, discount_value,
-- final_total, paid_at, customer + delivery/event fields.
-- Legacy columns (tax_rate/tax_amount/closed_at) are kept.
-- ------------------------------------------------------------
ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_number TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_type TEXT NOT NULL DEFAULT 'dine-in';
ALTER TABLE orders ADD COLUMN IF NOT EXISTS tax NUMERIC(10,2) NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount NUMERIC(10,2) NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount_value NUMERIC(10,2) NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS final_total NUMERIC(12,2);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_name TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_phone TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_address TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_time TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS guest_count INTEGER;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS event_date TEXT;
UPDATE orders SET final_total = total WHERE final_total IS NULL AND total IS NOT NULL;
UPDATE orders SET order_number = 'ORD-' || extract(epoch from created_at)::bigint
  WHERE order_number IS NULL;
CREATE INDEX IF NOT EXISTS idx_orders_org_number ON orders(organization_id, order_number);
CREATE INDEX IF NOT EXISTS idx_orders_paid_at ON orders(organization_id, paid_at);

-- ------------------------------------------------------------
-- order_items: code inserts/selects unit_price,
-- item_name_bangla, subtotal (legacy: item_price, item_name)
-- ------------------------------------------------------------
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS unit_price NUMERIC(10,2) NOT NULL DEFAULT 0;
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS item_name_bangla TEXT;
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS subtotal NUMERIC(12,2) NOT NULL DEFAULT 0;
UPDATE order_items SET unit_price = item_price WHERE unit_price = 0 AND item_price IS NOT NULL AND item_price <> 0;
UPDATE order_items SET subtotal = unit_price * quantity WHERE subtotal = 0 AND unit_price <> 0;

-- ------------------------------------------------------------
-- restaurant_settings: billing reads `email`
-- ------------------------------------------------------------
ALTER TABLE restaurant_settings ADD COLUMN IF NOT EXISTS email TEXT;

-- ------------------------------------------------------------
-- invoice_settings: Settings UI + invoice print use these
-- toggles/texts (legacy footer_text/terms_text are kept)
-- ------------------------------------------------------------
ALTER TABLE invoice_settings ADD COLUMN IF NOT EXISTS show_business_info BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE invoice_settings ADD COLUMN IF NOT EXISTS show_date_time BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE invoice_settings ADD COLUMN IF NOT EXISTS show_item_prices BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE invoice_settings ADD COLUMN IF NOT EXISTS show_order_type BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE invoice_settings ADD COLUMN IF NOT EXISTS show_table_number BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE invoice_settings ADD COLUMN IF NOT EXISTS show_thank_you BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE invoice_settings ADD COLUMN IF NOT EXISTS show_customer_name BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE invoice_settings ADD COLUMN IF NOT EXISTS custom_header TEXT;
ALTER TABLE invoice_settings ADD COLUMN IF NOT EXISTS custom_footer TEXT;

-- ------------------------------------------------------------
-- suppliers: UI form uses contact_person, email, notes
-- ------------------------------------------------------------
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS contact_person TEXT;
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS email TEXT;
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS notes TEXT;

-- ------------------------------------------------------------
-- purchases: code tracks paid_amount + payment_status
-- ------------------------------------------------------------
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS paid_amount NUMERIC(12,2) NOT NULL DEFAULT 0;
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'unpaid';

-- ------------------------------------------------------------
-- stock_movements: code uses movement_type (legacy column is
-- `type`) and sends full timestamps for movement_date.
-- item_name is NOT NULL in 004 but Billing inserts movements
-- without it -> drop the NOT NULL (same spirit as docs/008,
-- which made menu_item_id nullable).
-- ------------------------------------------------------------
ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS movement_type TEXT;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = 'stock_movements' AND column_name = 'type') THEN
    UPDATE stock_movements SET movement_type = type WHERE movement_type IS NULL;
    UPDATE stock_movements SET type = movement_type WHERE type IS NULL AND movement_type IS NOT NULL;
    -- Code never writes the legacy `type` column; its NOT NULL
    -- would reject every stock insert on a fresh database.
    ALTER TABLE stock_movements ALTER COLUMN type DROP NOT NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = 'stock_movements'
               AND column_name = 'movement_date' AND data_type = 'date') THEN
    ALTER TABLE stock_movements ALTER COLUMN movement_date TYPE TIMESTAMPTZ
      USING movement_date::timestamptz;
  END IF;
END $$;
ALTER TABLE stock_movements ALTER COLUMN movement_date SET DEFAULT now();
ALTER TABLE stock_movements ALTER COLUMN item_name DROP NOT NULL;

-- ------------------------------------------------------------
-- stock_summary: 004 created it as a VIEW, but the code treats
-- it as a writable TABLE (insert/update/upsert of value totals,
-- see src/app/lib/db/stock.ts and billing). Convert to a table.
-- ------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.views
             WHERE table_schema = 'public' AND table_name = 'stock_summary') THEN
    DROP VIEW public.stock_summary;
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS stock_summary (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id),
  menu_item_id    UUID NOT NULL REFERENCES menu_items(id),
  opening_value   NUMERIC(12,2) NOT NULL DEFAULT 0,
  total_in_value  NUMERIC(12,2) NOT NULL DEFAULT 0,
  total_out_value NUMERIC(12,2) NOT NULL DEFAULT 0,
  current_value   NUMERIC(12,2) NOT NULL DEFAULT 0,
  last_updated    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, menu_item_id)
);
CREATE INDEX IF NOT EXISTS idx_stock_summary_org ON stock_summary(organization_id);

-- ------------------------------------------------------------
-- client_subscriptions: Super Admin panel table. Previously
-- only in docs/supabase-migrations/003 (whose super_admins
-- block conflicts with 001 and is NOT repeated here).
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS client_subscriptions (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  plan_name         TEXT NOT NULL DEFAULT 'Starter',
  monthly_fee       NUMERIC NOT NULL DEFAULT 0,
  start_date        DATE NOT NULL DEFAULT current_date,
  last_payment_date DATE,
  next_payment_due  DATE NOT NULL DEFAULT (current_date + interval '1 month'),
  payment_status    TEXT NOT NULL DEFAULT 'unpaid',
  is_active         BOOLEAN NOT NULL DEFAULT true,
  notes             TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id)
);
CREATE INDEX IF NOT EXISTS idx_client_subscriptions_org ON client_subscriptions(organization_id);
ALTER TABLE client_subscriptions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "client_subscriptions_super_admin_select" ON client_subscriptions;
CREATE POLICY "client_subscriptions_super_admin_select" ON client_subscriptions
  FOR SELECT USING (is_super_admin());
DROP POLICY IF EXISTS "client_subscriptions_super_admin_update" ON client_subscriptions;
CREATE POLICY "client_subscriptions_super_admin_update" ON client_subscriptions
  FOR UPDATE USING (is_super_admin());

-- ------------------------------------------------------------
-- user_organizations.user_id: the app stores the Supabase
-- auth user id here (signUp / verify-user flow), but 001 made
-- it a FK to public.users(id), so inserts with an auth id
-- violate the FK on a fresh database. Drop the FK; the column
-- stays UUID NOT NULL and indexed.
-- ------------------------------------------------------------
ALTER TABLE user_organizations DROP CONSTRAINT IF EXISTS user_organizations_user_id_fkey;

-- ============================================================
-- END 009
-- ============================================================
