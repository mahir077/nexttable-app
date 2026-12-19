-- ============================================================
-- Migration 019: NextTable + Client Website integration
-- organizations.slug (public storefront address, was missing —
-- create-client insert referenced it), website_enabled toggle.
-- Public menu/order go through server API routes (service role,
-- server-side pricing); no anon RLS opening.
-- ============================================================

ALTER TABLE organizations ADD COLUMN IF NOT EXISTS slug TEXT;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS website_enabled BOOLEAN NOT NULL DEFAULT false;

-- Backfill slugs from names, de-duplicated with a suffix
UPDATE organizations o
SET slug = sub.base || CASE WHEN sub.rn > 1 THEN '-' || sub.rn ELSE '' END
FROM (
  SELECT id,
         regexp_replace(lower(coalesce(nullif(display_name, ''), name)), '[^a-z0-9]+', '-', 'g') AS base,
         row_number() OVER (
           PARTITION BY regexp_replace(lower(coalesce(nullif(display_name, ''), name)), '[^a-z0-9]+', '-', 'g')
           ORDER BY created_at
         ) AS rn
  FROM organizations
) sub
WHERE o.id = sub.id AND (o.slug IS NULL OR o.slug = '');

CREATE UNIQUE INDEX IF NOT EXISTS organizations_slug_unique ON organizations (slug);

-- NextConnect-style safeguards (from NextSuite analysis):
-- delivery charge per restaurant; orders stay pending until the
-- restaurant confirms (auto_confirm OFF), prices server-side.
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS delivery_charge NUMERIC(10,2) NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_charge NUMERIC(10,2) NOT NULL DEFAULT 0;
