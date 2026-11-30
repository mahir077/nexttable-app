/**
 * NextTable — multi-tenant isolation test
 * ========================================
 * Run:  npm run test:isolation        (reads .env.local via --env-file)
 *
 * What it does:
 *   1. Uses the SERVICE ROLE key to create two throwaway auth users
 *      (Org A owner, Org B owner), two organizations, their
 *      public.users / user_organizations rows, and one menu item
 *      + one order per org.
 *   2. Signs in as each owner with the ANON key (exactly like the
 *      browser does) and asserts RLS isolation:
 *        - A sees A's menu items, and does NOT see B's
 *        - A sees A's orders, and does NOT see B's
 *        - A cannot INSERT a row into B's organization
 *        - A cannot UPDATE B's menu item
 *        - A cannot DELETE B's menu item
 *        - B sees B's own data (sanity: policies are not just
 *          "deny everything")
 *   3. Deletes everything it created (orgs, users, auth users).
 *
 * Required env (in .env.local):
 *   NEXT_PUBLIC_SUPABASE_URL
 *   NEXT_PUBLIC_SUPABASE_ANON_KEY
 *   SUPABASE_SERVICE_ROLE_KEY
 *
 * Exit code 0 = isolation holds. Exit code 1 = a check FAILED —
 * do not put client data on that database until it is fixed.
 */

const { createClient } = require('@supabase/supabase-js')

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL
const ANON = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
const SERVICE = process.env.SUPABASE_SERVICE_ROLE_KEY

if (!URL || !ANON || !SERVICE) {
  console.error('✗ Missing env. Need NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY in .env.local')
  process.exit(2)
}

const stamp = Date.now()
const PASS_A = `IsoTestA-${stamp}!`
const PASS_B = `IsoTestB-${stamp}!`
const EMAIL_A = `iso-test-a-${stamp}@example.com`
const EMAIL_B = `iso-test-b-${stamp}@example.com`

const admin = createClient(URL, SERVICE, { auth: { persistSession: false } })

let failures = 0
function check(name, ok, detail = '') {
  console.log(`${ok ? '✓' : '✗ FAIL'}  ${name}${detail ? ' — ' + detail : ''}`)
  if (!ok) failures++
}

async function main() {
  const created = { authIds: [], orgIds: [] }

  try {
    // ---------- setup (service role bypasses RLS) ----------
    const mkUser = async (email, password) => {
      const { data, error } = await admin.auth.admin.createUser({
        email, password, email_confirm: true,
      })
      if (error) throw new Error('createUser: ' + error.message)
      created.authIds.push(data.user.id)
      return data.user.id
    }
    const uidA = await mkUser(EMAIL_A, PASS_A)
    const uidB = await mkUser(EMAIL_B, PASS_B)

    const mkOrg = async (name) => {
      const { data, error } = await admin
        .from('organizations')
        .insert({ name, display_name: name, subscription_status: 'trial' })
        .select('id')
        .single()
      if (error) throw new Error('create org: ' + error.message)
      created.orgIds.push(data.id)
      return data.id
    }
    const orgA = await mkOrg(`ISO Test A ${stamp}`)
    const orgB = await mkOrg(`ISO Test B ${stamp}`)

    // public.users rows are what get_my_org_id() reads
    for (const [uid, org, email] of [[uidA, orgA, EMAIL_A], [uidB, orgB, EMAIL_B]]) {
      const { data: u, error: uErr } = await admin
        .from('users')
        .insert({ auth_user_id: uid, organization_id: org, email, role: 'owner' })
        .select('id')
        .single()
      if (uErr) throw new Error('create public.users: ' + uErr.message)
      const { error: uoErr } = await admin
        .from('user_organizations')
        .insert({ user_id: uid, organization_id: org, role: 'owner' })
      if (uoErr) throw new Error('create user_organizations: ' + uoErr.message)
      void u
    }

    const mkItem = async (org, name) => {
      const { data, error } = await admin
        .from('menu_items')
        .insert({ organization_id: org, name, price: 100, cost: 40 })
        .select('id')
        .single()
      if (error) throw new Error('create menu item: ' + error.message)
      return data.id
    }
    const itemA = await mkItem(orgA, `ISO Item A ${stamp}`)
    const itemB = await mkItem(orgB, `ISO Item B ${stamp}`)

    const mkOrder = async (org) => {
      const { data, error } = await admin
        .from('orders')
        .insert({ organization_id: org, order_number: `ISO-${stamp}-${org.slice(0, 4)}`, order_type: 'takeaway', status: 'pending', total: 100 })
        .select('id')
        .single()
      if (error) throw new Error('create order: ' + error.message)
      return data.id
    }
    await mkOrder(orgA)
    await mkOrder(orgB)

    // ---------- sign in as A (anon key, like the browser) ----------
    const clientA = createClient(URL, ANON, { auth: { persistSession: false } })
    const { error: signInErr } = await clientA.auth.signInWithPassword({ email: EMAIL_A, password: PASS_A })
    if (signInErr) throw new Error('signIn A: ' + signInErr.message)

    const { data: aItems } = await clientA.from('menu_items').select('id, organization_id')
    check('A sees own menu items', (aItems || []).some(i => i.id === itemA),
      `A got ${(aItems || []).length} item(s)`)
    check('A does NOT see B menu items', !(aItems || []).some(i => i.id === itemB))

    const { data: aOrders } = await clientA.from('orders').select('id, organization_id')
    check('A sees own orders only',
      (aOrders || []).length > 0 && (aOrders || []).every(o => o.organization_id === orgA),
      `A got ${(aOrders || []).length} order(s)`)

    const { error: insErr } = await clientA
      .from('menu_items')
      .insert({ organization_id: orgB, name: 'INTRUSION', price: 1 })
    check('A cannot INSERT into B org', !!insErr,
      insErr ? insErr.message : 'insert unexpectedly succeeded')

    const { data: updData } = await clientA
      .from('menu_items')
      .update({ name: 'HACKED' })
      .eq('id', itemB)
      .select('id')
    check('A cannot UPDATE B menu item', !(updData && updData.length),
      updData && updData.length ? 'update affected B row' : '')

    const { data: delData } = await clientA
      .from('menu_items')
      .delete()
      .eq('id', itemB)
      .select('id')
    check('A cannot DELETE B menu item', !(delData && delData.length))

    // ---------- sign in as B: sanity that B still sees its own data ----------
    const clientB = createClient(URL, ANON, { auth: { persistSession: false } })
    const { error: signInErrB } = await clientB.auth.signInWithPassword({ email: EMAIL_B, password: PASS_B })
    if (signInErrB) throw new Error('signIn B: ' + signInErrB.message)
    const { data: bItems } = await clientB.from('menu_items').select('id')
    check('B sees own menu item (policies are not deny-all)', (bItems || []).some(i => i.id === itemB))

    await clientA.auth.signOut()
    await clientB.auth.signOut()
  } finally {
    // ---------- cleanup ----------
    for (const org of created.orgIds) {
      await admin.from('menu_items').delete().eq('organization_id', org)
      await admin.from('orders').delete().eq('organization_id', org)
      await admin.from('user_organizations').delete().eq('organization_id', org)
      await admin.from('users').delete().eq('organization_id', org)
      await admin.from('organizations').delete().eq('id', org)
    }
    for (const id of created.authIds) {
      await admin.auth.admin.deleteUser(id)
    }
  }

  console.log(failures === 0
    ? '\n✅ ISOLATION OK — tenants cannot see or touch each other\'s data.'
    : `\n❌ ISOLATION BROKEN — ${failures} check(s) failed. Do NOT use this database for clients yet.`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error('✗ Test setup failed:', e.message)
  process.exit(2)
})
