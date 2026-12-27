// CRUD API v2 — planned items and recurring items.
import { env } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { errorBody, errorOf } from './api-error-helpers';
import {
  setupApiV2Suite,
  api,
  createAccount,
  createPlannedItem,
  createRecurringItem,
} from './helpers/api-v2-helpers';

setupApiV2Suite();

describe('planned_items', () => {
  it('create and read: the default currency comes from the account', async () => {
    const { account } = await createAccount({ currency: 'RSD' });
    const created = await createPlannedItem(account.id);
    expect(created.planned_item).toMatchObject({
      date: '2026-09-01',
      title: 'Аренда',
      amount_minor: -1000,
      currency: 'RSD',
      account_id: account.id,
      category: null,
      done: false,
      active: true,
    });

    const listRes = await api('GET', '/api/v2/planned-items');
    const list = (await listRes.json()) as { planned_items: Array<Record<string, unknown>> };
    expect(list.planned_items).toHaveLength(1);
    expect(list.planned_items[0]!.id).toBe(created.planned_item.id);
    const stored = await env.DB.prepare('SELECT revision FROM planned_items WHERE id = ?')
      .bind(created.planned_item.id).first<{ revision: string }>();
    expect(stored?.revision).toMatch(/^[0-9a-f]{32}$/);
  });

  it('an explicit currency is accepted as given and does not have to match the account currency', async () => {
    const { account } = await createAccount({ currency: 'USD' });
    const created = await createPlannedItem(account.id, { currency: 'eur' });
    expect(created.planned_item.currency).toBe('EUR');
  });

  it.each([
    ['without date', { title: 'X', amount_minor: -100 }],
    ['without title', { date: '2026-09-01', amount_minor: -100 }],
    ['without amount_minor', { date: '2026-09-01', title: 'X' }],
    ['without account_id', { date: '2026-09-01', title: 'X', amount_minor: -100 }],
  ])('POST %s → 400', async (_label, body) => {
    const res = await api('POST', '/api/v2/planned-items', body);
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toBeTypeOf('string');
  });

  it('amount_minor = 0 → 400', async () => {
    const { account } = await createAccount();
    const res = await api('POST', '/api/v2/planned-items', {
      date: '2026-09-01',
      title: 'X',
      amount_minor: 0,
      account_id: account.id,
    });
    expect(res.status).toBe(400);
  });

  it('a missing account_id → 400, not a 500 from the FK', async () => {
    const res = await api('POST', '/api/v2/planned-items', {
      date: '2026-09-01',
      title: 'X',
      amount_minor: -100,
      account_id: 999999,
    });
    expect(res.status).toBe(400);
    expect((await errorBody(res)).code).toBe('ACCOUNT_NOT_FOUND');
  });

  it('a calendar date that does not exist (2026-02-30) → 400', async () => {
    const { account } = await createAccount();
    const res = await api('POST', '/api/v2/planned-items', {
      date: '2026-02-30',
      title: 'X',
      amount_minor: -100,
      account_id: account.id,
    });
    expect(res.status).toBe(400);
  });

  it('an archived account is allowed — archive is not a ban on operations', async () => {
    const { account } = await createAccount();
    await api('PATCH', `/api/v2/accounts/${account.id}`, { archived: true });
    const res = await api('POST', '/api/v2/planned-items', {
      date: '2026-09-01',
      title: 'X',
      amount_minor: -100,
      account_id: account.id,
    });
    expect(res.status).toBe(201);
  });

  it('PATCH changes the subset of fields that was sent', async () => {
    const { account } = await createAccount();
    const created = await createPlannedItem(account.id, { title: 'До' });
    const res = await api('PATCH', `/api/v2/planned-items/${created.planned_item.id}`, {
      title: 'После',
      done: true,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { planned_item: Record<string, unknown> };
    expect(body.planned_item).toMatchObject({ title: 'После', done: true, amount_minor: -1000 });
  });

  it('PATCH with no known fields → 400', async () => {
    const { account } = await createAccount();
    const created = await createPlannedItem(account.id);
    const res = await api('PATCH', `/api/v2/planned-items/${created.planned_item.id}`, { unknown: 1 });
    expect(res.status).toBe(400);
  });

  it('PATCH of a missing record → 404', async () => {
    const res = await api('PATCH', '/api/v2/planned-items/999999', { title: 'X' });
    expect(res.status).toBe(404);
  });

  it('PATCH that changes currency without amount_minor → 400, with amount_minor → 200', async () => {
    const { account } = await createAccount({ currency: 'USD' });
    const created = await createPlannedItem(account.id, { currency: 'USD', amount_minor: -1500 });

    const rejected = await api('PATCH', `/api/v2/planned-items/${created.planned_item.id}`, { currency: 'JPY' });
    expect(rejected.status).toBe(400);
    expect((await errorBody(rejected)).code).toBe('CURRENCY_CHANGE_REQUIRES_AMOUNT');

    const accepted = await api('PATCH', `/api/v2/planned-items/${created.planned_item.id}`, {
      currency: 'JPY',
      amount_minor: -1500,
    });
    expect(accepted.status).toBe(200);
    const body = (await accepted.json()) as { planned_item: Record<string, unknown> };
    expect(body.planned_item).toMatchObject({ currency: 'JPY', amount_minor: -1500 });
  });

  it('PATCH that changes account_id does not override the currency', async () => {
    const first = await createAccount({ currency: 'USD', name: 'Первый' });
    const second = await createAccount({ currency: 'RSD', name: 'Второй' });
    const created = await createPlannedItem(first.account.id, { currency: 'USD' });

    const res = await api('PATCH', `/api/v2/planned-items/${created.planned_item.id}`, {
      account_id: second.account.id,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { planned_item: Record<string, unknown> };
    expect(body.planned_item).toMatchObject({ account_id: second.account.id, currency: 'USD' });
  });

  it('PATCH with a missing account_id → 400', async () => {
    const { account } = await createAccount();
    const created = await createPlannedItem(account.id);
    const res = await api('PATCH', `/api/v2/planned-items/${created.planned_item.id}`, { account_id: 999999 });
    expect(res.status).toBe(400);
  });

  it('DELETE removes it: 204 and it disappears from the list, 404 on a second delete', async () => {
    const { account } = await createAccount();
    const created = await createPlannedItem(account.id);

    const res = await api('DELETE', `/api/v2/planned-items/${created.planned_item.id}`);
    expect(res.status).toBe(204);

    const listRes = await api('GET', '/api/v2/planned-items');
    const list = (await listRes.json()) as { planned_items: unknown[] };
    expect(list.planned_items).toHaveLength(0);

    const again = await api('DELETE', `/api/v2/planned-items/${created.planned_item.id}`);
    expect(again.status).toBe(404);
  });

  it('GET sorts by done ASC, active DESC, date ASC, id ASC', async () => {
    const { account } = await createAccount();
    const c = await createPlannedItem(account.id, { title: 'C', date: '2026-09-01', done: true });
    const pausedEarly = await createPlannedItem(account.id, { title: 'Paused', date: '2026-08-01', active: false });
    const a = await createPlannedItem(account.id, { title: 'A', date: '2026-09-05' });
    const b = await createPlannedItem(account.id, { title: 'B', date: '2026-09-01' });

    const listRes = await api('GET', '/api/v2/planned-items');
    const list = (await listRes.json()) as { planned_items: Array<Record<string, unknown>> };
    expect(list.planned_items.map((p) => p.id)).toEqual([
      b.planned_item.id,
      a.planned_item.id,
      pausedEarly.planned_item.id,
      c.planned_item.id,
    ]);
  });

  it('supports active pause/resume on POST and PATCH and enforces done/active invariants', async () => {
    const { account } = await createAccount({ currency: 'USD', balance_minor: 50000 });
    const { account: eurAccount } = await createAccount({ name: 'EUR', currency: 'EUR', balance_minor: 50000 });

    // POST paused open item
    const paused = await createPlannedItem(account.id, { title: 'Paused plan', active: false });
    expect(paused.planned_item).toMatchObject({ done: false, active: false });

    // POST done + inactive -> 400 PLANNED_ITEM_DONE_CANNOT_PAUSE (even if currency mismatches account)
    const badPost = await api('POST', '/api/v2/planned-items', {
      date: '2026-09-01',
      title: 'Bad done paused',
      amount_minor: -1000,
      currency: 'USD',
      account_id: eurAccount.id,
      done: true,
      active: false,
    });
    expect(badPost.status).toBe(400);
    expect((await errorBody(badPost)).code).toBe('PLANNED_ITEM_DONE_CANNOT_PAUSE');

    // POST/PATCH invalid active -> 400 FIELD_TYPE_BOOLEAN
    const badBoolPost = await api('POST', '/api/v2/planned-items', {
      date: '2026-09-01',
      title: 'Bad bool',
      amount_minor: -1000,
      account_id: account.id,
      active: 'no',
    });
    expect(badBoolPost.status).toBe(400);
    expect((await errorBody(badBoolPost)).code).toBe('FIELD_TYPE_BOOLEAN');

    const badBoolPatch = await api('PATCH', `/api/v2/planned-items/${paused.planned_item.id}`, { active: 2 });
    expect(badBoolPatch.status).toBe(400);
    expect((await errorBody(badBoolPatch)).code).toBe('FIELD_TYPE_BOOLEAN');

    // PATCH done: true on paused item -> 409 PLANNED_ITEM_INACTIVE_DONE
    const doneWhilePaused = await api('PATCH', `/api/v2/planned-items/${paused.planned_item.id}`, { done: true });
    expect(doneWhilePaused.status).toBe(409);
    expect((await errorBody(doneWhilePaused)).code).toBe('PLANNED_ITEM_INACTIVE_DONE');

    // PATCH { done: true, active: false } -> 409 PLANNED_ITEM_DONE_CANNOT_PAUSE
    const bothOpen = await api('PATCH', `/api/v2/planned-items/${paused.planned_item.id}`, {
      done: true,
      active: false,
    });
    expect(bothOpen.status).toBe(409);
    expect((await errorBody(bothOpen)).code).toBe('PLANNED_ITEM_DONE_CANNOT_PAUSE');

    // PATCH { active: true } resumes, then { active: false } pauses
    const resumed = await api('PATCH', `/api/v2/planned-items/${paused.planned_item.id}`, { active: true });
    expect(resumed.status).toBe(200);
    expect(((await resumed.json()) as { planned_item: Record<string, unknown> }).planned_item).toMatchObject({
      done: false,
      active: true,
    });

    const repaused = await api('PATCH', `/api/v2/planned-items/${paused.planned_item.id}`, { active: false });
    expect(repaused.status).toBe(200);
    expect(((await repaused.json()) as { planned_item: Record<string, unknown> }).planned_item).toMatchObject({
      done: false,
      active: false,
    });

    // Atomic { active: true, done: true } on paused item works
    const resumedAndDone = await api('PATCH', `/api/v2/planned-items/${paused.planned_item.id}`, {
      active: true,
      done: true,
    });
    expect(resumedAndDone.status).toBe(200);
    expect(((await resumedAndDone.json()) as { planned_item: Record<string, unknown> }).planned_item).toMatchObject({
      done: true,
      active: true,
    });

    // PATCH { active: false } on done item -> 409 PLANNED_ITEM_DONE_CANNOT_PAUSE
    const pauseDone = await api('PATCH', `/api/v2/planned-items/${paused.planned_item.id}`, { active: false });
    expect(pauseDone.status).toBe(409);
    expect((await errorBody(pauseDone)).code).toBe('PLANNED_ITEM_DONE_CANNOT_PAUSE');

    // Atomic { done: false, active: false } on done item works
    const reopenAndPause = await api('PATCH', `/api/v2/planned-items/${paused.planned_item.id}`, {
      done: false,
      active: false,
    });
    expect(reopenAndPause.status).toBe(200);
    expect(((await reopenAndPause.json()) as { planned_item: Record<string, unknown> }).planned_item).toMatchObject({
      done: false,
      active: false,
    });

    // Snapshot CAS rejects stale active state
    const row = await env.DB.prepare('SELECT * FROM planned_items WHERE id = ?')
      .bind(paused.planned_item.id)
      .first<Record<string, unknown>>();
    expect(row?.active).toBe(0);
    expect((await api('PATCH', `/api/v2/planned-items/${paused.planned_item.id}`, { active: true })).status).toBe(200);
    const stalePatch = await api('PATCH', `/api/v2/planned-items/${paused.planned_item.id}`, {
      title: 'Changed',
      __mcp_expected_snapshot: { type: 'planned_item', ...row },
    });
    expect(stalePatch.status).toBe(409);
    expect((await errorBody(stalePatch)).code).toBe('PLANNED_ITEM_STALE');
  });

  // A planned item created THROUGH CRUD closes the account dimension lock
  // the same way a direct insert does — and blocks deleting the account.
  it('a planned item created through the API closes the account dimension lock and blocks deleting the account', async () => {
    const { account } = await createAccount();
    await createPlannedItem(account.id);

    const patchRes = await api('PATCH', `/api/v2/accounts/${account.id}`, { owner: 'Другой' });
    expect(patchRes.status).toBe(409);

    const delRes = await api('DELETE', `/api/v2/accounts/${account.id}`);
    expect(delRes.status).toBe(409);
  });
});

describe('recurring_items', () => {
  it('create and read: the default currency comes from the account', async () => {
    const { account } = await createAccount({ currency: 'RSD' });
    const created = await createRecurringItem(account.id);
    expect(created.recurring_item).toMatchObject({
      title: 'Подписка',
      amount_minor: -1000,
      currency: 'RSD',
      account_id: account.id,
      category: null,
      frequency: 'daily',
      interval_count: 1,
      day_of_month: null,
      month_of_year: null,
      next_due_date: '2026-09-01',
      end_date: null,
      active: true,
    });

    const listRes = await api('GET', '/api/v2/recurring-items');
    const list = (await listRes.json()) as { recurring_items: Array<Record<string, unknown>> };
    expect(list.recurring_items).toHaveLength(1);
    expect(list.recurring_items[0]!.id).toBe(created.recurring_item.id);
    const stored = await env.DB.prepare('SELECT revision FROM recurring_items WHERE id = ?')
      .bind(created.recurring_item.id).first<{ revision: string }>();
    expect(stored?.revision).toMatch(/^[0-9a-f]{32}$/);
  });

  it('an explicit currency is accepted as given', async () => {
    const { account } = await createAccount({ currency: 'USD' });
    const created = await createRecurringItem(account.id, { currency: 'eur' });
    expect(created.recurring_item.currency).toBe('EUR');
  });

  it.each([
    ['without title', { amount_minor: -100, frequency: 'daily', next_due_date: '2026-09-01' }],
    ['without amount_minor', { title: 'X', frequency: 'daily', next_due_date: '2026-09-01' }],
    ['without account_id — the validator inserts it', { title: 'X', amount_minor: -100, frequency: 'daily', next_due_date: '2026-09-01' }],
    ['without frequency', { title: 'X', amount_minor: -100, next_due_date: '2026-09-01' }],
    ['without next_due_date', { title: 'X', amount_minor: -100, frequency: 'daily' }],
  ])('POST %s → 400', async (_label, body) => {
    const res = await api('POST', '/api/v2/recurring-items', body);
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toBeTypeOf('string');
  });

  it('amount_minor = 0 → 400', async () => {
    const { account } = await createAccount();
    const res = await api('POST', '/api/v2/recurring-items', {
      title: 'X',
      amount_minor: 0,
      account_id: account.id,
      frequency: 'daily',
      next_due_date: '2026-09-01',
    });
    expect(res.status).toBe(400);
  });

  it('a missing account_id → 400', async () => {
    const res = await api('POST', '/api/v2/recurring-items', {
      title: 'X',
      amount_minor: -100,
      account_id: 999999,
      frequency: 'daily',
      next_due_date: '2026-09-01',
    });
    expect(res.status).toBe(400);
    expect((await errorBody(res)).code).toBe('ACCOUNT_NOT_FOUND');
  });

  it('a calendar date that does not exist (2026-02-30) → 400', async () => {
    const { account } = await createAccount();
    const res = await api('POST', '/api/v2/recurring-items', {
      title: 'X',
      amount_minor: -100,
      account_id: account.id,
      frequency: 'daily',
      next_due_date: '2026-02-30',
    });
    expect(res.status).toBe(400);
  });

  it.each([
    ['0', 0],
    ['366', 366],
  ])('interval_count = %s outside the bounds 1..365 → 400', async (_label, interval_count) => {
    const { account } = await createAccount();
    const res = await api('POST', '/api/v2/recurring-items', {
      title: 'X',
      amount_minor: -100,
      account_id: account.id,
      frequency: 'daily',
      next_due_date: '2026-09-01',
      interval_count,
    });
    expect(res.status).toBe(400);
  });

  it.each([[1], [365]])('interval_count = %s on the boundary is accepted', async (interval_count) => {
    const { account } = await createAccount();
    const created = await createRecurringItem(account.id, { interval_count });
    expect(created.recurring_item.interval_count).toBe(interval_count);
  });

  describe('rule anchors', () => {
    it('daily/weekly: day_of_month and month_of_year must be NULL', async () => {
      const { account } = await createAccount();
      for (const frequency of ['daily', 'weekly']) {
        const created = await createRecurringItem(account.id, { frequency });
        expect(created.recurring_item).toMatchObject({ day_of_month: null, month_of_year: null });
      }
    });

    it.each(['daily', 'weekly'])('%s: a non-empty day_of_month → 400', async (frequency) => {
      const { account } = await createAccount();
      const res = await api('POST', '/api/v2/recurring-items', {
        title: 'X',
        amount_minor: -100,
        account_id: account.id,
        frequency,
        next_due_date: '2026-09-01',
        day_of_month: 5,
      });
      expect(res.status).toBe(400);
    });

    it.each(['daily', 'weekly'])('%s: a non-empty month_of_year → 400', async (frequency) => {
      const { account } = await createAccount();
      const res = await api('POST', '/api/v2/recurring-items', {
        title: 'X',
        amount_minor: -100,
        account_id: account.id,
        frequency,
        next_due_date: '2026-09-01',
        month_of_year: 3,
      });
      expect(res.status).toBe(400);
    });

    it('monthly: day_of_month was not sent — it is derived from the day of next_due_date', async () => {
      const { account } = await createAccount();
      const created = await createRecurringItem(account.id, { frequency: 'monthly', next_due_date: '2026-09-15' });
      expect(created.recurring_item).toMatchObject({ day_of_month: 15, month_of_year: null });
    });

    it('monthly: an explicit day_of_month is used as given', async () => {
      const { account } = await createAccount();
      const created = await createRecurringItem(account.id, {
        frequency: 'monthly',
        next_due_date: '2026-09-15',
        day_of_month: 28,
      });
      expect(created.recurring_item.day_of_month).toBe(28);
    });

    it('monthly: a non-empty month_of_year → 400', async () => {
      const { account } = await createAccount();
      const res = await api('POST', '/api/v2/recurring-items', {
        title: 'X',
        amount_minor: -100,
        account_id: account.id,
        frequency: 'monthly',
        next_due_date: '2026-09-15',
        month_of_year: 9,
      });
      expect(res.status).toBe(400);
    });

    it('yearly: day_of_month is explicit or taken from the day of next_due_date, and month_of_year is derived', async () => {
      const { account } = await createAccount();
      const withoutDay = await createRecurringItem(account.id, { frequency: 'yearly', next_due_date: '2026-08-10' });
      expect(withoutDay.recurring_item).toMatchObject({ day_of_month: 10, month_of_year: 8 });

      const withDay = await createRecurringItem(account.id, {
        frequency: 'yearly',
        next_due_date: '2026-08-10',
        day_of_month: 29,
      });
      expect(withDay.recurring_item).toMatchObject({ day_of_month: 29, month_of_year: 8 });
    });

    it('yearly: an explicit month_of_year that matches the date is accepted', async () => {
      const { account } = await createAccount();
      const created = await createRecurringItem(account.id, {
        frequency: 'yearly',
        next_due_date: '2026-08-10',
        month_of_year: 8,
      });
      expect(created.recurring_item.month_of_year).toBe(8);
    });

    it('yearly: an explicit month_of_year that does not match the month of next_due_date → 400', async () => {
      const { account } = await createAccount();
      const res = await api('POST', '/api/v2/recurring-items', {
        title: 'X',
        amount_minor: -100,
        account_id: account.id,
        frequency: 'yearly',
        next_due_date: '2026-08-10',
        month_of_year: 2,
      });
      expect(res.status).toBe(400);
      expect(await errorOf(res)).toMatch(/8/);
    });
  });

  describe('end_date', () => {
    it('an end_date equal to next_due_date is valid (exactly one payment)', async () => {
      const { account } = await createAccount();
      const created = await createRecurringItem(account.id, {
        next_due_date: '2026-09-01',
        end_date: '2026-09-01',
      });
      expect(created.recurring_item.end_date).toBe('2026-09-01');
    });

    it('end_date earlier than next_due_date → 400', async () => {
      const { account } = await createAccount();
      const res = await api('POST', '/api/v2/recurring-items', {
        title: 'X',
        amount_minor: -100,
        account_id: account.id,
        frequency: 'daily',
        next_due_date: '2026-09-01',
        end_date: '2026-08-01',
      });
      expect(res.status).toBe(400);
    });

    it('end_date omitted or null → null', async () => {
      const { account } = await createAccount();
      const created = await createRecurringItem(account.id, { end_date: null });
      expect(created.recurring_item.end_date).toBeNull();
    });
  });

  it('active defaults to true, and an explicit false is accepted', async () => {
    const { account } = await createAccount();
    const created = await createRecurringItem(account.id, { active: false });
    expect(created.recurring_item.active).toBe(false);
  });

  it('PATCH with no known fields → 400, and PATCH of a missing record → 404', async () => {
    const { account } = await createAccount();
    const created = await createRecurringItem(account.id);
    expect((await api('PATCH', `/api/v2/recurring-items/${created.recurring_item.id}`, { unknown: 1 })).status).toBe(400);
    expect((await api('PATCH', '/api/v2/recurring-items/999999', { title: 'X' })).status).toBe(404);
  });

  it('PATCH changes the sent subset of independent fields', async () => {
    const { account } = await createAccount();
    const created = await createRecurringItem(account.id, { title: 'До' });
    const res = await api('PATCH', `/api/v2/recurring-items/${created.recurring_item.id}`, { title: 'После', category: 'Связь' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { recurring_item: Record<string, unknown> };
    expect(body.recurring_item).toMatchObject({ title: 'После', category: 'Связь', frequency: 'daily' });
  });

  it('PATCH that changes currency without amount_minor → 400, with amount_minor → 200', async () => {
    const { account } = await createAccount({ currency: 'USD' });
    const created = await createRecurringItem(account.id, { currency: 'USD', amount_minor: -1500 });

    const rejected = await api('PATCH', `/api/v2/recurring-items/${created.recurring_item.id}`, { currency: 'JPY' });
    expect(rejected.status).toBe(400);
    expect((await errorBody(rejected)).code).toBe('CURRENCY_CHANGE_REQUIRES_AMOUNT');

    const accepted = await api('PATCH', `/api/v2/recurring-items/${created.recurring_item.id}`, {
      currency: 'JPY',
      amount_minor: -1500,
    });
    expect(accepted.status).toBe(200);
    const body = (await accepted.json()) as { recurring_item: Record<string, unknown> };
    expect(body.recurring_item).toMatchObject({ currency: 'JPY', amount_minor: -1500 });
  });

  it('PATCH that changes account_id does not override the currency', async () => {
    const first = await createAccount({ currency: 'USD', name: 'Первый' });
    const second = await createAccount({ currency: 'RSD', name: 'Второй' });
    const created = await createRecurringItem(first.account.id, { currency: 'USD' });

    const res = await api('PATCH', `/api/v2/recurring-items/${created.recurring_item.id}`, {
      account_id: second.account.id,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { recurring_item: Record<string, unknown> };
    expect(body.recurring_item).toMatchObject({ account_id: second.account.id, currency: 'USD' });
  });

  it('PATCH with a missing account_id → 400', async () => {
    const { account } = await createAccount();
    const created = await createRecurringItem(account.id);
    const res = await api('PATCH', `/api/v2/recurring-items/${created.recurring_item.id}`, { account_id: 999999 });
    expect(res.status).toBe(400);
  });

  describe('PATCH evaluates the rule as a whole', () => {
    it('changing frequency from monthly to daily clears the anchors by itself', async () => {
      const { account } = await createAccount();
      const created = await createRecurringItem(account.id, {
        frequency: 'monthly',
        next_due_date: '2026-09-15',
        day_of_month: 15,
      });

      const res = await api('PATCH', `/api/v2/recurring-items/${created.recurring_item.id}`, { frequency: 'daily' });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { recurring_item: Record<string, unknown> };
      expect(body.recurring_item).toMatchObject({ frequency: 'daily', day_of_month: null, month_of_year: null });
    });

    it('changing frequency from yearly to weekly clears the anchors by itself', async () => {
      const { account } = await createAccount();
      const created = await createRecurringItem(account.id, { frequency: 'yearly', next_due_date: '2026-08-10' });

      const res = await api('PATCH', `/api/v2/recurring-items/${created.recurring_item.id}`, { frequency: 'weekly' });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { recurring_item: Record<string, unknown> };
      expect(body.recurring_item).toMatchObject({ frequency: 'weekly', day_of_month: null, month_of_year: null });
    });

    it('changing frequency to monthly when the row has no anchors derives day_of_month from next_due_date', async () => {
      const { account } = await createAccount();
      const created = await createRecurringItem(account.id, { frequency: 'daily', next_due_date: '2026-09-20' });

      const res = await api('PATCH', `/api/v2/recurring-items/${created.recurring_item.id}`, { frequency: 'monthly' });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { recurring_item: Record<string, unknown> };
      expect(body.recurring_item).toMatchObject({ frequency: 'monthly', day_of_month: 20, month_of_year: null });
    });

    it('moving next_due_date of a yearly rule into another month carries month_of_year along', async () => {
      const { account } = await createAccount();
      const created = await createRecurringItem(account.id, { frequency: 'yearly', next_due_date: '2026-08-10' });
      expect(created.recurring_item).toMatchObject({ day_of_month: 10, month_of_year: 8 });

      const res = await api('PATCH', `/api/v2/recurring-items/${created.recurring_item.id}`, {
        next_due_date: '2027-11-10',
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { recurring_item: Record<string, unknown> };
      expect(body.recurring_item).toMatchObject({ next_due_date: '2027-11-10', day_of_month: 10, month_of_year: 11 });
    });

    it('moving next_due_date of a monthly rule does NOT touch day_of_month', async () => {
      const { account } = await createAccount();
      const created = await createRecurringItem(account.id, {
        frequency: 'monthly',
        next_due_date: '2026-01-10',
        day_of_month: 5,
      });

      const res = await api('PATCH', `/api/v2/recurring-items/${created.recurring_item.id}`, {
        next_due_date: '2026-02-20',
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { recurring_item: Record<string, unknown> };
      expect(body.recurring_item).toMatchObject({ next_due_date: '2026-02-20', day_of_month: 5 });
    });

    it('PATCH of day_of_month on daily/weekly as its own request → 400', async () => {
      const { account } = await createAccount();
      const created = await createRecurringItem(account.id, { frequency: 'daily' });
      const res = await api('PATCH', `/api/v2/recurring-items/${created.recurring_item.id}`, { day_of_month: 10 });
      expect(res.status).toBe(400);
    });

    it('PATCH of month_of_year on monthly as its own request → 400', async () => {
      const { account } = await createAccount();
      const created = await createRecurringItem(account.id, {
        frequency: 'monthly',
        next_due_date: '2026-09-15',
      });
      const res = await api('PATCH', `/api/v2/recurring-items/${created.recurring_item.id}`, { month_of_year: 5 });
      expect(res.status).toBe(400);
    });

    it('PATCH month_of_year of a yearly rule that does not match the new next_due_date → 400; a matching one → 200', async () => {
      const { account } = await createAccount();
      const created = await createRecurringItem(account.id, { frequency: 'yearly', next_due_date: '2026-08-10' });

      const rejected = await api('PATCH', `/api/v2/recurring-items/${created.recurring_item.id}`, {
        next_due_date: '2027-11-10',
        month_of_year: 8,
      });
      expect(rejected.status).toBe(400);

      const accepted = await api('PATCH', `/api/v2/recurring-items/${created.recurring_item.id}`, {
        next_due_date: '2027-11-10',
        month_of_year: 11,
      });
      expect(accepted.status).toBe(200);
    });

    // Exactly what the "Recurring" screen form sends: it submits the rule
    // as a whole, including day_of_month, on every save. Two cases, and both
    // must work — otherwise there is no way to change the day of the rule through the UI
    // (moving next_due_date deliberately does not move it; see the test above).
    it('an explicit day_of_month in PATCH changes the rule itself, and a pinned day survives edits of neighboring fields', async () => {
      const { account } = await createAccount();
      const created = await createRecurringItem(account.id, {
        frequency: 'monthly',
        next_due_date: '2026-02-28',
        day_of_month: 31,
      });
      const id = created.recurring_item.id;

      // The form saves the title, sending the whole rule with the previous day.
      const untouched = await api('PATCH', `/api/v2/recurring-items/${id}`, {
        title: 'Кредит',
        frequency: 'monthly',
        interval_count: 1,
        next_due_date: '2026-02-28',
        day_of_month: 31,
      });
      expect(untouched.status).toBe(200);
      expect(((await untouched.json()) as { recurring_item: Record<string, unknown> }).recurring_item)
        .toMatchObject({ title: 'Кредит', day_of_month: 31, next_due_date: '2026-02-28' });

      // And now the owner really does move the rule to the 20th.
      const moved = await api('PATCH', `/api/v2/recurring-items/${id}`, { day_of_month: 20 });
      expect(moved.status).toBe(200);
      expect(((await moved.json()) as { recurring_item: Record<string, unknown> }).recurring_item)
        .toMatchObject({ day_of_month: 20, next_due_date: '2026-02-28' });
    });

    it('an explicit day_of_month: null on monthly/yearly → 400 (the anchor is required)', async () => {
      const { account } = await createAccount();
      const created = await createRecurringItem(account.id, {
        frequency: 'monthly',
        next_due_date: '2026-09-15',
      });
      const res = await api('PATCH', `/api/v2/recurring-items/${created.recurring_item.id}`, { day_of_month: null });
      expect(res.status).toBe(400);
    });
  });

  describe('end_date and next_due_date move in a single request', () => {
    it('next_due_date later than the current end_date, sent as its own PATCH → 400', async () => {
      const { account } = await createAccount();
      const created = await createRecurringItem(account.id, {
        next_due_date: '2026-01-01',
        end_date: '2026-06-01',
      });

      const res = await api('PATCH', `/api/v2/recurring-items/${created.recurring_item.id}`, {
        next_due_date: '2026-07-01',
      });
      expect(res.status).toBe(400);
    });

    it('next_due_date and end_date in one PATCH — succeeds', async () => {
      const { account } = await createAccount();
      const created = await createRecurringItem(account.id, {
        next_due_date: '2026-01-01',
        end_date: '2026-06-01',
      });

      const res = await api('PATCH', `/api/v2/recurring-items/${created.recurring_item.id}`, {
        next_due_date: '2026-07-01',
        end_date: '2026-09-01',
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { recurring_item: Record<string, unknown> };
      expect(body.recurring_item).toMatchObject({ next_due_date: '2026-07-01', end_date: '2026-09-01' });
    });

    it('PATCH end_date: null clears the end date', async () => {
      const { account } = await createAccount();
      const created = await createRecurringItem(account.id, { end_date: '2026-12-01' });

      const res = await api('PATCH', `/api/v2/recurring-items/${created.recurring_item.id}`, { end_date: null });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { recurring_item: Record<string, unknown> };
      expect(body.recurring_item.end_date).toBeNull();
    });
  });

  it('DELETE removes it: 204 and it disappears from the list, 404 on a second delete', async () => {
    const { account } = await createAccount();
    const created = await createRecurringItem(account.id);

    const res = await api('DELETE', `/api/v2/recurring-items/${created.recurring_item.id}`);
    expect(res.status).toBe(204);

    const listRes = await api('GET', '/api/v2/recurring-items');
    const list = (await listRes.json()) as { recurring_items: unknown[] };
    expect(list.recurring_items).toHaveLength(0);

    const again = await api('DELETE', `/api/v2/recurring-items/${created.recurring_item.id}`);
    expect(again.status).toBe(404);
  });

  it('GET sorts by active DESC, next_due_date ASC, id ASC', async () => {
    const { account } = await createAccount();
    const inactive = await createRecurringItem(account.id, { title: 'Неактивная', next_due_date: '2026-01-01', active: false });
    const late = await createRecurringItem(account.id, { title: 'Поздняя', next_due_date: '2026-09-05' });
    const early = await createRecurringItem(account.id, { title: 'Ранняя', next_due_date: '2026-09-01' });

    const listRes = await api('GET', '/api/v2/recurring-items');
    const list = (await listRes.json()) as { recurring_items: Array<Record<string, unknown>> };
    expect(list.recurring_items.map((r) => r.id)).toEqual([
      early.recurring_item.id,
      late.recurring_item.id,
      inactive.recurring_item.id,
    ]);
  });

  // A recurring item created THROUGH CRUD closes the account dimension lock
  // the same way a direct insert does — and blocks deleting the account.
  it('a recurring item created through the API closes the account dimension lock and blocks deleting the account', async () => {
    const { account } = await createAccount();
    await createRecurringItem(account.id);

    const patchRes = await api('PATCH', `/api/v2/accounts/${account.id}`, { owner: 'Другой' });
    expect(patchRes.status).toBe(409);

    const delRes = await api('DELETE', `/api/v2/accounts/${account.id}`);
    expect(delRes.status).toBe(409);
  });

  describe('close-period and skip-period', () => {
    it('close-period with default parameters: creates an operation with source=recurring, moves the balance, and shifts next_due_date', async () => {
      const { account } = await createAccount({ balance_minor: 100000, currency: 'RSD' });
      const { recurring_item: item } = await createRecurringItem(account.id, {
        title: 'Аренда',
        amount_minor: -40000,
        currency: 'RSD',
        frequency: 'monthly',
        day_of_month: 15,
        next_due_date: '2026-08-15',
        category: 'Жильё',
      });

      const res = await api('POST', `/api/v2/recurring-items/${item.id}/close-period`, {});
      expect(res.status).toBe(201);
      const data = (await res.json()) as {
        recurring_item: Record<string, unknown>;
        operation: Record<string, unknown>;
      };

      // 1. The operation was created
      expect(data.operation).toMatchObject({
        date: '2026-08-15',
        account_id: account.id,
        kind: 'expense',
        item: 'Аренда',
        category: 'Жильё',
        subcategory: null,
        amount_minor: -40000,
        currency: 'RSD',
        source: 'recurring',
        planned_item_id: null,
        recurring_item_id: item.id,
      });

      // 2. The account balance went down
      const accRes = await api('GET', '/api/v2/accounts');
      const { accounts } = (await accRes.json()) as { accounts: Array<{ id: number; balance_minor: number }> };
      expect(accounts.find((a) => a.id === account.id)!.balance_minor).toBe(60000);

      // 3. The anchor moved to 15 September
      expect(data.recurring_item.next_due_date).toBe('2026-09-15');
      expect(data.recurring_item.active).toBe(true);

      // 4. The operation shows up in the general operations list
      const opListRes = await api('GET', '/api/v2/operations');
      const opList = (await opListRes.json()) as { operations: Array<{ id: number; source: string; recurring_item_id: number }> };
      expect(opList.operations).toHaveLength(1);
      expect(opList.operations[0].source).toBe('recurring');
      expect(opList.operations[0].recurring_item_id).toBe(item.id);
    });

    it('close-period overriding the amount (utilities), date, category, and subcategory', async () => {
      const { account } = await createAccount({ balance_minor: 50000, currency: 'RSD' });
      const { recurring_item: item } = await createRecurringItem(account.id, {
        title: 'Коммуналка',
        amount_minor: -8000,
        currency: 'RSD',
        frequency: 'monthly',
        day_of_month: 20,
        next_due_date: '2026-08-20',
        category: 'Жильё',
      });

      // In August the utilities bill came in at 9 450 RSD
      const res = await api('POST', `/api/v2/recurring-items/${item.id}/close-period`, {
        date: '2026-08-19',
        amount_minor: -9450,
        item: 'Коммуналка за июль',
        category: 'Жильё',
        subcategory: 'Электричество',
      });
      expect(res.status).toBe(201);
      const data = (await res.json()) as {
        recurring_item: Record<string, unknown>;
        operation: Record<string, unknown>;
      };

      expect(data.operation).toMatchObject({
        date: '2026-08-19',
        amount_minor: -9450,
        item: 'Коммуналка за июль',
        category: 'Жильё',
        subcategory: 'Электричество',
        recurring_item_id: item.id,
      });

      // The account balance changed by exactly the actual amount
      const accRes = await api('GET', '/api/v2/accounts');
      const { accounts } = (await accRes.json()) as { accounts: Array<{ id: number; balance_minor: number }> };
      expect(accounts.find((a) => a.id === account.id)!.balance_minor).toBe(40550);

      // The rule anchor moved to 20 September, and the rule amount stayed -8000
      expect(data.recurring_item.next_due_date).toBe('2026-09-20');
      expect(data.recurring_item.amount_minor).toBe(-8000);
    });

    it('close-period on a rule with end_date: closing the last period deactivates the rule (active = false)', async () => {
      const { account } = await createAccount({ balance_minor: 100000, currency: 'RSD' });
      // A loan/installment plan of 2 payments: 2026-08-15 and 2026-09-15 (end_date: 2026-09-15)
      const { recurring_item: item } = await createRecurringItem(account.id, {
        title: 'Рассрочка',
        amount_minor: -15000,
        currency: 'RSD',
        frequency: 'monthly',
        day_of_month: 15,
        next_due_date: '2026-08-15',
        end_date: '2026-09-15',
      });

      // 1st payment
      const res1 = await api('POST', `/api/v2/recurring-items/${item.id}/close-period`, {});
      expect(res1.status).toBe(201);
      const data1 = (await res1.json()) as { recurring_item: Record<string, unknown> };
      expect(data1.recurring_item.next_due_date).toBe('2026-09-15');
      expect(data1.recurring_item.active).toBe(true);

      // 2nd (last) payment
      const res2 = await api('POST', `/api/v2/recurring-items/${item.id}/close-period`, {});
      expect(res2.status).toBe(201);
      const data2 = (await res2.json()) as { recurring_item: Record<string, unknown> };
      expect(data2.recurring_item.active).toBe(false);
    });

    it('skip-period shifts the anchor without creating an operation and without changing the balance', async () => {
      const { account } = await createAccount({ balance_minor: 50000, currency: 'RSD' });
      const { recurring_item: item } = await createRecurringItem(account.id, {
        title: 'Фитнес',
        amount_minor: -5000,
        currency: 'RSD',
        frequency: 'monthly',
        day_of_month: 1,
        next_due_date: '2026-08-01',
      });

      const res = await api('POST', `/api/v2/recurring-items/${item.id}/skip-period`, {});
      expect(res.status).toBe(200);
      const data = (await res.json()) as {
        recurring_item: Record<string, unknown>;
        fulfillment: Record<string, unknown>;
      };
      expect(data.recurring_item.next_due_date).toBe('2026-09-01');
      expect(data.fulfillment).toMatchObject({
        recurring_item_id: item.id,
        period_due_date: '2026-08-01',
        outcome: 'skipped',
        operation_ids: [],
      });

      const historyRes = await api('GET', `/api/v2/recurring-fulfillments?recurring_item_id=${item.id}`);
      expect(historyRes.status).toBe(200);
      expect((await historyRes.json()) as Record<string, unknown>).toMatchObject({
        recurring_fulfillments: [{
          recurring_item_id: item.id,
          period_due_date: '2026-08-01',
          outcome: 'skipped',
          operation_ids: [],
        }],
      });

      // No operations
      const opListRes = await api('GET', '/api/v2/operations');
      const opList = (await opListRes.json()) as { operations: unknown[] };
      expect(opList.operations).toHaveLength(0);

      // The balance did not change
      const accRes = await api('GET', '/api/v2/accounts');
      const { accounts } = (await accRes.json()) as { accounts: Array<{ id: number; balance_minor: number }> };
      expect(accounts.find((a) => a.id === account.id)!.balance_minor).toBe(50000);
    });

    it('close-period and skip-period do not change an inactive rule', async () => {
      const { account } = await createAccount({ balance_minor: 50000, currency: 'RSD' });
      const { recurring_item: item } = await createRecurringItem(account.id, {
        title: 'Архивная подписка',
        amount_minor: -1000,
        currency: 'RSD',
        next_due_date: '2026-08-01',
        active: false,
      });

      expect((await api('POST', `/api/v2/recurring-items/${item.id}/close-period`, {})).status).toBe(409);
      expect((await api('POST', `/api/v2/recurring-items/${item.id}/skip-period`, {})).status).toBe(409);
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM operations').first<{ count: number }>())?.count).toBe(0);
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM recurring_period_fulfillments').first<{ count: number }>())?.count).toBe(0);
      expect((await env.DB.prepare('SELECT balance_minor FROM accounts WHERE id = ?').bind(account.id).first<{ balance_minor: number }>())?.balance_minor).toBe(50000);
    });

    it('skip-period on the last period that has an end_date deactivates the rule', async () => {
      const { account } = await createAccount({ balance_minor: 50000, currency: 'RSD' });
      const { recurring_item: item } = await createRecurringItem(account.id, {
        title: 'Подписка',
        amount_minor: -1000,
        currency: 'RSD',
        frequency: 'monthly',
        day_of_month: 1,
        next_due_date: '2026-08-01',
        end_date: '2026-08-01',
      });

      const res = await api('POST', `/api/v2/recurring-items/${item.id}/skip-period`, {});
      expect(res.status).toBe(200);
      const data = (await res.json()) as { recurring_item: Record<string, unknown> };
      expect(data.recurring_item.active).toBe(false);
    });

    it('provider CAS does not close the next period again from the previous period snapshot', async () => {
      const { account } = await createAccount({ balance_minor: 100000, currency: 'RSD' });
      const { recurring_item: item } = await createRecurringItem(account.id, {
        title: 'Подписка', amount_minor: -4000, currency: 'RSD', frequency: 'monthly',
        day_of_month: 1, next_due_date: '2026-08-01', category: 'Software',
      });
      const snapshotRow = await env.DB.prepare('SELECT * FROM recurring_items WHERE id = ?')
        .bind(item.id).first<Record<string, unknown>>();
      const snapshot = { type: 'recurring_close', ...snapshotRow };

      const first = await api('POST', `/api/v2/recurring-items/${item.id}/close-period`, {
        __mcp_expected_snapshot: snapshot,
      });
      expect(first.status).toBe(201);
      const second = await api('POST', `/api/v2/recurring-items/${item.id}/close-period`, {
        __mcp_expected_snapshot: snapshot,
      });
      expect(second.status).toBe(409);

      const current = await env.DB.prepare('SELECT next_due_date FROM recurring_items WHERE id = ?')
        .bind(item.id).first<{ next_due_date: string }>();
      expect(current?.next_due_date).toBe('2026-09-01');
      const operations = await env.DB.prepare('SELECT COUNT(*) AS count FROM operations WHERE recurring_item_id = ?')
        .bind(item.id).first<{ count: number }>();
      expect(operations?.count).toBe(1);
      const balance = await env.DB.prepare('SELECT balance_minor FROM accounts WHERE id = ?')
        .bind(account.id).first<{ balance_minor: number }>();
      expect(balance?.balance_minor).toBe(96000);
    });

    it('provider CAS does not skip a different recurring period from a stale snapshot', async () => {
      const { account } = await createAccount({ balance_minor: 50000, currency: 'RSD' });
      const { recurring_item: item } = await createRecurringItem(account.id, {
        title: 'Фитнес', amount_minor: -5000, currency: 'RSD', frequency: 'monthly',
        day_of_month: 1, next_due_date: '2026-08-01',
      });
      const snapshotRow = await env.DB.prepare('SELECT * FROM recurring_items WHERE id = ?')
        .bind(item.id).first<Record<string, unknown>>();
      const snapshot = { type: 'recurring_skip', ...snapshotRow };
      await env.DB.prepare("UPDATE recurring_items SET next_due_date = '2026-09-01' WHERE id = ?").bind(item.id).run();

      const stale = await api('POST', `/api/v2/recurring-items/${item.id}/skip-period`, {
        __mcp_expected_snapshot: snapshot,
      });
      expect(stale.status).toBe(409);
      const current = await env.DB.prepare('SELECT next_due_date FROM recurring_items WHERE id = ?')
        .bind(item.id).first<{ next_due_date: string }>();
      expect(current?.next_due_date).toBe('2026-09-01');
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM operations').first<{ count: number }>())?.count).toBe(0);
      expect((await env.DB.prepare('SELECT balance_minor FROM accounts WHERE id = ?').bind(account.id).first<{ balance_minor: number }>())?.balance_minor).toBe(50000);
    });

    it('close-period validation: 404 when the rule is missing, 400 on a currency mismatch or invalid data', async () => {
      expect((await api('POST', '/api/v2/recurring-items/999999/close-period', {})).status).toBe(404);
      expect((await api('POST', '/api/v2/recurring-items/abc/close-period', {})).status).toBe(404);

      const { account } = await createAccount({ balance_minor: 50000, currency: 'RSD' });
      const { account: accountEur } = await createAccount({ name: 'EUR счёт', balance_minor: 1000, currency: 'EUR' });
      const { recurring_item: item } = await createRecurringItem(account.id, {
        title: 'Тест',
        amount_minor: -1000,
        currency: 'RSD',
        frequency: 'monthly',
        day_of_month: 1,
        next_due_date: '2026-08-01',
      });

      // Move onto an account in another currency without a matching currency
      const currencyMismatch = await api('POST', `/api/v2/recurring-items/${item.id}/close-period`, {
        account_id: accountEur.id,
      });
      expect(currencyMismatch.status).toBe(400);

      // Invalid amount of 0
      const zeroAmount = await api('POST', `/api/v2/recurring-items/${item.id}/close-period`, {
        amount_minor: 0,
      });
      expect(zeroAmount.status).toBe(400);

      // A subcategory without a category
      const subWithoutCat = await api('POST', `/api/v2/recurring-items/${item.id}/close-period`, {
        category: null,
        subcategory: 'Тест',
      });
      expect(subWithoutCat.status).toBe(400);
    });
  });

  describe('integration of closing a recurring period with the forecast', () => {
    it('closing a period removes the overdue debt from the forecast, debits the balance, and leaves the future horizon complete', async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date('2026-08-09T12:00:00Z'));
        const { account } = await createAccount({ balance_minor: 100000, currency: 'RSD' });
        await api('PUT', '/api/v2/fx-rates/RSD', { rate: 1 });
        await api('PUT', '/api/v2/settings/base_currency', { value: 'RSD' });

        // Create a rule whose next_due_date was yesterday (2026-08-08 when asOf is 2026-08-09)
        const { recurring_item: item } = await createRecurringItem(account.id, {
          title: 'Аренда',
          amount_minor: -40000,
          currency: 'RSD',
          frequency: 'monthly',
          day_of_month: 8,
          next_due_date: '2026-08-08',
        });

        // Before closing: the forecast sees a debt of -40 000 on the nearest day
        const f1 = await (await api('GET', '/api/v2/forecast')).json() as {
          series: Array<{ date: string; overall_minor: number }>;
        };
        // Starting balance 100 000, but on day 0 (2026-08-09) overdue rent brings the balance to 60 000
        expect(f1.series[0].overall_minor).toBe(60000);

        // Close the period (actual payment on 8 August for -40 000)
        const closeRes = await api('POST', `/api/v2/recurring-items/${item.id}/close-period`, {});
        expect(closeRes.status).toBe(201);

        // After closing:
        // 1. The real account balance became 60 000
        const accRes = await api('GET', '/api/v2/accounts');
        const { accounts } = (await accRes.json()) as { accounts: Array<{ id: number; balance_minor: number }> };
        expect(accounts.find((a) => a.id === account.id)!.balance_minor).toBe(60000);

        // 2. The forecast starts from 60 000 and does NOT duplicate the 8 August debit (it is already in the balance)
        const f2 = await (await api('GET', '/api/v2/forecast')).json() as {
          series: Array<{ date: string; overall_minor: number }>;
        };
        // On day 0 (2026-08-09) the balance stays 60 000, not 20 000 (the debt is no longer outstanding)
        expect(f2.series[0].overall_minor).toBe(60000);

        // 3. The next payment on 8 September deducts another -40 000 (the balance becomes 20 000)
        const sep8Point = f2.series.find((p) => p.date === '2026-09-08');
        expect(sep8Point).toBeDefined();
        expect(sep8Point!.overall_minor).toBe(20000);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
