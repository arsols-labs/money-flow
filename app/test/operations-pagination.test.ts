import { env } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import app from '../src/worker/index';
import { createSessionCookie } from '../src/worker/auth';
import type { Env } from '../src/worker/types';
import { expectErrorCode } from './api-error-helpers';
import { seedAllTestRules } from './seed-test-rules';

let cookie: string;

beforeAll(async () => {
  cookie = (await createSessionCookie(env as unknown as Env, false)).split(';')[0]!;
});

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM receipt_group_requests'),
    env.DB.prepare('DELETE FROM receipt_membership'),
    env.DB.prepare('DELETE FROM purchase_order_components'),
    env.DB.prepare('DELETE FROM purchase_orders'),
    env.DB.prepare('DELETE FROM operation_fulfillment_links'),
    env.DB.prepare('DELETE FROM operations'),
    env.DB.prepare('DELETE FROM transfers'),
    env.DB.prepare('DELETE FROM accounts'),
    env.DB.prepare('DELETE FROM fx_rates'),
    env.DB.prepare('DELETE FROM rule_entries'),
    env.DB.prepare('DELETE FROM rule_sets'),
    env.DB.prepare(
      `INSERT INTO settings (key, value) VALUES ('base_currency', 'USD'), ('low_balance_threshold_minor', '100000')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ),
  ]);
  await seedAllTestRules(env.DB);
});

async function api(method: string, path: string, body?: unknown): Promise<Response> {
  return app.request(
    path,
    {
      method,
      headers: {
        Cookie: cookie,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    },
    env as unknown as Env,
  );
}

async function createAccount(name: string, currency = 'USD') {
  const res = await api('POST', '/api/v2/accounts', {
    name,
    currency,
    owner: 'Alex',
    country: 'USA',
    balance_minor: 500000,
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { account: { id: number } }).account;
}

async function createOp(accountId: number, body: Record<string, unknown>) {
  const res = await api('POST', '/api/v2/operations', {
    date: '2026-11-10',
    account_id: accountId,
    kind: 'expense',
    item: 'Coffee',
    amount_minor: -500,
    ...body,
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { operation: Record<string, unknown> }).operation;
}

describe('GET /api/v2/operations pagination and filters', () => {
  it('returns unpaginated legacy shape when no query parameters are given', async () => {
    const acc = await createAccount('Main');
    await createOp(acc.id, { date: '2026-11-01', item: 'Item 1' });
    await createOp(acc.id, { date: '2026-11-02', item: 'Item 2' });

    const res = await api('GET', '/api/v2/operations');
    expect(res.status).toBe(200);
    const data = (await res.json()) as Record<string, unknown>;
    expect(Array.isArray(data.operations)).toBe(true);
    expect((data.operations as unknown[]).length).toBe(2);
    expect(data.total).toBeUndefined();
    expect(data.has_more).toBeUndefined();
  });

  it('paginates by logical entries without splitting transfer_out/transfer_in pairs', async () => {
    const cash = await createAccount('Cash');
    const card = await createAccount('Card');

    await createOp(cash.id, { date: '2026-11-01', item: 'Oldest' });
    const trRes = await api('POST', '/api/v2/transfers', {
      date: '2026-11-02',
      from_account_id: cash.id,
      to_account_id: card.id,
      from_amount_minor: 10000,
      to_amount_minor: 10000,
      item: 'ATM deposit',
    });
    expect(trRes.status).toBe(201);
    await createOp(card.id, { date: '2026-11-03', item: 'Newest' });

    // Page 1: limit=2 should include Newest (1 op) + ATM deposit transfer (both legs = 2 rows) => 3 rows total, 2 logical entries
    const page1Res = await api('GET', '/api/v2/operations?limit=2&offset=0');
    expect(page1Res.status).toBe(200);
    const page1 = (await page1Res.json()) as {
      operations: Array<{ item: string; transfer_id: string | null; kind: string }>;
      total: number;
      has_more: boolean;
    };
    expect(page1.total).toBe(3);
    expect(page1.has_more).toBe(true);
    expect(page1.operations.length).toBe(3);
    expect(page1.operations[0]!.item).toBe('Newest');
    const transferRows = page1.operations.filter((o) => o.transfer_id !== null);
    expect(transferRows.map((o) => o.kind).sort()).toEqual(['transfer_in', 'transfer_out']);

    // Page 2: offset=2 returns Oldest cleanly
    const page2Res = await api('GET', '/api/v2/operations?limit=2&offset=2');
    expect(page2Res.status).toBe(200);
    const page2 = (await page2Res.json()) as {
      operations: Array<{ item: string }>;
      total: number;
      has_more: boolean;
    };
    expect(page2.total).toBe(3);
    expect(page2.has_more).toBe(false);
    expect(page2.operations.map((o) => o.item)).toEqual(['Oldest']);
  });

  it('supports ASCII search with LIKE wildcard escaping and Unicode Cyrillic case-insensitive search', async () => {
    const cash = await createAccount('Наличные');
    const card = await createAccount('Visa Card');

    await createOp(card.id, { date: '2026-11-01', item: '100% pure juice_bar', store: 'Fresh' });
    await createOp(cash.id, { date: '2026-11-02', item: 'Молоко', store: 'Магнит', category: 'Продукты' });
    await createOp(card.id, { date: '2026-11-03', item: 'plain water', store: 'Store' });
    const trRes = await api('POST', '/api/v2/transfers', {
      date: '2026-11-04',
      from_account_id: cash.id,
      to_account_id: card.id,
      from_amount_minor: 5000,
      to_amount_minor: 5000,
      item: 'Пополнение',
    });
    expect(trRes.status).toBe(201);

    // Wildcard % and _ must be escaped (should NOT match 'plain water')
    const pctRes = await api('GET', '/api/v2/operations?limit=10&offset=0&q=%25%20pure');
    expect(pctRes.status).toBe(200);
    const pctData = (await pctRes.json()) as { operations: Array<{ item: string }>; total: number };
    expect(pctData.total).toBe(1);
    expect(pctData.operations.map((o) => o.item)).toEqual(['100% pure juice_bar']);

    // Cyrillic lowercase query must match uppercase Cyrillic store/account and keep both transfer legs
    const ruRes = await api('GET', '/api/v2/operations?limit=10&offset=0&q=' + encodeURIComponent('наличные'));
    expect(ruRes.status).toBe(200);
    const ruData = (await ruRes.json()) as {
      operations: Array<{ item: string; transfer_id: string | null; kind: string }>;
      total: number;
    };
    expect(ruData.total).toBe(2); // transfer + Молоко on Наличные
    expect(ruData.operations.filter((o) => o.transfer_id !== null).length).toBe(2);

    const storeRes = await api('GET', '/api/v2/operations?limit=10&offset=0&q=' + encodeURIComponent('магнит'));
    expect(storeRes.status).toBe(200);
    const storeData = (await storeRes.json()) as { operations: Array<{ item: string }>; total: number };
    expect(storeData.total).toBe(1);
    expect(storeData.operations[0]!.item).toBe('Молоко');
  });

  it('filters receipt-bearing operations with has_receipt=1 excluding transfers', async () => {
    const cash = await createAccount('Cash');
    const card = await createAccount('Card');

    await createOp(cash.id, { date: '2026-11-01', item: 'No receipt' });
    await createOp(cash.id, {
      date: '2026-11-02',
      item: 'With URL',
      receipt_url: 'https://example.com/receipt/1',
    });
    await createOp(card.id, {
      date: '2026-11-03',
      item: 'With PFR',
      fiscal_receipt_id: 'PFR-123-456',
    });
    await api('POST', '/api/v2/transfers', {
      date: '2026-11-04',
      from_account_id: cash.id,
      to_account_id: card.id,
      from_amount_minor: 5000,
      to_amount_minor: 5000,
      receipt_url: 'https://example.com/transfer',
    });

    const res = await api('GET', '/api/v2/operations?has_receipt=1');
    expect(res.status).toBe(200);
    const data = (await res.json()) as { operations: Array<{ item: string }> };
    expect(data.operations.map((o) => o.item)).toEqual(['With PFR', 'With URL']);
  });

  it('rejects invalid limit, offset, or has_receipt parameters cleanly', async () => {
    for (const [path, code] of [
      ['/api/v2/operations?limit=0', 'INVALID_RANGE'],
      ['/api/v2/operations?limit=501', 'INVALID_RANGE'],
      ['/api/v2/operations?limit=abc', 'INVALID_RANGE'],
      ['/api/v2/operations?offset=5', 'INVALID_RANGE'],
      ['/api/v2/operations?limit=10&offset=-1', 'INVALID_RANGE'],
      ['/api/v2/operations?has_receipt=maybe', 'VALIDATION_FAILED'],
    ] as const) {
      const res = await api('GET', path);
      expect(res.status, path).toBe(400);
      await expectErrorCode(res, code);
    }
  });
});
