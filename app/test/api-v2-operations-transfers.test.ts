// CRUD API v2 — operations and transfers between accounts.
import { env } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { errorBody, errorOf } from './api-error-helpers';
import {
  setupApiV2Suite,
  api,
  createAccount,
  createOperation,
} from './helpers/api-v2-helpers';

setupApiV2Suite();

describe('operations', () => {
  async function listOperations() {
    const res = await api('GET', '/api/v2/operations');
    expect(res.status).toBe(200);
    return ((await res.json()) as { operations: Record<string, unknown>[] }).operations;
  }

  /** Read the account balance through the API, not from the DB: we check observable behavior. */
  async function balanceOf(accountId: unknown): Promise<number> {
    const res = await api('GET', '/api/v2/accounts');
    const { accounts } = (await res.json()) as { accounts: Record<string, unknown>[] };
    return accounts.find((a) => a.id === accountId)!.balance_minor as number;
  }

  async function accountWithBalance(balanceMinor: number, overrides: Record<string, unknown> = {}) {
    const { account } = await createAccount({ balance_minor: balanceMinor, ...overrides });
    return account;
  }

  it('create: account, kind, subcategory; currency comes from the account, and the origin is manual', async () => {
    const account = await accountWithBalance(100000, { currency: 'RSD' });
    const { operation } = await createOperation(account.id, {
      store: 'Maxi',
      category: 'Продукты',
      subcategory: 'Овощи и фрукты',
      item: 'Огурцы',
      amount_minor: -18990,
    });

    expect(operation).toMatchObject({
      date: '2026-08-10',
      account_id: account.id,
      kind: 'expense',
      store: 'Maxi',
      item: 'Огурцы',
      category: 'Продукты',
      subcategory: 'Овощи и фрукты',
      amount_minor: -18990,
      currency: 'RSD',
      receipt_id: null,
      source: 'manual',
    });
    expect(await listOperations()).toEqual([operation]);
  });

  it('normalizes PII-free gmail: and gdrive: receipt_url shorthands on create and update, and rejects malformed shorthands', async () => {
    const account = await accountWithBalance(100000, { currency: 'RSD' });
    const { operation } = await createOperation(account.id, {
      item: 'Wolt+',
      amount_minor: -39900,
      receipt_url: 'gmail:thread-f:1882927809449213418',
    });
    expect(operation.receipt_url).toBe('https://mail.google.com/mail/#all/thread-f:1882927809449213418');

    const patchRes = await api('PATCH', `/api/v2/operations/${operation.id}`, {
      receipt_url: 'gdrive:1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms',
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { operation: Record<string, unknown> };
    expect(patched.operation.receipt_url).toBe(
      'https://drive.google.com/file/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/view',
    );

    const badRes = await api('POST', '/api/v2/operations', {
      date: '2026-08-10',
      account_id: account.id,
      kind: 'expense',
      item: 'Bad ref',
      amount_minor: -100,
      receipt_url: 'gmail:user@example.com',
    });
    expect(badRes.status).toBe(400);
  });

  // The main new behavior of this task: the operation amount adjusts the account balance when
  // it is saved (owner's decision 2026-08-12).
  it('an expense decreases the account balance, income increases it, and a refund puts it back', async () => {
    const account = await accountWithBalance(100000);

    await createOperation(account.id, { amount_minor: -25000 });
    expect(await balanceOf(account.id)).toBe(75000);

    await createOperation(account.id, { kind: 'income', item: 'Зарплата', amount_minor: 500000 });
    expect(await balanceOf(account.id)).toBe(575000);

    await createOperation(account.id, { kind: 'refund', item: 'Возврат наушников', amount_minor: 4999 });
    expect(await balanceOf(account.id)).toBe(579999);
  });

  // The "checked with the bank" mark does not move because of our adjustment:
  // an amount we computed is not a reconciliation, and using it to clear the
  // "time to reconcile" reminder would lie exactly where the discrepancy accumulates.
  it('a balance adjustment does not move balance_updated_at', async () => {
    const account = await accountWithBalance(100000);
    const before = (await (await api('GET', '/api/v2/accounts')).json()) as { accounts: Record<string, unknown>[] };
    const stampBefore = before.accounts[0]!.balance_updated_at;

    await createOperation(account.id, { amount_minor: -25000 });

    const after = (await (await api('GET', '/api/v2/accounts')).json()) as { accounts: Record<string, unknown>[] };
    expect(after.accounts[0]!.balance_updated_at).toBe(stampBefore);
    expect(after.accounts[0]!.balance_minor).toBe(75000);
  });

  it('the list is newest first, and same-day rows put the later entry above', async () => {
    const account = await accountWithBalance(1000000);
    await createOperation(account.id, { date: '2026-08-01', item: 'Старая' });
    await createOperation(account.id, { date: '2026-08-10', item: 'Первая того дня' });
    await createOperation(account.id, { date: '2026-08-10', item: 'Вторая того дня' });

    expect((await listOperations()).map((o) => o.item)).toEqual(['Вторая того дня', 'Первая того дня', 'Старая']);
  });

  it('the currency in the response is the account currency, and each operation takes its own from its account', async () => {
    const rsd = await accountWithBalance(0, { currency: 'RSD' });
    const eur = await accountWithBalance(0, { name: 'Евровый', currency: 'EUR' });
    await createOperation(rsd.id, { item: 'Кофе' });
    await createOperation(eur.id, { item: 'Подписка' });

    const byItem = Object.fromEntries((await listOperations()).map((o) => [o.item, o.currency]));
    expect(byItem).toEqual({ Кофе: 'RSD', Подписка: 'EUR' });
  });

  it('a currency from the client is not accepted at all — the field is unknown', async () => {
    const account = await accountWithBalance(0, { currency: 'RSD' });
    const { operation } = await createOperation(account.id, { currency: 'JPY' });
    expect(operation.currency).toBe('RSD');
  });

  // The sign is the balance delta, and the kind must agree with it. Silently fixing the sign
  // is not allowed: the client got one of the two fields wrong, and it is not known which.
  it('rejects an expense with a plus and income with a minus', async () => {
    const account = await accountWithBalance(100000);

    const plus = await api('POST', '/api/v2/operations', {
      date: '2026-08-10', account_id: account.id, kind: 'expense', item: 'Кофе', amount_minor: 350,
    });
    expect(plus.status).toBe(400);
    expect((await errorBody(plus)).code).toBe('AMOUNT_MUST_BE_NEGATIVE');

    const minus = await api('POST', '/api/v2/operations', {
      date: '2026-08-10', account_id: account.id, kind: 'income', item: 'Зарплата', amount_minor: -350,
    });
    expect(minus.status).toBe(400);
    expect((await errorBody(minus)).code).toBe('AMOUNT_MUST_BE_POSITIVE');

    expect(await listOperations()).toEqual([]);
    expect(await balanceOf(account.id)).toBe(100000);
  });

  it('rejects an unknown operation kind', async () => {
    const account = await accountWithBalance(0);
    const res = await api('POST', '/api/v2/operations', {
      date: '2026-08-10', account_id: account.id, kind: 'transfer', item: 'Перевод', amount_minor: -350,
    });
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toContain('kind');
  });

  it('rejects a subcategory without a category — both on create and on edit', async () => {
    const account = await accountWithBalance(0);
    const res = await api('POST', '/api/v2/operations', {
      date: '2026-08-10', account_id: account.id, kind: 'expense', item: 'Огурцы',
      amount_minor: -350, subcategory: 'Овощи и фрукты',
    });
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toContain('subcategory');

    const { operation } = await createOperation(account.id, { category: 'Продукты', subcategory: 'Овощи и фрукты' });
    const cleared = await api('PATCH', `/api/v2/operations/${operation.id}`, { category: '' });
    expect(cleared.status).toBe(400);
  });

  it('rejects an operation with no account and with a missing account', async () => {
    const noAccount = await api('POST', '/api/v2/operations', {
      date: '2026-08-10', kind: 'expense', item: 'Кофе', amount_minor: -350,
    });
    expect(noAccount.status).toBe(400);
    expect(await errorOf(noAccount)).toContain('account_id');

    const missing = await api('POST', '/api/v2/operations', {
      date: '2026-08-10', account_id: 999, kind: 'expense', item: 'Кофе', amount_minor: -350,
    });
    expect(missing.status).toBe(400);
    expect((await errorBody(missing)).code).toBe('ACCOUNT_NOT_FOUND');
  });

  it('rejects a zero amount, a fractional amount, a date that does not exist, and an empty name', async () => {
    const account = await accountWithBalance(100000);
    const bad = async (body: Record<string, unknown>) =>
      (await api('POST', '/api/v2/operations', {
        date: '2026-08-10', account_id: account.id, kind: 'expense', item: 'Кофе', amount_minor: -350, ...body,
      })).status;

    expect(await bad({ amount_minor: 0 })).toBe(400);
    expect(await bad({ amount_minor: -3.5 })).toBe(400);
    expect(await bad({ date: '2026-02-30' })).toBe(400);
    expect(await bad({ item: '   ' })).toBe(400);
    expect(await listOperations()).toEqual([]);
    expect(await balanceOf(account.id)).toBe(100000);
  });

  // Requirement: reject before the operations_source_matches_receipt CHECK.
  // The schema safety net is illusory here: the INSERT writes NULL and 'manual'
  // as literals, so the submitted value never reaches the CHECK. Drop the check —
  // and the result is not a 500 but a quiet 201 with an empty receipt link, and `toEqual([])` catches that.
  it('receipt_id and source are not accepted through manual entry', async () => {
    const account = await accountWithBalance(0);
    const withReceipt = await api('POST', '/api/v2/operations', {
      date: '2026-08-10', account_id: account.id, kind: 'expense', item: 'Кофе', amount_minor: -350, receipt_id: 1,
    });
    expect(withReceipt.status).toBe(400);
    expect(await errorOf(withReceipt)).toContain('receipt_id');

    const withSource = await api('POST', '/api/v2/operations', {
      date: '2026-08-10', account_id: account.id, kind: 'expense', item: 'Кофе', amount_minor: -350, source: 'receipt',
    });
    expect(withSource.status).toBe(400);
    expect(await errorOf(withSource)).toContain('source');
    expect(await listOperations()).toEqual([]);
  });

  it('PATCH changes the fields that were sent and does not touch the origin', async () => {
    const account = await accountWithBalance(100000);
    const { operation } = await createOperation(account.id, { store: 'Maxi' });

    const res = await api('PATCH', `/api/v2/operations/${operation.id}`, {
      item: 'Чай', category: 'Продукты', subcategory: 'Напитки',
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { operation: Record<string, unknown> }).operation).toMatchObject({
      item: 'Чай', category: 'Продукты', subcategory: 'Напитки', store: 'Maxi',
      amount_minor: -350, source: 'manual', receipt_id: null,
    });
  });

  it('accepts comment, receipt_url, and fiscal_receipt_id on create and on edit; rejects javascript:', async () => {
    const account = await accountWithBalance(100000);
    const purs = 'https://suf.purs.gov.rs/v/?vl=' + 'A'.repeat(200);
    const { operation } = await createOperation(account.id, {
      comment: '  акция  ',
      receipt_url: `  ${purs}  `,
      fiscal_receipt_id: '  PFR-MAXI-GROCERY  ',
    });
    expect(operation).toMatchObject({
      comment: 'акция',
      receipt_url: purs,
      fiscal_receipt_id: 'PFR-MAXI-GROCERY',
    });

    const listed = await listOperations();
    expect(listed[0]).toMatchObject({
      id: operation.id,
      comment: 'акция',
      receipt_url: purs,
      fiscal_receipt_id: 'PFR-MAXI-GROCERY',
    });

    const cleared = await api('PATCH', `/api/v2/operations/${operation.id}`, {
      comment: null,
      receipt_url: '',
      fiscal_receipt_id: '',
    });
    expect(cleared.status).toBe(200);
    expect(((await cleared.json()) as { operation: Record<string, unknown> }).operation).toMatchObject({
      comment: null,
      receipt_url: null,
      fiscal_receipt_id: null,
    });

    const bad = await api('PATCH', `/api/v2/operations/${operation.id}`, {
      receipt_url: 'javascript:alert(1)',
    });
    expect(bad.status).toBe(400);
    expect((await errorBody(bad)).code).toBe('INVALID_RECEIPT_URL');

    const tooLong = await api('PATCH', `/api/v2/operations/${operation.id}`, {
      fiscal_receipt_id: 'X'.repeat(129),
    });
    expect(tooLong.status).toBe(400);
    expect((await errorBody(tooLong)).code).toBe('INVALID_FISCAL_RECEIPT_ID');
  });

  // Without this, a corrected typo (350 instead of 3500) would leave the account wrong
  // forever: one operation is already applied, and editing it would have skipped the balance.
  it('PATCH of the amount adjusts the balance by exactly the difference', async () => {
    const account = await accountWithBalance(100000);
    const { operation } = await createOperation(account.id, { amount_minor: -35000 });
    expect(await balanceOf(account.id)).toBe(65000);

    const res = await api('PATCH', `/api/v2/operations/${operation.id}`, { amount_minor: -3500 });
    expect(res.status).toBe(200);
    expect(await balanceOf(account.id)).toBe(96500);
  });

  it('PATCH that changes the account takes the amount off the old one and puts it on the new one', async () => {
    const from = await accountWithBalance(100000);
    const to = await accountWithBalance(50000, { name: 'Второй' });
    const { operation } = await createOperation(from.id, { amount_minor: -25000 });
    expect(await balanceOf(from.id)).toBe(75000);

    const res = await api('PATCH', `/api/v2/operations/${operation.id}`, { account_id: to.id });
    expect(res.status).toBe(200);
    expect(await balanceOf(from.id)).toBe(100000);
    expect(await balanceOf(to.id)).toBe(25000);
  });

  // An operation has no currency of its own, so changing the account changes the currency, and
  // the amount has to be named again. Without this check, moving "1 500,00 RSD" onto
  // a dollar account returned 200 and left amount_minor as-is: dinars silently
  // became dollars without a single column changing. The dimension lock
  // does not close this path — it forbids changing the currency OF THE ACCOUNT.
  it('PATCH that moves to an account in another currency without an amount → 400, and nothing is touched', async () => {
    const rsd = await accountWithBalance(0, { currency: 'RSD' });
    const usd = await accountWithBalance(0, { name: 'Долларовый', currency: 'USD' });
    const { operation } = await createOperation(rsd.id, { amount_minor: -150000 });

    const res = await api('PATCH', `/api/v2/operations/${operation.id}`, { account_id: usd.id });
    expect(res.status).toBe(400);
    const error = await errorBody(res);
    expect(error.code).toBe('CURRENCY_CHANGE_REQUIRES_AMOUNT');
    expect(error.params).toMatchObject({ fromCurrency: 'RSD', toCurrency: 'USD' });

    expect((await listOperations())[0]).toMatchObject({ account_id: rsd.id, currency: 'RSD', amount_minor: -150000 });
    expect(await balanceOf(rsd.id)).toBe(-150000);
    expect(await balanceOf(usd.id)).toBe(0);
  });

  it('PATCH that moves to an account in another currency and includes an amount succeeds', async () => {
    const rsd = await accountWithBalance(0, { currency: 'RSD' });
    const usd = await accountWithBalance(0, { name: 'Долларовый', currency: 'USD' });
    const { operation } = await createOperation(rsd.id, { amount_minor: -150000 });

    const res = await api('PATCH', `/api/v2/operations/${operation.id}`, { account_id: usd.id, amount_minor: -1500 });
    expect(res.status).toBe(200);
    expect(await balanceOf(rsd.id)).toBe(0);
    expect(await balanceOf(usd.id)).toBe(-1500);
  });

  // Accounts in the same currency do not revalue anything when money is moved — requiring an amount there
  // would get in the way of an ordinary "charged the wrong card".
  it('PATCH that moves to an account of the same currency does not require an amount', async () => {
    const from = await accountWithBalance(0, { currency: 'RSD' });
    const to = await accountWithBalance(0, { name: 'Второй динаровый', currency: 'RSD' });
    const { operation } = await createOperation(from.id, { amount_minor: -150000 });

    expect((await api('PATCH', `/api/v2/operations/${operation.id}`, { account_id: to.id })).status).toBe(200);
    expect(await balanceOf(to.id)).toBe(-150000);
  });

  it('PATCH that changes the account returns the currency of the NEW account', async () => {
    const rsd = await accountWithBalance(0, { currency: 'RSD' });
    const eur = await accountWithBalance(0, { name: 'Евровый', currency: 'EUR' });
    const { operation } = await createOperation(rsd.id);

    const res = await api('PATCH', `/api/v2/operations/${operation.id}`, { account_id: eur.id, amount_minor: -3 });
    expect(((await res.json()) as { operation: Record<string, unknown> }).operation.currency).toBe('EUR');
  });

  // The rule is evaluated on the effective row: changing only the kind of an expense
  // with a negative amount must produce a clear 400, not run into the CHECK.
  it('PATCH of kind without an amount that breaks the sign → 400, and the balance is untouched', async () => {
    const account = await accountWithBalance(100000);
    const { operation } = await createOperation(account.id, { amount_minor: -35000 });

    const res = await api('PATCH', `/api/v2/operations/${operation.id}`, { kind: 'income' });
    expect(res.status).toBe(400);
    expect((await errorBody(res)).code).toBe('AMOUNT_MUST_BE_POSITIVE');
    expect(await balanceOf(account.id)).toBe(65000);
  });

  it('PATCH of kind together with an amount succeeds and adjusts the balance', async () => {
    const account = await accountWithBalance(100000);
    const { operation } = await createOperation(account.id, { amount_minor: -35000 });

    const res = await api('PATCH', `/api/v2/operations/${operation.id}`, { kind: 'income', amount_minor: 35000 });
    expect(res.status).toBe(200);
    expect(await balanceOf(account.id)).toBe(135000);
  });

  it('PATCH with the previous values → 200, and the row and the balance are untouched', async () => {
    const account = await accountWithBalance(100000);
    const { operation } = await createOperation(account.id);

    const res = await api('PATCH', `/api/v2/operations/${operation.id}`, { item: 'Кофе', amount_minor: -350 });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { operation: Record<string, unknown> }).operation).toEqual(operation);
    expect(await balanceOf(account.id)).toBe(99650);
  });

  it('PATCH does not accept receipt_id or source, and an empty body → 400', async () => {
    const account = await accountWithBalance(0);
    const { operation } = await createOperation(account.id);

    expect((await api('PATCH', `/api/v2/operations/${operation.id}`, { receipt_id: 1 })).status).toBe(400);
    expect((await api('PATCH', `/api/v2/operations/${operation.id}`, { source: 'receipt' })).status).toBe(400);
    expect((await api('PATCH', `/api/v2/operations/${operation.id}`, { nonsense: 1 })).status).toBe(400);
  });

  it('DELETE returns the amount onto the balance', async () => {
    const account = await accountWithBalance(100000);
    const { operation } = await createOperation(account.id, { amount_minor: -25000 });
    expect(await balanceOf(account.id)).toBe(75000);

    const res = await api('DELETE', `/api/v2/operations/${operation.id}`);
    expect(res.status).toBe(204);
    expect(await balanceOf(account.id)).toBe(100000);
    expect(await listOperations()).toEqual([]);
  });

  it('PATCH and DELETE of a missing operation → 404, and a non-numeric id does too', async () => {
    expect((await api('PATCH', '/api/v2/operations/999', { item: 'Чай' })).status).toBe(404);
    expect((await api('DELETE', '/api/v2/operations/999')).status).toBe(404);
    expect((await api('PATCH', '/api/v2/operations/abc', { item: 'Чай' })).status).toBe(404);
    expect((await api('DELETE', '/api/v2/operations/1.5')).status).toBe(404);
  });

  it('DELETE of a missing operation does not touch the balance', async () => {
    const account = await accountWithBalance(100000);
    await api('DELETE', '/api/v2/operations/999');
    expect(await balanceOf(account.id)).toBe(100000);
  });

  // The dimension lock is closed by operations the same way it is by planned items, and this
  // is not symmetry for its own sake: an operation currency is not stored, it is taken from the account
  // — changing the account currency would rewrite the meaning of every amount on it.
  it('an operation closes the account dimension lock and forbids deleting the account', async () => {
    const account = await accountWithBalance(100000, { currency: 'RSD' });
    await createOperation(account.id);

    const patched = await api('PATCH', `/api/v2/accounts/${account.id}`, { currency: 'EUR', balance_minor: 0 });
    expect(patched.status).toBe(409);

    const deleted = await api('DELETE', `/api/v2/accounts/${account.id}`);
    expect(deleted.status).toBe(409);
  });

  // An invariant that must hold through any race: the account balance equals
  // "starting balance + the sum of every operation on it". The previous version computed the delta
  // in JS from a snapshot it had read — and two parallel PATCHes produced a lost update:
  // both answered 200, and the balance was 55000 instead of 70000. Live subqueries in the batch
  // close this: whatever the neighbor managed to do, what gets removed and applied is
  // whatever actually sits in the row.
  it('two parallel PATCHes do not let the balance diverge from the history', async () => {
    const account = await accountWithBalance(100000);
    const id = (await createOperation(account.id, { amount_minor: -25000 })).operation.id as number;
    expect(await balanceOf(account.id)).toBe(75000);

    // A neighboring PATCH slips in exactly between our SELECT and our batch.
    const realBatch = env.DB.batch.bind(env.DB);
    const spy = vi.spyOn(env.DB, 'batch').mockImplementation((async (statements: unknown) => {
      spy.mockRestore();
      const other = await api('PATCH', `/api/v2/operations/${id}`, { amount_minor: -40000 });
      expect(other.status).toBe(200);
      return realBatch(statements as never);
    }) as never);

    const res = await api('PATCH', `/api/v2/operations/${id}`, { amount_minor: -30000 });
    expect(res.status).toBe(200);

    const stored = (await listOperations())[0]!.amount_minor as number;
    expect(await balanceOf(account.id)).toBe(100000 + stored);
  });

  // The same invariant, but the race moves the operation to another account: the previous version
  // took the amount off the account from its own snapshot and left both accounts wrong.
  it('editing the amount against a parallel account move does not break the invariant', async () => {
    const a = await accountWithBalance(100000);
    const b = await accountWithBalance(100000, { name: 'Второй' });
    const id = (await createOperation(a.id, { amount_minor: -25000 })).operation.id as number;

    const realBatch = env.DB.batch.bind(env.DB);
    const spy = vi.spyOn(env.DB, 'batch').mockImplementation((async (statements: unknown) => {
      spy.mockRestore();
      expect((await api('PATCH', `/api/v2/operations/${id}`, { account_id: b.id })).status).toBe(200);
      return realBatch(statements as never);
    }) as never);

    expect((await api('PATCH', `/api/v2/operations/${id}`, { amount_minor: -30000 })).status).toBe(200);

    const stored = (await listOperations())[0]!;
    const [balanceA, balanceB] = [await balanceOf(a.id), await balanceOf(b.id)];
    // There is exactly one operation — its contribution must sit on exactly one account.
    expect(stored.account_id === a.id ? [balanceA, balanceB] : [balanceB, balanceA]).toEqual([
      100000 + (stored.amount_minor as number),
      100000,
    ]);
  });

  // The whole balance correction rests on a D1 batch being a single transaction.
  // Check the claim directly: if the second statement fails, the first must not
  // remain applied.
  it('a D1 batch is atomic — the whole balance correction rests on that', async () => {
    const account = await accountWithBalance(100000);
    await expect(
      env.DB.batch([
        env.DB.prepare('UPDATE accounts SET balance_minor = balance_minor - 25000 WHERE id = ?').bind(account.id),
        // Violates operations_sign_matches_kind — an expense with a positive amount.
        env.DB.prepare(
          `INSERT INTO operations (date, account_id, kind, item, amount_minor, source)
           VALUES ('2026-08-10', ?, 'expense', 'Кофе', 350, 'manual')`,
        ).bind(account.id),
      ]),
    ).rejects.toThrow();

    expect(await balanceOf(account.id)).toBe(100000);
  });
});

describe('API v2: transfers between accounts (/api/v2/transfers)', () => {
  async function listOperations() {
    const res = await api('GET', '/api/v2/operations');
    expect(res.status).toBe(200);
    return ((await res.json()) as { operations: Record<string, unknown>[] }).operations;
  }

  async function balanceOf(accountId: unknown): Promise<number> {
    const res = await api('GET', '/api/v2/accounts');
    const { accounts } = (await res.json()) as { accounts: Record<string, unknown>[] };
    return accounts.find((a) => a.id === accountId)!.balance_minor as number;
  }

  it('creates a transfer between accounts in the same currency and moves both balances atomically', async () => {
    const { account: from } = await createAccount({ name: 'Карта', currency: 'RSD', balance_minor: 100000 });
    const { account: to } = await createAccount({ name: 'Наличные', currency: 'RSD', balance_minor: 20000 });

    const res = await api('POST', '/api/v2/transfers', {
      date: '2026-08-15',
      from_account_id: from.id,
      to_account_id: to.id,
      from_amount_minor: 30000,
      to_amount_minor: 30000,
      item: 'Снятие в банкомате',
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      transfer: {
        id: number;
        from_operation: { id: number; account_id: number; kind: string; amount_minor: number; transfer_id: number };
        to_operation: { id: number; account_id: number; kind: string; amount_minor: number; transfer_id: number };
      };
    };

    expect(body.transfer.id).toBeTypeOf('number');
    expect(body.transfer.from_operation).toMatchObject({
      account_id: from.id,
      kind: 'transfer_out',
      amount_minor: -30000,
      transfer_id: body.transfer.id,
      item: 'Снятие в банкомате',
    });
    expect(body.transfer.to_operation).toMatchObject({
      account_id: to.id,
      kind: 'transfer_in',
      amount_minor: 30000,
      transfer_id: body.transfer.id,
      item: 'Снятие в банкомате',
    });

    expect(await balanceOf(from.id)).toBe(70000);
    expect(await balanceOf(to.id)).toBe(50000);

    const ops = await listOperations();
    expect(ops).toHaveLength(2);
  });

  it('creates a transfer between accounts in different currencies (conversion)', async () => {
    const { account: usd } = await createAccount({ name: 'USD счет', currency: 'USD', balance_minor: 100000 });
    const { account: rsd } = await createAccount({ name: 'RSD счет', currency: 'RSD', balance_minor: 0 });

    const res = await api('POST', '/api/v2/transfers', {
      date: '2026-08-15',
      from_account_id: usd.id,
      to_account_id: rsd.id,
      from_amount_minor: 10000, // $100.00
      to_amount_minor: 1080000, // 10,800.00 RSD
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      transfer: {
        id: number;
        from_operation: { amount_minor: number; currency: string; item: string };
        to_operation: { amount_minor: number; currency: string; item: string };
      };
    };

    expect(body.transfer.from_operation.amount_minor).toBe(-10000);
    expect(body.transfer.from_operation.currency).toBe('USD');
    expect(body.transfer.from_operation.item).toBe(`Transfer to "${rsd.name}"`);

    expect(body.transfer.to_operation.amount_minor).toBe(1080000);
    expect(body.transfer.to_operation.currency).toBe('RSD');
    expect(body.transfer.to_operation.item).toBe(`Transfer from "${usd.name}"`);

    expect(await balanceOf(usd.id)).toBe(90000);
    expect(await balanceOf(rsd.id)).toBe(1080000);
  });

  it('rejects a transfer to the same account', async () => {
    const { account } = await createAccount({ balance_minor: 50000 });
    const res = await api('POST', '/api/v2/transfers', {
      date: '2026-08-15',
      from_account_id: account.id,
      to_account_id: account.id,
      from_amount_minor: 1000,
      to_amount_minor: 1000,
    });
    expect(res.status).toBe(400);
    expect((await errorBody(res)).code).toBe('ACCOUNTS_MUST_DIFFER');
  });

  it('rejects a transfer with a zero amount or to a missing account', async () => {
    const { account } = await createAccount({ balance_minor: 50000 });
    const zeroRes = await api('POST', '/api/v2/transfers', {
      date: '2026-08-15',
      from_account_id: account.id,
      to_account_id: 99999,
      from_amount_minor: 0,
      to_amount_minor: 1000,
    });
    expect(zeroRes.status).toBe(400);

    const missingRes = await api('POST', '/api/v2/transfers', {
      date: '2026-08-15',
      from_account_id: account.id,
      to_account_id: 99999,
      from_amount_minor: 1000,
      to_amount_minor: 1000,
    });
    expect(missingRes.status).toBe(400);
    expect((await errorBody(missingRes)).code).toBe('TO_ACCOUNT_NOT_FOUND');
  });

  it('rejects creating transfer_out/transfer_in directly through POST /operations', async () => {
    const { account } = await createAccount({ balance_minor: 50000 });
    const res = await api('POST', '/api/v2/operations', {
      date: '2026-08-15',
      account_id: account.id,
      kind: 'transfer_out',
      item: 'Прямой перевод',
      amount_minor: -1000,
    });
    expect(res.status).toBe(400);
    expect((await errorBody(res)).code).toBe('TRANSFER_VIA_OPERATIONS_FORBIDDEN');
  });

  it('delete via DELETE /api/v2/transfers/:id removes both operations and restores both balances', async () => {
    const { account: from } = await createAccount({ balance_minor: 100000 });
    const { account: to } = await createAccount({ balance_minor: 20000 });

    const createRes = await api('POST', '/api/v2/transfers', {
      date: '2026-08-15',
      from_account_id: from.id,
      to_account_id: to.id,
      from_amount_minor: 30000,
      to_amount_minor: 30000,
    });
    const { transfer } = (await createRes.json()) as { transfer: { id: number } };

    expect(await balanceOf(from.id)).toBe(70000);
    expect(await balanceOf(to.id)).toBe(50000);

    const delRes = await api('DELETE', `/api/v2/transfers/${transfer.id}`);
    expect(delRes.status).toBe(204);

    expect(await balanceOf(from.id)).toBe(100000);
    expect(await balanceOf(to.id)).toBe(20000);
    expect(await listOperations()).toEqual([]);
  });

  it('deleting one leg of a transfer via DELETE /api/v2/operations/:id removes the whole transfer and restores both balances', async () => {
    const { account: from } = await createAccount({ balance_minor: 100000 });
    const { account: to } = await createAccount({ balance_minor: 20000 });

    const createRes = await api('POST', '/api/v2/transfers', {
      date: '2026-08-15',
      from_account_id: from.id,
      to_account_id: to.id,
      from_amount_minor: 40000,
      to_amount_minor: 40000,
    });
    const { transfer } = (await createRes.json()) as {
      transfer: { from_operation: { id: number } };
    };

    const delRes = await api('DELETE', `/api/v2/operations/${transfer.from_operation.id}`);
    expect(delRes.status).toBe(204);

    expect(await balanceOf(from.id)).toBe(100000);
    expect(await balanceOf(to.id)).toBe(20000);
    expect(await listOperations()).toEqual([]);
  });

  it('forbids changing the amount, account, or kind of a transfer operation via PATCH /operations/:id', async () => {
    const { account: from } = await createAccount({ balance_minor: 100000 });
    const { account: to } = await createAccount({ balance_minor: 20000 });

    const createRes = await api('POST', '/api/v2/transfers', {
      date: '2026-08-15',
      from_account_id: from.id,
      to_account_id: to.id,
      from_amount_minor: 15000,
      to_amount_minor: 15000,
    });
    const { transfer } = (await createRes.json()) as {
      transfer: { from_operation: { id: number } };
    };

    const patchAmount = await api('PATCH', `/api/v2/operations/${transfer.from_operation.id}`, { amount_minor: -20000 });
    expect(patchAmount.status).toBe(400);
    expect((await errorBody(patchAmount)).code).toBe('TRANSFER_FIELDS_ATOMIC');

    const patchAccount = await api('PATCH', `/api/v2/operations/${transfer.from_operation.id}`, { account_id: to.id });
    expect(patchAccount.status).toBe(400);

    const patchKind = await api('PATCH', `/api/v2/operations/${transfer.from_operation.id}`, { kind: 'expense' });
    expect(patchKind.status).toBe(400);

    // But it does allow changing the description (item) or the date
    const patchItem = await api('PATCH', `/api/v2/operations/${transfer.from_operation.id}`, { item: 'Новое описание' });
    expect(patchItem.status).toBe(200);
    expect(((await patchItem.json()) as { operation: { item: string } }).operation.item).toBe('Новое описание');
  });

  it('PUT /transfers/:id changes both amounts and recalculates the balances correctly', async () => {
    const from = (await createAccount({ balance_minor: 100000, currency: 'RSD', name: 'Списание' })).account;
    const to = (await createAccount({ balance_minor: 50000, currency: 'RSD', name: 'Зачисление' })).account;
    const createRes = await api('POST', '/api/v2/transfers', {
      date: '2026-08-15',
      from_account_id: from.id,
      to_account_id: to.id,
      from_amount_minor: 15000,
      to_amount_minor: 15000,
    });
    const { transfer } = (await createRes.json()) as {
      transfer: { id: number; from_operation: { id: number }; to_operation: { id: number } };
    };
    expect(await balanceOf(from.id)).toBe(85000);
    expect(await balanceOf(to.id)).toBe(65000);

    // Correct the incoming amount from 15000 to 9925.12 (as on a real exchange receipt).
    const putRes = await api('PUT', `/api/v2/transfers/${transfer.id}`, {
      date: '2026-08-15',
      from_account_id: from.id,
      to_account_id: to.id,
      from_amount_minor: 15000,
      to_amount_minor: 992512,
    });
    expect(putRes.status).toBe(200);
    const body = (await putRes.json()) as {
      transfer: { from_operation: { amount_minor: number }; to_operation: { amount_minor: number } };
    };
    expect(body.transfer.from_operation.amount_minor).toBe(-15000);
    expect(body.transfer.to_operation.amount_minor).toBe(992512);

    // Balances: the debit stayed -15000 (unchanged), the credit became +992512.
    expect(await balanceOf(from.id)).toBe(85000);
    expect(await balanceOf(to.id)).toBe(50000 + 992512);
  });

  it('PUT /transfers/:id without date keeps the existing transfer date', async () => {
    const from = (await createAccount({ balance_minor: 100000, currency: 'RSD', name: 'From' })).account;
    const to = (await createAccount({ balance_minor: 0, currency: 'RSD', name: 'To' })).account;
    const createRes = await api('POST', '/api/v2/transfers', {
      date: '2026-08-15', from_account_id: from.id, to_account_id: to.id,
      from_amount_minor: 1000, to_amount_minor: 1000,
    });
    const { transfer } = (await createRes.json()) as { transfer: { id: number } };
    const putRes = await api('PUT', `/api/v2/transfers/${transfer.id}`, { from_amount_minor: 2000, to_amount_minor: 2000 });
    expect(putRes.status).toBe(200);
    const body = (await putRes.json()) as { transfer: { from_operation: { date: string; amount_minor: number }; to_operation: { date: string } } };
    expect(body.transfer.from_operation.date).toBe('2026-08-15');
    expect(body.transfer.to_operation.date).toBe('2026-08-15');
    expect(body.transfer.from_operation.amount_minor).toBe(-2000);
  });

  it('PUT /transfers/:id rejects a zero amount and does not corrupt the balance', async () => {
    const from = (await createAccount({ balance_minor: 100000, currency: 'RSD', name: 'Списание' })).account;
    const to = (await createAccount({ balance_minor: 0, currency: 'RSD', name: 'Зачисление' })).account;
    const createRes = await api('POST', '/api/v2/transfers', {
      date: '2026-08-15', from_account_id: from.id, to_account_id: to.id,
      from_amount_minor: 1000, to_amount_minor: 1000,
    });
    const { transfer } = (await createRes.json()) as { transfer: { id: number } };

    const bad = await api('PUT', `/api/v2/transfers/${transfer.id}`, {
      date: '2026-08-15', from_account_id: from.id, to_account_id: to.id,
      from_amount_minor: 0, to_amount_minor: 1000,
    });
    expect(bad.status).toBe(400);
    // Balances were not touched.
    expect(await balanceOf(from.id)).toBe(99000);
    expect(await balanceOf(to.id)).toBe(1000);
  });

  it('PUT /transfers/:id rejects a currency change without an explicit new amount', async () => {
    const from = (await createAccount({ balance_minor: 100000, currency: 'RSD', name: 'Списание' })).account;
    const to = (await createAccount({ balance_minor: 0, currency: 'RSD', name: 'Зачисление' })).account;
    const usd = (await createAccount({ balance_minor: 0, currency: 'USD', name: 'USD' })).account;
    const createRes = await api('POST', '/api/v2/transfers', {
      date: '2026-08-15', from_account_id: from.id, to_account_id: to.id,
      from_amount_minor: 1000, to_amount_minor: 1000,
    });
    const { transfer } = (await createRes.json()) as { transfer: { id: number } };

    // Move the credit onto a USD account without to_amount_minor in the new currency.
    const bad = await api('PUT', `/api/v2/transfers/${transfer.id}`, {
      date: '2026-08-15', from_account_id: from.id, to_account_id: usd.id,
      from_amount_minor: 1000,
    });
    expect(bad.status).toBe(400);
    expect((await errorBody(bad)).code).toBe('TRANSFER_TO_CURRENCY_CHANGE_REQUIRES_AMOUNT');
  });

  it('PUT /transfers/:id rejects a missing transfer → 404', async () => {
    const res = await api('PUT', '/api/v2/transfers/999999', {
      date: '2026-08-15', from_account_id: 1, to_account_id: 2,
      from_amount_minor: 100, to_amount_minor: 100,
    });
    expect(res.status).toBe(404);
  });
});
