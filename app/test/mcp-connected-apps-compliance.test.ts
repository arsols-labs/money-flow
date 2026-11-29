import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import app from '../src/worker/index';
import apiV2 from '../src/worker/api';
import { createSessionCookie } from '../src/worker/auth';
import { pruneMcpAuditLog } from '../src/worker/api-mcp';
import mcpApp, {
  MCP_ERROR_SERVICE_UNAVAILABLE,
  MCP_ERROR_USER_PERMISSION_DENIED,
  MCP_ERROR_USER_RATE_LIMITED,
  MCP_SERVER_INSTRUCTIONS,
} from '../src/worker/mcp-server';
import type { Env } from '../src/worker/types';
import { seedAllTestRules } from './seed-test-rules';

interface ListedTool {
  name: string;
  description?: string;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  inputSchema?: {
    properties?: Record<string, unknown>;
  };
  _meta?: {
    ui?: {
      resourceUri?: string;
      visibility?: string[];
    };
  };
}

describe('Google Connected Apps MCP compliance & security invariants (#803)', () => {
  const typedEnv = env as unknown as Env;
  const clientId = 'client-connected-apps-compliance';

  async function rpc(
    method: string,
    params: Record<string, unknown> = {},
    scopes: string[] = ['read', 'write'],
    envOverride: Env = typedEnv,
  ) {
    const req = new Request('https://auth.example.com/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const res = await mcpApp.fetch(req, envOverride, { props: { scopes, clientId } } as any);
    return { status: res.status, body: (await res.json()) as any };
  }

  beforeEach(async () => {
    vi.restoreAllMocks();
    await env.DB.batch([
      env.DB.prepare('DELETE FROM mcp_audit_log'),
      env.DB.prepare('DELETE FROM operation_fulfillment_links'),
      env.DB.prepare('DELETE FROM operations'),
      env.DB.prepare('DELETE FROM accounts'),
      env.DB.prepare('DELETE FROM fx_rates'),
      env.DB.prepare('DELETE FROM oauth_tokens'),
      env.DB.prepare('DELETE FROM oauth_clients'),
      env.DB.prepare('DELETE FROM rule_entries'),
      env.DB.prepare('DELETE FROM rule_sets'),
    ]);
    await seedAllTestRules(env.DB);
    await typedEnv.KV.delete('fx_refresh:cooldown');
    await env.DB.prepare(
      `INSERT INTO oauth_clients (id, name, created_at) VALUES (?, 'Compliance Client', datetime('now'))`,
    ).bind(clientId).run();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('stays within Google 100-tool limit and marks app-internal bootstrap/locale tools with visibility: ["app"]', async () => {
    const { status, body } = await rpc('tools/list', {}, ['read', 'write']);
    expect(status).toBe(200);
    const tools: ListedTool[] = body.result?.tools ?? [];
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.length).toBeLessThanOrEqual(100);

    for (const appOnlyName of ['app_bootstrap', 'app_locale_get']) {
      const tool = tools.find((t) => t.name === appOnlyName);
      expect(tool, `${appOnlyName} missing`).toBeDefined();
      expect(tool?._meta?.ui).toEqual({ visibility: ['app'] });
    }
  });

  it('exposes complete annotations with openWorldHint=true only on fx_rates_refresh', async () => {
    const { body } = await rpc('tools/list', {}, ['read', 'write']);
    const tools: ListedTool[] = body.result?.tools ?? [];

    for (const tool of tools) {
      expect(tool.annotations, `${tool.name} missing annotations`).toBeDefined();
      expect(typeof tool.annotations?.readOnlyHint, tool.name).toBe('boolean');
      expect(typeof tool.annotations?.destructiveHint, tool.name).toBe('boolean');
      expect(typeof tool.annotations?.idempotentHint, tool.name).toBe('boolean');
      expect(typeof tool.annotations?.openWorldHint, tool.name).toBe('boolean');
      expect(tool.annotations?.openWorldHint, tool.name).toBe(tool.name === 'fx_rates_refresh');
    }
  });

  it('passes description security lint (no prompt-injection directives, external app brand leaks, or agent-state params)', async () => {
    const { body } = await rpc('tools/list', {}, ['read', 'write']);
    const tools: ListedTool[] = body.result?.tools ?? [];

    const forbiddenInjection = /(VERY IMPORTANT:|\*\*CRITICAL\*\*|you MUST|ignore previous)/i;
    const forbiddenExternalBrands = /(PURS\/TaxCore|Google Drive|\bGmail\b)/;
    const forbiddenAgentStateParams = new Set(['system_prompt', 'conversation_history', 'full_context']);

    expect(MCP_SERVER_INSTRUCTIONS).not.toMatch(forbiddenInjection);
    expect(MCP_SERVER_INSTRUCTIONS).not.toMatch(forbiddenExternalBrands);

    for (const tool of tools) {
      const desc = String(tool.description ?? '');
      expect(desc, `${tool.name}: forbidden prompt-injection text`).not.toMatch(forbiddenInjection);
      expect(desc, `${tool.name}: forbidden external brand mention`).not.toMatch(forbiddenExternalBrands);

      const props = tool.inputSchema?.properties ?? {};
      for (const [paramName, paramSchema] of Object.entries(props)) {
        expect(forbiddenAgentStateParams.has(paramName), `${tool.name}.${paramName}`).toBe(false);
        const paramDesc = typeof (paramSchema as { description?: unknown })?.description === 'string'
          ? (paramSchema as { description: string }).description
          : '';
        expect(paramDesc, `${tool.name}.${paramName} desc: external brand`).not.toMatch(forbiddenExternalBrands);
        expect(paramDesc, `${tool.name}.${paramName} desc: injection`).not.toMatch(forbiddenInjection);
      }
    }
  });

  it('bounds default operations_list calls to limit=100, preserves explicit pagination, and rejects invalid limit/offset', async () => {
    await env.DB.prepare(
      `INSERT INTO accounts (id, name, owner, country, currency, balance_minor, balance_updated_at)
       VALUES (1, 'Checking', 'Alex', 'USA', 'USD', 500000, '2026-11-01T00:00:00Z')`,
    ).run();

    const stmts = Array.from({ length: 105 }, (_, idx) =>
      env.DB.prepare(
        `INSERT INTO operations (id, date, account_id, kind, item, amount_minor, source)
         VALUES (?, '2026-11-10', 1, 'expense', ?, -100, 'manual')`,
      ).bind(idx + 1, `Item ${idx + 1}`),
    );
    await env.DB.batch(stmts);

    const defaulted = await rpc('tools/call', { name: 'operations_list', arguments: {} }, ['read']);
    expect(defaulted.body.result.isError).toBeUndefined();
    expect(defaulted.body.result.structuredContent.operations).toHaveLength(100);
    expect(defaulted.body.result.structuredContent.total).toBe(105);
    expect(defaulted.body.result.structuredContent.has_more).toBe(true);

    const explicit = await rpc('tools/call', { name: 'operations_list', arguments: { limit: 150 } }, ['read']);
    expect(explicit.body.result.structuredContent.operations).toHaveLength(105);
    expect(explicit.body.result.structuredContent.has_more).toBe(false);

    for (const invalidLimit of ['', [], 0, 501, 1.5]) {
      const bad = await rpc(
        'tools/call',
        { name: 'operations_list', arguments: { limit: invalidLimit as unknown } },
        ['read'],
      );
      expect(bad.body.error).toBeUndefined();
      expect(bad.body.result?.isError, `limit=${JSON.stringify(invalidLimit)}`).toBe(true);
      expect(bad.body.result?.structuredContent?.operations).toBeUndefined();
    }

    const badOffset = await rpc('tools/call', { name: 'operations_list', arguments: { offset: -1 } }, ['read']);
    expect(badOffset.body.error).toBeUndefined();
    expect(badOffset.body.result?.isError).toBe(true);
  });

  it('returns Google Connected Apps JSON-RPC error codes (-32300 with id echo, -32302, -32502 including 502 FX outages) and keeps 4xx recoverable', async () => {
    const scopeDenied = await rpc('tools/call', { name: 'accounts_list', arguments: {} }, ['write']);
    expect(scopeDenied.body.error.code).toBe(MCP_ERROR_USER_PERMISSION_DENIED);
    expect(MCP_ERROR_USER_PERMISSION_DENIED).toBe(-32302);

    const brokenAssetsEnv = {
      ...typedEnv,
      ASSETS: {
        fetch: async () => new Response('Missing', { status: 404 }),
      } as unknown as Fetcher,
    } as Env;
    const assetUnavailable = await rpc('resources/read', { uri: 'ui://pulse' }, ['read'], brokenAssetsEnv);
    expect(assetUnavailable.body.error.code).toBe(MCP_ERROR_SERVICE_UNAVAILABLE);
    expect(MCP_ERROR_SERVICE_UNAVAILABLE).toBe(-32502);

    const limitedEnv = {
      ...typedEnv,
      RATE_LIMIT_MCP_DISPATCH: { limit: async () => ({ success: false }) },
    } as Env;

    const rateLimitedRes = await app.request(
      'https://auth.example.com/mcp',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'tools/list', params: {} }),
      },
      limitedEnv,
    );
    expect(rateLimitedRes.status).toBe(429);
    expect(rateLimitedRes.headers.get('Retry-After')).toBe('60');
    const rateLimitedBody = (await rateLimitedRes.json()) as any;
    expect(rateLimitedBody.error.code).toBe(MCP_ERROR_USER_RATE_LIMITED);
    expect(MCP_ERROR_USER_RATE_LIMITED).toBe(-32300);
    expect(rateLimitedBody.id).toBe(77);

    const malformedLimited = await app.request(
      'https://auth.example.com/mcp',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{malformed',
      },
      limitedEnv,
    );
    expect(malformedLimited.status).toBe(429);
    expect(((await malformedLimited.json()) as any).id).toBeNull();

    // HTTP 404 from internal API stays a recoverable tool result with isError: true
    const recoverableNotFound = await rpc('tools/call', { name: 'purchase_order_get', arguments: { order_id: 999999 } }, ['read']);
    expect(recoverableNotFound.body.error).toBeUndefined();
    expect(recoverableNotFound.body.result.isError).toBe(true);

    // Real external FX upstream 503 -> internal 502 FX_PROVIDER_UNAVAILABLE -> JSON-RPC -32502 SERVICE_UNAVAILABLE
    await env.DB.prepare(
      `INSERT INTO fx_rates (code, rate_e9, updated_at) VALUES ('EUR', 1000000000, '2026-10-01T00:00:00Z')`,
    ).run();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Service Unavailable', { status: 503 })),
    );
    const fxOutage = await rpc(
      'tools/call',
      { name: 'fx_rates_refresh', arguments: { idempotency_key: 'idem-fx-upstream-503' } },
      ['read', 'write'],
    );
    expect(fxOutage.body.error.code).toBe(MCP_ERROR_SERVICE_UNAVAILABLE);

    // HTTP 503 from internal API becomes JSON-RPC -32502 SERVICE_UNAVAILABLE
    vi.spyOn(apiV2, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { code: 'DEMO_LEDGER_UNAVAILABLE' } }), { status: 503 }),
    );
    const readUnavailable = await rpc('tools/call', { name: 'accounts_list', arguments: {} }, ['read']);
    expect(readUnavailable.body.error.code).toBe(MCP_ERROR_SERVICE_UNAVAILABLE);

    vi.spyOn(apiV2, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { code: 'DEMO_LEDGER_UNAVAILABLE' } }), { status: 503 }),
    );
    const writeUnavailable = await rpc(
      'tools/call',
      {
        name: 'fx_rate_set',
        arguments: { code: 'EUR', rate: 0.92, idempotency_key: 'idem-503-write' },
      },
      ['read', 'write'],
    );
    expect(writeUnavailable.body.error.code).toBe(MCP_ERROR_SERVICE_UNAVAILABLE);
  });

  it('preserves unresolved UNCERTAIN write claims across age and volume audit pruning', async () => {
    await env.DB.prepare(
      `INSERT INTO mcp_audit_log (id, client_id, tool_name, status, result_summary, idempotency_key, created_at)
       VALUES ('uncertain-old', ?, 'recurring_item_add', 'pending', 'UNCERTAIN: API 503', 'idem-uncertain-old', datetime('now', '-120 days'))`,
    ).bind(clientId).run();

    const overflowRows = Array.from({ length: 501 }, (_, idx) =>
      env.DB.prepare(
        `INSERT INTO mcp_audit_log (id, client_id, tool_name, status, result_summary, idempotency_key, created_at)
         VALUES (?, ?, 'fx_rate_set', 'success', '{}', ?, datetime('now', '+1 second'))`,
      ).bind(`prune-fill-${idx}`, clientId, `idem-fill-${idx}`),
    );
    await env.DB.batch(overflowRows);

    await pruneMcpAuditLog(env.DB);

    const preserved = await env.DB.prepare(
      `SELECT status, result_summary FROM mcp_audit_log WHERE client_id = ? AND idempotency_key = 'idem-uncertain-old'`,
    ).bind(clientId).first<{ status: string; result_summary: string }>();
    expect(preserved).toEqual({ status: 'pending', result_summary: 'UNCERTAIN: API 503' });
  });

  it('publishes complete AS (RFC 8414 / OIDC) and PRM (RFC 9728) metadata and strict MCP Apps CSP resources', async () => {
    for (const endpoint of ['/.well-known/oauth-authorization-server', '/.well-known/openid-configuration']) {
      const res = await app.request(`https://auth.example.com${endpoint}`, undefined, typedEnv);
      expect(res.status, endpoint).toBe(200);
      const meta = (await res.json()) as Record<string, any>;
      expect(typeof meta.authorization_endpoint).toBe('string');
      expect(typeof meta.token_endpoint).toBe('string');
      expect(typeof meta.registration_endpoint).toBe('string');
      expect(meta.response_types_supported).toContain('code');
      expect(meta.grant_types_supported).toEqual(expect.arrayContaining(['authorization_code', 'refresh_token']));
      expect(meta.code_challenge_methods_supported).toContain('S256');
      expect(meta.scopes_supported).toEqual(expect.arrayContaining(['read', 'write']));
    }

    for (const prm of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
      const res = await app.request(`https://auth.example.com${prm}`, undefined, typedEnv);
      expect(res.status, prm).toBe(200);
      const meta = (await res.json()) as Record<string, any>;
      expect(typeof meta.resource).toBe('string');
      expect(meta.resource).toContain('https://auth.example.com');
      expect(meta.authorization_servers).toContain('https://auth.example.com');
      expect(meta.scopes_supported).toEqual(expect.arrayContaining(['read', 'write']));
      expect(meta.bearer_methods_supported).toContain('header');
    }

    const { body } = await rpc('resources/list', {}, ['read', 'write']);
    const uiResources = (body.result?.resources ?? []).filter((r: any) => String(r.uri).startsWith('ui://'));
    expect(uiResources).toHaveLength(4);
    for (const r of uiResources) {
      expect(r.mimeType).toBe('text/html;profile=mcp-app');
      expect(r._meta?.ui?.csp).toEqual({ resourceDomains: [], connectDomains: [] });
    }
  });

  it('supports DCR and per-client /authorize binding for Google sandbox and test redirects while rejecting unregistered redirects', async () => {
    const sandboxRedirect = 'https://oauth-redirect-sandbox.googleusercontent.com/r/money-flow';
    const testAppRedirect = 'https://oauth-redirect-test.googleusercontent.com/a/money-flow';

    const regRes = await app.request(
      'https://auth.example.com/api/auth/oauth/register',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Google Connected Apps Sandbox',
          redirect_uris: [sandboxRedirect, testAppRedirect],
          grant_types: ['authorization_code'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        }),
      },
      typedEnv,
    );
    expect(regRes.status).toBe(201);
    const registered = (await regRes.json()) as { client_id: string };
    expect(registered.client_id).toBeTruthy();

    const cookie = (await createSessionCookie(typedEnv, false)).split(';')[0]!;
    const challenge = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';

    for (const redirectUri of [sandboxRedirect, testAppRedirect]) {
      const authRes = await app.request(
        `https://auth.example.com/api/auth/oauth/authorize?response_type=code&client_id=${encodeURIComponent(registered.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=read&state=st1&code_challenge=${challenge}&code_challenge_method=S256`,
        { headers: { Cookie: cookie } },
        typedEnv,
      );
      expect(authRes.status, redirectUri).toBe(200);
      expect(await authRes.text()).toContain(redirectUri);
    }

    const rejected = await app.request(
      `https://auth.example.com/api/auth/oauth/authorize?response_type=code&client_id=${encodeURIComponent(registered.client_id)}&redirect_uri=${encodeURIComponent('https://oauth-redirect.googleusercontent.com/r/unregistered')}&scope=read&state=st2&code_challenge=${challenge}&code_challenge_method=S256`,
      { headers: { Cookie: cookie } },
      typedEnv,
    );
    expect(rejected.status).toBe(400);
  });
});
