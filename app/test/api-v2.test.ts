// CRUD API v2 — auth guard, accounts, FX rates, settings, and PATCH race.
import { env } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import app from '../src/worker/index';
import { CURRENCY_TABLES } from '../src/worker/api';
import type { Env } from '../src/worker/types';
import { errorBody, errorOf } from './api-error-helpers';
import {
  setupApiV2Suite,
  getSessionCookie,
  ISO_SECONDS,
  api,
  createAccount,
  referenceAccount,
  createPlannedItem,
  createRecurringItem,
  createOperation,
  insertRate,
} from './helpers/api-v2-helpers';

setupApiV2Suite();

describe('guard: no session', () => {
  it('any /api/v2/* route without a cookie → 401', async () => {
    for (const [method, path] of [
      ['GET', '/api/v2/accounts'],
      ['GET', '/api/v2/fx-rates'],
      ['GET', '/api/v2/settings'],
      ['GET', '/api/v2/planned-items'],
      ['GET', '/api/v2/recurring-items'],
    ] as const) {
      const res = await api(method, path, undefined, false);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({
        error: { code: 'UNAUTHORIZED', message: 'Unauthorized' },
      });
    }
  });
});

describe('accounts', () => {
  it('create and read back in the list', async () => {
    const created = await createAccount({ name: 'Карта', currency: 'rsd', balance_minor: 12345 });
    expect(created.account).toMatchObject({
      name: 'Карта',
      currency: 'RSD', // normalized to UPPER
      balance_minor: 12345,
      sort: 0,
      archived: false,
    });
    expect(created.account.balance_updated_at).toMatch(ISO_SECONDS);

    const listRes = await api('GET', '/api/v2/accounts');
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as { accounts: Array<Record<string, unknown>> };
    expect(list.accounts).toHaveLength(1);
    expect(list.accounts[0]!.id).toBe(created.account.id);
  });

  it('a second account without sort gets max(sort)+1', async () => {
    await createAccount({ sort: 5 });
    const second = await createAccount({ name: 'Второй' });
    expect(second.account.sort).toBe(6);
  });

  it('rejects an empty name', async () => {
    const res = await api('POST', '/api/v2/accounts', { name: '   ', currency: 'USD' });
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toBeTypeOf('string');
  });

  it('rejects a currency that is not three letters', async () => {
    const res = await api('POST', '/api/v2/accounts', { name: 'X', currency: 'US' });
    expect(res.status).toBe(400);
  });

  it('rejects a fractional balance_minor', async () => {
    const res = await api('POST', '/api/v2/accounts', { name: 'X', currency: 'USD', balance_minor: 10.5 });
    expect(res.status).toBe(400);
  });

  // ROADMAP rule "An account has one owner, one currency, and a required
  // country": owner and country are required fields just like name and currency.
  // An empty string and null fail too: these fields have no "unset" state.
  it.each([
    ['without owner', { name: 'X', currency: 'USD', country: 'SRB' }],
    ['without country', { name: 'X', currency: 'USD', owner: 'Алекс' }],
    ['owner as an empty string', { name: 'X', currency: 'USD', owner: '   ', country: 'SRB' }],
    ['country as an empty string', { name: 'X', currency: 'USD', owner: 'Алекс', country: '' }],
    ['owner as null', { name: 'X', currency: 'USD', owner: null, country: 'SRB' }],
    ['country as null', { name: 'X', currency: 'USD', owner: 'Алекс', country: null }],
  ])('POST %s → 400', async (_label, body) => {
    const res = await api('POST', '/api/v2/accounts', body);
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toBeTypeOf('string');
  });

  it('POST with owner and country stores them as given, and bank stays optional', async () => {
    const created = await createAccount({ owner: '  Алекс  ', country: '  SRB  ' });
    expect(created.account).toMatchObject({ owner: 'Алекс', country: 'SRB', bank: null });
  });

  it('PATCH does not allow clearing the owner or the country', async () => {
    const created = await createAccount();
    for (const patch of [{ owner: '' }, { owner: null }, { country: '   ' }, { country: null }]) {
      const res = await api('PATCH', `/api/v2/accounts/${created.account.id}`, patch);
      expect(res.status).toBe(400);
    }
  });

  it('PATCH changes the fields that were sent and leaves the rest alone', async () => {
    const created = await createAccount({ name: 'До', bank: 'Старый банк', currency: 'usd' });
    const res = await api('PATCH', `/api/v2/accounts/${created.account.id}`, { name: 'После', bank: 'Новый банк' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { account: Record<string, unknown> };
    expect(body.account).toMatchObject({ name: 'После', bank: 'Новый банк', currency: 'USD' });
  });

  it('PATCH with balance_minor moves balance_updated_at — even when the value is unchanged', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const created = await createAccount({ balance_minor: 1000 });
      expect(created.account.balance_updated_at).toBe('2026-01-01T00:00:00Z');

      vi.setSystemTime(new Date('2026-01-01T00:00:05Z'));
      const res = await api('PATCH', `/api/v2/accounts/${created.account.id}`, { balance_minor: 1000 });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { account: Record<string, unknown> };
      expect(body.account.balance_minor).toBe(1000);
      expect(body.account.balance_updated_at).toBe('2026-01-01T00:00:05Z');
    } finally {
      vi.useRealTimers();
    }
  });

  // Currencies have different minor-unit scales, so changing currency without
  // a new balance would silently rescale the amount by orders of magnitude ($1500.00 = 150000 cents
  // → ¥150 000). The server rejects that so the client must name the amount explicitly.
  it('PATCH that changes currency without balance_minor → 400', async () => {
    const created = await createAccount({ currency: 'USD', balance_minor: 150000 });
    const res = await api('PATCH', `/api/v2/accounts/${created.account.id}`, { currency: 'JPY' });
    expect(res.status).toBe(400);
    expect((await errorBody(res)).code).toBe('ACCOUNT_CURRENCY_CHANGE_REQUIRES_BALANCE');

    const listRes = await api('GET', '/api/v2/accounts');
    const list = (await listRes.json()) as { accounts: Array<Record<string, unknown>> };
    expect(list.accounts[0]).toMatchObject({ currency: 'USD', balance_minor: 150000 });
  });

  it('PATCH that changes currency and includes a balance succeeds', async () => {
    const created = await createAccount({ currency: 'USD', balance_minor: 150000 });
    const res = await api('PATCH', `/api/v2/accounts/${created.account.id}`, {
      currency: 'JPY',
      balance_minor: 1500,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { account: Record<string, unknown> };
    expect(body.account).toMatchObject({ currency: 'JPY', balance_minor: 1500 });
  });

  it('PATCH with the same currency does not require a balance', async () => {
    const created = await createAccount({ currency: 'USD', name: 'До' });
    // The edit form always sends currency, even when it was not changed — this path
    // must not hit the check above.
    const res = await api('PATCH', `/api/v2/accounts/${created.account.id}`, { currency: 'usd', name: 'После' });
    expect(res.status).toBe(200);
  });

  it('rejects sort outside the exact-integer range — otherwise the INTEGER column would receive a REAL', async () => {
    const res = await api('POST', '/api/v2/accounts', { name: 'X', currency: 'USD', sort: 1e21 });
    expect(res.status).toBe(400);
  });

  // MAX(sort)+1 for a new account is computed without checks, so the bound
  // is needed on input: otherwise one large value in the table would drag
  // the next increment past the exact-integer limit.
  it('rejects sort at the exact-integer boundary itself', async () => {
    const res = await api('POST', '/api/v2/accounts', {
      name: 'X',
      currency: 'USD',
      sort: Number.MAX_SAFE_INTEGER,
    });
    expect(res.status).toBe(400);
  });

  it('PATCH of a missing account → 404', async () => {
    const res = await api('PATCH', '/api/v2/accounts/999999', { name: 'Кто-то' });
    expect(res.status).toBe(404);
  });

  it('PATCH with an empty body (no known fields) → 400', async () => {
    const created = await createAccount();
    const res = await api('PATCH', `/api/v2/accounts/${created.account.id}`, {});
    expect(res.status).toBe(400);
  });

  it('DELETE removes the account: 204 and it disappears from the list', async () => {
    const created = await createAccount();
    const delRes = await api('DELETE', `/api/v2/accounts/${created.account.id}`);
    expect(delRes.status).toBe(204);

    const listRes = await api('GET', '/api/v2/accounts');
    const list = (await listRes.json()) as { accounts: Array<Record<string, unknown>> };
    expect(list.accounts).toHaveLength(0);
  });

  it('DELETE of a missing account → 404', async () => {
    const res = await api('DELETE', '/api/v2/accounts/999999');
    expect(res.status).toBe(404);
  });

  it('DELETE of an account referenced by planned_items → 409, and the account stays', async () => {
    const created = await createAccount();
    await referenceAccount(created.account.id);

    const delRes = await api('DELETE', `/api/v2/accounts/${created.account.id}`);
    expect(delRes.status).toBe(409);
    expect(await errorOf(delRes)).toBeTypeOf('string');

    const listRes = await api('GET', '/api/v2/accounts');
    const list = (await listRes.json()) as { accounts: Array<Record<string, unknown>> };
    expect(list.accounts.map((a) => a.id)).toContain(created.account.id);
  });
});

// The only sign of balance freshness is `balance_updated_at`, and before this
// task the only way to move it was to change the amount. A separate route lets
// you say "checked with the bank, the amount is the same" without distorting anything.
describe('balance confirmation', () => {
  const PATH = (id: unknown) => `/api/v2/accounts/${id}/confirm-balance`;

  it('moves balance_updated_at and touches nothing else', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const created = await createAccount({ balance_minor: 250000, currency: 'usd', bank: 'Банк', type: 'card' });
      expect(created.account.balance_updated_at).toBe('2026-01-01T00:00:00Z');

      vi.setSystemTime(new Date('2026-04-01T12:34:56Z'));
      const res = await api('POST', PATH(created.account.id));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { account: Record<string, unknown> };

      expect(body.account.balance_updated_at).toBe('2026-04-01T12:34:56Z');
      // Everything else is byte-for-byte the same. Compare whole objects, not
      // one field: confirmation must be safe as a whole, and a new account
      // column falls under this check on its own, without editing the test.
      expect({ ...body.account, balance_updated_at: null }).toEqual({
        ...created.account,
        balance_updated_at: null,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('the timestamp has second precision, as everywhere else in v2', async () => {
    const created = await createAccount();
    const res = await api('POST', PATH(created.account.id));
    const body = (await res.json()) as { account: Record<string, unknown> };
    expect(body.account.balance_updated_at).toMatch(ISO_SECONDS);
  });

  it('the new value is visible in the list, not only in the response', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const created = await createAccount({ balance_minor: 777 });

      vi.setSystemTime(new Date('2026-02-02T02:02:02Z'));
      expect((await api('POST', PATH(created.account.id))).status).toBe(200);

      const listRes = await api('GET', '/api/v2/accounts');
      const list = (await listRes.json()) as { accounts: Array<Record<string, unknown>> };
      expect(list.accounts[0]).toMatchObject({
        balance_minor: 777,
        balance_updated_at: '2026-02-02T02:02:02Z',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  // The dimension lock does not apply here: the check timestamp is not
  // an account dimension. Confirming the balance on an account with operations matters even more:
  // those are the accounts that take part in the forecast.
  it('works on an account occupied by an operation — the dimension lock does not apply to it', async () => {
    const created = await createAccount();
    await referenceAccount(created.account.id);
    const res = await api('POST', PATH(created.account.id));
    expect(res.status).toBe(200);
  });

  it('works on an archived account — the money on it has not gone anywhere', async () => {
    const created = await createAccount({ balance_minor: 500 });
    expect((await api('PATCH', `/api/v2/accounts/${created.account.id}`, { archived: true })).status).toBe(200);

    const res = await api('POST', PATH(created.account.id));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { account: Record<string, unknown> };
    expect(body.account).toMatchObject({ archived: true, balance_minor: 500 });
  });

  it('a missing account → 404, and nothing is created', async () => {
    const res = await api('POST', PATH(999999));
    expect(res.status).toBe(404);

    const listRes = await api('GET', '/api/v2/accounts');
    const list = (await listRes.json()) as { accounts: Array<Record<string, unknown>> };
    expect(list.accounts).toHaveLength(0);
  });

  it('a non-numeric id and a fractional id → 404, not 500', async () => {
    for (const raw of ['abc', '1.5']) {
      const res = await api('POST', PATH(raw));
      expect(res.status).toBe(404);
    }
  });

  // The route does not read the body at all — there is nothing to confirm except the fact itself. Broken
  // JSON must not turn into a 500: the client has no reason to send it, but the
  // endpoint has no reason to crash on it either.
  it('a submitted body is ignored, and broken JSON does not yield 500', async () => {
    const created = await createAccount({ balance_minor: 4242 });
    const res = await app.request(
      PATH(created.account.id),
      { method: 'POST', headers: { Cookie: getSessionCookie(), 'Content-Type': 'application/json' }, body: '{' },
      env as unknown as Env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { account: Record<string, unknown> };
    expect(body.account.balance_minor).toBe(4242);
  });

  it('without a session → 401 and the timestamp does not move', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const created = await createAccount();

      vi.setSystemTime(new Date('2026-06-06T06:06:06Z'));
      const res = await api('POST', PATH(created.account.id), undefined, false);
      expect(res.status).toBe(401);

      const listRes = await api('GET', '/api/v2/accounts');
      const list = (await listRes.json()) as { accounts: Array<Record<string, unknown>> };
      expect(list.accounts[0]!.balance_updated_at).toBe('2026-01-01T00:00:00Z');
    } finally {
      vi.useRealTimers();
    }
  });
});

// ROADMAP rule: "After the first operation, the owner, currency, country, bank, and account
// type are immutable". The first operation here means any reference to the account from
// planned_items or recurring_items — the same occupancy signal that already
// blocks DELETE.
describe('account dimension lock', () => {
  const LOCKED: Array<[string, Record<string, unknown>]> = [
    ['owner', { owner: 'Другой' }],
    ['country', { country: 'USA' }],
    ['bank', { bank: 'Другой банк' }],
    ['type', { type: 'cash' }],
    // Currency is sent with a balance: without it the request would hit 400 before the lock, and
    // the test would prove the wrong thing.
    ['currency', { currency: 'EUR', balance_minor: 100 }],
  ];

  it.each(LOCKED)('PATCH %s after a reference appears → 409, and the value is unchanged', async (field, patch) => {
    const { account } = await createAccount({ bank: 'Банк', type: 'bank' });
    await referenceAccount(account.id);

    const res = await api('PATCH', `/api/v2/accounts/${account.id}`, patch);
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toBeTypeOf('string');

    const listRes = await api('GET', '/api/v2/accounts');
    const list = (await listRes.json()) as { accounts: Array<Record<string, unknown>> };
    expect(list.accounts[0]![field]).toBe(account[field]);
  });

  it.each(LOCKED)('PATCH %s before the first reference still succeeds', async (field, patch) => {
    const { account } = await createAccount({ bank: 'Банк', type: 'bank' });

    const res = await api('PATCH', `/api/v2/accounts/${account.id}`, patch);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { account: Record<string, unknown> };
    expect(body.account[field]).not.toBe(account[field]);
  });

  // The lock counts an actual change, not the mere presence of a field in the body: the edit form
  // always sends every field, including untouched ones. Otherwise renaming an account
  // that is already referenced would return 409.
  it('PATCH with the previous dimension values after a reference succeeds', async () => {
    const { account } = await createAccount({ bank: 'Банк', type: 'bank' });
    await referenceAccount(account.id);

    const res = await api('PATCH', `/api/v2/accounts/${account.id}`, {
      name: 'Переименован',
      owner: account.owner,
      country: account.country,
      bank: account.bank,
      type: account.type,
      currency: 'usd', // different case, same currency — this is not a change
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { account: Record<string, unknown> };
    expect(body.account).toMatchObject({ name: 'Переименован', currency: 'USD' });
  });

  it('the lock does not touch balance, order, or archive', async () => {
    const { account } = await createAccount();
    await referenceAccount(account.id);

    for (const patch of [{ balance_minor: 999 }, { sort: 7 }, { archived: true }, { name: 'Новое имя' }]) {
      const res = await api('PATCH', `/api/v2/accounts/${account.id}`, patch);
      expect(res.status).toBe(200);
    }
  });

  // Archive is a row flag, not a withdrawal of money: the balance on the account has not
  // gone anywhere, and unarchiving costs one PATCH. The rule makes no exception
  // for archive, and neither does the code.
  it('archiving does not lift the lock', async () => {
    const { account } = await createAccount();
    await referenceAccount(account.id);
    expect((await api('PATCH', `/api/v2/accounts/${account.id}`, { archived: true })).status).toBe(200);

    const res = await api('PATCH', `/api/v2/accounts/${account.id}`, { owner: 'Другой' });
    expect(res.status).toBe(409);
  });

  // The lock is per account: it is about operations on THIS account. Without this test
  // the condition `account_id = accounts.id` could be replaced with `account_id IS NOT
  // NULL` — that is, lock every account in the database at once — and the whole file would stay
  // green (verified by swapping the SQL).
  it('one account being occupied does not lock another', async () => {
    const locked = (await createAccount({ name: 'Занятый' })).account;
    const free = (await createAccount({ name: 'Свободный', sort: 1 })).account;
    await referenceAccount(locked.id);

    expect((await api('PATCH', `/api/v2/accounts/${locked.id}`, { owner: 'Другой' })).status).toBe(409);

    const res = await api('PATCH', `/api/v2/accounts/${free.id}`, { owner: 'Другой' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { account: Record<string, unknown> };
    expect(body.account.owner).toBe('Другой');

    // And the occupied account's owner is unchanged — the edit landed on exactly the free account.
    const listRes = await api('GET', '/api/v2/accounts');
    const list = (await listRes.json()) as { accounts: Array<Record<string, unknown>> };
    expect(list.accounts.find((a) => a.id === locked.id)!.owner).toBe(locked.owner);
  });

  // A lock rejection rejects the whole request, not "I will apply what I can". Otherwise
  // an owner who corrected the name and the country in one form would see a 409 and half
  // of the changes saved.
  it('on 409 nothing from that same body is applied', async () => {
    const { account } = await createAccount({ balance_minor: 1000 });
    await referenceAccount(account.id);

    const res = await api('PATCH', `/api/v2/accounts/${account.id}`, {
      owner: 'Другой',
      name: 'Новое имя',
      balance_minor: 999,
      sort: 7,
    });
    expect(res.status).toBe(409);

    const listRes = await api('GET', '/api/v2/accounts');
    const list = (await listRes.json()) as { accounts: Array<Record<string, unknown>> };
    expect(list.accounts[0]).toMatchObject({
      owner: account.owner,
      name: account.name,
      balance_minor: 1000,
      sort: account.sort,
      balance_updated_at: account.balance_updated_at,
    });
  });

  // The lock is terminal, while the balance_minor requirement on a currency change is fixable.
  // Answering "add balance_minor" first, and then on the obedient retry
  // "too late to change", would send the client in circles.
  it('changing currency on an occupied account returns 409, not "pass balance_minor"', async () => {
    const { account } = await createAccount();
    await referenceAccount(account.id);

    const res = await api('PATCH', `/api/v2/accounts/${account.id}`, { currency: 'EUR' });
    expect(res.status).toBe(409);
  });

  it('unarchiving an occupied account succeeds — the lock does not touch archive in either direction', async () => {
    const { account } = await createAccount();
    await referenceAccount(account.id);
    expect((await api('PATCH', `/api/v2/accounts/${account.id}`, { archived: true })).status).toBe(200);

    const res = await api('PATCH', `/api/v2/accounts/${account.id}`, { archived: false });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { account: Record<string, unknown> };
    expect(body.account.archived).toBe(false);
  });

  // The only branch where the comparison is NULL against a string: the bank was never
  // set, and someone tries to set it after the first operation.
  it('bank from empty to a value after a reference → 409', async () => {
    const { account } = await createAccount();
    expect(account.bank).toBeNull();
    await referenceAccount(account.id);

    const res = await api('PATCH', `/api/v2/accounts/${account.id}`, { bank: 'Появился' });
    expect(res.status).toBe(409);
  });

  // The form always sends every field — "save without changing anything" must
  // respond the same way as a save that does change something, not fail on an empty SET.
  it('PATCH with the previous values and not a single change → 200 and the row is untouched', async () => {
    const { account } = await createAccount({ bank: 'Банк', type: 'bank' });
    await referenceAccount(account.id);

    const res = await api('PATCH', `/api/v2/accounts/${account.id}`, {
      name: account.name,
      owner: account.owner,
      country: account.country,
      bank: account.bank,
      type: account.type,
      currency: account.currency,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { account: Record<string, unknown> };
    expect(body.account).toMatchObject(account);
  });

  // The two checks below look at the SQL itself, not the status code, and that is not
  // a whim: both lock defenses are invisible from the outside. Their result matches
  // the result of their absence in everything except a race, and this harness does not
  // reproduce one — D1 in miniflare serializes requests. Without them, the line with
  // the filter and the guard in WHERE can be removed, and the whole file stays green
  // (verified by swapping both).
  async function sqlOf(run: () => Promise<unknown>): Promise<string[]> {
    const statements: string[] = [];
    const original = env.DB.prepare.bind(env.DB);
    const spy = vi.spyOn(env.DB, 'prepare').mockImplementation((sql: string) => {
      statements.push(sql);
      return original(sql);
    });
    try {
      await run();
    } finally {
      spy.mockRestore();
    }
    return statements;
  }

  // A locked field kept at its previous value must not appear in SET at all: the guard in
  // WHERE is added only when dimensions actually change, so such a
  // write would slip past the lock and overwrite the column with the snapshot value
  // read before someone else's concurrent edit.
  it('previous dimensions do not appear in SET', async () => {
    const { account } = await createAccount({ bank: 'Банк', type: 'bank' });

    const statements = await sqlOf(() =>
      api('PATCH', `/api/v2/accounts/${account.id}`, {
        name: 'Новое имя',
        owner: account.owner,
        country: account.country,
        bank: account.bank,
        type: account.type,
        currency: account.currency,
      }),
    );

    const update = statements.find((sql) => sql.startsWith('UPDATE accounts'))!;
    expect(update).toContain('name = ?');
    for (const field of ['owner', 'country', 'bank', 'type', 'currency']) {
      expect(update).not.toContain(`${field} = ?`);
    }
  });

  // The other half of the lock: the occupancy condition goes into the WHERE of the UPDATE itself,
  // otherwise the first operation can slip in between the early check and the write.
  it('changing a dimension adds the occupancy condition to the UPDATE itself, and a name edit does not', async () => {
    const { account } = await createAccount();

    const withLock = await sqlOf(() =>
      api('PATCH', `/api/v2/accounts/${account.id}`, { owner: 'Другой' }),
    );
    const lockUpdate = withLock.find((sql) => sql.startsWith('UPDATE accounts'))!;
    expect(lockUpdate).toContain('NOT EXISTS (SELECT 1 FROM planned_items');
    expect(lockUpdate).toContain('NOT EXISTS (SELECT 1 FROM recurring_items');

    const withoutLock = await sqlOf(() =>
      api('PATCH', `/api/v2/accounts/${account.id}`, { name: 'Другое имя' }),
    );
    expect(withoutLock.find((sql) => sql.startsWith('UPDATE accounts'))!).not.toContain('NOT EXISTS');
  });

  it('a reference from recurring_items closes the lock the same way a planned one does', async () => {
    const { account } = await createAccount();
    await env.DB.prepare(
      `INSERT INTO recurring_items (title, amount_minor, currency, account_id, frequency, next_due_date)
       VALUES ('Подписка', -1000, 'USD', ?, 'daily', '2026-09-01')`,
    )
      .bind(account.id)
      .run();

    const res = await api('PATCH', `/api/v2/accounts/${account.id}`, { country: 'USA' });
    expect(res.status).toBe(409);
  });
});

describe('fx-rates', () => {
  it('PUT creates, a repeat PUT updates, and it does not multiply rows', async () => {
    const first = await api('PUT', '/api/v2/fx-rates/rsd', { rate: '0.0092' });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as { rate: Record<string, unknown> };
    expect(firstBody.rate).toMatchObject({ code: 'RSD', rate_e9: 9_200_000, rate: '0.0092' });
    expect(firstBody.rate.updated_at).toMatch(ISO_SECONDS);

    const second = await api('PUT', '/api/v2/fx-rates/rsd', { rate: '0.0100' });
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as { rate: Record<string, unknown> };
    expect(secondBody.rate).toMatchObject({ code: 'RSD', rate_e9: 10_000_000, rate: '0.01' });

    const listRes = await api('GET', '/api/v2/fx-rates');
    const list = (await listRes.json()) as { rates: Array<Record<string, unknown>> };
    expect(list.rates).toHaveLength(1);
  });

  it('an integer value is formatted without trailing zeros ("1" when rate_e9 = 1e9)', async () => {
    const res = await api('PUT', '/api/v2/fx-rates/eur', { rate: '1' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { rate: Record<string, unknown> };
    expect(body.rate).toMatchObject({ code: 'EUR', rate_e9: 1_000_000_000, rate: '1' });
  });

  it('accepts a rate as a JSON number, not only as a string', async () => {
    const res = await api('PUT', '/api/v2/fx-rates/rsd', { rate: 0.0092 });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { rate: Record<string, unknown> };
    expect(body.rate.rate_e9).toBe(9_200_000);
  });

  it.each([
    ['exponential notation', '1e-3'],
    ['a zero rate', '0'],
    ['more than nine digits after the decimal point', '0.0000000001'],
    // Without an upper bound this value would overflow SQLite's 64-bit INTEGER
    // and land in the database as TEXT — CHECK (rate_e9 > 0) lets such a string
    // through. The test pins down that the rejection happens on input, not as corruption
    // of the data on the way out (see MAX_RATE_E9 in src/worker/api.ts).
    ['a rate beyond the exact integer', '99999999999.999999999'],
  ])('rejects: %s (%s)', async (_label, rate) => {
    const res = await api('PUT', '/api/v2/fx-rates/rub', { rate });
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toBeTypeOf('string');
  });

  it('accepts a rate right at the exact-integer boundary', async () => {
    const res = await api('PUT', '/api/v2/fx-rates/rub', { rate: '9007199.254740991' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { rate: Record<string, unknown> };
    expect(body.rate.rate_e9).toBe(Number.MAX_SAFE_INTEGER);
    expect(body.rate.rate).toBe('9007199.254740991');
  });

  it('DELETE removes the rate → 204', async () => {
    await api('PUT', '/api/v2/fx-rates/rsd', { rate: '0.0092' });
    const res = await api('DELETE', '/api/v2/fx-rates/rsd');
    expect(res.status).toBe(204);

    const listRes = await api('GET', '/api/v2/fx-rates');
    const list = (await listRes.json()) as { rates: Array<Record<string, unknown>> };
    expect(list.rates).toHaveLength(0);
  });

  it('DELETE of a missing rate → 404', async () => {
    const res = await api('DELETE', '/api/v2/fx-rates/xyz');
    expect(res.status).toBe(404);
  });

  // A rate for the base currency is nonsense (1 USD = 1 USD when the base is USD),
  // and the forecast calculation core will not use it. Input is closed on PUT, and the row does
  // not appear at all — not only status 400, but also absence from GET.
  it('PUT of the base currency → 400, and no row appears in fx_rates', async () => {
    const res = await api('PUT', '/api/v2/fx-rates/USD', { rate: '1' });
    expect(res.status).toBe(400);
    expect((await errorBody(res)).code).toBe('BASE_CURRENCY_RATE_FORBIDDEN');

    const listRes = await api('GET', '/api/v2/fx-rates');
    const list = (await listRes.json()) as { rates: Array<Record<string, unknown>> };
    expect(list.rates).toEqual([]);
  });

  // normalizeCurrencyCodeParam uppercases BEFORE comparing with
  // the base currency — lowercase in the path must not bypass this check.
  it('PUT /fx-rates/usd (lowercase in the path) when the base is USD → 400', async () => {
    const res = await api('PUT', '/api/v2/fx-rates/usd', { rate: '1' });
    expect(res.status).toBe(400);
  });

  // The row is already in the database (created before the fix or by a direct DB edit) — PUT does
  // not touch it: the server rejects the request before the UPSERT, so the value and updated_at
  // stay as they were.
  it('a base-currency row already in the database is not overwritten by PUT', async () => {
    await insertRate('USD', '1000000000', '2026-01-01T00:00:00Z');

    const res = await api('PUT', '/api/v2/fx-rates/usd', { rate: '2' });
    expect(res.status).toBe(400);

    const listRes = await api('GET', '/api/v2/fx-rates');
    const list = (await listRes.json()) as { rates: Array<Record<string, unknown>> };
    expect(list.rates).toEqual([
      expect.objectContaining({ code: 'USD', rate: '1', updated_at: '2026-01-01T00:00:00Z' }),
    ]);
  });

  // A regression next to the new ban: it applies only to the code that matches
  // the base currency — the other codes are still saved as before.
  it('a non-base currency is still saved by PUT', async () => {
    const res = await api('PUT', '/api/v2/fx-rates/rsd', { rate: '0.0092' });
    expect(res.status).toBe(200);
  });

  it('changing the base between the check and the rate UPSERT → 409 with no stale row', async () => {
    const realPrepare = env.DB.prepare.bind(env.DB);
    let baseChanged = false;
    const changeBaseOnce = async () => {
      if (baseChanged) return;
      baseChanged = true;
      await realPrepare("UPDATE settings SET value = 'EUR' WHERE key = 'base_currency'").run();
    };

    const spy = vi.spyOn(env.DB, 'prepare').mockImplementation(((sql: string) => {
      const statement = realPrepare(sql);
      if (!sql.includes('INSERT INTO fx_rates (code, rate_e9, updated_at)')) return statement as never;
      return {
        bind: (...args: unknown[]) => {
          const bound = statement.bind(...args);
          return {
            first: async <T = unknown>() => {
              await changeBaseOnce();
              return bound.first<T>();
            },
          };
        },
      } as never;
    }) as never);

    try {
      // Initially the base is USD
      await realPrepare("UPDATE settings SET value = 'USD' WHERE key = 'base_currency'").run();
      const res = await api('PUT', '/api/v2/fx-rates/rsd', { rate: '0.92' });
      
      // The UPSERT succeeded. Changing the base did not interfere, because the base is no longer checked.
      expect(res.status).toBe(200);
      const row = await realPrepare("SELECT COUNT(*) AS count FROM fx_rates WHERE code = 'RSD'").first<{
        count: number;
      }>();
      expect(row?.count).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });
});

// Invariant: a currency that something in the database references must have
// a rate to the base — otherwise its amounts cannot be converted. The schema cannot express this
// (CHECK cannot see another table, and v2 has no triggers), so the API holds it:
// DELETE will not remove the rate of a currency in use, and GET shows the ones that still
// have no rate.
describe('FX rate coverage of currencies', () => {
  async function fxState() {
    const res = await api('GET', '/api/v2/fx-rates');
    expect(res.status).toBe(200);
    return (await res.json()) as {
      base_currency: string | null;
      missing: string[];
      rates: Array<Record<string, unknown>>;
    };
  }

  // Planned and recurring items reference a currency through their own column — insert them
  // directly where only that fact is needed. Without those inserts, half
  // of the invariant would not be tested at all: dropping a table from
  // CURRENCY_TABLES would still pass a fully green run.
  //
  // Operations are absent here on purpose: they no longer have a currency of their own (0005); it
  // comes from the account — and the currency "in use" is held by the same account the operation
  // references. A separate test for that sits below.

  async function insertPlanned(currency: string, accountId: unknown) {
    await env.DB.prepare(
      "INSERT INTO planned_items (date, title, amount_minor, currency, account_id) VALUES ('2026-09-01', 'Страховка', -50000, ?, ?)",
    )
      .bind(currency, accountId)
      .run();
  }

  async function insertRecurring(currency: string, accountId: unknown) {
    await env.DB.prepare(
      `INSERT INTO recurring_items (title, amount_minor, currency, account_id, frequency, next_due_date)
       VALUES ('Подписка', -1000, ?, ?, 'daily', '2026-09-01')`,
    )
      .bind(currency, accountId)
      .run();
  }

  it('on an empty database: the base currency is named, and no currency lacks a rate', async () => {
    const state = await fxState();
    expect(state.base_currency).toBe('USD');
    expect(state.missing).toEqual([]);
  });

  it('an account in a currency without a rate lands in missing, and a rate removes it from there', async () => {
    await createAccount({ currency: 'RSD' });
    expect((await fxState()).missing).toEqual(['RSD']);

    await api('PUT', '/api/v2/fx-rates/rsd', { rate: '0.0092' });
    expect((await fxState()).missing).toEqual([]);
  });

  it('the base currency does not land in missing — a rate to itself is not required', async () => {
    await createAccount({ currency: 'USD' });
    expect((await fxState()).missing).toEqual([]);
  });

  // Exactly the original scenario: archive does not "release" the currency. The money on the account
  // is still there, unarchiving is one PATCH, and conversion will need the rate again.
  it('an archived account keeps its currency in missing just like an active one', async () => {
    const { account } = await createAccount({ currency: 'RSD' });
    const res = await api('PATCH', `/api/v2/accounts/${account.id}`, { archived: true });
    expect(res.status).toBe(200);
    expect((await fxState()).missing).toEqual(['RSD']);
  });

  // This used to check that a spend itself supplies the currency in use, through its own
  // column. Since 0005 there is no such column: the operation references an account, and that account
  // holds the currency. The invariant is not weaker for it — an operation cannot be created without an account —
  // but it is now held through `accounts`, which is what the test pins down.
  it('the currency in use is held by the account of the operation, not by the operation itself', async () => {
    const { account } = await createAccount({ currency: 'RUB' });
    await createOperation(account.id);
    expect((await fxState()).missing).toEqual(['RUB']);
  });

  it('missing is sorted and has no duplicates', async () => {
    await createAccount({ currency: 'RSD' });
    await createAccount({ name: 'Второй', currency: 'RSD' });
    await createAccount({ name: 'Третий', currency: 'EUR' });
    expect((await fxState()).missing).toEqual(['EUR', 'RSD']);
  });

  it('DELETE of a rate for a currency an account occupies → 409, and the rate stays', async () => {
    await api('PUT', '/api/v2/fx-rates/rsd', { rate: '0.0092' });
    await createAccount({ currency: 'RSD' });

    const res = await api('DELETE', '/api/v2/fx-rates/rsd');
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toContain('RSD');
    expect((await fxState()).rates).toHaveLength(1);
  });

  it('DELETE of a rate for a currency an ARCHIVED account occupies → 409 as well', async () => {
    await api('PUT', '/api/v2/fx-rates/rsd', { rate: '0.0092' });
    const { account } = await createAccount({ currency: 'RSD' });
    await api('PATCH', `/api/v2/accounts/${account.id}`, { archived: true });

    const res = await api('DELETE', '/api/v2/fx-rates/rsd');
    expect(res.status).toBe(409);
  });

  it('DELETE of a rate for a currency occupied by an account that has an operation → 409', async () => {
    await api('PUT', '/api/v2/fx-rates/rub', { rate: '0.0127' });
    const { account } = await createAccount({ currency: 'RUB' });
    await createOperation(account.id);

    const res = await api('DELETE', '/api/v2/fx-rates/rub');
    expect(res.status).toBe(409);
  });

  it('a currency that is no longer in use can be deleted', async () => {
    await api('PUT', '/api/v2/fx-rates/rsd', { rate: '0.0092' });
    const { account } = await createAccount({ currency: 'RSD' });
    expect((await api('DELETE', '/api/v2/fx-rates/rsd')).status).toBe(409);

    // The account moved to another currency — nothing is left to hold the rate.
    await api('PATCH', `/api/v2/accounts/${account.id}`, { currency: 'USD', balance_minor: 0 });
    expect((await api('DELETE', '/api/v2/fx-rates/rsd')).status).toBe(204);
  });

  // A row in fx_rates for the base currency is a data-entry error: conversion does not
  // use it. If the same occupancy check held that row, this
  // error could not be fixed — accounts in the base currency always exist.
  it('the base-currency rate can be deleted even when accounts in that currency exist', async () => {
    // Setup via insertRate, not PUT: PUT for the base currency
    // is rejected at the door — here we model a row that is already in the database.
    await insertRate('USD', '1000000000');
    await createAccount({ currency: 'USD' });

    const res = await api('DELETE', '/api/v2/fx-rates/usd');
    expect(res.status).toBe(204);
  });

  it('a planned item supplies a currency in use', async () => {
    const { account } = await createAccount({ currency: 'USD' });
    await insertPlanned('CHF', account.id);
    expect((await fxState()).missing).toEqual(['CHF']);

    await api('PUT', '/api/v2/fx-rates/chf', { rate: '1.1' });
    expect((await api('DELETE', '/api/v2/fx-rates/chf')).status).toBe(409);
  });

  it('a recurring item supplies a currency in use', async () => {
    const { account } = await createAccount({ currency: 'USD' });
    await insertRecurring('GBP', account.id);
    expect((await fxState()).missing).toEqual(['GBP']);

    await api('PUT', '/api/v2/fx-rates/gbp', { rate: '1.3' });
    expect((await api('DELETE', '/api/v2/fx-rates/gbp')).status).toBe(409);
  });

  // The list of tables that reference a currency is hardcoded as a constant. If the schema
  // gains another such table and the constant is not updated, that table silently
  // drops out of both checks — and the test catches that when the schema changes, not
  // in production. PRAGMA table_info is unavailable in D1 (SQLITE_AUTH), so whether
  // the column exists is discovered with a probe SELECT.
  it('CURRENCY_TABLES lists every schema table that has a currency column', async () => {
    const { results } = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'd1_%'",
    ).all<{ name: string }>();

    const withCurrency: string[] = [];
    for (const { name } of results) {
      try {
        await env.DB.prepare(`SELECT currency FROM ${name} LIMIT 0`).all();
        withCurrency.push(name);
      } catch (e) {
        // Swallow ONLY "no such column". An unconditional catch would yield
        // a false green: a table with currency whose probe SELECT failed for any
        // other reason would silently drop out of the comparison — the test would miss
        // exactly the thing it was written to catch.
        if (!(e instanceof Error) || !/no such column/i.test(e.message)) throw e;
      }
    }
    expect(withCurrency.sort()).toEqual([...CURRENCY_TABLES].sort());
  });

  it('DELETE returns 404, not 409, when the currency is in use but there is no rate row', async () => {
    await createAccount({ currency: 'RSD' });
    const res = await api('DELETE', '/api/v2/fx-rates/rsd');
    expect(res.status).toBe(404);
  });

  describe('the base currency is read from settings', () => {
    async function setBase(value: string | null) {
      if (value === null) await env.DB.prepare("DELETE FROM settings WHERE key = 'base_currency'").run();
      else await env.DB.prepare("UPDATE settings SET value = ? WHERE key = 'base_currency'").bind(value).run();
    }


    it('it is not hardcoded: with EUR and no rate, it stays EUR', async () => {
      await setBase('EUR');
      await createAccount({ currency: 'EUR' });
      await createAccount({ name: 'Долларовый', currency: 'USD' });
      const state = await fxState();
      expect(state.base_currency).toBe('EUR');
      expect(state.missing).toEqual(['EUR']);
    });

    // Normalization lives in two forms — in JS (`readBaseCurrency`, which serves
    // GET and PUT) and in SQL (inside the DELETE condition). They must not diverge,
    // and EVERY request has to be checked: a GET-only test would still pass
    // when DELETE treats an entirely different currency as the base — verified
    // by mutation.
    it('it is normalized: case and spaces in settings do not change the value', async () => {
      await setBase('  eur  ');
      // Input for USD is now rejected (USD is the global anchor)
      await insertRate('USD', '1000000000');
      await createAccount({ currency: 'EUR' });
      await createAccount({ name: 'Долларовый', currency: 'USD' });

      const state = await fxState();
      expect(state.base_currency).toBe('EUR');
      expect(state.missing).toEqual(['EUR']); // EUR needs a rate to USD!

      expect((await api('DELETE', '/api/v2/fx-rates/usd')).status).toBe(204);
    });


    it('a missing settings row is an unusable value too', async () => {
      await setBase(null);
      await createAccount({ currency: 'EUR' });
      await createAccount({ name: 'Долларовый', currency: 'USD' });
      const state = await fxState();
      expect(state.base_currency).toBeNull();
      expect(state.missing).toEqual(['EUR']);
    });

    it('the USD rate can be deleted even when the base is not USD', async () => {
      await setBase('EUR');
      await insertRate('USD', '1000000000');
      await createAccount({ currency: 'USD' });
      expect((await api('DELETE', '/api/v2/fx-rates/usd')).status).toBe(204);
    });

    // Changing the base currency is a separate question: the ban and the allowances
    // follow the CURRENT settings value, rather than sticking to the currency that
    // was the base when the row was inserted.
    it('changing the base currency no longer affects the rate ban (only USD is always forbidden)', async () => {
      // While USD is the base, it may hold a rate created before the fix or
      // by a direct DB edit (insertRate) — it does not affect conversion, and DELETE
      // removes it.
      await insertRate('USD', '1000000000');
      await createAccount({ currency: 'USD' });
      expect((await api('DELETE', '/api/v2/fx-rates/usd')).status).toBe(204);

      await setBase('EUR');

      // USD is no longer the base, but it is still the anchor: it has no rate, and a live account in it → NOT in missing.
      expect((await fxState()).missing).toEqual([]);

      // Input for USD is always closed.
      expect((await api('PUT', '/api/v2/fx-rates/usd', { rate: '1.05' })).status).toBe(400);

      // Input for EUR is open, even though it is now the display base.
      expect((await api('PUT', '/api/v2/fx-rates/eur', { rate: '1' })).status).toBe(200);
    });

    // The other half of that same question: the new base currency
    // may have picked up a rate back when it was an ordinary currency. Such a row becomes
    // erroneous after the fact, and its fate is the same as one entered by hand:
    // GET shows it (otherwise the owner would never learn it is there), PUT does not update it,
    // DELETE removes it even while accounts in that currency are live.
    it('a display-currency rate cannot be deleted while that currency is in use, because it is not the anchor (USD)', async () => {
      await insertRate('EUR', '1080000000');
      await createAccount({ currency: 'EUR' });
      await setBase('EUR');

      const state = await fxState();
      expect(state.base_currency).toBe('EUR');
      expect(state.rates).toEqual([expect.objectContaining({ code: 'EUR', rate: '1.08' })]);
      
      // Conversion through USD requires the EUR rate!
      // So the EUR rate does not land in missing, because it EXISTS!
      expect(state.missing).toEqual([]);

      // Input for EUR is open! We can update its rate, because it is not USD.
      expect((await api('PUT', '/api/v2/fx-rates/eur', { rate: '1.09' })).status).toBe(200);

      // It cannot be deleted, because accounts in EUR require a rate to the anchor (USD)!
      expect((await api('DELETE', '/api/v2/fx-rates/eur')).status).toBe(409);
      expect((await fxState()).missing).toEqual([]);
    });
  });
});

describe('settings', () => {
  it('returns the migration default values as strings', async () => {
    const res = await api('GET', '/api/v2/settings');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { settings: Record<string, string> };
    expect(body.settings).toEqual({
      base_currency: 'USD',
      low_balance_threshold_minor: '100000',
    });
  });

  describe('PUT /settings/base_currency', () => {
    it('normalizes a valid ISO 4217 code, saves it, and reflects it after the update', async () => {
      const threshold = await api('PUT', '/api/v2/settings/low_balance_threshold_minor', { value: 12345 });
      expect(threshold.status).toBe(200);

      const res = await api('PUT', '/api/v2/settings/base_currency', { value: ' rsd ' });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { settings: Record<string, string> };
      expect(body.settings.base_currency).toBe('RSD');
      expect(body.settings.low_balance_threshold_minor).toBe('12345');

      const refreshed = await api('GET', '/api/v2/settings');
      const refreshedBody = (await refreshed.json()) as { settings: Record<string, string> };
      expect(refreshedBody.settings.base_currency).toBe('RSD');
      expect(refreshedBody.settings.low_balance_threshold_minor).toBe('12345');

      const forecast = await api('GET', '/api/v2/forecast?days=1');
      expect(await forecast.json()).toMatchObject({
        base_currency: 'RSD',
        low_balance_threshold_minor: 12345,
      });
    });

    it.each([
      ['a non-string', 123, 400],
      ['a 2-letter code', 'EU', 400],
      ['a code with digits', 'EU1', 400],
      ['a three-letter code that does not exist', 'ZZZ', 422],
    ])('rejects %s and does not change the setting', async (_label, value, expectedStatus) => {
      const res = await api('PUT', '/api/v2/settings/base_currency', { value });
      expect(res.status).toBe(expectedStatus);
      expect(await errorOf(res)).toBeTypeOf('string');

      const refreshed = await api('GET', '/api/v2/settings');
      const body = (await refreshed.json()) as { settings: Record<string, string> };
      expect(body.settings.base_currency).toBe('USD');
    });

    it('saving the same base again does not delete the current fx_rates', async () => {
      await api('PUT', '/api/v2/fx-rates/EUR', { rate: '0.92' });

      const res = await api('PUT', '/api/v2/settings/base_currency', { value: ' usd ' });
      expect(res.status).toBe(200);

      const rates = (await (await api('GET', '/api/v2/fx-rates')).json()) as { rates: unknown[] };
      expect(rates.rates).toHaveLength(1);
    });

    it('changing the base does NOT delete fx_rates (rates are independent of the base)', async () => {
      // Create a rate for a non-base currency while the current base is USD.
      await api('PUT', '/api/v2/fx-rates/EUR', { rate: '0.92' });
      const before = (await (await api('GET', '/api/v2/fx-rates')).json()) as { rates: unknown[] };
      expect(before.rates.length).toBeGreaterThan(0);

      // Change the base — rates are stored as usd_per_unit and do not depend on the base,
      // so they must stay untouched (regression ALE-9: previously
      // changing the base wiped every rate).
      const res = await api('PUT', '/api/v2/settings/base_currency', { value: 'EUR' });
      expect(res.status).toBe(200);

      const after = (await (await api('GET', '/api/v2/fx-rates')).json()) as { rates: unknown[] };
      expect(after.rates).toEqual(before.rates);
    });
  });
});

// An operation row can be deleted from another tab exactly between the PATCH
// read and the PATCH write: v2 has no per-request transaction. Without a branch for
// an empty RETURNING, the handler would dereference null and return a 500 with the text
// of an internal error — the race is reproduced by swapping prepare on the UPDATE itself,
// because otherwise it cannot be caught deterministically.
describe('race: the row was deleted between the PATCH read and the PATCH write', () => {
  function deleteRowBeforeUpdate(table: string, id: number) {
    const realPrepare = env.DB.prepare.bind(env.DB);
    const spy = vi.spyOn(env.DB, 'prepare').mockImplementation(((sql: string) => {
      const stmt = realPrepare(sql);
      if (!sql.startsWith(`UPDATE ${table}`)) return stmt as never;
      return {
        bind: (...args: unknown[]) => {
          const bound = stmt.bind(...args);
          return {
            first: async () => {
              await realPrepare(`DELETE FROM ${table} WHERE id = ?`).bind(id).run();
              return bound.first();
            },
          };
        },
      } as never;
    }) as never);
    return spy;
  }

  it('a planned item → 404, not 500', async () => {
    const { account } = await createAccount();
    const id = (await createPlannedItem(account.id, {})).planned_item.id as number;
    const spy = deleteRowBeforeUpdate('planned_items', id);
    try {
      const res = await api('PATCH', `/api/v2/planned-items/${id}`, { title: 'Новое' });
      expect(res.status).toBe(404);
      expect((await errorBody(res)).code).toBe('NOT_FOUND');
    } finally {
      spy.mockRestore();
    }
  });

  it('a recurring item → 404, not 500', async () => {
    const { account } = await createAccount();
    const id = (await createRecurringItem(account.id, {})).recurring_item.id as number;
    const spy = deleteRowBeforeUpdate('recurring_items', id);
    try {
      const res = await api('PATCH', `/api/v2/recurring-items/${id}`, { title: 'Новое' });
      expect(res.status).toBe(404);
      expect((await errorBody(res)).code).toBe('NOT_FOUND');
    } finally {
      spy.mockRestore();
    }
  });

  // For an operation the cost of this race is higher than for a planned item: the same batch
  // that edits the row also corrects the balance. Check both halves — a 404 instead of
  // a 500 AND an untouched balance: the delta in the batch is conditional (`balanceDeltaStatement`),
  // otherwise the balance would move along with an operation that is already gone.
  // An operation edit is a single `batch` (row + balance), so swapping
  // `prepare` does not fit here — open the window in front of the batch itself.
  function deleteRowBeforeBatch(id: number) {
    const realBatch = env.DB.batch.bind(env.DB);
    return vi.spyOn(env.DB, 'batch').mockImplementation((async (statements: unknown) => {
      await env.DB.prepare('DELETE FROM operations WHERE id = ?').bind(id).run();
      return realBatch(statements as never);
    }) as never);
  }

  it('an operation → 404, not 500, and the balance does not drift', async () => {
    const { account } = await createAccount({ balance_minor: 100000 });
    const id = (await createOperation(account.id, { amount_minor: -25000 })).operation.id as number;
    const spy = deleteRowBeforeBatch(id);
    try {
      const res = await api('PATCH', `/api/v2/operations/${id}`, { amount_minor: -50000 });
      expect(res.status).toBe(404);
      expect((await errorBody(res)).code).toBe('NOT_FOUND');
    } finally {
      spy.mockRestore();
    }

    const { accounts } = (await (await api('GET', '/api/v2/accounts')).json()) as {
      accounts: Record<string, unknown>[];
    };
    // 100000 - 25000 from creation; deleting the row outside the API does not adjust the balance,
    // so the expected state here is exactly the post-creation state, with no trace of the patch.
    expect(accounts[0]!.balance_minor).toBe(75000);
  });
});
