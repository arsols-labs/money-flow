import { env } from 'cloudflare:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';
import app from '../src/worker/index';
import DemoBanner from '../src/ui/DemoBanner.jsx';
import Login from '../src/ui/Login.jsx';
import i18n from '../src/ui/i18n.js';
import { createSessionCookie, verifySessionCookie } from '../src/worker/auth';
import { DEMO_DISCLAIMER } from '../src/worker/demo-flag';
import { resetRateLimitMemoryForTests } from '../src/worker/rate-limit';
import { splitSqlStatements } from '../src/worker/sql-split';
import { demoLedgerObjectName } from '../src/worker/demo-request';
import { DEMO_SEED_FINGERPRINT } from '../src/worker/demo-session';
import type { Env } from '../src/worker/types';

const ORIGIN = 'https://demo.example';
const sharedCalls: string[] = [];

function bindings(): Env {
  const real = env as unknown as Env;
  const spiedDb = new Proxy(real.DB, {
    get(target, prop) {
      if (
        prop === 'prepare'
        || prop === 'batch'
        || prop === 'exec'
        || prop === 'withSession'
        || prop === 'dump'
      ) {
        sharedCalls.push(String(prop));
      }
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return new Proxy(real, {
    get(target, prop) {
      if (prop === 'DEMO_MODE') return '1';
      if (prop === 'DB') return spiedDb;
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as Env;
}

function demoCookie(response: Response): string {
  const match = response.headers.getSetCookie().find((cookie) => cookie.startsWith('mf_demo_sid='));
  expect(match, 'demo session cookie').toBeTruthy();
  expect(match).toContain('HttpOnly');
  expect(match).toContain('Secure');
  return match!.split(';')[0]!;
}

async function demoFetch(path: string, init: RequestInit = {}, cookie?: string): Promise<Response> {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('Cookie', cookie);
  return app.request(`${ORIGIN}${path}`, { ...init, headers }, bindings());
}

beforeEach(() => {
  sharedCalls.length = 0;
  resetRateLimitMemoryForTests();
});

describe('SQL splitter', () => {
  it('keeps semicolons inside strings and drops comments', () => {
    const parts = splitSqlStatements(`
      -- comment with ;
      CREATE TABLE t (note TEXT);
      INSERT INTO t (note) VALUES ('a;b');
    `);
    expect(parts).toEqual([
      'CREATE TABLE t (note TEXT)',
      "INSERT INTO t (note) VALUES ('a;b')",
    ]);
  });

  it('keeps CREATE TRIGGER blocks with internal semicolons, CASE/END, and quoted END intact', () => {
    const parts = splitSqlStatements(`
      ALTER TABLE t ADD COLUMN c TEXT;
      CREATE TRIGGER trg_example AFTER INSERT ON t
      BEGIN
        -- comment END;
        UPDATE t SET c = CASE WHEN NEW.c IS NULL THEN 'END;' ELSE NEW.c END WHERE id = NEW.id;
        DELETE FROM other WHERE ref_id = NEW.id;
      END;
      CREATE TABLE t2 (id INTEGER);
    `);
    expect(parts).toHaveLength(3);
    expect(parts[0]).toBe('ALTER TABLE t ADD COLUMN c TEXT');
    expect(parts[1]).toContain('CREATE TRIGGER trg_example AFTER INSERT ON t');
    expect(parts[1]).toContain('DELETE FROM other WHERE ref_id = NEW.id;');
    expect(parts[1]).toMatch(/\bEND$/);
    expect(parts[2]).toBe('CREATE TABLE t2 (id INTEGER)');
  });
});

describe('DEMO_MODE session isolation', { timeout: 30_000 }, () => {
  it('blocks passkey enrollment and still allows session login', async () => {
    const paths = [
      '/api/auth/register/options',
      '/api/auth/register/verify',
      '/api/v2/passkeys/register-options',
      '/api/v2/passkeys/register-verify',
    ];
    const before = await env.KV.list({ prefix: 'webauthn_' });
    for (const path of paths) {
      const res = await demoFetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'test-setup-token', response: { id: 'x' } }),
      });
      expect(res.status, path).toBe(403);
      const body = await res.json<{ error: { code: string; message: string } }>();
      expect(body.error.code, path).toBe('DEMO_PASSKEY_DISABLED');
      expect(body.error.message.length).toBeGreaterThan(0);
    }
    const setup = await demoFetch('/setup/passkey');
    expect(setup.status).toBe(403);
    expect((await setup.json<{ error: { code: string } }>()).error.code).toBe('DEMO_PASSKEY_DISABLED');

    const after = await env.KV.list({ prefix: 'webauthn_' });
    expect(after.keys.length).toBe(before.keys.length);

    const login = await demoFetch('/api/auth/login/options', { method: 'POST' });
    const loginBody = await login.json<{ error?: { code: string } }>();
    expect(loginBody.error?.code).not.toBe('DEMO_PASSKEY_DISABLED');
    expect(login.status).not.toBe(403);

    const session = (await createSessionCookie(env as unknown as Env, true)).split(';')[0]!;
    const sessionEnv = new Proxy(env as unknown as Env, {
      get(target, prop) {
        if (prop === 'DEMO_MODE') return '1';
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as Env;
    expect(await verifySessionCookie(sessionEnv, session)).toBe(true);
    expect(sharedCalls).toEqual([]);
  });

  it('writes only to the session ledger, not shared D1', async () => {
    const real = env as unknown as Env;
    const before = await real.DB.prepare('SELECT COUNT(*) AS n FROM accounts').first<{ n: number }>();
    const created = await demoFetch('/api/v2/accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Money-Flow': '1' },
      body: JSON.stringify({
        name: 'Session Alpha',
        currency: 'USD',
        owner: 'Household',
        country: 'USA',
      }),
    });
    expect(created.status, await created.clone().text()).toBe(201);
    const cookie = demoCookie(created);
    const listed = await demoFetch('/api/v2/accounts', {}, cookie);
    expect(listed.status).toBe(200);
    const body = await listed.json<{ accounts: { name: string; country: string; currency: string }[] }>();
    const names = body.accounts.map((account) => account.name);
    expect(names).toContain('Session Alpha');
    expect(names).toContain('Everyday Checking');
    expect(names).toContain('Sterling Current');
    expect(names).toContain('Rhine Checking');
    expect(names).toContain('Maple Everyday');
    expect(names.join(' ')).not.toMatch(/Norway|NOK/);
    const countries = new Set(body.accounts.map((account) => account.country));
    expect(countries).toEqual(new Set(['USA', 'Germany', 'United Kingdom', 'Canada']));

    const after = await real.DB.prepare('SELECT COUNT(*) AS n FROM accounts').first<{ n: number }>();
    expect(after?.n).toBe(before?.n);
    const leaked = await real.DB.prepare(
      "SELECT id FROM accounts WHERE name = 'Session Alpha'",
    ).first();
    expect(leaked).toBeNull();
    expect(sharedCalls).toEqual([]);
  });

  it('keeps two browser sessions on separate ledgers', async () => {
    async function open(name: string): Promise<string> {
      const created = await demoFetch('/api/v2/accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Money-Flow': '1' },
        body: JSON.stringify({
          name,
          currency: 'USD',
          owner: 'Household',
          country: 'USA',
        }),
      });
      expect(created.status, await created.clone().text()).toBe(201);
      return demoCookie(created);
    }

    const cookieA = await open('Alpha Only');
    const cookieB = await open('Beta Only');
    expect(cookieA).not.toBe(cookieB);

    const listA = await (await demoFetch('/api/v2/accounts', {}, cookieA)).json<{ accounts: { name: string }[] }>();
    const listB = await (await demoFetch('/api/v2/accounts', {}, cookieB)).json<{ accounts: { name: string }[] }>();
    const namesA = listA.accounts.map((account) => account.name);
    const namesB = listB.accounts.map((account) => account.name);
    expect(namesA).toContain('Alpha Only');
    expect(namesA).not.toContain('Beta Only');
    expect(namesB).toContain('Beta Only');
    expect(namesB).not.toContain('Alpha Only');
    expect(sharedCalls).toEqual([]);
  });

  it('preserves SQLite changes() across a demo batch', async () => {
    const real = env as unknown as Env;
    const namespace = real.DEMO_SESSION;
    expect(namespace).toBeTruthy();
    const stub = namespace!.get(namespace!.idFromName(crypto.randomUUID())) as unknown as {
      ensureReady(): Promise<void>;
      ledgerBatch(statements: { sql: string; params: unknown[] }[]): Promise<{ meta: { changes: number } }[]>;
      ledgerQuery(sql: string, params: unknown[]): Promise<{ results: { value: string }[] }>;
    };
    await stub.ensureReady();
    const [first, second] = await stub.ledgerBatch([
      { sql: "INSERT INTO settings (key, value) VALUES ('probe_a', '1')", params: [] },
      {
        sql: "INSERT INTO settings (key, value) SELECT 'probe_b', 'ok' WHERE changes() = 1",
        params: [],
      },
    ]);
    expect(first?.meta.changes).toBe(1);
    expect(second?.meta.changes).toBe(1);
    const row = await stub.ledgerQuery("SELECT value FROM settings WHERE key = 'probe_b'", []);
    expect(row.results[0]?.value).toBe('ok');
    const leaked = await real.DB.prepare("SELECT key FROM settings WHERE key = 'probe_a'").first();
    expect(leaked).toBeNull();
  });

  it('rolls back the whole demo batch when a later statement fails', async () => {
    const real = env as unknown as Env;
    const namespace = real.DEMO_SESSION;
    const stub = namespace!.get(namespace!.idFromName(crypto.randomUUID())) as unknown as {
      ensureReady(): Promise<void>;
      ledgerBatch(statements: { sql: string; params: unknown[] }[]): Promise<unknown>;
      ledgerQuery(sql: string, params: unknown[]): Promise<{ results: { n: number }[] }>;
    };
    await stub.ensureReady();
    const insert = `INSERT INTO import_batches (
      idempotency_key, category_mode, status, file_count, row_count, created_at
    ) VALUES ('txn-probe', 'manual', 'committed', 1, 1, '2026-03-04T00:00:00Z')`;
    const failed = stub.ledgerBatch([
      { sql: insert, params: [] },
      { sql: insert, params: [] },
    ]).then(
      () => new Error('the batch should have failed'),
      (error: unknown) => error,
    );
    expect(await failed).toBeInstanceOf(Error);
    const left = await stub.ledgerQuery(
      "SELECT COUNT(*) AS n FROM import_batches WHERE idempotency_key = 'txn-probe'",
      [],
    );
    expect(Number(left.results[0]?.n ?? 0)).toBe(0);
  });

  it('logout retires the demo cookie instead of reusing that ledger', async () => {
    const created = await demoFetch('/api/v2/accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Money-Flow': '1' },
      body: JSON.stringify({
        name: 'Logout Ledger',
        currency: 'USD',
        owner: 'Household',
        country: 'USA',
      }),
    });
    expect(created.status).toBe(201);
    const cookie = demoCookie(created);
    const loggedOut = await demoFetch('/api/auth/logout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Money-Flow': '1' },
    }, cookie);
    expect(loggedOut.status).toBe(204);
    const cleared = loggedOut.headers.getSetCookie().find((header) => header.startsWith('mf_demo_sid='));
    expect(cleared).toMatch(/Max-Age=0/i);
    const next = await demoFetch('/api/config');
    expect(demoCookie(next)).not.toBe(cookie);
  });

  it('does not re-emit Set-Cookie when an existing mf_demo_sid cookie is already present', async () => {
    const initial = await demoFetch('/api/config');
    expect(initial.status).toBe(200);
    const cookie = demoCookie(initial);

    const existingRead = await demoFetch('/api/v2/passkeys', {}, cookie);
    expect(existingRead.status).toBe(200);
    expect(
      existingRead.headers.getSetCookie().some((header) => header.startsWith('mf_demo_sid=')),
    ).toBe(false);

    const accountsRead = await demoFetch('/api/v2/accounts', {}, cookie);
    expect(accountsRead.status).toBe(200);
    expect(
      accountsRead.headers.getSetCookie().some((header) => header.startsWith('mf_demo_sid=')),
    ).toBe(false);
  });

  it('fails closed without a DemoSession binding and does not touch shared D1', async () => {
    const missing = new Proxy(bindings(), {
      get(target, prop) {
        if (prop === 'DEMO_SESSION') return undefined;
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const res = await app.request(`${ORIGIN}/api/config`, {}, missing as Env);
    expect(res.status).toBe(503);
    expect((await res.json<{ error: { code: string } }>()).error.code).toBe('DEMO_LEDGER_UNAVAILABLE');
    expect(sharedCalls).toEqual([]);
  });

  it('publishes a demo disclaimer and stays off when DEMO_MODE is unset', async () => {
    const demo = await demoFetch('/api/config');
    expect(demo.status).toBe(200);
    const body = await demo.json<{ demoMode: boolean; disclaimer: string }>();
    expect(body.demoMode).toBe(true);
    expect(body.disclaimer).toBe(DEMO_DISCLAIMER);
    expect(body.disclaimer).toMatch(/not production data/);
    expect(body.disclaimer).toMatch(/PolyForm Noncommercial/);
    demoCookie(demo);

    const plain = await app.request(`${ORIGIN}/api/config`, {}, env as unknown as Env);
    expect(plain.status).toBe(200);
    expect(await plain.json()).toEqual({ demoMode: false });
    expect(plain.headers.getSetCookie().some((cookie) => cookie.startsWith('mf_demo_sid='))).toBe(false);

    const me = await demoFetch('/api/auth/me');
    const meBody = await me.json<{ authenticated: boolean; demoMode: boolean; hasPasskeys: boolean }>();
    expect(meBody.authenticated).toBe(true);
    expect(meBody.demoMode).toBe(true);
    expect(meBody.hasPasskeys).toBe(false);
  });

  it('shows the demo disclaimer in the UI and hides passkey enrollment', async () => {
    await i18n.changeLanguage('en');
    const banner = renderToStaticMarkup(React.createElement(DemoBanner));
    expect(banner).toContain('role="status"');
    expect(banner).toContain('not production data');
    expect(banner).toContain('PolyForm Noncommercial');
    const login = renderToStaticMarkup(React.createElement(Login, {
      hasPasskeys: false,
      onSuccess: () => {},
      demoMode: true,
    }));
    expect(login).toContain('Passkey enrollment is disabled');
    expect(login).not.toContain('Register this device');
  });

  it('seeds grouped receipts, auto-skip recurring rules, and cron settings in fresh demo sessions', async () => {
    const cronRes = await demoFetch('/api/v2/cron-schedule');
    expect(cronRes.status).toBe(200);
    const cookie = demoCookie(cronRes);
    const cron = await cronRes.json<{
      timezone: string;
      fx_auto_update_hour: number;
      recurring_auto_skip_hour: number;
      fx_auto_update_enabled: boolean;
      demo_mode: boolean;
    }>();
    expect(cron.demo_mode).toBe(true);
    expect(cron.timezone).toBe('America/New_York');
    expect(cron.fx_auto_update_enabled).toBe(true);
    expect(cron.fx_auto_update_hour).toBe(7);
    expect(cron.recurring_auto_skip_hour).toBe(6);

    const runtimeRes = await demoFetch('/api/v2/config/runtime', {}, cookie);
    expect(runtimeRes.status).toBe(200);
    const runtimeBody = await runtimeRes.json<{
      configured?: { currencies?: boolean };
      currencies: unknown[];
    }>();
    expect(runtimeBody.configured?.currencies).toBe(true);
    expect(runtimeBody.currencies.length).toBeGreaterThanOrEqual(4);

    const setsRes = await demoFetch('/api/v2/rules/sets?domain=currency_standards', {}, cookie);
    expect(setsRes.status).toBe(200);
    const setsBody = await setsRes.json<{ rule_sets: unknown[] }>();
    expect(setsBody.rule_sets.length).toBeGreaterThanOrEqual(1);

    const groupsRes = await demoFetch('/api/v2/receipt-groups', {}, cookie);
    expect(groupsRes.status).toBe(200);
    const groupsBody = await groupsRes.json<{
      groups: Array<{
        place: string | null;
        name: string | null;
        receipts: Array<{ fiscal_receipt_id: string | null; resolution: string }>;
      }>;
    }>();
    expect(groupsBody.groups).toHaveLength(2);
    const titles = groupsBody.groups.map((g) => g.name ?? g.place).sort();
    expect(titles).toEqual(['Cedar Bistro', 'Harbor Market']);
    for (const group of groupsBody.groups) {
      expect(group.receipts).toHaveLength(2);
      for (const receipt of group.receipts) {
        expect(receipt.resolution).toBe('resolved');
      }
    }

    const recurringRes = await demoFetch('/api/v2/recurring-items', {}, cookie);
    expect(recurringRes.status).toBe(200);
    const recurringBody = await recurringRes.json<{
      recurring_items: Array<{
        title: string;
        auto_skip_overdue: boolean;
        auto_skip_after_days: number;
        last_fulfillment: { outcome: string } | null;
      }>;
    }>();
    const autoSkipItems = recurringBody.recurring_items.filter((item) => item.auto_skip_overdue);
    expect(autoSkipItems.map((item) => item.title).sort()).toEqual([
      'Local gym drop-in',
      'Weekly produce box',
    ]);
    for (const item of autoSkipItems) {
      expect(item.auto_skip_after_days).toBeGreaterThanOrEqual(2);
      expect(item.last_fulfillment?.outcome).toBe('skipped');
    }

    const plannedRes = await demoFetch('/api/v2/planned-items', {}, cookie);
    expect(plannedRes.status).toBe(200);
    const plannedBody = await plannedRes.json<{
      planned_items: Array<{ title: string; done: boolean; active: boolean }>;
    }>();
    const pausedPlan = plannedBody.planned_items.find((item) => item.title === 'Standing desk upgrade');
    expect(pausedPlan).toMatchObject({ title: 'Standing desk upgrade', done: false, active: false });

    const forecastRes = await demoFetch('/api/v2/forecast', {}, cookie);
    expect(forecastRes.status).toBe(200);
    const forecastBody = await forecastRes.json<{
      upcoming: Array<{ title: string; kind: string }>;
      paused_upcoming: Array<{ title: string; kind: string }>;
    }>();
    expect(forecastBody.upcoming.some((u) => u.title === 'Standing desk upgrade')).toBe(false);
    expect(forecastBody.paused_upcoming.some((u) => u.title === 'Standing desk upgrade' && u.kind === 'planned')).toBe(true);
    expect(sharedCalls).toEqual([]);
  });

  it('routes returning demo cookies to a fresh seed-fingerprinted DO and persists edits', async () => {
    const legacySid = crypto.randomUUID();
    expect(demoLedgerObjectName(legacySid)).toBe(`${DEMO_SEED_FINGERPRINT}:${legacySid}`);
    const legacyCookie = `mf_demo_sid=${legacySid}`;

    // Populate the unprefixed pre-fingerprint DO id to verify it is isolated from returning traffic.
    const real = env as unknown as Env;
    const legacyStub = real.DEMO_SESSION!.get(real.DEMO_SESSION!.idFromName(legacySid)) as unknown as {
      ensureReady(): Promise<void>;
      ledgerQuery(sql: string, params: unknown[]): Promise<{ results: Array<Record<string, unknown>> }>;
    };
    await legacyStub.ensureReady();
    await legacyStub.ledgerQuery(
      "INSERT INTO accounts (name, owner, country, currency, balance_minor, balance_updated_at) VALUES ('Legacy Only', 'Household', 'USA', 'USD', 500, '2026-11-12T17:00:00Z')",
      [],
    );

    const forecastRes = await demoFetch('/api/v2/forecast', {}, legacyCookie);
    expect(forecastRes.status).toBe(200);
    const runtimeRes = await demoFetch('/api/v2/config/runtime', {}, legacyCookie);
    expect(runtimeRes.status).toBe(200);
    const runtimeBody = await runtimeRes.json<{ configured?: { currencies?: boolean }; currencies: unknown[] }>();
    expect(runtimeBody.configured?.currencies).toBe(true);
    expect(runtimeBody.currencies.length).toBeGreaterThanOrEqual(4);

    const groupsRes = await demoFetch('/api/v2/receipt-groups', {}, legacyCookie);
    expect(groupsRes.status).toBe(200);
    const groupsBody = await groupsRes.json<{ groups: Array<{ place: string | null; name: string | null }> }>();
    expect(groupsBody.groups.map((g) => g.name ?? g.place).sort()).toEqual(['Cedar Bistro', 'Harbor Market']);

    const created = await demoFetch('/api/v2/accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Money-Flow': '1' },
      body: JSON.stringify({
        name: 'Returning Visitor Account',
        currency: 'USD',
        owner: 'Household',
        country: 'USA',
      }),
    }, legacyCookie);
    expect(created.status).toBe(201);

    const listed = await demoFetch('/api/v2/accounts', {}, legacyCookie);
    const listBody = await listed.json<{ accounts: Array<{ name: string }> }>();
    const names = listBody.accounts.map((a) => a.name);
    expect(names).toContain('Returning Visitor Account');
    expect(names).not.toContain('Legacy Only');
    const legacyCheck = await legacyStub.ledgerQuery("SELECT name FROM accounts WHERE name = 'Returning Visitor Account'", []);
    expect(legacyCheck.results).toEqual([]);
  });
});
