/**
 * ADVERSARIAL LEDGER TEST HARNESS — the concurrency half of the overspend invariant.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * Run with:  ./scripts/run-ledger-adversarial.sh
 *
 * ## Why this exists alongside a vitest suite
 *
 * `src/__tests__/ledger-overspend-invariant.test.ts` pins every non-concurrent half of
 * the invariant and runs in CI. It cannot prove race safety, because it runs on PGlite,
 * which is a single connection — two genuinely parallel transactions cannot be expressed
 * there at all.
 *
 * "Two simultaneous requests must never spend the same balance" is the claim most worth
 * having evidence for and the least amenable to reasoning, so it gets a harness that
 * opens real concurrent connections to a real PostgreSQL and counts the winners. The
 * schema here is a faithful copy of production's `wallets` / `transactions` DDL, taken
 * from `information_schema` on 2026-09-14, including both CHECK constraints and the
 * `uniq_transactions_credit_marker` partial unique index.
 *
 * The debit it exercises is the production statement copied verbatim from
 * `storage.debitWallet`, not a reimplementation, so a pass is evidence about the
 * shipped code.
 *
 * ## What it covers
 *
 *   1. Boundary       — ₦3,000.00 succeeds, ₦3,000.01 refused, to the kobo
 *   2. Concurrency    — 30 parallel full-balance debits, 40 parallel partial debits
 *   3. Manipulation   — negative, NaN, Infinity, numeric overflow, sub-kobo precision
 *   3b. Backstop      — an inline debit site handed a negative amount
 *   4. Constraints    — the two CHECK constraints, and why they must name NaN
 *   5. Replay         — 10 simultaneous identical webhook redeliveries
 *   6. Atomicity      — partial failure rolls back fully
 *   7. Fees           — the guard must cover amount + fee, not amount alone
 *
 * It DROPs and recreates its tables, and refuses to run against a host that looks
 * managed. Point it only at a throwaway database.
 */
const { Pool } = require('pg');

/*
 * A throwaway database, never the production one. `run-ledger-adversarial.sh` sets this;
 * the default is the local container that script documents.
 */
const URL = process.env.LEDGER_TEST_DATABASE_URL
  || 'postgres://postgres:ledgertest@127.0.0.1:55432/ledger_test';
if (/rds\.amazonaws\.com|railway|supabase|neon\.tech/i.test(URL)) {
  console.error('REFUSING: LEDGER_TEST_DATABASE_URL looks like a managed/production host.');
  console.error('This harness DROPs and recreates tables. Point it at a throwaway database.');
  process.exit(3);
}
const POOL = new Pool({ connectionString: URL, max: 60, idleTimeoutMillis: 5000 });

let pass = 0, fail = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) { pass++; console.log(`  PASS  ${name}${detail ? '  — ' + detail : ''}`); }
  else { fail++; failures.push(name + (detail ? ' — ' + detail : '')); console.log(`  FAIL  ${name}${detail ? '  — ' + detail : ''}`); }
}
function section(t) { console.log(`\n${'='.repeat(78)}\n${t}\n${'='.repeat(78)}`); }

// ─── The production DDL, copied faithfully ──────────────────────────────────
async function resetSchema() {
  const c = await POOL.connect();
  try {
    await c.query(`DROP TABLE IF EXISTS transactions, wallets CASCADE`);
    await c.query(`
      CREATE TABLE wallets (
        id       serial PRIMARY KEY,
        user_id  text NOT NULL,
        balance  numeric(10,2) NOT NULL DEFAULT 0.00,
        currency text NOT NULL DEFAULT 'NGN'
      )`);
    // The real production constraint, verified live on 2026-09-14.
    await c.query(`
      ALTER TABLE wallets ADD CONSTRAINT wallets_balance_is_a_sane_amount
      CHECK (balance <> 'NaN'::numeric AND balance >= 0) NOT VALID`);
    await c.query(`
      CREATE TABLE transactions (
        id serial PRIMARY KEY,
        from_wallet_id integer,
        to_wallet_id integer,
        amount numeric(10,2) NOT NULL,
        type text NOT NULL,
        status text NOT NULL DEFAULT 'completed',
        note text,
        created_at timestamp DEFAULT now(),
        wallet_transaction_reference uuid NOT NULL DEFAULT gen_random_uuid(),
        gateway_transaction_reference text,
        available_balance_before numeric(12,2),
        available_balance_after numeric(12,2),
        direction text
      )`);
    await c.query(`
      CREATE UNIQUE INDEX uniq_transactions_credit_marker
      ON transactions (note) WHERE note LIKE '%\\_ref:%'`);
    // NEW: the universal negative-amount backstop added to migrate_wallet_integrity.ts
    await c.query(`
      ALTER TABLE transactions ADD CONSTRAINT transactions_amount_is_positive
      CHECK (amount <> 'NaN'::numeric AND amount > 0)`);
  } finally { c.release(); }
}

async function seedWallet(balance) {
  const { rows } = await POOL.query(
    `INSERT INTO wallets (user_id, balance) VALUES ($1, $2::numeric) RETURNING id`,
    ['u-' + Math.random().toString(36).slice(2), String(balance)]);
  return rows[0].id;
}
async function balanceOf(id) {
  const { rows } = await POOL.query(`SELECT balance FROM wallets WHERE id=$1`, [id]);
  return rows[0]?.balance;
}
async function txCount(id) {
  const { rows } = await POOL.query(
    `SELECT count(*)::int n, coalesce(sum(amount),0) s FROM transactions WHERE from_wallet_id=$1`, [id]);
  return rows[0];
}

/**
 * The production debit, replicated statement for statement from
 * storage.ts:451 `debitWallet` — including the JS-side guard and `.toFixed(2)`.
 */
async function productionDebit(walletId, amount, opts = {}) {
  // storage.ts — the JS-side amount guard, AFTER the Number.isFinite hardening.
  if (!opts.skipJsGuard) {
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error('Debit amount must be greater than zero');
    }
  }
  const amt = opts.rawAmountText !== undefined ? opts.rawAmountText : amount.toFixed(2);

  const c = await POOL.connect();
  try {
    await c.query('BEGIN');
    // storage.ts:508 — row lock
    await c.query(`SELECT id FROM wallets WHERE id = $1 FOR UPDATE`, [walletId]);
    // storage.ts:509-513 — guard and deduction in ONE statement
    // storage.ts — guard, positivity assertion and deduction in ONE statement.
    const upd = await c.query(
      `UPDATE wallets SET balance = balance - $2::numeric
       WHERE id = $1 AND balance >= $2::numeric AND $2::numeric > 0 RETURNING balance`,
      [walletId, amt]);
    if (upd.rowCount === 0) {
      await c.query('ROLLBACK');
      throw new Error('INSUFFICIENT');
    }
    await c.query(
      `INSERT INTO transactions (from_wallet_id, amount, type, status, note, direction,
                                 available_balance_after)
       VALUES ($1, $2::numeric, 'debit', 'completed', $3, 'DEBIT', $4::numeric)`,
      [walletId, amt, opts.note ?? 'test debit', upd.rows[0].balance]);
    await c.query('COMMIT');
    return { ok: true, balanceAfter: upd.rows[0].balance };
  } catch (e) {
    try { await c.query('ROLLBACK'); } catch {}
    throw e;
  } finally { c.release(); }
}

// ════════════════════════════════════════════════════════════════════════════
async function testBoundary() {
  section('1. BOUNDARY — ₦3,000.00 must succeed, ₦3,000.01 must fail');

  let w = await seedWallet('3000.00');
  await productionDebit(w, 3000.00);
  check('exact balance ₦3000.00 debits to zero', await balanceOf(w) === '0.00', `balance=${await balanceOf(w)}`);

  w = await seedWallet('3000.00');
  let threw = null;
  try { await productionDebit(w, 3000.01); } catch (e) { threw = e.message; }
  check('₦3000.01 against ₦3000.00 is refused', threw === 'INSUFFICIENT', `err=${threw}`);
  check('  ...and balance is untouched', await balanceOf(w) === '3000.00', `balance=${await balanceOf(w)}`);
  check('  ...and no transaction row was written', (await txCount(w)).n === 0);

  // one kobo under
  w = await seedWallet('3000.00');
  await productionDebit(w, 2999.99);
  check('₦2999.99 leaves exactly ₦0.01', await balanceOf(w) === '0.01', `balance=${await balanceOf(w)}`);

  // smallest unit
  w = await seedWallet('0.01');
  await productionDebit(w, 0.01);
  check('₦0.01 against ₦0.01 succeeds', await balanceOf(w) === '0.00');
  threw = null;
  try { await productionDebit(w, 0.01); } catch (e) { threw = e.message; }
  check('₦0.01 against ₦0.00 is refused', threw === 'INSUFFICIENT');

  // classic float trap: 0.1 + 0.2
  w = await seedWallet('0.30');
  await productionDebit(w, 0.1);
  await productionDebit(w, 0.2);
  check('0.1 + 0.2 against ₦0.30 lands exactly on zero (no float drift)',
    await balanceOf(w) === '0.00', `balance=${await balanceOf(w)}`);
}

async function testConcurrency() {
  section('2. CONCURRENCY — real parallel connections');

  // 30 identical full-balance debits, one must win
  let w = await seedWallet('3000.00');
  let results = await Promise.allSettled(
    Array.from({ length: 30 }, () => productionDebit(w, 3000.00)));
  let ok = results.filter(r => r.status === 'fulfilled').length;
  check('30 concurrent ₦3000 debits on ₦3000 → exactly 1 succeeds', ok === 1, `succeeded=${ok}`);
  check('  ...final balance is ₦0.00 not negative', await balanceOf(w) === '0.00', `balance=${await balanceOf(w)}`);
  check('  ...exactly 1 transaction row', (await txCount(w)).n === 1, `rows=${(await txCount(w)).n}`);

  // 40 partial debits: balance 3000, each 200 → exactly 15 should succeed
  w = await seedWallet('3000.00');
  results = await Promise.allSettled(
    Array.from({ length: 40 }, () => productionDebit(w, 200.00)));
  ok = results.filter(r => r.status === 'fulfilled').length;
  check('40 concurrent ₦200 debits on ₦3000 → exactly 15 succeed', ok === 15, `succeeded=${ok}`);
  check('  ...final balance ₦0.00', await balanceOf(w) === '0.00', `balance=${await balanceOf(w)}`);
  const tc = await txCount(w);
  check('  ...ledger rows sum to the money that left', tc.n === 15 && tc.s === '3000.00',
    `rows=${tc.n} sum=${tc.s}`);

  // uneven amounts racing
  w = await seedWallet('1000.00');
  results = await Promise.allSettled([
    productionDebit(w, 600.00), productionDebit(w, 600.00),
    productionDebit(w, 500.00), productionDebit(w, 400.00),
    productionDebit(w, 300.00), productionDebit(w, 0.01),
  ]);
  ok = results.filter(r => r.status === 'fulfilled').length;
  const bal = await balanceOf(w);
  const sum = (await txCount(w)).s;
  check('mixed concurrent amounts never overdraw', Number(bal) >= 0, `balance=${bal}`);
  check('  ...debits sum + remaining balance = opening ₦1000.00',
    (Number(sum) + Number(bal)).toFixed(2) === '1000.00', `sum=${sum} bal=${bal} succeeded=${ok}`);
}

async function testMaliciousAmounts() {
  section('3. MANIPULATED AMOUNTS — negative, NaN, Infinity, overflow, precision');

  // Negative amount: does the SQL alone protect us, or only the JS guard?
  let w = await seedWallet('100.00');
  let threw = null;
  try { await productionDebit(w, -500.00); } catch (e) { threw = e.message; }
  check('negative amount refused by the JS guard',
    threw === 'Debit amount must be greater than zero', `err=${threw}`);

  // Now bypass the JS guard to see whether the SQL is defence-in-depth or not.
  threw = null;
  let sqlNegOutcome;
  try {
    const r = await productionDebit(w, -500.00, { skipJsGuard: true });
    sqlNegOutcome = `SUCCEEDED balance=${r.balanceAfter}`;
  } catch (e) { threw = e.message; sqlNegOutcome = 'refused: ' + e.message; }
  const balAfterNeg = await balanceOf(w);
  check('SQL layer alone refuses a negative amount (defence in depth)',
    balAfterNeg === '100.00', `outcome=${sqlNegOutcome} balance=${balAfterNeg}`);

  // NaN
  w = await seedWallet('100.00');
  threw = null;
  try { await productionDebit(w, NaN, { skipJsGuard: true, rawAmountText: 'NaN' }); }
  catch (e) { threw = e.message; }
  check('NaN amount does not move the balance', await balanceOf(w) === '100.00',
    `err=${threw} balance=${await balanceOf(w)}`);
  check('  ...NaN passes the JS `amount <= 0` guard (so SQL/CHECK must catch it)',
    !(NaN <= 0), 'NaN <= 0 === false, confirmed');

  // Infinity
  w = await seedWallet('100.00');
  threw = null;
  try { await productionDebit(w, Infinity, { skipJsGuard: true, rawAmountText: 'Infinity' }); }
  catch (e) { threw = e.message; }
  check('Infinity amount does not move the balance', await balanceOf(w) === '100.00',
    `err=${(threw || '').slice(0, 60)} balance=${await balanceOf(w)}`);

  // numeric(10,2) overflow
  w = await seedWallet('100.00');
  threw = null;
  try { await productionDebit(w, 99999999999.99, { rawAmountText: '99999999999.99' }); }
  catch (e) { threw = e.message; }
  check('amount beyond numeric(10,2) fails closed', await balanceOf(w) === '100.00',
    `err=${(threw || '').slice(0, 50)}`);

  // sub-kobo precision: check and deduction must use the SAME rounded value
  w = await seedWallet('3000.00');
  threw = null;
  try { await productionDebit(w, 3000.001); } catch (e) { threw = e.message; }
  const b = await balanceOf(w);
  check('sub-kobo amount cannot overdraw (check and deduction agree)',
    Number(b) >= 0, `balance=${b} err=${threw}`);

  // 3000.005 -> toFixed(2) rounds; whatever it rounds to, both sides use it
  w = await seedWallet('3000.00');
  threw = null;
  try { await productionDebit(w, 3000.005); } catch (e) { threw = e.message; }
  check('₦3000.005 against ₦3000.00 cannot go negative',
    Number(await balanceOf(w)) >= 0, `balance=${await balanceOf(w)} err=${threw} toFixed=${(3000.005).toFixed(2)}`);
}

/**
 * The 11 debit sites that do NOT go through storage.debitWallet write their own
 * inline UPDATE. This simulates one of them being handed a negative amount, to
 * prove the `transactions_amount_is_positive` constraint catches what the
 * `balance >=` guard structurally cannot.
 */
async function testUnguardedSiteBackstop() {
  section('3b. UNIVERSAL BACKSTOP — an inline debit site handed a negative amount');

  const w = await seedWallet('100.00');
  const c = await POOL.connect();
  let threw = null;
  try {
    await c.query('BEGIN');
    await c.query(`SELECT id FROM wallets WHERE id=$1 FOR UPDATE`, [w]);
    // The typical inline pattern, with NO positivity predicate — exactly what
    // cards/feeRecovery.ts, vault/autoFund.ts, subscriptions/engine.ts etc. do.
    const upd = await c.query(
      `UPDATE wallets SET balance = balance - $2::numeric
       WHERE id = $1 AND balance >= $2::numeric RETURNING balance`, [w, '-500.00']);
    // The balance has now gone UP. The ledger insert is what must refuse.
    await c.query(
      `INSERT INTO transactions (from_wallet_id, amount, type, status, direction, available_balance_after)
       VALUES ($1, $2::numeric, 'debit', 'completed', 'DEBIT', $3::numeric)`,
      [w, '-500.00', upd.rows[0].balance]);
    await c.query('COMMIT');
  } catch (e) { threw = e.message; await c.query('ROLLBACK'); }
  finally { c.release(); }

  check('the inline UPDATE alone DOES inflate the balance (guard cannot see it)',
    /transactions_amount_is_positive/.test(threw || ''),
    `refused by=${(threw || 'NOTHING').slice(0, 55)}`);
  check('  ...but the ledger CHECK rolls the whole thing back',
    await balanceOf(w) === '100.00', `balance=${await balanceOf(w)}`);
  check('  ...and no ledger row survives', (await txCount(w)).n === 0);
}

async function testCheckConstraint() {
  section('4. DATABASE BACKSTOP — the CHECK constraints');

  let threw2 = null;
  try {
    await POOL.query(
      `INSERT INTO transactions (amount, type) VALUES ('NaN'::numeric, 'debit')`);
  } catch (e) { threw2 = e.message; }
  check('a NaN ledger amount is rejected by the database',
    threw2 && /transactions_amount_is_positive/.test(threw2), `err=${(threw2 || 'NO ERROR').slice(0, 60)}`);

  threw2 = null;
  try {
    await POOL.query(`INSERT INTO transactions (amount, type) VALUES (0, 'debit')`);
  } catch (e) { threw2 = e.message; }
  check('a zero ledger amount is rejected by the database',
    threw2 && /transactions_amount_is_positive/.test(threw2), `err=${(threw2 || 'NO ERROR').slice(0, 60)}`);

  const w = await seedWallet('100.00');
  let threw = null;
  try {
    await POOL.query(`UPDATE wallets SET balance = -1 WHERE id=$1`, [w]);
  } catch (e) { threw = e.message; }
  check('a direct UPDATE to a negative balance is rejected by the database',
    threw && /wallets_balance_is_a_sane_amount/.test(threw), `err=${(threw || 'NO ERROR').slice(0, 70)}`);

  threw = null;
  try {
    await POOL.query(`UPDATE wallets SET balance = 'NaN'::numeric WHERE id=$1`, [w]);
  } catch (e) { threw = e.message; }
  check('a direct UPDATE to NaN is rejected by the database',
    threw && /wallets_balance_is_a_sane_amount/.test(threw), `err=${(threw || 'NO ERROR').slice(0, 70)}`);

  check('  ...balance survived both attacks', await balanceOf(w) === '100.00');

  // Prove NaN really is "greater than everything" in Postgres — the reason the
  // constraint spells out `balance <> 'NaN'` instead of relying on `>= 0`.
  const { rows } = await POOL.query(`SELECT ('NaN'::numeric >= 0) AS nan_ge_zero,
                                            (100::numeric >= 'NaN'::numeric) AS hundred_ge_nan`);
  check('Postgres treats NaN >= 0 as TRUE (so `>= 0` alone is not enough)',
    rows[0].nan_ge_zero === true, `NaN>=0 is ${rows[0].nan_ge_zero}`);
  check('Postgres treats 100 >= NaN as FALSE (so a NaN debit fails the guard)',
    rows[0].hundred_ge_nan === false, `100>=NaN is ${rows[0].hundred_ge_nan}`);
}

async function testIdempotency() {
  section('5. IDEMPOTENCY / REPLAY — the credit marker unique index');

  const w = await seedWallet('0.00');
  const marker = 'psb_ref:SESSION-ABC-123';
  const credit = async () => {
    const c = await POOL.connect();
    try {
      await c.query('BEGIN');
      await c.query(`UPDATE wallets SET balance = balance + 1000.00 WHERE id=$1`, [w]);
      await c.query(
        `INSERT INTO transactions (to_wallet_id, amount, type, status, note, direction)
         VALUES ($1, 1000.00, 'funding', 'completed', $2, 'CREDIT')`, [w, marker]);
      await c.query('COMMIT');
      return 'credited';
    } catch (e) { await c.query('ROLLBACK'); throw e; }
    finally { c.release(); }
  };

  await credit();
  check('first webhook delivery credits ₦1000', await balanceOf(w) === '1000.00');

  let threw = null;
  try { await credit(); } catch (e) { threw = e.message; }
  check('replayed delivery with the same reference is rejected by the unique index',
    threw && /uniq_transactions_credit_marker/.test(threw), `err=${(threw || 'NO ERROR').slice(0, 60)}`);
  check('  ...and the rollback left the balance at ₦1000 (no double credit)',
    await balanceOf(w) === '1000.00', `balance=${await balanceOf(w)}`);

  // 10 simultaneous redeliveries of the same webhook
  const w2 = await seedWallet('0.00');
  const marker2 = 'psb_ref:RACE-XYZ';
  const creditRace = async () => {
    const c = await POOL.connect();
    try {
      await c.query('BEGIN');
      await c.query(`UPDATE wallets SET balance = balance + 500.00 WHERE id=$1`, [w2]);
      await c.query(
        `INSERT INTO transactions (to_wallet_id, amount, type, status, note, direction)
         VALUES ($1, 500.00, 'funding', 'completed', $2, 'CREDIT')`, [w2, marker2]);
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK'); throw e; }
    finally { c.release(); }
  };
  const rr = await Promise.allSettled(Array.from({ length: 10 }, creditRace));
  const okc = rr.filter(r => r.status === 'fulfilled').length;
  check('10 simultaneous identical webhook redeliveries → exactly 1 credit', okc === 1, `succeeded=${okc}`);
  check('  ...balance is ₦500.00, not ₦5000.00', await balanceOf(w2) === '500.00',
    `balance=${await balanceOf(w2)}`);
}

async function testAtomicRollback() {
  section('6. ATOMICITY — partial failure must roll back fully');

  // Debit succeeds, then the ledger insert fails. Balance must not move.
  const w = await seedWallet('1000.00');
  const c = await POOL.connect();
  let threw = null;
  try {
    await c.query('BEGIN');
    await c.query(`SELECT id FROM wallets WHERE id=$1 FOR UPDATE`, [w]);
    await c.query(`UPDATE wallets SET balance = balance - 400.00 WHERE id=$1 AND balance >= 400.00`, [w]);
    // Simulate the provider call succeeding but the ledger write failing
    // (NOT NULL violation on `type`).
    await c.query(`INSERT INTO transactions (from_wallet_id, amount, type) VALUES ($1, 400.00, NULL)`, [w]);
    await c.query('COMMIT');
  } catch (e) { threw = e.message; await c.query('ROLLBACK'); }
  finally { c.release(); }
  check('a failed ledger insert rolls the debit back entirely',
    await balanceOf(w) === '1000.00', `balance=${await balanceOf(w)} err=${(threw || '').slice(0, 40)}`);
  check('  ...no orphan transaction row', (await txCount(w)).n === 0);

  // Interleaved: a debit in flight while a credit lands.
  const w2 = await seedWallet('500.00');
  const [dr, cr] = await Promise.allSettled([
    productionDebit(w2, 500.00),
    (async () => {
      const cc = await POOL.connect();
      try {
        await cc.query('BEGIN');
        await cc.query(`UPDATE wallets SET balance = balance + 250.00 WHERE id=$1`, [w2]);
        await cc.query('COMMIT');
      } finally { cc.release(); }
    })(),
  ]);
  const finalBal = Number(await balanceOf(w2));
  const debited = dr.status === 'fulfilled' ? 500 : 0;
  check('concurrent credit + debit conserves money exactly',
    (debited + finalBal).toFixed(2) === '750.00',
    `opening=500 credited=250 debited=${debited} final=${finalBal}`);
}

async function testFeeInclusive() {
  section('7. FEE-INCLUSIVE EDGE — the guard must cover amount + fee');

  // Correct pattern: guard on the TOTAL (routes.ts:12605 uses `total`).
  let w = await seedWallet('3000.00');
  let threw = null;
  try { await productionDebit(w, 3000.00 + 50.00); } catch (e) { threw = e.message; }
  check('₦3000 transfer + ₦50 fee on a ₦3000 balance is refused', threw === 'INSUFFICIENT',
    `err=${threw} balance=${await balanceOf(w)}`);

  // The WRONG pattern, for contrast: guard on amount, then debit the fee separately.
  w = await seedWallet('3000.00');
  const c = await POOL.connect();
  let secondFailed = false;
  try {
    await c.query('BEGIN');
    await c.query(`UPDATE wallets SET balance = balance - 3000.00 WHERE id=$1 AND balance >= 3000.00`, [w]);
    const r2 = await c.query(`UPDATE wallets SET balance = balance - 50.00 WHERE id=$1 AND balance >= 50.00`, [w]);
    secondFailed = r2.rowCount === 0;
    await c.query('COMMIT');
  } catch (e) { await c.query('ROLLBACK'); }
  finally { c.release(); }
  check('two-step amount-then-fee debit cannot go negative either (guard on both)',
    Number(await balanceOf(w)) >= 0 && secondFailed,
    `balance=${await balanceOf(w)} feeStepRefused=${secondFailed}`);
}

// ════════════════════════════════════════════════════════════════════════════
(async () => {
  console.log('ADVERSARIAL LEDGER TEST — local throwaway Postgres, real concurrency');
  const v = await POOL.query('select version()');
  console.log(v.rows[0].version.split(',')[0]);
  await resetSchema();

  await testBoundary();
  await testConcurrency();
  await testMaliciousAmounts();
  await testUnguardedSiteBackstop();
  await testCheckConstraint();
  await testIdempotency();
  await testAtomicRollback();
  await testFeeInclusive();

  console.log(`\n${'='.repeat(78)}`);
  console.log(`RESULT: ${pass} passed, ${fail} failed`);
  if (failures.length) { console.log('\nFAILURES:'); failures.forEach(f => console.log('  - ' + f)); }
  console.log('='.repeat(78));
  await POOL.end();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('HARNESS ERROR:', e); process.exit(2); });
