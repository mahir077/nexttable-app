-- ============================================================
-- NextTable Migration 017: Multi-branch support
-- ------------------------------------------------------------
-- A branch is its own organization (own orders/staff/stock/
-- reports) linked to the main restaurant via
-- parent_organization_id. The owner holds an 'owner' membership
-- in every branch and switches between them in the app.
--
-- Until now RLS pinned every user to users.organization_id
-- (get_my_org_id()), so a second org was unreachable. This
-- migration makes access membership-based:
--   my_org_ids()        -> every org the caller belongs to
--   my_role_for(org)    -> caller's role IN THAT org
--   is_org_manager_for  -> owner/manager in that org
-- and rewrites existing policies in place:
--   organization_id = get_my_org_id()
--     -> organization_id = ANY (public.my_org_ids())
--   id = get_my_org_id()           (organizations table)
--     -> id = ANY (public.my_org_ids())
--   is_org_manager()
--     -> public.is_org_manager_for(organization_id)
-- Staff with a single membership see exactly what they saw
-- before; cross-tenant access stays blocked.
--
-- create_branch() is the only way to add a branch: owner of
-- the parent org only, optionally copies floors/tables and
-- menu categories/items.
--
-- Apply AFTER 016, exactly once. Re-running is safe (policy
-- rewrite only touches policies still in the old form).
-- ============================================================

ALTER TABLE public.organizations
  ADD COLUMN IF NOT EXISTS parent_organization_id UUID
    REFERENCES public.organizations(id);

CREATE INDEX IF NOT EXISTS idx_organizations_parent
  ON public.organizations(parent_organization_id);

-- Every organization the caller can access: active memberships,
-- plus their profile org (legacy staff may lack a membership
-- row; their profile org must keep working exactly as before).
CREATE OR REPLACE FUNCTION public.my_org_ids()
RETURNS UUID[]
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT COALESCE(array_agg(DISTINCT org_id), ARRAY[]::UUID[])
  FROM (
    SELECT uo.organization_id AS org_id
    FROM public.users u
    JOIN public.user_organizations uo ON uo.user_id = u.id
    WHERE u.auth_user_id = auth.uid()
      AND u.is_active = true
      AND u.deleted_at IS NULL
      AND uo.is_active = true
    UNION
    SELECT u.organization_id
    FROM public.users u
    WHERE u.auth_user_id = auth.uid()
      AND u.is_active = true
      AND u.deleted_at IS NULL
  ) s;
$$;

-- Caller's role in one specific organization (membership first,
-- profile role when it is their profile org).
CREATE OR REPLACE FUNCTION public.my_role_for(p_organization_id UUID)
RETURNS TEXT
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT COALESCE(
    (SELECT uo.role
     FROM public.users u
     JOIN public.user_organizations uo ON uo.user_id = u.id
     WHERE u.auth_user_id = auth.uid()
       AND u.is_active = true
       AND u.deleted_at IS NULL
       AND uo.organization_id = p_organization_id
       AND uo.is_active = true
     LIMIT 1),
    (SELECT u.role
     FROM public.users u
     WHERE u.auth_user_id = auth.uid()
       AND u.is_active = true
       AND u.deleted_at IS NULL
       AND u.organization_id = p_organization_id
     LIMIT 1)
  );
$$;

CREATE OR REPLACE FUNCTION public.is_org_manager_for(p_organization_id UUID)
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT COALESCE(public.my_role_for(p_organization_id) IN ('owner', 'manager'), false);
$$;

REVOKE EXECUTE ON FUNCTION public.my_org_ids() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.my_role_for(UUID) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.is_org_manager_for(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.my_org_ids() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.my_role_for(UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_org_manager_for(UUID) TO authenticated, service_role;

-- Rewrite existing org-scoped policies to membership form.
DO $$
DECLARE
  p RECORD;
  v_qual TEXT;
  v_check TEXT;
  v_sql TEXT;
BEGIN
  FOR p IN
    SELECT policyname, tablename, qual, with_check
    FROM pg_policies
    WHERE schemaname = 'public'
      AND (COALESCE(qual, '') LIKE '%get_my_org_id%'
        OR COALESCE(with_check, '') LIKE '%get_my_org_id%'
        OR COALESCE(qual, '') LIKE '%is_org_manager()%'
        OR COALESCE(with_check, '') LIKE '%is_org_manager()%')
  LOOP
    v_qual := p.qual;
    v_check := p.with_check;
    IF v_qual IS NOT NULL THEN
      v_qual := replace(v_qual, 'organization_id = get_my_org_id()',
                        'organization_id = ANY (public.my_org_ids())');
      v_qual := replace(v_qual, 'id = get_my_org_id()',
                        'id = ANY (public.my_org_ids())');
      v_qual := replace(v_qual, 'is_org_manager()',
                        'public.is_org_manager_for(organization_id)');
    END IF;
    IF v_check IS NOT NULL THEN
      v_check := replace(v_check, 'organization_id = get_my_org_id()',
                         'organization_id = ANY (public.my_org_ids())');
      v_check := replace(v_check, 'id = get_my_org_id()',
                         'id = ANY (public.my_org_ids())');
      v_check := replace(v_check, 'is_org_manager()',
                         'public.is_org_manager_for(organization_id)');
    END IF;
    v_sql := format('ALTER POLICY %I ON public.%I', p.policyname, p.tablename);
    IF v_qual IS NOT NULL THEN
      v_sql := v_sql || format(' USING (%s)', v_qual);
    END IF;
    IF v_check IS NOT NULL THEN
      v_sql := v_sql || format(' WITH CHECK (%s)', v_check);
    END IF;
    EXECUTE v_sql;
  END LOOP;
END;
$$;

-- Menu price guard: role must be owner/manager IN THE ITEM'S org.
CREATE OR REPLACE FUNCTION public.guard_menu_item_pricing()
RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF public.is_privileged_writer() THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF COALESCE(public.my_role_for(NEW.organization_id), '') NOT IN ('owner', 'manager') THEN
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

-- Billing RPC: patch v4 org/role checks to membership form
DO $$
DECLARE
  def TEXT;
BEGIN
  def := pg_get_functiondef('public.complete_order_payment(uuid,uuid,text,text,numeric,numeric,numeric,jsonb)'::regprocedure);
  def := replace(def, 'get_my_org_id() IS DISTINCT FROM p_organization_id',
                      'NOT (p_organization_id = ANY (public.my_org_ids()))');
  def := replace(def, 'COALESCE(get_my_role(), ' || chr(39) || chr(39) || ')',
                      'COALESCE(public.my_role_for(p_organization_id), ' || chr(39) || chr(39) || ')');
  EXECUTE def;
END;
$$;

-- ---------- create_branch ----------
-- Owner of the parent organization creates a branch. The branch
-- is a fresh organization; the caller gets an 'owner' membership
-- in it. Optionally copies floors+tables and menu (categories +
-- items) from the parent so the branch can trade immediately.
CREATE OR REPLACE FUNCTION public.create_branch(
  p_parent_org_id UUID,
  p_branch_name   TEXT,
  p_copy_menu     BOOLEAN DEFAULT true
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_uid     UUID := auth.uid();
  v_profile UUID;
  v_branch  UUID;
  r         RECORD;
  v_new_id  UUID;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'authentication required' USING ERRCODE = '42501';
  END IF;
  IF COALESCE(trim(p_branch_name), '') = '' THEN
    RAISE EXCEPTION 'branch name is required' USING ERRCODE = '22023';
  END IF;
  IF COALESCE(public.my_role_for(p_parent_org_id), '') <> 'owner' THEN
    RAISE EXCEPTION 'only the owner can create a branch' USING ERRCODE = '42501';
  END IF;

  SELECT id INTO v_profile FROM public.users
   WHERE auth_user_id = v_uid AND is_active = true AND deleted_at IS NULL
   LIMIT 1;
  IF v_profile IS NULL THEN
    RAISE EXCEPTION 'profile not found' USING ERRCODE = '42501';
  END IF;

  PERFORM set_config('nexttable.provisioning', 'on', true);

  INSERT INTO public.organizations
    (name, display_name, owner_id, subscription_status, is_active, parent_organization_id)
  VALUES
    (trim(p_branch_name), trim(p_branch_name), v_uid, 'trial', true, p_parent_org_id)
  RETURNING id INTO v_branch;

  INSERT INTO public.user_organizations (user_id, organization_id, role, is_active)
  VALUES (v_profile, v_branch, 'owner', true);

  IF p_copy_menu THEN
    -- Floors + tables (status reset to available)
    CREATE TEMP TABLE tmp_floor_map (old_id UUID, new_id UUID) ON COMMIT DROP;
    FOR r IN
      SELECT * FROM public.floors
      WHERE organization_id = p_parent_org_id AND deleted_at IS NULL
    LOOP
      INSERT INTO public.floors (organization_id, name, display_order, is_active)
      VALUES (v_branch, r.name, r.display_order, r.is_active)
      RETURNING id INTO v_new_id;
      INSERT INTO tmp_floor_map VALUES (r.id, v_new_id);
    END LOOP;

    INSERT INTO public.tables
      (organization_id, floor_id, table_number, seats, status, is_active)
    SELECT v_branch, m.new_id, t.table_number, t.seats, 'available', t.is_active
    FROM public.tables t
    JOIN tmp_floor_map m ON m.old_id = t.floor_id
    WHERE t.organization_id = p_parent_org_id AND t.deleted_at IS NULL;

    -- Menu categories + items
    CREATE TEMP TABLE tmp_cat_map (old_id UUID, new_id UUID) ON COMMIT DROP;
    FOR r IN
      SELECT * FROM public.categories
      WHERE organization_id = p_parent_org_id AND deleted_at IS NULL
    LOOP
      INSERT INTO public.categories (organization_id, name, display_order, is_active)
      VALUES (v_branch, r.name, r.display_order, r.is_active)
      RETURNING id INTO v_new_id;
      INSERT INTO tmp_cat_map VALUES (r.id, v_new_id);
    END LOOP;

    INSERT INTO public.menu_items
      (organization_id, category_id, name, name_bangla, description,
       price, cost, making_cost, is_available, display_order, image_url)
    SELECT v_branch, m.new_id, i.name, i.name_bangla, i.description,
           i.price, i.cost, i.making_cost, i.is_available, i.display_order, i.image_url
    FROM public.menu_items i
    LEFT JOIN tmp_cat_map m ON m.old_id = i.category_id
    WHERE i.organization_id = p_parent_org_id AND i.deleted_at IS NULL;
  END IF;

  PERFORM set_config('nexttable.provisioning', '', true);
  RETURN v_branch;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.create_branch(UUID, TEXT, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_branch(UUID, TEXT, BOOLEAN) TO authenticated, service_role;
