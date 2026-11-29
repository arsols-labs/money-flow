import { env } from 'cloudflare:test';
import { beforeAll, beforeEach, expect } from 'vitest';
import app from '../../src/worker/index';
import { createSessionCookie } from '../../src/worker/auth';
import type { Env } from '../../src/worker/types';
import { seedAllTestRules } from '../seed-test-rules';

export const ISO_SECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

let cookie: string;

/**
 * Registers Vitest lifecycle hooks for API v2 integration suites:
 * computes the shared session cookie once and resets D1 + seeded rules before each test.
 */
export function setupApiV2Suite(): void {
  // A valid session cookie does not depend on DB state — compute it once.
  beforeAll(async () => {
    const setCookie = await createSessionCookie(env as unknown as Env, false);
    cookie = setCookie.split(';')[0]!;
  });

  // The same isolation as in test/schema.test.ts: reverse reference order.
  // Settings are now written through the API, so both keys are restored to their defaults.
  beforeEach(async () => {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM operation_fulfillment_links'),
      env.DB.prepare('DELETE FROM recurring_period_fulfillments'),
      env.DB.prepare('DELETE FROM operations'),
      env.DB.prepare('DELETE FROM planned_items'),
      env.DB.prepare('DELETE FROM recurring_items'),
      env.DB.prepare('DELETE FROM receipts'),
      env.DB.prepare('DELETE FROM fx_rates'),
      env.DB.prepare('DELETE FROM accounts'),
      env.DB.prepare('DELETE FROM rule_entries'),
      env.DB.prepare('DELETE FROM rule_sets'),
      env.DB.prepare('DELETE FROM recurring_policy_bindings'),
      env.DB.prepare(
        `INSERT INTO settings (key, value) VALUES
           ('base_currency', 'USD'),
           ('low_balance_threshold_minor', '100000')
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ),
    ]);
    await seedAllTestRules(env.DB);
  });
}

/** Returns the active test session cookie initialized by setupApiV2Suite. */
export function getSessionCookie(): string {
  return cookie;
}

/** Sends a request against the Hono Worker app using the active test session cookie by default. */
export async function api(method: string, path: string, body?: unknown, withCookie = true): Promise<Response> {
  const init: RequestInit = {
    method,
    headers: {
      ...(withCookie ? { Cookie: cookie } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  };
  return app.request(path, init, env as unknown as Env);
}

// owner and country are filled in by default on purpose: they are required, and
// without them every helper call would test validation instead of its own scenario.
// Tests of that requirement itself hit the API directly, bypassing this helper.
/** Creates an account via API v2 with default valid dimension fields and asserts HTTP 201. */
export async function createAccount(overrides: Record<string, unknown> = {}) {
  const res = await api('POST', '/api/v2/accounts', {
    name: 'Основной',
    currency: 'usd',
    owner: 'Алекс',
    country: 'SRB',
    ...overrides,
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { account: Record<string, unknown> };
}

// A planned-item reference to an account is what closes the dimension lock. A direct
// insert, not via planned-item CRUD: lock tests must not
// depend on the new API being correct — they check accounts, not operations.
/** Inserts a direct DB planned_items row referencing an account to trigger dimension lock tests. */
export async function referenceAccount(accountId: unknown) {
  await env.DB.prepare(
    `INSERT INTO planned_items (date, title, amount_minor, currency, account_id)
     VALUES ('2026-09-01', 'Аренда', -1000, 'USD', ?)`,
  )
    .bind(accountId)
    .run();
}

// A planned/recurring item THROUGH the new API — unlike
// referenceAccount, these helpers test the CRUD itself, not only the account lock.
/** Creates a planned item via API v2 and asserts HTTP 201. */
export async function createPlannedItem(accountId: unknown, overrides: Record<string, unknown> = {}) {
  const res = await api('POST', '/api/v2/planned-items', {
    date: '2026-09-01',
    title: 'Аренда',
    amount_minor: -1000,
    account_id: accountId,
    ...overrides,
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { planned_item: Record<string, unknown> };
}

/** Creates a recurring item via API v2 and asserts HTTP 201. */
export async function createRecurringItem(accountId: unknown, overrides: Record<string, unknown> = {}) {
  const res = await api('POST', '/api/v2/recurring-items', {
    title: 'Подписка',
    amount_minor: -1000,
    account_id: accountId,
    frequency: 'daily',
    next_due_date: '2026-09-01',
    ...overrides,
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { recurring_item: Record<string, unknown> };
}

// An account is required, currency is not accepted at all (it belongs to the account), the amount is a balance
// delta: an expense is negative (owner's decision 2026-08-12).
/** Creates an operation via API v2 and asserts HTTP 201. */
export async function createOperation(accountId: unknown, overrides: Record<string, unknown> = {}) {
  const res = await api('POST', '/api/v2/operations', {
    date: '2026-08-10',
    account_id: accountId,
    kind: 'expense',
    item: 'Кофе',
    amount_minor: -350,
    ...overrides,
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { operation: Record<string, unknown> };
}

// A direct rate insert that bypasses the API (PUT for the base currency is now
// rejected at the door) — models a row created before the fix or by editing
// the DB directly. It lives at module level, not inside a single describe: the tests
// that need it for setup are scattered across describe('fx-rates') and across
// nested describes inside describe('FX rate coverage of currencies').
/** Inserts an FX rate directly into D1 to model legacy or non-API FX setup. */
export async function insertRate(code: string, rateE9: string, updatedAt = '2026-08-01T00:00:00Z') {
  await env.DB.prepare('INSERT INTO fx_rates (code, rate_e9, updated_at) VALUES (?, ?, ?)')
    .bind(code, rateE9, updatedAt)
    .run();
}
