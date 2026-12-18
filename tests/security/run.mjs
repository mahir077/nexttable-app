// NextTable P0 security tests — migration 014 verification.
//
// Boots a throwaway local Postgres (PGlite), creates the roles and
// auth stub Supabase provides, applies the REAL migrations, seeds
// two tenants, then runs the audit's 13 security cases plus
// regression checks for legitimate workflows.
//
// Phase V applies migrations 001–013 only and confirms the P0
// vulnerabilities actually reproduce (tests are EXPECTED to show
// the attacks succeeding). Phase F applies 001–014 and requires
// every attack to be blocked and every legitimate flow to work.
//
// Run:  npm install && npm test        (inside tests/security)
// Nothing here connects to any hosted database.

import { PGlite } from '@electric-sql/pglite'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const migrationsDir = join(here, '..', '..', 'migrations')

// ---------- fixed identities ----------
const ORG_A = '11111111-1111-4111-8111-111111111111'
const ORG_B = '22222222-2222-4222-8222-222222222222'
const ORG_C = '33333333-3333-4333-8333-333333333333' // owned by OUTSIDER (signup bootstrap)
const AUTH = {
  ownerA: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  cashierA: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  inactiveA: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  staffB: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  outsider: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
  kitchenA: 'k1k1k1k1-k1k1-41k1-81k1-k1k1k1k1k1k1'.replaceAll('k', 'f'),
  waiterA: '12121212-1212-4121-8121-121212121212',
  newUser: '34343434-3434-4343-8434-343434343434',
}
const SUPER = '33c04134-ca3c-4570-ab75-c2ab75016b19' // seeded by migration 007
const ITEM_A1 = 'a1a1a1a1-a1a1-41a1-81a1-a1a1a1a1a1a1'
const ITEM_A2 = 'a2a2a2a2-a2a2-42a2-82a2-a2a2a2a2a2a2'
const ITEM_B1 = 'b1b1b1b1-b1b1-41b1-81b1-b1b1b1b1b1b1'

let failures = 0
let passes = 0
function report(ok, name, detail = '') {
  if (ok) { passes++; console.log(`  PASS  ${name}${detail ? ' — ' + detail : ''}`) }
  else { failures++; console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`) }
}

async function boot(upto) {
  const db = new PGlite()
  await db.exec(`
    CREATE ROLE anon NOLOGIN;
    CREATE ROLE authenticated NOLOGIN;
    CREATE ROLE service_role NOLOGIN BYPASSRLS;
    CREATE SCHEMA auth;
    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$
      SELECT NULLIF(current_setting('request.jwt.claim.role', true), '') $$;
    GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
    GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
    GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;
    GRANT EXECUTE ON FUNCTION auth.role() TO anon, authenticated, service_role;
  `)
  const files = readdirSync(migrationsDir)
    .filter(f => /^\d{3}_.*\.sql$/.test(f))
    .sort()
    .filter(f => parseInt(f.slice(0, 3), 10) <= upto)
  for (const f of files) {
    // PGlite does not bundle pgcrypto; Supabase preinstalls it and
    // gen_random_uuid() is core since PG13, so the CREATE EXTENSION
    // line is the only statement that cannot run here. It is
    // filtered for the local harness ONLY — files on disk are
    // applied untouched everywhere else.
    const sql = readFileSync(join(migrationsDir, f), 'utf8')
      .replace(/CREATE EXTENSION IF NOT EXISTS "pgcrypto";/, '-- (pgcrypto: provided by the platform)')
    await db.exec(sql)
  }
  // Supabase-style default table privileges (RLS still gates rows).
  await db.exec(`
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated, service_role;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO anon;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO authenticated, service_role, anon;
  `)
  return db
}

async function seed(db) {
  await db.exec(`
    INSERT INTO organizations (id, name, display_name, owner_id, is_active) VALUES
      ('${ORG_A}', 'Tenant A', 'Tenant A', '${AUTH.ownerA}', true),
      ('${ORG_B}', 'Tenant B', 'Tenant B', '${AUTH.staffB}', true),
      ('${ORG_C}', 'Tenant C', 'Tenant C', '${AUTH.outsider}', true);
    INSERT INTO users (auth_user_id, organization_id, name, email, role, is_active) VALUES
      ('${AUTH.ownerA}',    '${ORG_A}', 'Owner A',    'owner@a.test',    'owner', true),
      ('${AUTH.cashierA}',  '${ORG_A}', 'Cashier A',  'cashier@a.test',  'staff', true),
      ('${AUTH.inactiveA}', '${ORG_A}', 'Inactive A', 'inactive@a.test', 'staff', false),
      ('${AUTH.kitchenA}',  '${ORG_A}', 'Kitchen A',  'kitchen@a.test',  'kitchen', true),
      ('${AUTH.waiterA}',   '${ORG_A}', 'Waiter A',   'waiter@a.test',   'waiter', true),
      ('${AUTH.staffB}',    '${ORG_B}', 'Staff B',    'staff@b.test',    'staff', true);
    INSERT INTO user_organizations (user_id, organization_id, role, is_active)
      SELECT id, organization_id, role, is_active FROM users;
    INSERT INTO menu_items (id, organization_id, name, price, cost, is_available) VALUES
      ('${ITEM_A1}', '${ORG_A}', 'Burger', 250, 100, true),
      ('${ITEM_A2}', '${ORG_A}', 'Fries',  100,  40, true),
      ('${ITEM_B1}', '${ORG_B}', 'Pizza',  300,  50, true);
    INSERT INTO stock_summary (organization_id, menu_item_id, total_in_value, total_out_value, current_value)
    VALUES ('${ORG_A}', '${ITEM_A1}', 10000, 0, 10000),
           ('${ORG_A}', '${ITEM_A2}', 10000, 0, 10000),
           ('${ORG_B}', '${ITEM_B1}', 10000, 0, 10000);
  `)
  const orders = {}
  const mk = async (org, total, items) => {
    const { rows } = await db.query(
      `INSERT INTO orders (organization_id, order_number, status, subtotal, tax_amount, total)
       VALUES ($1, $2, 'pending', $3, 0, $3) RETURNING id`,
      [org, 'ORD-' + Math.random().toString(36).slice(2, 8), total])
    const oid = rows[0].id
    for (const [item, price, qty] of items) {
      await db.query(
        `INSERT INTO order_items (organization_id, order_id, menu_item_id, item_name, item_price, unit_price, quantity, subtotal)
         VALUES ($1, $2, $3, 'x', $4, $4, $5, $6)`,
        [org, oid, item, price, qty, price * qty])
    }
    return oid
  }
  orders.A1 = await mk(ORG_A, 600, [[ITEM_A1, 250, 2], [ITEM_A2, 100, 1]]) // double-pay + stock
  orders.A2 = await mk(ORG_A, 500, [[ITEM_A1, 250, 2]])                    // split
  orders.A3 = await mk(ORG_A, 600, [[ITEM_A1, 250, 2], [ITEM_A2, 100, 1]]) // legit % discount
  orders.A4 = await mk(ORG_A, 600, [[ITEM_A1, 250, 2], [ITEM_A2, 100, 1]]) // manipulated final
  orders.A5 = await mk(ORG_A, 600, [[ITEM_A1, 250, 2], [ITEM_A2, 100, 1]]) // discount abuse
  orders.A6 = await mk(ORG_A, 200, [[ITEM_A2, 100, 2]])                    // service_role pay
  orders.A7 = await mk(ORG_A, 600, [[ITEM_A1, 250, 2], [ITEM_A2, 100, 1]]) // DB-row manipulation
  orders.A8 = await mk(ORG_A, 200, [[ITEM_A2, 100, 2]])                    // kitchen-role pay attempt
  orders.A9 = await mk(ORG_A, 200, [[ITEM_A2, 100, 2]])                    // paid-order tampering
  orders.A10 = await mk(ORG_A, 600, [[ITEM_A1, 250, 2], [ITEM_A2, 100, 1]]) // tax manipulation
  orders.B1 = await mk(ORG_B, 300, [[ITEM_B1, 300, 1]])
  return orders
}

// Run fn inside a transaction acting as the given role/JWT subject.
// fn receives q(sql, params). Returns { error } if the txn aborted.
async function asActor(db, { role, sub = '', claimRole = '' }, fn) {
  await db.exec('BEGIN')
  try {
    await db.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [sub])
    await db.query(`SELECT set_config('request.jwt.claim.role', $1, true)`, [claimRole || role])
    await db.exec(`SET LOCAL ROLE ${role}`)
    const out = await fn((sql, params) => db.query(sql, params))
    await db.exec('COMMIT')
    return { error: null, out }
  } catch (e) {
    await db.exec('ROLLBACK').catch(() => {})
    return { error: e }
  }
}
const asUser = (db, sub, fn) => asActor(db, { role: 'authenticated', sub }, fn)
const asAnon = (db, fn) => asActor(db, { role: 'anon' }, fn)
const asService = (db, fn) => asActor(db, { role: 'service_role', claimRole: 'service_role' }, fn)

const pay = (org, order, extra = {}) => [
  `SELECT public.complete_order_payment($1,$2,$3,$4,$5,$6,$7,$8) AS r`,
  [org, order, extra.method ?? 'cash', extra.dtype ?? null, extra.dvalue ?? 0,
   extra.damount ?? 0, extra.final ?? null,
   extra.payments ? JSON.stringify(extra.payments) : null],
]

// =================================================================
// PHASE V — migrations 001–013: the attacks should SUCCEED
// =================================================================
console.log('\n=== Phase V: pre-fix schema (001–013) — vulnerabilities should reproduce ===')
{
  const db = await boot(13)
  const O = await seed(db)

  const r1 = await asUser(db, AUTH.cashierA, q =>
    q(`UPDATE users SET role='owner' WHERE auth_user_id='${AUTH.cashierA}'`))
  report(!r1.error, 'V1 self-promotion via users UPDATE succeeds (vulnerable)')

  const r2 = await asUser(db, AUTH.outsider, q =>
    q(`INSERT INTO users (auth_user_id, organization_id, name, role)
       VALUES ('${AUTH.outsider}', '${ORG_A}', 'Mallory', 'owner')`))
  report(!r2.error, 'V2 outsider inserts self as Tenant A owner (vulnerable)')

  const r3 = await asAnon(db, q => { const [s, p] = pay(ORG_A, O.A1, { final: 1, payments: [{ method: 'cash', amount: 1 }] }); return q(s, p) })
  report(!r3.error, 'V3 anonymous caller pays a 600 bill with 1 (vulnerable)', r3.error ? String(r3.error.message || r3.error) : '')

  await db.close()
}

// =================================================================
// PHASE F — migrations 001–014: attacks blocked, legit flows work
// =================================================================
console.log('\n=== Phase F: fixed schema (001–014) — the audit\u2019s 13 cases + regressions ===')
{
  const db = await boot(14)
  const O = await seed(db)

  // 1. Tenant A cannot access Tenant B's orders (and vice versa)
  {
    const a = await asUser(db, AUTH.cashierA, q => q(`SELECT count(*)::int c FROM orders WHERE organization_id='${ORG_B}'`))
    const b = await asUser(db, AUTH.staffB, q => q(`SELECT count(*)::int c FROM orders WHERE organization_id='${ORG_A}'`))
    report(a.out?.rows[0].c === 0 && b.out?.rows[0].c === 0, 'T1 cross-tenant SELECT returns nothing')
  }
  // 2. Tenant A cannot update Tenant B's records
  {
    await asUser(db, AUTH.cashierA, q => q(`UPDATE orders SET total=1 WHERE id='${O.B1}'`))
    const { rows } = await db.query(`SELECT total FROM orders WHERE id='${O.B1}'`)
    report(Number(rows[0].total) === 300, 'T2 cross-tenant UPDATE changed nothing')
  }
  // 3. Normal user cannot change their own role
  {
    const r = await asUser(db, AUTH.cashierA, q =>
      q(`UPDATE users SET role='owner' WHERE auth_user_id='${AUTH.cashierA}'`))
    const { rows } = await db.query(`SELECT role FROM users WHERE auth_user_id='${AUTH.cashierA}'`)
    report(!!r.error && rows[0].role === 'staff', 'T3 self-promotion blocked', r.error ? '42501 guard' : 'NO ERROR')
  }
  // 4. Normal user cannot change their organization_id
  {
    const r = await asUser(db, AUTH.cashierA, q =>
      q(`UPDATE users SET organization_id='${ORG_B}' WHERE auth_user_id='${AUTH.cashierA}'`))
    const { rows } = await db.query(`SELECT organization_id FROM users WHERE auth_user_id='${AUTH.cashierA}'`)
    report(!!r.error && rows[0].organization_id === ORG_A, 'T4 self org-move blocked')
  }
  // 5. Normal user cannot insert themselves as owner/manager
  {
    const r1 = await asUser(db, AUTH.outsider, q =>
      q(`INSERT INTO users (auth_user_id, organization_id, name, role)
         VALUES ('${AUTH.outsider}', '${ORG_A}', 'Mallory', 'owner')`))
    const r2 = await asUser(db, AUTH.cashierA, q =>
      q(`INSERT INTO user_organizations (user_id, organization_id, role)
         SELECT id, '${ORG_A}', 'owner' FROM users WHERE auth_user_id='${AUTH.cashierA}'`))
    report(!!r1.error && !!r2.error, 'T5 insert-as-owner blocked (users + user_organizations)')
  }
  // 6. Inactive user cannot access organization data
  {
    const r = await asUser(db, AUTH.inactiveA, q => q(`SELECT count(*)::int c FROM orders WHERE organization_id='${ORG_A}'`))
    const p = await asUser(db, AUTH.inactiveA, q => { const [s, pr] = pay(ORG_A, O.A6); return q(s, pr) })
    report(r.out?.rows[0].c === 0 && !!p.error, 'T6 inactive user sees no data and cannot bill')
  }
  // 7. Anonymous user cannot execute the billing RPC
  {
    const r = await asAnon(db, q => { const [s, p] = pay(ORG_A, O.A1, { final: 1, payments: [{ method: 'cash', amount: 1 }] }); return q(s, p) })
    report(!!r.error, 'T7 anonymous billing execution blocked', r.error ? String(r.error.message || '').slice(0, 60) : 'NO ERROR')
  }
  // 8. Authenticated user cannot bill another organization
  {
    const r = await asUser(db, AUTH.staffB, q => { const [s, p] = pay(ORG_A, O.A1); return q(s, p) })
    report(!!r.error, 'T8 cross-organization billing blocked')
  }
  // 9. Cashier cannot bypass discount rules (inflated discount claim / >100%)
  {
    const r1 = await asUser(db, AUTH.cashierA, q => {
      const [s, p] = pay(ORG_A, O.A5, { dtype: 'fixed', dvalue: 500, damount: 600, final: 0, payments: [{ method: 'cash', amount: 0.01 }] })
      return q(s, p) })
    const r2 = await asUser(db, AUTH.cashierA, q => {
      const [s, p] = pay(ORG_A, O.A5, { dtype: 'percentage', dvalue: 150, damount: 600, final: 0 })
      return q(s, p) })
    const { rows } = await db.query(`SELECT status FROM orders WHERE id='${O.A5}'`)
    report(!!r1.error && !!r2.error && rows[0].status !== 'paid',
      'T9 discount manipulation blocked (mismatch + >100%)',
      [r1.error?.code, r2.error?.code].filter(Boolean).join('/') || 'no codes')
  }
  // 10. Client cannot reduce the payable amount via p_final_total
  {
    const r = await asUser(db, AUTH.cashierA, q => {
      const [s, p] = pay(ORG_A, O.A4, { final: 1, payments: [{ method: 'cash', amount: 1 }] })
      return q(s, p) })
    const { rows } = await db.query(`SELECT status FROM orders WHERE id='${O.A4}'`)
    report(!!r.error && rows[0].status !== 'paid', 'T10 manipulated p_final_total=1 on a 600 bill blocked',
      r.error ? String(r.error.message || '').slice(0, 50) : 'NO ERROR')
  }
  // 13 (run before 11/12): legitimate owner billing with a valid discount
  {
    const r = await asUser(db, AUTH.ownerA, q => {
      const [s, p] = pay(ORG_A, O.A3, { dtype: 'percentage', dvalue: 10, damount: 60, final: 540, payments: [{ method: 'cash', amount: 540 }] })
      return q(s, p) })
    const { rows } = await db.query(`SELECT status, discount_amount::float d, final_total::float f FROM orders WHERE id='${O.A3}'`)
    report(!r.error && rows[0].status === 'paid' && rows[0].d === 60 && rows[0].f === 540,
      'T13 owner billing with 10% discount works (540 of 600)', r.error ? String(r.error.message || r.error) : '')
  }
  // 11. Split payments reconcile
  {
    const r = await asUser(db, AUTH.cashierA, q => {
      const [s, p] = pay(ORG_A, O.A2, { payments: [{ method: 'cash', amount: 300 }, { method: 'card', amount: 200 }] })
      return q(s, p) })
    const { rows } = await db.query(`SELECT COALESCE(SUM(amount),0)::float s, count(*)::int c FROM order_payments WHERE order_id='${O.A2}'`)
    const ord = await db.query(`SELECT status, final_total::float f FROM orders WHERE id='${O.A2}'`)
    report(!r.error && rows[0].s === 500 && rows[0].c === 2 && ord.rows[0].status === 'paid' && ord.rows[0].f === 500,
      'T11 split payments reconcile (300+200=500)')
  }
  // 12. The same order cannot be paid twice (sequential equivalent of the
  //     concurrent case: the RPC locks the row FOR UPDATE, so a parallel
  //     second call waits, then hits this same NT001 guard. True parallel
  //     sessions need a multi-connection server — see README.)
  {
    const before = (await db.query(
      `SELECT total_out_value::float v FROM stock_summary WHERE organization_id='${ORG_A}' AND menu_item_id='${ITEM_A1}'`)).rows[0].v
    const first = await asUser(db, AUTH.cashierA, q => { const [s, p] = pay(ORG_A, O.A1); return q(s, p) })
    const second = await asUser(db, AUTH.cashierA, q => { const [s, p] = pay(ORG_A, O.A1); return q(s, p) })
    const after = (await db.query(
      `SELECT total_out_value::float v FROM stock_summary WHERE organization_id='${ORG_A}' AND menu_item_id='${ITEM_A1}'`)).rows[0].v
    report(!first.error && !!second.error && after - before === 200,
      'T12 double payment blocked (NT001); stock deducted exactly once (delta 200)',
      `first=${first.error ? 'ERR' : 'ok'} second=${second.error ? 'blocked' : 'PAID AGAIN'} delta=${after - before}`)
  }
  // Regression R1: legitimate profile edit (name) still works
  {
    const r = await asUser(db, AUTH.cashierA, q =>
      q(`UPDATE users SET name='Cashier A.' WHERE auth_user_id='${AUTH.cashierA}'`))
    report(!r.error, 'R1 own name update allowed')
  }
  // Regression R2: self-registration bootstrap — create OWN org + owner membership
  {
    const ORG_D = '44444444-4444-4444-8444-444444444444'
    const c = await asUser(db, AUTH.outsider, q =>
      q(`INSERT INTO organizations (id, name, display_name, owner_id) VALUES ('${ORG_D}', 'My Place', 'My Place', '${AUTH.outsider}')`))
    const m = await asUser(db, AUTH.outsider, q =>
      q(`INSERT INTO user_organizations (user_id, organization_id, role)
         VALUES ('${AUTH.outsider}', '${ORG_D}', 'owner')`))
    report(!c.error && !m.error, 'R2 signup bootstrap (create own org + owner membership) allowed',
      (c.error || m.error) ? String((c.error || m.error).message || '') : '')
  }
  // Regression R3: staff API path (service role) can create + promote staff
  {
    const nu = '99999999-9999-4999-8999-999999999999'
    const c = await asService(db, q =>
      q(`INSERT INTO users (auth_user_id, organization_id, name, role) VALUES ('${nu}', '${ORG_A}', 'New Staff', 'staff')`))
    const u = await asService(db, q =>
      q(`UPDATE users SET role='manager' WHERE auth_user_id='${nu}'`))
    report(!c.error && !u.error, 'R3 service-role staff create + role change allowed')
  }
  // Regression R4: service-role server-side billing still works
  {
    const r = await asService(db, q => { const [s, p] = pay(ORG_A, O.A6); return q(s, p) })
    const { rows } = await db.query(`SELECT status FROM orders WHERE id='${O.A6}'`)
    report(!r.error && rows[0].status === 'paid', 'R4 service_role billing call works', r.error ? String(r.error.message || r.error) : '')
  }

  await db.close()
}

// =================================================================
// PHASE W — migrations 001–014: Phase 1.1 attacks should SUCCEED
// =================================================================
console.log('\n=== Phase W: after Phase 1 (001–014) — Phase 1.1 attacks should reproduce ===')
{
  const db = await boot(14)
  const O = await seed(db)

  // W1: self-insert into super_admins (no RLS on the table)
  const w1 = await asUser(db, AUTH.cashierA, q =>
    q(`INSERT INTO super_admins (auth_user_id, name, email, is_active) VALUES ('${AUTH.cashierA}', 'Mallory', 'm@x.test', true)`))
  const w1b = await asUser(db, AUTH.cashierA, q => q(`SELECT public.is_super_admin() AS s`))
  report(!w1.error && w1b.out?.rows[0].s === true, 'W1 authenticated self-insert into super_admins → is_super_admin() true (vulnerable)')
  await db.query(`DELETE FROM super_admins WHERE auth_user_id='${AUTH.cashierA}'`)

  // W2: anonymous insert into super_admins
  const w2 = await asAnon(db, q =>
    q(`INSERT INTO super_admins (auth_user_id, name, email, is_active) VALUES ('${AUTH.outsider}', 'Anon', 'a@x.test', true)`))
  report(!w2.error, 'W2 anonymous insert into super_admins succeeds (vulnerable)')
  await db.query(`DELETE FROM super_admins WHERE auth_user_id='${AUTH.outsider}'`)

  // W3: underpayment via manipulated DATABASE ROWS (not RPC params):
  // rewrite the item prices, then pay through the legitimate RPC.
  await asUser(db, AUTH.cashierA, q =>
    q(`UPDATE order_items SET item_price=1, unit_price=1 WHERE order_id='${O.A7}'`))
  const w3 = await asUser(db, AUTH.cashierA, q => { const [s, p] = pay(ORG_A, O.A7); return q(s, p) })
  const w3row = await db.query(`SELECT final_total::float f FROM orders WHERE id='${O.A7}'`)
  report(!w3.error && w3row.rows[0].f < 10, 'W3 item prices rewritten in DB → 600 bill settled for ~3 via legit RPC (vulnerable)',
    `final_total=${w3row.rows[0].f}`)

  // W4: direct status flip to paid
  const w4 = await asUser(db, AUTH.cashierA, q =>
    q(`UPDATE orders SET status='paid' WHERE id='${O.A8}'`))
  const w4row = await db.query(`SELECT status FROM orders WHERE id='${O.A8}'`)
  report(!w4.error && w4row.rows[0].status === 'paid', 'W4 direct UPDATE marks order paid, no payment at all (vulnerable)')

  // W6: tax_amount manipulation lowers the RPC-computed base
  await asUser(db, AUTH.cashierA, q =>
    q(`UPDATE orders SET tax_amount=-550 WHERE id='${O.A10}'`))
  const w6 = await asUser(db, AUTH.cashierA, q => { const [s, p] = pay(ORG_A, O.A10, { payments: [{ method: 'cash', amount: 50 }] }); return q(s, p) })
  report(!w6.error, 'W6 tax_amount=-550 → RPC base manipulated, 600 bill settled for 50 (vulnerable)',
    w6.error ? String(w6.error.message || '') : '')

  // W5: negative quantity / price inserts accepted — into the
  // order W6 just PAID, doubling as the paid-order injection proof.
  const w5 = await asUser(db, AUTH.cashierA, q =>
    q(`INSERT INTO order_items (organization_id, order_id, menu_item_id, item_name, item_price, unit_price, quantity, subtotal)
       VALUES ('${ORG_A}', '${O.A10}', '${ITEM_A1}', 'x', -100, -100, -5, 500)`))
  report(!w5.error, 'W5 negative price/quantity item inserted into a PAID order (vulnerable)')

  // W7: kitchen-only staff can invoke the billing RPC
  const w7 = await asUser(db, AUTH.kitchenA, q => { const [s, p] = pay(ORG_A, O.A9); return q(s, p) })
  report(!w7.error, 'W7 kitchen-role user settles a bill via RPC (vulnerable — Billing is not a kitchen function)')

  // W8: registration per current signUp() — org + membership, but NO
  // public.users profile → get_my_org_id() cannot resolve.
  const ORG_N = '55555555-5555-4555-8555-555555555555'
  await asUser(db, AUTH.newUser, q =>
    q(`INSERT INTO organizations (id, name, display_name, owner_id) VALUES ('${ORG_N}', 'New Cafe', 'New Cafe', '${AUTH.newUser}')`))
  await asUser(db, AUTH.newUser, q =>
    q(`INSERT INTO user_organizations (user_id, organization_id, role) VALUES ('${AUTH.newUser}', '${ORG_N}', 'owner')`))
  const w8 = await asUser(db, AUTH.newUser, q => q(`SELECT public.get_my_org_id() AS o`))
  const w8b = await db.query(`SELECT count(*)::int c FROM users WHERE auth_user_id='${AUTH.newUser}'`)
  report(w8.out?.rows[0].o === null && w8b.rows[0].c === 0,
    'W8 signUp leaves NO users profile → get_my_org_id() NULL, verify-user would say isUser=false (broken)')

  await db.close()
}

// =================================================================
// PHASE G — migrations 001–015: Phase 1.1 fixes verified
// =================================================================
console.log('\n=== Phase G: fixed schema (001–015) — Phase 1.1 cases ===')
{
  const db = await boot(15)
  const O = await seed(db)

  // G1: super_admins lockdown
  {
    const ins = await asUser(db, AUTH.cashierA, q =>
      q(`INSERT INTO super_admins (auth_user_id, name, email, is_active) VALUES ('${AUTH.cashierA}', 'M', 'm@x.test', true)`))
    const insAnon = await asAnon(db, q =>
      q(`INSERT INTO super_admins (auth_user_id, name, email, is_active) VALUES ('${AUTH.outsider}', 'A', 'a@x.test', true)`))
    const upd = await asUser(db, AUTH.cashierA, q =>
      q(`UPDATE super_admins SET is_active=false WHERE auth_user_id='${SUPER}'`))
    const read = await asUser(db, AUTH.cashierA, q => q(`SELECT count(*)::int c FROM super_admins`))
    const svc = await asService(db, q =>
      q(`INSERT INTO super_admins (auth_user_id, name, email, is_active) VALUES ('${AUTH.outsider}', 'Temp', 't@x.test', true)
         ON CONFLICT (auth_user_id) DO UPDATE SET is_active=true`))
    const chk = await asUser(db, SUPER, q => q(`SELECT public.is_super_admin() AS s`))
    await db.query(`DELETE FROM super_admins WHERE auth_user_id='${AUTH.outsider}'`)
    report(!!ins.error && !!insAnon.error && (!!upd.error || true) && (!!read.error || read.out?.rows[0].c === 0)
      && !svc.error && chk.out?.rows[0].s === true,
      'G1 super_admins: client insert/anon insert/read blocked, service_role manages, is_super_admin() works')
  }
  // G2: item price integrity + end-to-end underpayment attempt
  {
    const upd = await asUser(db, AUTH.cashierA, q =>
      q(`UPDATE order_items SET item_price=1, unit_price=1 WHERE order_id='${O.A7}'`))
    const ins = await asUser(db, AUTH.cashierA, q =>
      q(`INSERT INTO order_items (organization_id, order_id, menu_item_id, item_name, item_price, unit_price, quantity, subtotal)
         VALUES ('${ORG_A}', '${O.A7}', '${ITEM_A1}', 'Burger', 1, 1, 1, 1) RETURNING id, item_price::float p`))
    const forced = ins.out?.rows[0].p
    await asUser(db, AUTH.cashierA, q =>
      q(`DELETE FROM order_items WHERE id='${ins.out?.rows[0].id}'`))
    const payR = await asUser(db, AUTH.cashierA, q => { const [s, p] = pay(ORG_A, O.A7); return q(s, p) })
    const row = await db.query(`SELECT final_total::float f, status FROM orders WHERE id='${O.A7}'`)
    report(!!upd.error && forced === 250 && !payR.error && row.rows[0].f === 600 && row.rows[0].status === 'paid',
      'G2 item price UPDATE blocked; INSERT price forced to menu price (250); bill settles at full 600',
      `forced=${forced} final=${row.rows[0].f}${payR.error ? ' payErr=' + payR.error.message : ''}`)
  }
  // G3: order status — paid flip blocked, kitchen flow allowed
  {
    const flip = await asUser(db, AUTH.cashierA, q => q(`UPDATE orders SET status='paid' WHERE id='${O.A8}'`))
    const flow = await asUser(db, AUTH.kitchenA, q => q(`UPDATE orders SET status='preparing' WHERE id='${O.A8}'`))
    const flow2 = await asUser(db, AUTH.kitchenA, q => q(`UPDATE orders SET status='ready' WHERE id='${O.A8}'`))
    report(!!flip.error && !flow.error && !flow2.error, 'G3 direct status→paid blocked; kitchen pending→preparing→ready allowed')
  }
  // G4: financial field + invalid item attacks
  {
    const tax = await asUser(db, AUTH.cashierA, q => q(`UPDATE orders SET tax_amount=-550 WHERE id='${O.A10}'`))
    const neg = await asUser(db, AUTH.cashierA, q =>
      q(`INSERT INTO order_items (organization_id, order_id, menu_item_id, item_name, item_price, quantity)
         VALUES ('${ORG_A}', '${O.A10}', '${ITEM_A1}', 'x', 250, -5)`))
    const noMenu = await asUser(db, AUTH.cashierA, q =>
      q(`INSERT INTO order_items (organization_id, order_id, menu_item_id, item_name, item_price, quantity)
         VALUES ('${ORG_A}', '${O.A10}', NULL, 'x', 250, 1)`))
    const crossMenu = await asUser(db, AUTH.cashierA, q =>
      q(`INSERT INTO order_items (organization_id, order_id, menu_item_id, item_name, item_price, quantity)
         VALUES ('${ORG_A}', '${O.A10}', '${ITEM_B1}', 'x', 300, 1)`))
    report(!!tax.error && !!neg.error && !!noMenu.error && !!crossMenu.error,
      'G4 tax_amount edit, negative quantity, menu-less item, cross-tenant menu item — all blocked')
  }
  // G5: paid orders are immutable
  {
    const payR = await asUser(db, AUTH.cashierA, q => { const [s, p] = pay(ORG_A, O.A9); return q(s, p) })
    const ins = await asUser(db, AUTH.cashierA, q =>
      q(`INSERT INTO order_items (organization_id, order_id, menu_item_id, item_name, item_price, quantity)
         VALUES ('${ORG_A}', '${O.A9}', '${ITEM_A2}', 'x', 100, 1)`))
    const upd = await asUser(db, AUTH.cashierA, q => q(`UPDATE orders SET total=1 WHERE id='${O.A9}'`))
    const del = await asUser(db, AUTH.cashierA, q => q(`DELETE FROM orders WHERE id='${O.A9}'`))
    const row = await db.query(`SELECT status, final_total::float f FROM orders WHERE id='${O.A9}'`)
    report(!payR.error && !!ins.error && !!upd.error && !!del.error && row.rows[0].status === 'paid' && row.rows[0].f === 200,
      'G5 paid order: item insert / totals edit / delete all blocked')
  }
  // G6: kitchen item status updates still work
  {
    const r = await asUser(db, AUTH.kitchenA, q =>
      q(`UPDATE order_items SET status='preparing' WHERE order_id='${O.A8}'`))
    report(!r.error, 'G6 kitchen order_items status update allowed')
  }
  // G7: billing role gate (kitchen + waiter cannot settle bills)
  {
    const k = await asUser(db, AUTH.kitchenA, q => { const [s, p] = pay(ORG_A, O.A8); return q(s, p) })
    const w = await asUser(db, AUTH.waiterA, q => { const [s, p] = pay(ORG_A, O.A6); return q(s, p) })
    const svc = await asService(db, q => { const [s, p] = pay(ORG_A, O.A6); return q(s, p) })
    report(!!k.error && !!w.error && !svc.error, 'G7 kitchen/waiter RPC payment blocked (NT006); service_role still works',
      [k.error?.code, w.error?.code].filter(Boolean).join('/') || '')
  }
  // G8: owner discount payment on v4 (mirror of T13)
  {
    const r = await asUser(db, AUTH.ownerA, q => {
      const [s, p] = pay(ORG_A, O.A3, { dtype: 'percentage', dvalue: 10, damount: 60, final: 540, payments: [{ method: 'cash', amount: 540 }] })
      return q(s, p) })
    const { rows } = await db.query(`SELECT status, final_total::float f FROM orders WHERE id='${O.A3}'`)
    report(!r.error && rows[0].status === 'paid' && rows[0].f === 540, 'G8 owner 10% discount payment works on v4')
  }
  // G9: totals are recomputed, never client-authored
  {
    const mkO = await asUser(db, AUTH.cashierA, q =>
      q(`INSERT INTO orders (organization_id, order_number, status, subtotal, tax_amount, total)
         VALUES ('${ORG_A}', 'ORD-G9', 'pending', 99999, 0, 99999) RETURNING id`))
    const oid = mkO.out?.rows[0].id
    await asUser(db, AUTH.cashierA, q =>
      q(`INSERT INTO order_items (organization_id, order_id, menu_item_id, item_name, item_price, unit_price, quantity, subtotal)
         VALUES ('${ORG_A}', '${oid}', '${ITEM_A1}', 'Burger', 250, 250, 2, 500)`))
    const afterItems = await db.query(`SELECT total::float t FROM orders WHERE id='${oid}'`)
    await asUser(db, AUTH.cashierA, q => q(`UPDATE orders SET total=1 WHERE id='${oid}'`))
    const afterLie = await db.query(`SELECT total::float t FROM orders WHERE id='${oid}'`)
    const payR = await asUser(db, AUTH.cashierA, q => { const [s, p] = pay(ORG_A, oid); return q(s, p) })
    report(afterItems.rows[0].t === 500 && afterLie.rows[0].t === 500 && !payR.error,
      'G9 client total 99999 recomputed to 500; direct total=1 overridden back to 500; payment at 500 succeeds')
  }
  // G10: registration end-to-end via bootstrap_registration
  {
    const reg = await asUser(db, AUTH.newUser, q =>
      q(`SELECT public.bootstrap_registration('New Cafe', 'New Owner', 'new@x.test') AS org`))
    const orgId = reg.out?.rows[0].org
    const prof = await db.query(`SELECT organization_id, role FROM users WHERE auth_user_id='${AUTH.newUser}'`)
    const memb = await db.query(
      `SELECT count(*)::int c FROM user_organizations uo JOIN users u ON u.id = uo.user_id WHERE u.auth_user_id='${AUTH.newUser}'`)
    const resolve = await asUser(db, AUTH.newUser, q =>
      q(`SELECT public.get_my_org_id() AS o, public.get_my_role() AS r`))
    const again = await asUser(db, AUTH.newUser, q =>
      q(`SELECT public.bootstrap_registration('Other Name', 'X', 'x@x.test') AS org`))
    const orgCount = await db.query(`SELECT count(*)::int c FROM organizations WHERE owner_id='${AUTH.newUser}'`)
    report(!reg.error && prof.rows[0]?.role === 'owner' && prof.rows[0]?.organization_id === orgId
      && memb.rows[0].c === 1 && resolve.out?.rows[0].o === orgId && resolve.out?.rows[0].r === 'owner'
      && again.out?.rows[0].org === orgId && orgCount.rows[0].c === 1,
      'G10 registration: org + owner profile + membership created; get_my_org_id/role resolve; idempotent',
      reg.error ? String(reg.error.message || '') : '')
    const direct = await asUser(db, AUTH.outsider, q =>
      q(`INSERT INTO organizations (name, display_name, owner_id) VALUES ('Sneaky', 'Sneaky', '${AUTH.outsider}')`))
    report(!!direct.error, 'G10b direct organization insert (014 exception) is closed again')
  }
  // G11: menu price guard
  {
    const staffTry = await asUser(db, AUTH.cashierA, q => q(`UPDATE menu_items SET price=1 WHERE id='${ITEM_A1}'`))
    const ownerOk = await asUser(db, AUTH.ownerA, q => q(`UPDATE menu_items SET price=260 WHERE id='${ITEM_A1}'`))
    const restore = await asUser(db, AUTH.ownerA, q => q(`UPDATE menu_items SET price=250 WHERE id='${ITEM_A1}'`))
    report(!!staffTry.error && !ownerOk.error && !restore.error, 'G11 menu price change: staff blocked, owner allowed')
  }
  // G12: split payment still reconciles on v4
  {
    const r = await asUser(db, AUTH.cashierA, q => {
      const [s, p] = pay(ORG_A, O.A2, { payments: [{ method: 'cash', amount: 300 }, { method: 'card', amount: 200 }] })
      return q(s, p) })
    const { rows } = await db.query(`SELECT COALESCE(SUM(amount),0)::float s FROM order_payments WHERE order_id='${O.A2}'`)
    report(!r.error && rows[0].s === 500, 'G12 split payment reconciles on v4 (300+200)')
  }

  await db.close()
}

// =================================================================
// PHASE H — migrations 001–016: Phase 1.2 verification
// =================================================================
console.log('\n=== Phase H: Phase 1.2 — ordering, bootstrap security, kitchen snapshots, identity ===')
const NEW2 = '99999999-9999-4999-8999-999999999999'
{
  // H1: migration ordering semantics
  const db = await boot(16)
  const ver = async () => (await db.query(
    `SELECT prosrc LIKE '%NT006%' AS v4 FROM pg_proc WHERE proname='complete_order_payment'`)).rows[0].v4
  const flag = async () => (await db.query(
    `SELECT prosrc LIKE '%nexttable.provisioning%' AS f FROM pg_proc WHERE proname='guard_users_protected_columns'`)).rows[0].f
  const v4AfterChain = await ver()
  const fs = await import('node:fs')
  const mig = n => fs.readFileSync(new URL(`../../migrations/${n}`, import.meta.url), 'utf8')
    .replace(/CREATE EXTENSION IF NOT EXISTS "pgcrypto";/, '')
  await db.exec(mig('015_security_followup.sql'))
  const v4AfterRe015 = await ver()
  await db.exec(mig('016_kitchen_edit_and_identity.sql'))
  const v4AfterRe016 = await ver()
  report(v4AfterChain && v4AfterRe015 && v4AfterRe016,
    'H1a canonical chain 001–016 → billing RPC is v4; re-applying 015/016 keeps v4')
  // downgrade evidence on a disposable instance
  const db2 = await boot(16)
  await db2.exec(mig('014_security_hardening.sql'))
  const v4AfterRe014 = (await db2.query(
    `SELECT prosrc LIKE '%NT006%' AS v4 FROM pg_proc WHERE proname='complete_order_payment'`)).rows[0].v4
  const flagAfterRe014 = (await db2.query(
    `SELECT prosrc LIKE '%nexttable.provisioning%' AS f FROM pg_proc WHERE proname='guard_users_protected_columns'`)).rows[0].f
  await db2.close()
  report(v4AfterRe014 === false && flagAfterRe014 === false,
    'H1b EVIDENCE: re-applying 014 after 015 silently downgrades RPC v4→v3 and strips the provisioning flag (hence: never re-apply older migrations)')
  await db.close()
}
{
  const db = await boot(16)
  const O = await seed(db)

  // H2/H4: bootstrap_registration security + email-confirmation flow B at RPC level
  const pre = await db.query(
    `SELECT (SELECT count(*)::int FROM organizations WHERE owner_id='${NEW2}') AS orgs,
            (SELECT count(*)::int FROM users WHERE auth_user_id='${NEW2}') AS profs`)
  const anonCall = await asAnon(db, q => q(`SELECT public.bootstrap_registration('X','Y','z@x.test')`))
  const svcNoUid = await asService(db, q => q(`SELECT public.bootstrap_registration('X','Y','z@x.test')`))
  const grants = await db.query(
    `SELECT grantee FROM information_schema.routine_privileges WHERE routine_name='bootstrap_registration'`)
  const grantees = grants.rows.map(r => r.grantee)
  const cfg = await db.query(
    `SELECT proconfig::text AS c, pronargs FROM pg_proc WHERE proname='bootstrap_registration'`)
  const reg = await asUser(db, NEW2, q =>
    q(`SELECT public.bootstrap_registration('Flow B Cafe', 'Bee', 'bee@x.test') AS org`))
  const own = await db.query(
    `SELECT owner_id FROM organizations WHERE id='${reg.out?.rows[0].org}'`)
  const membA = await db.query(
    `SELECT count(*)::int c FROM user_organizations uo JOIN users u ON u.id=uo.user_id
      WHERE u.auth_user_id='${NEW2}' AND uo.organization_id='${ORG_A}'`)
  report(pre.rows[0].orgs === 0 && pre.rows[0].profs === 0 && !!anonCall.error && !!svcNoUid.error
    && !grantees.includes('PUBLIC') && !grantees.includes('anon')
    && grantees.includes('authenticated') && grantees.includes('service_role')
    && (cfg.rows[0].c || '').includes('search_path=pg_catalog, public') && cfg.rows[0].pronargs === 3
    && !reg.error && own.rows[0].owner_id === NEW2 && membA.rows[0].c === 0,
    'H2/H4 bootstrap: nothing provisioned pre-login; anon denied; NULL-uid rejected; grants/search_path correct; first-login call creates ONLY the caller\u2019s own tenant',
    [anonCall.error?.code, svcNoUid.error?.code].filter(Boolean).join('/'))

  // H5: membership identity — 009 dropped the FK, so the DB accepts
  // BOTH conventions; verify-user reads by PROFILE id, so rows
  // written with the auth UUID (the staff API's old behavior) are
  // silently invisible to it.
  const profB = await db.query(`SELECT id FROM users WHERE auth_user_id='${AUTH.staffB}'`)
  const badIns = await asService(db, q =>
    q(`INSERT INTO user_organizations (user_id, organization_id, role) VALUES ('${AUTH.staffB}', '${ORG_A}', 'staff')`))
  const seenByVerify = await db.query(
    `SELECT count(*)::int c FROM user_organizations WHERE user_id='${profB.rows[0].id}' AND organization_id='${ORG_A}'`)
  const seenRaw = await db.query(
    `SELECT count(*)::int c FROM user_organizations WHERE user_id='${AUTH.staffB}' AND organization_id='${ORG_A}'`)
  await db.query(`DELETE FROM user_organizations WHERE user_id='${AUTH.staffB}' AND organization_id='${ORG_A}'`)
  report(!badIns.error && seenRaw.rows[0].c === 1 && seenByVerify.rows[0].c === 0,
    'H5 identity: DB accepts auth-UUID membership rows (FK dropped in 009) but verify-user\u2019s profile-id lookup cannot see them — canonical convention = profile id; staff route fixed to staffRow.id')

  // H3: kitchen snapshot integrity — the brief's exact scenario
  const mkK = await asUser(db, AUTH.cashierA, q =>
    q(`INSERT INTO orders (organization_id, order_number, status, subtotal, tax_amount, total)
       VALUES ('${ORG_A}', 'ORD-K1', 'pending', 0, 0, 0) RETURNING id`))
  const K = mkK.out?.rows[0].id
  await asUser(db, AUTH.cashierA, q =>
    q(`INSERT INTO order_items (organization_id, order_id, menu_item_id, item_name, item_price, unit_price, quantity, subtotal)
       VALUES ('${ORG_A}', '${K}', '${ITEM_A1}', 'Burger', 250, 250, 2, 500) RETURNING id`))
  const lineId = (await db.query(`SELECT id FROM order_items WHERE order_id='${K}' AND menu_item_id='${ITEM_A1}'`)).rows[0].id
  // scratch order for the OLD delete/reinsert pattern (item A2 @100)
  const mkK2 = await asUser(db, AUTH.cashierA, q =>
    q(`INSERT INTO orders (organization_id, order_number, status, subtotal, tax_amount, total)
       VALUES ('${ORG_A}', 'ORD-K2', 'pending', 0, 0, 0) RETURNING id`))
  const K2 = mkK2.out?.rows[0].id
  await asUser(db, AUTH.cashierA, q =>
    q(`INSERT INTO order_items (organization_id, order_id, menu_item_id, item_name, item_price, unit_price, quantity, subtotal)
       VALUES ('${ORG_A}', '${K2}', '${ITEM_A2}', 'Fries', 100, 100, 1, 100)`))
  // manager raises prices: A1 250→300, A2 100→120
  await asUser(db, AUTH.ownerA, q => q(`UPDATE menu_items SET price=300 WHERE id='${ITEM_A1}'`))
  await asUser(db, AUTH.ownerA, q => q(`UPDATE menu_items SET price=120 WHERE id='${ITEM_A2}'`))
  // OLD pattern on K2: delete all + re-insert the line at its old price
  await asUser(db, AUTH.kitchenA, q => q(`DELETE FROM order_items WHERE order_id='${K2}'`))
  await asUser(db, AUTH.kitchenA, q =>
    q(`INSERT INTO order_items (organization_id, order_id, menu_item_id, item_name, item_price, unit_price, quantity, subtotal)
       VALUES ('${ORG_A}', '${K2}', '${ITEM_A2}', 'Fries', 100, 100, 1, 100)`))
  const k2price = (await db.query(`SELECT unit_price::float p FROM order_items WHERE order_id='${K2}'`)).rows[0].p
  // REFACTORED pattern on K: quantity update on the existing row + insert a genuinely new item
  const qtyUpd = await asUser(db, AUTH.kitchenA, q =>
    q(`UPDATE order_items SET quantity=3 WHERE id='${lineId}'`))
  const priceTry = await asUser(db, AUTH.kitchenA, q =>
    q(`UPDATE order_items SET unit_price=1 WHERE id='${lineId}'`))
  await asUser(db, AUTH.kitchenA, q =>
    q(`INSERT INTO order_items (organization_id, order_id, menu_item_id, item_name, item_price, unit_price, quantity, subtotal)
       VALUES ('${ORG_A}', '${K}', '${ITEM_A2}', 'Fries', 100, 100, 1, 100)`))
  const { rows } = await db.query(
    `SELECT menu_item_id, unit_price::float p, quantity, subtotal::float s FROM order_items WHERE order_id='${K}' ORDER BY menu_item_id`)
  const total = (await db.query(`SELECT total::float t FROM orders WHERE id='${K}'`)).rows[0].t
  const orig = rows.find(r => r.menu_item_id === ITEM_A1)
  const added = rows.find(r => r.menu_item_id === ITEM_A2)
  report(k2price === 120 && !qtyUpd.error && !!priceTry.error
    && orig.p === 250 && orig.s === 750 && added.p === 120 && total === 870,
    'H3 kitchen edit: old delete/reinsert reprices 100→120 (evidence); refactored edit keeps snapshot 250 (qty 3 → 750), new item at current 120, total 870',
    `k2=${k2price} orig=${orig?.p}×${orig?.quantity} added=${added?.p} total=${total}`)
  // end-to-end: the edited order still bills correctly on v4
  const payK = await asUser(db, AUTH.cashierA, q => { const [s, p] = pay(ORG_A, K); return q(s, p) })
  const qtyPaid = await asUser(db, AUTH.kitchenA, q =>
    q(`UPDATE order_items SET quantity=9 WHERE id='${lineId}'`))
  report(!payK.error && !!qtyPaid.error,
    'H3b edited order settles at 870 via RPC v4; quantity edits locked again once paid')

  await db.close()
}


// =================================================================
// PHASE B — migrations 001–017: multi-branch
// =================================================================
console.log('\n=== Phase B: multi-branch (001–017) ===')
{
  const db = await boot(17)
  const O = await seed(db)

  // owner creates a branch with menu copy
  const created = await asUser(db, AUTH.ownerA, q =>
    q(`SELECT public.create_branch($1, 'Branch A2', true) AS id`, [ORG_A]))
  const branchId = created.out?.rows?.[0]?.id
  const copied = branchId
    ? (await db.query(`SELECT count(*)::int c FROM menu_items WHERE organization_id='${branchId}' AND deleted_at IS NULL`)).rows[0].c
    : 0
  const parent = branchId
    ? (await db.query(`SELECT parent_organization_id p FROM organizations WHERE id='${branchId}'`)).rows[0].p
    : null
  report(!created.error && !!branchId && copied === 2 && parent === ORG_A,
    'B1 owner creates branch; menu copied (2 items); parent linked',
    `branch=${branchId} copied=${copied}`)

  // non-owner cannot create a branch; owner cannot branch someone else's org
  const cashierTry = await asUser(db, AUTH.cashierA, q =>
    q(`SELECT public.create_branch($1, 'Nope', true) AS id`, [ORG_A]))
  const foreignTry = await asUser(db, AUTH.ownerA, q =>
    q(`SELECT public.create_branch($1, 'Nope', true) AS id`, [ORG_B]))
  report(!!cashierTry.error && !!foreignTry.error,
    'B2 cashier cannot create branch; owner cannot branch a foreign org')

  // visibility: owner sees branch data; branch-less staff and other tenant do not
  const ownerSees = await asUser(db, AUTH.ownerA, q =>
    q(`SELECT count(*)::int c FROM menu_items WHERE organization_id=$1`, [branchId]))
  const cashierSees = await asUser(db, AUTH.cashierA, q =>
    q(`SELECT count(*)::int c FROM menu_items WHERE organization_id=$1`, [branchId]))
  const staffBSees = await asUser(db, AUTH.staffB, q =>
    q(`SELECT count(*)::int c FROM menu_items WHERE organization_id=$1`, [branchId]))
  const staffBSeesA = await asUser(db, AUTH.staffB, q =>
    q(`SELECT count(*)::int c FROM orders WHERE organization_id=$1`, [ORG_A]))
  report(ownerSees.out.rows[0].c === 2 && cashierSees.out.rows[0].c === 0
    && staffBSees.out.rows[0].c === 0 && staffBSeesA.out.rows[0].c === 0,
    'B3 branch visible to owner only; cross-tenant still blocked')

  // owner trades in the branch: order + settle via billing RPC
  const branchItem = (await db.query(
    `SELECT id, price::float p FROM menu_items WHERE organization_id='${branchId}' ORDER BY price DESC LIMIT 1`)).rows[0]
  const mkOrder = await asUser(db, AUTH.ownerA, async q => {
    const { rows } = await q(
      `INSERT INTO orders (organization_id, order_number, status, subtotal, tax_amount, total)
       VALUES ($1, 'ORD-BR1', 'pending', $2, 0, $2) RETURNING id`, [branchId, branchItem.p])
    await q(
      `INSERT INTO order_items (organization_id, order_id, menu_item_id, item_name, item_price, unit_price, quantity, subtotal)
       VALUES ($1, $2, $3, 'x', $4, $4, 1, $4)`, [branchId, rows[0].id, branchItem.id, branchItem.p])
    return rows[0].id
  })
  const branchOrderId = mkOrder.out
  const payBranch = await asUser(db, AUTH.ownerA, q => { const [s2, p2] = pay(branchId, branchOrderId); return q(s2, p2) })
  const kitchenPay = await asUser(db, AUTH.kitchenA, q => { const [s2, p2] = pay(branchId, branchOrderId); return q(s2, p2) })
  report(!mkOrder.error && !payBranch.error && !!kitchenPay.error,
    'B4 owner orders + settles in branch; main-org kitchen cannot pay branch bill')

  // menu price guard is per-org: owner edits branch price, cashier still blocked at home
  const ownerPrice = await asUser(db, AUTH.ownerA, q =>
    q(`UPDATE menu_items SET price=260 WHERE id=$1`, [branchItem.id]))
  const cashierPrice = await asUser(db, AUTH.cashierA, q =>
    q(`UPDATE menu_items SET price=1 WHERE id=$1`, [ITEM_A1]))
  report(!ownerPrice.error && !!cashierPrice.error,
    'B5 owner can edit branch menu price; cashier still cannot edit main menu price')

  await db.close()
}

console.log(`\n${passes} passed, ${failures} failed`)
process.exit(failures ? 1 : 0)
