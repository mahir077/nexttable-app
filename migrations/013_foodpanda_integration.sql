-- ============================================================
-- NextTable Migration 013: Foodpanda-ready integration layer
-- (2026-11-30)
-- ------------------------------------------------------------
-- Foodpanda (Delivery Hero) has NO public self-serve API: POS
-- access is granted through their partner programme (NDA via
-- the local foodpanda contact, credential approval, staging
-- test, pilot). This migration builds everything that does NOT
-- depend on that approval, in Delivery Hero's documented
-- shapes, so go-live later is configuration, not a rewrite:
--
--   * orders.channel + external_order_id (idempotent intake)
--   * channel_settings   — per-restaurant channel config
--                          (remote/vendor id, secrets, on/off)
--   * channel_menu_map   — Foodpanda remote item id <-> our
--                          menu_items.id
--   * integration_outbox — status/availability events queued
--                          by triggers, sent by the dispatch
--                          API once credentials exist
--
-- Run AFTER 012.
-- ============================================================

-- ---------- orders: channel identity ----------
ALTER TABLE orders ADD COLUMN IF NOT EXISTS channel TEXT NOT NULL DEFAULT 'pos';
ALTER TABLE orders ADD COLUMN IF NOT EXISTS external_order_id TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS external_status TEXT;

-- One external order can only ever create ONE internal order
CREATE UNIQUE INDEX IF NOT EXISTS uq_orders_external
  ON orders (organization_id, channel, external_order_id)
  WHERE external_order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_orders_channel ON orders (organization_id, channel);

-- ---------- channel_settings ----------
CREATE TABLE IF NOT EXISTS channel_settings (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id),
  channel         TEXT NOT NULL DEFAULT 'foodpanda',
  remote_id       TEXT,                       -- vendor/remote id assigned by the channel
  is_enabled      BOOLEAN NOT NULL DEFAULT false,
  config          JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- config keys (set from Settings → Integrations):
  --   webhook_secret : HMAC secret for inbound order webhooks
  --   api_base       : Delivery Hero middleware base URL (when approved)
  --   api_username / api_secret : issued credentials (when approved)
  --   allow_unsigned : true only for local webhook testing
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, channel)
);
CREATE INDEX IF NOT EXISTS idx_channel_settings_remote ON channel_settings (channel, remote_id);
ALTER TABLE channel_settings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "channel_settings_select" ON channel_settings;
CREATE POLICY "channel_settings_select" ON channel_settings FOR SELECT
  USING (organization_id = get_my_org_id() AND (is_org_manager() OR is_super_admin()));
DROP POLICY IF EXISTS "channel_settings_write" ON channel_settings;
CREATE POLICY "channel_settings_write" ON channel_settings FOR ALL
  USING (organization_id = get_my_org_id() AND is_org_manager())
  WITH CHECK (organization_id = get_my_org_id() AND is_org_manager());

-- ---------- channel_menu_map ----------
CREATE TABLE IF NOT EXISTS channel_menu_map (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id),
  channel         TEXT NOT NULL DEFAULT 'foodpanda',
  remote_id       TEXT NOT NULL,              -- item id in the channel's catalog
  menu_item_id    UUID NOT NULL REFERENCES menu_items(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, channel, remote_id)
);
CREATE INDEX IF NOT EXISTS idx_channel_menu_map_item ON channel_menu_map (menu_item_id);
ALTER TABLE channel_menu_map ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "channel_menu_map_select" ON channel_menu_map;
CREATE POLICY "channel_menu_map_select" ON channel_menu_map FOR SELECT USING (organization_id = get_my_org_id() OR is_super_admin());
DROP POLICY IF EXISTS "channel_menu_map_write" ON channel_menu_map;
CREATE POLICY "channel_menu_map_write" ON channel_menu_map FOR ALL
  USING (organization_id = get_my_org_id() AND is_org_manager())
  WITH CHECK (organization_id = get_my_org_id() AND is_org_manager());

-- ---------- integration_outbox ----------
CREATE TABLE IF NOT EXISTS integration_outbox (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id),
  channel         TEXT NOT NULL DEFAULT 'foodpanda',
  event           TEXT NOT NULL,              -- 'order_status' | 'item_availability'
  payload         JSONB NOT NULL DEFAULT '{}'::jsonb,
  status          TEXT NOT NULL DEFAULT 'queued',  -- queued|sent|failed
  attempts        INTEGER NOT NULL DEFAULT 0,
  last_error      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at         TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_outbox_pending ON integration_outbox (status, created_at);
ALTER TABLE integration_outbox ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "integration_outbox_select" ON integration_outbox;
CREATE POLICY "integration_outbox_select" ON integration_outbox FOR SELECT
  USING (organization_id = get_my_org_id() AND (is_org_manager() OR is_super_admin()));

-- ---------- triggers: queue outbound events ----------
CREATE OR REPLACE FUNCTION public.enqueue_channel_order_status()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF NEW.channel <> 'pos' AND NEW.status IS DISTINCT FROM OLD.status THEN
    INSERT INTO integration_outbox (organization_id, channel, event, payload)
    VALUES (NEW.organization_id, NEW.channel, 'order_status',
            jsonb_build_object(
              'external_order_id', NEW.external_order_id,
              'order_id', NEW.id,
              'status', NEW.status
            ));
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_channel_order_status ON orders;
CREATE TRIGGER trg_channel_order_status
  AFTER UPDATE OF status ON orders
  FOR EACH ROW EXECUTE FUNCTION public.enqueue_channel_order_status();

CREATE OR REPLACE FUNCTION public.enqueue_channel_item_availability()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  m RECORD;
BEGIN
  IF NEW.is_available IS DISTINCT FROM OLD.is_available THEN
    FOR m IN
      SELECT channel, remote_id FROM channel_menu_map
      WHERE menu_item_id = NEW.id AND organization_id = NEW.organization_id
    LOOP
      INSERT INTO integration_outbox (organization_id, channel, event, payload)
      VALUES (NEW.organization_id, m.channel, 'item_availability',
              jsonb_build_object(
                'remote_id', m.remote_id,
                'menu_item_id', NEW.id,
                'is_available', NEW.is_available
              ));
    END LOOP;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_channel_item_availability ON menu_items;
CREATE TRIGGER trg_channel_item_availability
  AFTER UPDATE OF is_available ON menu_items
  FOR EACH ROW EXECUTE FUNCTION public.enqueue_channel_item_availability();

-- ============================================================
-- END 013
-- ============================================================
