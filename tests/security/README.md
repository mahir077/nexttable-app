# NextTable security tests (migration 014)

Reproducible tests for the P0 audit findings. They run the **real**
migrations against a throwaway local Postgres ([PGlite](https://github.com/electric-sql/pglite))
with Supabase-style roles and a stub `auth.uid()` — no hosted
database is touched.

```bash
cd tests/security
npm install
npm test
```

## What runs

- **Phase V** — migrations `001`–`013` only. Confirms the
  vulnerabilities reproduce on the pre-fix schema: self-promotion
  through `users`, an outsider inserting themselves as a tenant
  owner, and an **anonymous** caller paying a ৳600 bill with ৳1
  through `complete_order_payment`.
- **Phase F** — migrations `001`–`014`. The audit's 13 cases:
  cross-tenant read/write isolation, self-promotion and org-move
  blocked, insert-as-owner blocked, inactive-user lockout,
  anonymous and cross-org billing blocked, discount manipulation
  blocked (mismatched amounts, >100%), manipulated `p_final_total`
  blocked, split payments reconcile, double payment blocked with
  stock deducted exactly once, and legitimate owner billing with a
  valid discount. Plus regressions: own-name profile edit, the
  sign-up bootstrap insert, service-role staff management, and
  service-role billing.
- **Phase W** — migrations `001`–`014`. The Phase 1.1 attacks
  reproduce: self-insert into `super_admins` (authenticated and
  anonymous), underpayment by rewriting order-item prices in the
  database (the legitimate RPC then settles ৳600 for ৳3), direct
  `status='paid'` flip, `tax_amount=-550` manipulation, negative
  items inserted into a paid order, kitchen-role billing, and
  the broken registration (no `users` profile →
  `get_my_org_id()` NULL).
- **Phase H** — migrations `001`–`016` (Phase 1.2). Migration
  ordering semantics (canonical chain yields billing RPC v4;
  re-applying 015/016 keeps v4; re-applying 014 after 015 provably
  downgrades v4→v3 — the reason older migrations must never be
  re-applied); `bootstrap_registration` security (anon denied,
  NULL-uid rejected, grants + search_path verified, creates only
  the caller's own tenant, nothing provisioned before first
  login); membership identity (009 dropped the FK, so auth-UUID
  membership rows are accepted by the DB but invisible to
  verify-user's profile-id lookup — the staff API's old bug);
  and the kitchen price-snapshot scenario (menu price raised
  250→300 mid-order: the old delete/re-insert edit reprices
  historical lines, the refactored diff edit keeps the ৳250
  snapshot, charges new items at the current price, and the
  edited order settles correctly through RPC v4).
  `verify-deployment.sql` in this folder identifies the deployed
  function version on a real database.
- **Phase G** — migrations `001`–`015`. All Phase 1.1 fixes:
  `super_admins` locked down with service-role management and
  `is_super_admin()` intact; item prices forced to menu prices
  and immutable; totals recomputed from items; paid orders
  immutable; kitchen status flows and item status updates still
  work; kitchen/waiter billing blocked (NT006) while
  owner/manager/cashier/staff and service-role billing work;
  menu price edits restricted to owner/manager; registration
  completes end-to-end through `bootstrap_registration()`
  (idempotent), and the direct-insert shortcuts from 014 are
  closed again.

## Known limitation

Case 12 (concurrent payment) runs its **sequential equivalent**:
PGlite serves one connection, so two truly parallel sessions
cannot be opened. The RPC's `SELECT … FOR UPDATE` row lock means
a parallel second call waits and then hits the same `NT001`
already-paid guard the sequential test exercises. For a true
parallel check, point two `psql` sessions at a staging Supabase
project with migrations applied and call the RPC simultaneously.

## Layout

- `run.mjs` — harness + all cases (identities are fixed UUIDs;
  tenants A/B, an inactive user, and an outsider with no profile).
