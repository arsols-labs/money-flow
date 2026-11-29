import { env } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import app from '../src/worker/index';
import { createSessionCookie } from '../src/worker/auth';
import { renderConsentHtml } from '../src/worker/oauth-consent';
import { buildMcpAppResourceMeta } from '../src/worker/mcp-assets';
import { resetRateLimitMemoryForTests } from '../src/worker/rate-limit';
import { consentSecurityHeaders, workerSecurityHeaders } from '../src/worker/security-headers';
import type { Env } from '../src/worker/types';
import { seedAllTestRules } from './seed-test-rules';

let authCookie: string;

function demoBindings(): Env {
  const real = env as unknown as Env;
  return new Proxy(real, {
    get(target, prop) {
      if (prop === 'DEMO_MODE') return '1';
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as Env;
}

async function authedRequest(method: string, path: string, body?: unknown): Promise<Response> {
  return app.request(
    `https://money.example${path}`,
    {
      method,
      headers: {
        Cookie: authCookie,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    },
    env as unknown as Env,
  );
}

beforeAll(async () => {
  const setCookie = await createSessionCookie(env as unknown as Env, false);
  authCookie = setCookie.split(';')[0]!;
});

beforeEach(async () => {
  resetRateLimitMemoryForTests();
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
    env.DB.prepare(
      `INSERT INTO settings (key, value) VALUES
         ('base_currency', 'USD'),
         ('low_balance_threshold_minor', '100000')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ),
  ]);
  await seedAllTestRules(env.DB);
});

describe('Security invariant matrix', () => {
  it('returns 401 across all protected /api/v2/* routes without a valid session', async () => {
    const protectedEndpoints: Array<{ method: string; path: string; body?: unknown }> = [
      { method: 'GET', path: '/api/v2/accounts' },
      { method: 'POST', path: '/api/v2/accounts', body: { name: 'X' } },
      { method: 'GET', path: '/api/v2/operations' },
      { method: 'POST', path: '/api/v2/operations', body: { item: 'X' } },
      { method: 'PATCH', path: '/api/v2/operations/1', body: { item: 'Y' } },
      { method: 'DELETE', path: '/api/v2/operations/1' },
      { method: 'POST', path: '/api/v2/transfers', body: {} },
      { method: 'PUT', path: '/api/v2/transfers/1', body: {} },
      { method: 'DELETE', path: '/api/v2/transfers/1' },
      { method: 'GET', path: '/api/v2/planned-items' },
      { method: 'POST', path: '/api/v2/planned-items', body: {} },
      { method: 'GET', path: '/api/v2/recurring-items' },
      { method: 'POST', path: '/api/v2/recurring-items', body: {} },
      { method: 'GET', path: '/api/v2/fx-rates' },
      { method: 'PUT', path: '/api/v2/fx-rates/EUR', body: { rate: 1.1 } },
      { method: 'GET', path: '/api/v2/settings' },
      { method: 'PUT', path: '/api/v2/settings/base_currency', body: { value: 'USD' } },
      { method: 'GET', path: '/api/v2/forecast' },
      { method: 'GET', path: '/api/v2/analytics' },
      { method: 'GET', path: '/api/v2/backup/export' },
      { method: 'POST', path: '/api/v2/backup/import', body: {} },
      { method: 'POST', path: '/api/v2/reset', body: {} },
      { method: 'GET', path: '/api/v2/rules/sets' },
      { method: 'POST', path: '/api/v2/rules/sets', body: {} },
      { method: 'GET', path: '/api/v2/purchase-orders' },
      { method: 'GET', path: '/api/v2/receipt-groups' },
      { method: 'POST', path: '/api/v2/statement-imports/preview', body: {} },
    ];

    // Sanity check that statement-imports/preview is a real registered route (400 on empty body when authed, not 404).
    expect((await authedRequest('POST', '/api/v2/statement-imports/preview', {})).status).toBe(400);

    for (const ep of protectedEndpoints) {
      const noAuthRes = await app.request(
        `https://money.example${ep.path}`,
        {
          method: ep.method,
          headers: ep.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
          body: ep.body !== undefined ? JSON.stringify(ep.body) : undefined,
        },
        env as unknown as Env,
      );
      expect(noAuthRes.status, `unauthenticated ${ep.method} ${ep.path}`).toBe(401);

      const tamperedRes = await app.request(
        `https://money.example${ep.path}`,
        {
          method: ep.method,
          headers: {
            Cookie: 'mf_session=forged.signature-value',
            ...(ep.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          },
          body: ep.body !== undefined ? JSON.stringify(ep.body) : undefined,
        },
        env as unknown as Env,
      );
      expect(tamperedRes.status, `tampered cookie ${ep.method} ${ep.path}`).toBe(401);
    }
  });

  it('enforces baseline security headers across API responses, OAuth consent HTML, and MCP Apps metadata', async () => {
    const apiRes = await authedRequest('GET', '/api/v2/accounts');
    expect(apiRes.status).toBe(200);
    expect(apiRes.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(apiRes.headers.get('Referrer-Policy')).toBe('no-referrer');

    const wHeaders = workerSecurityHeaders();
    expect(wHeaders['X-Content-Type-Options']).toBe('nosniff');
    expect(wHeaders['Referrer-Policy']).toBe('no-referrer');

    const cHeaders = consentSecurityHeaders('https://client.example/cb');
    expect(cHeaders['X-Frame-Options']).toBe('DENY');
    expect(cHeaders['X-Content-Type-Options']).toBe('nosniff');
    expect(cHeaders['Referrer-Policy']).toBe('no-referrer');
    expect(cHeaders['Content-Security-Policy']).toContain("default-src 'none'");
    expect(cHeaders['Content-Security-Policy']).toContain("frame-ancestors 'none'");

    // Unauthenticated /api/auth/oauth/authorize with invalid query still returns consent security headers
    const badAuthz = await app.request(
      'https://money.example/api/auth/oauth/authorize',
      { method: 'GET' },
      env as unknown as Env,
    );
    expect(badAuthz.status).toBe(400);
    expect(badAuthz.headers.get('X-Frame-Options')).toBe('DENY');
    expect(badAuthz.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(badAuthz.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");

    // MCP App CSP metadata blocks all external resource/connect origins
    const mcpMeta = buildMcpAppResourceMeta({ prefersBorder: true });
    expect(mcpMeta.ui.csp).toEqual({ resourceDomains: [], connectDomains: [] });
  });

  it('rejects javascript:/data: receipt_url schemes on operations and escapes XSS payloads in consent HTML', async () => {
    const accRes = await authedRequest('POST', '/api/v2/accounts', {
      name: 'Sec Checking',
      currency: 'USD',
      owner: 'Personal',
      country: 'USA',
    });
    expect(accRes.status).toBe(201);
    const { account } = (await accRes.json()) as { account: { id: number } };

    for (const dangerousUrl of [
      'javascript:alert(1)',
      'JAVASCRIPT:alert(document.cookie)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
    ]) {
      const badOp = await authedRequest('POST', '/api/v2/operations', {
        date: '2026-10-15',
        account_id: account.id,
        kind: 'expense',
        item: 'Bad URL attempt',
        amount_minor: -500,
        receipt_url: dangerousUrl,
      });
      expect(badOp.status, `create receipt_url=${dangerousUrl}`).toBe(400);
      const errBody = (await badOp.json()) as { error?: { code?: string } };
      expect(errBody.error?.code).toBe('INVALID_RECEIPT_URL');
    }

    const goodOp = await authedRequest('POST', '/api/v2/operations', {
      date: '2026-10-15',
      account_id: account.id,
      kind: 'expense',
      item: 'Clean URL item',
      amount_minor: -500,
      receipt_url: 'https://receipts.example/123',
    });
    expect(goodOp.status).toBe(201);
    const { operation } = (await goodOp.json()) as { operation: { id: number } };

    const badPatch = await authedRequest('PATCH', `/api/v2/operations/${operation.id}`, {
      receipt_url: 'javascript:alert(99)',
    });
    expect(badPatch.status).toBe(400);
    const patchErr = (await badPatch.json()) as { error?: { code?: string } };
    expect(patchErr.error?.code).toBe('INVALID_RECEIPT_URL');

    const consentHtml = renderConsentHtml({
      clientId: 'https://evil.example/app?q=<script>',
      clientName: '<script>alert("xss")</script>',
      clientHost: 'evil.example" onclick="alert(1)',
      redirectUri: 'https://evil.example/cb?a=1&b=<img src=x onerror=alert(1)>',
      scope: ['read'],
      state: '"><script>alert(2)</script>',
      csrfToken: 'csrf-123',
      actionUrl: '/api/auth/oauth/authorize',
    });
    expect(consentHtml).not.toContain('<script>alert(');
    expect(consentHtml).not.toContain('onclick="alert(1)');
    expect(consentHtml).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
  });

  it('isolates distinct demo session cookies and blocks passkey registration endpoints in DEMO_MODE', async () => {
    const demoEnv = demoBindings();

    for (const regPath of ['/api/auth/register/options', '/api/auth/register/verify']) {
      const res = await app.request(
        `https://demo.example${regPath}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: 'test-setup-token' }),
        },
        demoEnv,
      );
      expect(res.status, regPath).toBe(403);
      const body = (await res.json()) as { error?: { code?: string } };
      expect(body.error?.code).toBe('DEMO_PASSKEY_DISABLED');
    }

    const setupDoc = await app.request('https://demo.example/setup/passkey', { method: 'GET' }, demoEnv);
    expect(setupDoc.status).toBe(403);

    // Create an account in Demo Session A and confirm Demo Session B cannot see it
    const resA = await app.request(
      'https://demo.example/api/v2/accounts',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Money-Flow': '1' },
        body: JSON.stringify({
          name: 'Demo Isolation Alpha',
          currency: 'USD',
          owner: 'Household',
          country: 'USA',
        }),
      },
      demoEnv,
    );
    expect(resA.status).toBe(201);
    const cookieA = resA.headers.getSetCookie().find((c) => c.startsWith('mf_demo_sid='))?.split(';')[0];
    expect(cookieA).toBeTruthy();

    const resB = await app.request('https://demo.example/api/v2/accounts', { method: 'GET' }, demoEnv);
    expect(resB.status).toBe(200);
    const cookieB = resB.headers.getSetCookie().find((c) => c.startsWith('mf_demo_sid='))?.split(';')[0];
    expect(cookieB).toBeTruthy();
    expect(cookieB).not.toBe(cookieA);

    const listA = await (await app.request(
      'https://demo.example/api/v2/accounts',
      { method: 'GET', headers: { Cookie: cookieA! } },
      demoEnv,
    )).json() as { accounts: Array<{ name: string }> };
    const listB = await (await app.request(
      'https://demo.example/api/v2/accounts',
      { method: 'GET', headers: { Cookie: cookieB! } },
      demoEnv,
    )).json() as { accounts: Array<{ name: string }> };

    expect(listA.accounts.some((a) => a.name === 'Demo Isolation Alpha')).toBe(true);
    expect(listB.accounts.some((a) => a.name === 'Demo Isolation Alpha')).toBe(false);
  });
});
