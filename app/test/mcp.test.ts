import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import mcpApp, { sanitizeJsonSchema } from '../src/worker/mcp-server';
import app from '../src/worker/index';
import { RULES_READ_TOOLS, RULES_WRITE_TOOLS } from '../src/worker/mcp-rules';
import { NO_AUTO_CONFIRM_WRITE_TOOLS } from '../src/shared/mcp-write-policy';
import type { Env } from '../src/worker/types';
import { seedAllTestRules, seedTestRecurringPolicies } from './seed-test-rules';

describe('MCP Server', () => {
  const typedEnv = env as unknown as Env;
  const clientId = 'client-mcp-test';

  beforeEach(async () => {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM mcp_audit_log'),
      env.DB.prepare('DELETE FROM operation_fulfillment_links'),
      env.DB.prepare('DELETE FROM recurring_period_fulfillments'),
      env.DB.prepare('DELETE FROM operations'),
      env.DB.prepare('DELETE FROM planned_items'),
      env.DB.prepare('DELETE FROM recurring_items'),
      env.DB.prepare('DELETE FROM accounts'),
      env.DB.prepare('DELETE FROM oauth_tokens'),
      env.DB.prepare('DELETE FROM oauth_clients'),
      env.DB.prepare('DELETE FROM fx_rates'),
      env.DB.prepare('DELETE FROM rule_entries'),
      env.DB.prepare('DELETE FROM rule_sets'),
    ]);
    await seedAllTestRules(env.DB);

    await env.DB.prepare(
      `INSERT INTO oauth_clients (id, name, created_at) VALUES (?, 'Test Client', datetime('now'))`
    ).bind(clientId).run();
  });

  describe('HTTP Endpoints', () => {
    it('returns 404 for GET /', async () => {
      const req = new Request('http://localhost/', { method: 'GET' });
      const res = await mcpApp.fetch(req, typedEnv, {} as any);
      expect(res.status).toBe(404);
    });

    it('returns ok for GET /mcp', async () => {
      const req = new Request('http://localhost/mcp', { method: 'GET' });
      const res = await mcpApp.fetch(req, typedEnv, {} as any);
      expect(res.status).toBe(200);
      const body: any = await res.json();
      expect(body.status).toBe('ok');

      const jsonProbe = new Request('http://localhost/mcp', {
        method: 'GET',
        headers: { Accept: 'application/json' },
      });
      const jsonRes = await mcpApp.fetch(jsonProbe, typedEnv, {} as any);
      expect(jsonRes.status).toBe(200);
      expect(((await jsonRes.json()) as any).status).toBe('ok');
    });

    it('returns 405 Method Not Allowed for GET /mcp with Accept: text/event-stream', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'GET',
        headers: { Accept: 'text/event-stream' },
      });
      const res = await mcpApp.fetch(req, typedEnv, {} as any);
      expect(res.status).toBe(405);
      expect(res.headers.get('Allow')).toContain('POST');
    });

    it('returns 405 Method Not Allowed for DELETE /mcp', async () => {
      const req = new Request('http://localhost/mcp', { method: 'DELETE' });
      const res = await mcpApp.fetch(req, typedEnv, {} as any);
      expect(res.status).toBe(405);
      expect(res.headers.get('Allow')).toContain('POST');
    });

    it('exposes Streamable HTTP methods and headers in /mcp CORS preflight and preserves OAuth exposeHeaders on 401', async () => {
      const origin = `https://${typedEnv.APP_DOMAIN || 'localhost'}`;
      const preflightReq = new Request(`${origin}/mcp`, {
        method: 'OPTIONS',
        headers: {
          Origin: origin,
          'Access-Control-Request-Method': 'DELETE',
          'Access-Control-Request-Headers': 'Content-Type, Authorization, Mcp-Protocol-Version, Mcp-Session-Id',
        },
      });
      const preflightRes = await app.fetch(preflightReq, typedEnv, {} as any);
      expect(preflightRes.status).toBe(204);
      const allowMethods = preflightRes.headers.get('Access-Control-Allow-Methods') || '';
      const allowHeaders = (preflightRes.headers.get('Access-Control-Allow-Headers') || '').toLowerCase();
      expect(allowMethods).toContain('DELETE');
      expect(allowHeaders).toContain('mcp-protocol-version');
      expect(allowHeaders).toContain('mcp-session-id');
      expect(allowHeaders).toContain('accept');

      const unauthReq = new Request(`${origin}/mcp`, {
        method: 'POST',
        headers: {
          Origin: origin,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      });
      const unauthRes = await app.fetch(unauthReq, typedEnv, {} as any);
      expect(unauthRes.status).toBe(401);
      const exposeHeaders = (unauthRes.headers.get('Access-Control-Expose-Headers') || '')
        .split(',')
        .map((header) => header.trim().toLowerCase())
        .filter(Boolean);
      expect(exposeHeaders).toContain('www-authenticate');
      expect(exposeHeaders).toContain('retry-after');
      expect(exposeHeaders).toContain('mcp-method');
      expect(exposeHeaders).toContain('mcp-name');
      expect(exposeHeaders).toContain('mcp-session-id');
    });
  });

  describe('Handshake', () => {
    function expectInitializeMetadata(result: any) {
      expect(result.serverInfo).toMatchObject({
        name: 'money-flow',
        title: 'Money Flow',
        version: '0.1.0',
      });
      expect(typeof result.serverInfo.description).toBe('string');
      expect(result.serverInfo.description.trim().length).toBeGreaterThan(0);
      expect(result.serverInfo.description).toMatch(/personal and family.*financial ledger/i);
      expect(result.serverInfo.description).toContain('tools/list');
      expect(result.serverInfo.description).toContain('money-flow://docs/');

      expect(typeof result.instructions).toBe('string');
      expect(result.instructions.trim().length).toBeGreaterThan(0);
      expect(result.instructions).toMatch(/personal and family.*financial ledger/i);
      for (const token of [
        'tools/list',
        'inputSchema',
        'outputSchema',
        'annotations',
        'resources/list',
        'resources/read',
        'money-flow://docs/',
        'amount_minor',
        'config_runtime_get',
        'minor_digits',
        'accounts_list',
        'account_resolve',
        'operations_list',
        'destructiveHint=true',
        'auto_confirm=false',
        'input_required',
        'requestState',
        'TextContent',
        'gmail:',
        'gdrive:',
      ]) {
        expect(result.instructions).toContain(token);
      }
    }

    it('responds to initialize with the negotiated 2026-07-28 protocolVersion, capabilities, serverInfo, and instructions', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2026-07-28',
            capabilities: {},
            clientInfo: { name: 'antigravity', version: '1.0.0' },
          },
        }),
      });
      const res = await mcpApp.fetch(req, typedEnv, { props: { scopes: ['read', 'write'], clientId } } as any);
      expect(res.status).toBe(200);
      const body: any = await res.json();
      expect(body.error).toBeUndefined();
      expect(body.result.protocolVersion).toBe('2026-07-28');
      expect(body.result.capabilities.tools).toBeTruthy();
      expect(body.result.capabilities.resources).toBeTruthy();
      expectInitializeMetadata(body.result);
    });

    it('responds to initialize with the negotiated legacy 2025-11-25 protocolVersion', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-11-25',
            capabilities: {},
            clientInfo: { name: 'hermes', version: '0.20.1' },
          },
        }),
      });
      const res = await mcpApp.fetch(req, typedEnv, { props: { scopes: ['read', 'write'], clientId } } as any);
      expect(res.status).toBe(200);
      const body: any = await res.json();
      expect(body.error).toBeUndefined();
      expect(body.result.protocolVersion).toBe('2025-11-25');
      expectInitializeMetadata(body.result);
    });

    it('returns the default 2026-07-28 for an unknown protocolVersion, not 32601', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'initialize',
          params: { protocolVersion: '1999-01-01', capabilities: {} },
        }),
      });
      const envWithAppAsset = {
        ...typedEnv,
        ASSETS: {
          fetch: async () => new Response('<!DOCTYPE html><html><body>app</body></html>', { status: 200 }),
        } as unknown as Fetcher,
      };
      const res = await mcpApp.fetch(req, envWithAppAsset, { props: { scopes: ['read'], clientId } } as any);
      const body: any = await res.json();
      expect(body.error).toBeUndefined();
      expect(body.result.protocolVersion).toBe('2026-07-28');
      expectInitializeMetadata(body.result);
    });

    it.each(['2025-06-18', '2025-03-26', '2024-11-05'])(
      'responds to initialize for legacy protocolVersion %s with serverInfo and instructions',
      async (protocolVersion) => {
        const req = new Request('http://localhost/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 20,
            method: 'initialize',
            params: { protocolVersion, capabilities: {} },
          }),
        });
        const res = await mcpApp.fetch(req, typedEnv, { props: { scopes: [], clientId } } as any);
        expect(res.status).toBe(200);
        const body: any = await res.json();
        expect(body.error).toBeUndefined();
        expect(body.result.protocolVersion).toBe(protocolVersion);
        expectInitializeMetadata(body.result);
      },
    );

    it('supports Mcp-Method: initialize header routing with serverInfo and instructions', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Mcp-Method': 'initialize',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 21, params: { protocolVersion: '2026-07-28' } }),
      });
      const res = await mcpApp.fetch(req, typedEnv, { props: { scopes: [], clientId } } as any);
      expect(res.status).toBe(200);
      expect(res.headers.get('Mcp-Method')).toBe('initialize');
      const body: any = await res.json();
      expect(body.error).toBeUndefined();
      expect(body.result.protocolVersion).toBe('2026-07-28');
      expectInitializeMetadata(body.result);
    });

    it('accepts notifications/initialized without a JSON-RPC error', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }),
      });
      const envWithAppAsset = {
        ...typedEnv,
        ASSETS: {
          fetch: async () => new Response('<!DOCTYPE html><html><body>app</body></html>', { status: 200 }),
        } as unknown as Fetcher,
      };
      const res = await mcpApp.fetch(req, envWithAppAsset, { props: { scopes: ['read'], clientId } } as any);
      expect(res.status).toBeGreaterThanOrEqual(200);
      expect(res.status).toBeLessThan(300);
      const text = await res.text();
      if (text) {
        const body = JSON.parse(text);
        expect(body.error).toBeUndefined();
      }
    });

    it('accepts other JSON-RPC notifications/* without id with 204', async () => {
      for (const method of ['notifications/cancelled', 'notifications/roots/list_changed']) {
        const req = new Request('http://localhost/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', method, params: { requestId: 1 } }),
        });
        const envWithAppAsset = {
        ...typedEnv,
        ASSETS: {
          fetch: async () => new Response('<!DOCTYPE html><html><body>app</body></html>', { status: 200 }),
        } as unknown as Fetcher,
      };
      const res = await mcpApp.fetch(req, envWithAppAsset, { props: { scopes: ['read'], clientId } } as any);
        expect(res.status, method).toBe(204);
        expect(res.headers.get('Mcp-Method'), method).toBe(method);
        expect(await res.text(), method).toBe('');
      }
    });

    it('responds to ping', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
      });
      const envWithAppAsset = {
        ...typedEnv,
        ASSETS: {
          fetch: async () => new Response('<!DOCTYPE html><html><body>app</body></html>', { status: 200 }),
        } as unknown as Fetcher,
      };
      const res = await mcpApp.fetch(req, envWithAppAsset, { props: { scopes: ['read'], clientId } } as any);
      const body: any = await res.json();
      expect(res.status).toBe(200);
      expect(body.error).toBeUndefined();
      expect(body.result).toEqual({});
    });
  });

  describe('tools/list & Scopes', () => {
    it('returns 13 read tools when only the "read" scope is present', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
      });

      const ctx = { props: { scopes: ['read'], clientId } };
      const res = await mcpApp.fetch(req, typedEnv, ctx as any);
      const body: any = await res.json();

      expect(body.jsonrpc).toBe('2.0');
      expect(body.result.tools.length).toBe(29 + RULES_READ_TOOLS.length);
      expect(body.result.tools.map((t: any) => t.name)).toEqual([
        'accounts_list',
        'fx_rates_list',
        'planned_items_list',
        'recurring_items_list',
        'recurring_fulfillments_list',
        'operations_list',
        'statement_import_presets',
        'statement_imports_list',
        'statement_import_get',
        'category_rules_list',
        'forecast_get',
        'analytics_get',
        'money_flow_open',
        'app_bootstrap',
        'app_locale_get',
        'account_aliases_list',
        'account_resolve',
        'pending_accounts_list',
        'settings_get',
        'cron_schedule_get',
        'backup_export',
        'template_list',
        'template_get',
        'statement_import_preview',
        'purchase_orders_list',
        'purchase_order_get',
        'receipt_groups_list',
        'receipt_group_get',
        'receipts_integrity_report',
        ...RULES_READ_TOOLS,
      ]);
    });

    it('publishes the full recurring/planned write surface only for the "write" scope', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
      });

      const ctx = { props: { scopes: ['write'], clientId } };
      const res = await mcpApp.fetch(req, typedEnv, ctx as any);
      const body: any = await res.json();

      expect(body.jsonrpc).toBe('2.0');
      expect(body.result.tools.length).toBe(52 + RULES_WRITE_TOOLS.length);
      expect(body.result.tools.map((t: any) => t.name)).toEqual([
        'operation_add',
        'operation_update',
        'operation_delete',
        'transfer_add',
        'balance_correct',
        'planned_item_add',
        'planned_item_update',
        'planned_item_fulfill_existing',
        'planned_item_delete',
        'recurring_item_add',
        'recurring_item_update',
        'recurring_item_delete',
        'recurring_item_close_period',
        'recurring_item_fulfill_existing',
        'recurring_item_skip_period',
        'recurring_item_cancel_period_fulfillment',
        'fx_rate_set',
        'fx_rate_delete',
        'fx_rates_refresh',
        'data_reset',
        'account_add',
        'account_update',
        'account_delete',
        'account_alias_add',
        'account_alias_delete',
        'pending_account_bind',
        'transfer_update',
        'transfer_delete',
        'setting_set',
        'cron_schedule_set',
        'backup_import',
        'account_balance_confirm',
        'category_rule_create',
        'category_rule_update',
        'category_rule_delete',
        'template_create',
        'template_update',
        'template_delete',
        'statement_import_upload_create',
        'statement_import_commit',
        'statement_import_undo',
        'purchase_order_upsert',
        'purchase_order_update',
        'purchase_order_component_link',
        'purchase_order_component_update',
        'purchase_order_component_reconfirm',
        'purchase_order_component_unlink',
        'purchase_order_delete',
        'receipt_group_create',
        'receipt_group_receipt_unlink',
        'receipt_group_delete',
        'receipt_group_rename',
        ...RULES_WRITE_TOOLS,
      ]);
      const operationUpdate = body.result.tools.find((t: any) => t.name === 'operation_update');
      const operationDelete = body.result.tools.find((t: any) => t.name === 'operation_delete');
      const recurringSkip = body.result.tools.find((t: any) => t.name === 'recurring_item_skip_period');
      const recurringCancel = body.result.tools.find((t: any) => t.name === 'recurring_item_cancel_period_fulfillment');
      expect(operationUpdate.annotations.destructiveHint).toBe(true);
      expect(operationDelete.annotations.destructiveHint).toBe(true);
      expect(recurringCancel.annotations.destructiveHint).toBe(true);
      expect(recurringCancel.outputSchema.properties.operation_count_unchanged).toBeDefined();
      expect(recurringCancel.outputSchema.properties.balance_unchanged).toBeDefined();
      const operationAdd = body.result.tools.find((t: any) => t.name === 'operation_add');
      const transferAdd = body.result.tools.find((t: any) => t.name === 'transfer_add');
      expect(operationAdd.inputSchema.properties.fiscal_receipt_id).toBeDefined();
      expect(operationUpdate.inputSchema.properties.fiscal_receipt_id).toBeDefined();
      expect(transferAdd.inputSchema.properties.fiscal_receipt_id).toBeDefined();
      expect(recurringSkip.outputSchema.properties.operation_count_unchanged).toBeDefined();
      expect(recurringSkip.outputSchema.properties.balance_unchanged).toBeDefined();
    });

    it('returns all 69 tools when both scopes ["read", "write"] are present', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} })
      });

      const ctx = { props: { scopes: ['read', 'write'], clientId } };
      const res = await mcpApp.fetch(req, typedEnv, ctx as any);
      const body: any = await res.json();

      expect(body.jsonrpc).toBe('2.0');
      expect(body.result.tools.length).toBe(81 + RULES_READ_TOOLS.length + RULES_WRITE_TOOLS.length);
    });

    it('exposes a non-empty description on every live tool and aligns legacy read-tool descriptions', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} })
      });

      const ctx = { props: { scopes: ['read', 'write'], clientId } };
      const res = await mcpApp.fetch(req, typedEnv, ctx as any);
      const body: any = await res.json();
      const tools: any[] = body.result.tools;
      expect(tools.length).toBeGreaterThan(0);

      for (const tool of tools) {
        expect(typeof tool.description, tool.name).toBe('string');
        expect(tool.description.trim().length, tool.name).toBeGreaterThan(0);
        expect(typeof tool.inputSchema, tool.name).toBe('object');
        expect(tool.inputSchema, tool.name).not.toBeNull();
        expect(typeof tool.annotations, tool.name).toBe('object');
        expect(tool.annotations, tool.name).not.toBeNull();
      }

      const byName = new Map(tools.map((t) => [t.name, t]));
      expect(byName.get('fx_rates_list')?.description).toBe(
        'Lists configured foreign-exchange rates relative to the workspace anchor currency.'
      );
      expect(byName.get('planned_items_list')?.description).toBe(
        'Lists one-off planned income or expense expectations with their active/paused state, completion, and fulfillment links.'
      );
      expect(byName.get('recurring_items_list')?.description).toBe(
        'Lists recurring income or expense schedules with frequency, next due date, end date, and active state.'
      );
    });

    it('returns an empty tool list when scopes are empty', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} })
      });

      const ctx = { props: { scopes: [], clientId } };
      const res = await mcpApp.fetch(req, typedEnv, ctx as any);
      const body: any = await res.json();

      expect(body.jsonrpc).toBe('2.0');
      expect(body.result.tools.length).toBe(0);
    });

    it('sanitizes both inputSchema and outputSchema across all live tools for strict client compatibility', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/list', params: {} }),
      });
      const res = await mcpApp.fetch(req, typedEnv, { props: { scopes: ['read', 'write'], clientId } } as any);
      expect(res.status).toBe(200);
      const body: any = await res.json();
      const tools: any[] = body.result.tools;
      expect(tools.length).toBe(81 + RULES_READ_TOOLS.length + RULES_WRITE_TOOLS.length);

      const forbiddenKeywords = new Set(['anyOf', 'oneOf', 'allOf', 'not', '$schema', 'uniqueItems']);

      function assertStrictSchema(node: any, path: string) {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) {
          node.forEach((entry, idx) => assertStrictSchema(entry, `${path}[${idx}]`));
          return;
        }
        expect(Array.isArray(node.type), `${path}.type must not be an array`).toBe(false);
        for (const key of Object.keys(node)) {
          expect(forbiddenKeywords.has(key), `${path} must not contain "${key}"`).toBe(false);
          expect(key.startsWith('x-'), `${path} must not contain extension "${key}"`).toBe(false);
        }
        if (node.type === 'array') {
          expect(
            node.items && typeof node.items === 'object' && !Array.isArray(node.items),
            `${path} with type=array must define an items object`,
          ).toBe(true);
        }
        if (node.properties && typeof node.properties === 'object') {
          for (const [propName, propSchema] of Object.entries(node.properties)) {
            assertStrictSchema(propSchema, `${path}.properties.${propName}`);
          }
        }
        if (node.items) {
          assertStrictSchema(node.items, `${path}.items`);
        }
      }

      for (const tool of tools) {
        assertStrictSchema(tool.inputSchema, `${tool.name}.inputSchema`);
        if (tool.outputSchema !== undefined) {
          assertStrictSchema(tool.outputSchema, `${tool.name}.outputSchema`);
        }
      }

      const byName = new Map(tools.map((t) => [t.name, t]));
      expect(byName.get('account_resolve')?.outputSchema?.properties?.account_id?.type).toBe('number');
      expect(byName.get('purchase_orders_list')?.outputSchema?.properties?.next_cursor?.type).toBe('number');
      expect(byName.get('purchase_orders_list')?.outputSchema?.properties?.limit?.type).toBe('number');
      expect(byName.get('purchase_orders_list')?.outputSchema?.properties?.orders?.items).toEqual({ type: 'object' });
      expect(byName.get('receipt_groups_list')?.outputSchema?.properties?.next_cursor?.type).toBe('number');
      expect(byName.get('receipt_groups_list')?.outputSchema?.properties?.limit?.type).toBe('number');
      expect(byName.get('receipt_groups_list')?.outputSchema?.properties?.groups?.items).toEqual({ type: 'object' });
      expect(byName.get('receipt_group_receipt_unlink')?.outputSchema?.properties?.group?.type).toBe('object');
      expect(byName.get('template_list')?.outputSchema?.properties?.templates?.items).toEqual({ type: 'object' });
      expect(byName.get('statement_import_preview')?.outputSchema?.properties?.rows?.items).toEqual({ type: 'object' });
      expect(byName.get('rule_set_create')?.outputSchema?.properties?.entries?.items).toEqual({ type: 'object' });
      expect(byName.get('rule_set_update')?.outputSchema?.properties?.entries?.items).toEqual({ type: 'object' });
      expect(byName.get('forecast_get')?.inputSchema?.properties?.days?.['x-mcp-header']).toBeUndefined();
      expect(byName.get('recurring_item_fulfill_existing')?.inputSchema?.properties?.operation_ids?.uniqueItems).toBeUndefined();
    });

    it('sanitizeJsonSchema collapses anyOf/oneOf/allOf, strips unsupported keywords, and defaults missing array items', () => {
      const sanitized = sanitizeJsonSchema({
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: {
          nullable_any: {
            description: 'Optional label',
            anyOf: [{ type: 'null' }, { type: 'string', maxLength: 50 }],
          },
          nullable_one: {
            oneOf: [{ type: 'integer', minimum: 1 }, { type: 'null' }],
          },
          combined: {
            allOf: [{ type: 'object', properties: { a: { type: ['number', 'null'] } }, required: ['a'] }],
          },
          tags: {
            type: 'array',
            uniqueItems: true,
            'x-custom': true,
          },
          not: {
            type: 'string',
          },
        },
      });

      expect(sanitized.$schema).toBeUndefined();
      expect(sanitized.properties.nullable_any).toEqual({
        description: 'Optional label',
        type: 'string',
        maxLength: 50,
      });
      expect(sanitized.properties.nullable_one).toEqual({
        type: 'integer',
        minimum: 1,
      });
      expect(sanitized.properties.combined).toEqual({
        type: 'object',
        properties: { a: { type: 'number' } },
        required: ['a'],
      });
      expect(sanitized.properties.tags).toEqual({
        type: 'array',
        items: { type: 'object' },
      });
      // A property legitimately named "not" inside properties is preserved.
      expect(sanitized.properties.not).toEqual({ type: 'string' });
    });
  });

  it('read tool returns durable recurring fulfillment history', async () => {
    const account = await env.DB.prepare(
      `INSERT INTO accounts (name, currency, balance_minor, sort, archived, owner, country, balance_updated_at)
       VALUES ('RSD history', 'RSD', 100000, 1, 0, 'Alex', 'RS', '2026-08-15T12:00:00Z') RETURNING id`,
    ).first<{ id: number }>();
    const recurring = await env.DB.prepare(
      `INSERT INTO recurring_items (title, amount_minor, currency, account_id, category, frequency, interval_count, day_of_month, month_of_year, next_due_date, end_date, active)
       VALUES ('Analytics', -1000, 'RSD', ?, 'Food', 'daily', 1, NULL, NULL, '2026-09-02', NULL, 1) RETURNING id`,
    ).bind(account!.id).first<{ id: number }>();
    await env.DB.prepare(
      `INSERT INTO recurring_period_fulfillments (recurring_item_id, period_due_date, outcome, fulfilled_at)
       VALUES (?, '2026-09-01', 'skipped', '2026-09-01T12:00:00Z')`,
    ).bind(recurring!.id).run();

    const response = await mcpApp.fetch(new Request('http://localhost/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 31, method: 'tools/call',
        params: { name: 'recurring_fulfillments_list', arguments: { recurring_item_id: recurring!.id } },
      }),
    }), typedEnv, { props: { scopes: ['read'], clientId } } as any);
    const body: any = await response.json();
    expect(body.result.isError).toBeUndefined();
    expect(body.result.structuredContent.recurring_fulfillments).toEqual([{
      recurring_item_id: recurring!.id,
      period_due_date: '2026-09-01',
      outcome: 'skipped',
      evidence_quantity: 1,
      operation_ids: [],
      fulfilled_at: '2026-09-01T12:00:00Z',
    }]);
  });

  describe('tools/call access control', () => {
    it('rejects a read-tool call without the "read" scope', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: { name: 'accounts_list', arguments: {} }
        })
      });

      const ctx = { props: { scopes: ['write'], clientId } };
      const res = await mcpApp.fetch(req, typedEnv, ctx as any);
      const body: any = await res.json();

      expect(body.error).toBeDefined();
      expect(body.error.code).toBe(-32302);
      expect(body.error.message).toContain('"read" scope required');
    });

    it('rejects a write-tool call without the "write" scope', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: {
            name: 'operation_add',
            arguments: {
              date: '2026-08-15',
              account_id: 1,
              kind: 'expense',
              item: 'Кофе',
              amount_minor: -300,
              idempotency_key: 'key-1'
            }
          }
        })
      });

      const ctx = { props: { scopes: ['read'], clientId } };
      const res = await mcpApp.fetch(req, typedEnv, ctx as any);
      const body: any = await res.json();

      expect(body.error).toBeDefined();
      expect(body.error.code).toBe(-32302);
      expect(body.error.message).toContain('"write" scope required');
    });
  });

  describe('Write Tools: MRTR, Validation, and Idempotency', () => {
    let accountId: number;

    beforeEach(async () => {
      const acc = await env.DB.prepare(
        `INSERT INTO accounts (name, currency, balance_minor, sort, archived, owner, country, balance_updated_at)
         VALUES ('Основной', 'EUR', 100000, 100, 0, 'Alex', 'RS', '2026-08-15T12:00:00Z')
         RETURNING id`
      ).first<{ id: number }>();
      accountId = acc!.id;
    });

    it('requires an idempotency_key for write tools', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 20,
          method: 'tools/call',
          params: {
            name: 'operation_add',
            arguments: {
              date: '2026-08-15',
              account_id: accountId,
              kind: 'expense',
              item: 'Обед',
              amount_minor: -1500
            }
          }
        })
      });

      const ctx = { props: { scopes: ['write'], clientId } };
      const res = await mcpApp.fetch(req, typedEnv, ctx as any);
      const body: any = await res.json();

      expect(body.result.isError).toBe(true);
      expect(body.result.content[0].text).toContain('idempotency_key');
    });

    it('rejects invalid parameters at pre-validation (before asking for confirmation)', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 21,
          method: 'tools/call',
          params: {
            name: 'operation_add',
            arguments: {
              date: '2026-08-15',
              account_id: accountId,
              kind: 'expense',
              item: 'Обед',
              amount_minor: 1500, // Positive amount for an expense!
              idempotency_key: 'key-invalid-sign'
            }
          }
        })
      });

      const ctx = { props: { scopes: ['write'], clientId } };
      const res = await mcpApp.fetch(req, typedEnv, ctx as any);
      const body: any = await res.json();

      expect(body.result.isError).toBe(true);
      expect(body.result.content[0].text).toContain('An expense amount must be negative');
      expect(body.result.resultType).toBeUndefined();
    });

    it('operation_add: step 1 returns input_required and does not write to the DB; step 2 writes the record with source = "agent"', async () => {
      const idempotencyKey = 'key-op-1';

      // Step 1: initial call with auto_confirm: false (explicit MRTR)
      const req1 = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 30,
          method: 'tools/call',
          params: {
            name: 'operation_add',
            arguments: {
              date: '2026-08-15',
              account_id: accountId,
              kind: 'expense',
              item: 'Супермаркет',
              category: 'Продукты',
              amount_minor: -2500,
              auto_confirm: false,
              idempotency_key: idempotencyKey
            }
          }
        })
      });

      const ctx = { props: { scopes: ['write'], clientId } };
      const res1 = await mcpApp.fetch(req1, typedEnv, ctx as any);
      const body1: any = await res1.json();

      expect(body1.result.structuredContent.resultType).toBe('input_required');
      expect(body1.result.requestState).toBeUndefined();
      expect(body1.result.structuredContent.requestState).toBeDefined();
      const pendingText = JSON.parse(body1.result.content[0].text);
      expect(pendingText.resultType).toBe('input_required');
      expect(pendingText.written).toBe(false);
      expect(pendingText.requestState).toBe(body1.result.structuredContent.requestState);
      expect(pendingText.description).toContain('Confirm adding the operation');

      // Check that nothing was written to the DB
      const countBefore = await env.DB.prepare('SELECT COUNT(*) as count FROM operations').first<{ count: number }>();
      expect(countBefore?.count).toBe(0);

      // Step 2: repeat call with requestState
      const req2 = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 31,
          method: 'tools/call',
          params: {
            name: 'operation_add',
            arguments: {
              idempotency_key: idempotencyKey,
              requestState: body1.result.structuredContent.requestState
            }
          }
        })
      });

      const res2 = await mcpApp.fetch(req2, typedEnv, ctx as any);
      const body2: any = await res2.json();

      expect(body2.result.isError).toBeUndefined();
      expect(body2.result.structuredContent).toBeDefined();
      expect(body2.result.structuredContent.operation).toBeDefined();
      expect(body2.result.structuredContent.operation.item).toBe('Супермаркет');
      expect(body2.result.structuredContent.operation.source).toBe('agent');
      expect(body2.result.structuredContent.operation.amount_minor).toBe(-2500);

      // Check the account balance change and that the row was written to the DB
      const opInDb = await env.DB.prepare('SELECT * FROM operations').first<any>();
      expect(opInDb).toBeDefined();
      expect(opInDb.source).toBe('agent');
      expect(opInDb.amount_minor).toBe(-2500);

      const accInDb = await env.DB.prepare('SELECT balance_minor FROM accounts WHERE id = ?').bind(accountId).first<{ balance_minor: number }>();
      expect(accInDb?.balance_minor).toBe(97500); // 100000 - 2500

      // Check the audit log entry
      const auditLog = await env.DB.prepare('SELECT * FROM mcp_audit_log WHERE idempotency_key = ?').bind(idempotencyKey).first<any>();
      expect(auditLog).toBeDefined();
      expect(auditLog.status).toBe('success');
      expect(auditLog.tool_name).toBe('operation_add');

      // Step 3: a repeat call with the same idempotency_key returns the cached result and does NOT duplicate the write
      const req3 = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 32,
          method: 'tools/call',
          params: {
            name: 'operation_add',
            arguments: {
              date: '2026-08-15',
              account_id: accountId,
              kind: 'expense',
              item: 'Супермаркет',
              category: 'Продукты',
              amount_minor: -2500,
              idempotency_key: idempotencyKey
            }
          }
        })
      });

      const res3 = await mcpApp.fetch(req3, typedEnv, ctx as any);
      const body3: any = await res3.json();

      expect(body3.result.structuredContent.operation.id).toBe(body2.result.structuredContent.operation.id);
      expect(body3.result.structuredContent.resultType).toBe('complete');
      expect(body3.result.structuredContent.written).toBe(true);
      expect(body3.result.structuredContent.resultType).toBe('complete');

      const countAfter = await env.DB.prepare('SELECT COUNT(*) as count FROM operations').first<{ count: number }>();
      expect(countAfter?.count).toBe(1); // Was not duplicated!

      // The same key cannot be reused for a different financial fact.
      const driftedReq = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 33,
          method: 'tools/call',
          params: {
            name: 'operation_add',
            arguments: {
              date: '2026-08-15',
              account_id: accountId,
              kind: 'expense',
              item: 'Супермаркет',
              category: 'Продукты',
              amount_minor: -2600,
              idempotency_key: idempotencyKey
            }
          }
        })
      });
      const drifted: any = await (await mcpApp.fetch(driftedReq, typedEnv, ctx as any)).json();
      expect(drifted.result.isError).toBe(true);
      expect(drifted.result.content[0].text).toMatch(/different arguments/i);
      expect((await env.DB.prepare('SELECT COUNT(*) as count FROM operations').first<{ count: number }>())?.count).toBe(1);
      expect((await env.DB.prepare('SELECT balance_minor FROM accounts WHERE id = ?').bind(accountId).first<{ balance_minor: number }>())?.balance_minor).toBe(97500);
    });

    it('balance_correct: corrects the account balance after MRTR confirmation', async () => {
      const idempotencyKey = 'key-balance-1';

      // Step 1: MRTR input_required
      const req1 = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 40,
          method: 'tools/call',
          params: {
            name: 'balance_correct',
            arguments: {
              account_id: accountId,
              balance_minor: 125000,
              auto_confirm: false,
              idempotency_key: idempotencyKey
            }
          }
        })
      });

      const ctx = { props: { scopes: ['write'], clientId } };
      const res1 = await mcpApp.fetch(req1, typedEnv, ctx as any);
      const body1: any = await res1.json();

      expect(body1.result.structuredContent.resultType).toBe('input_required');
      expect(body1.result.content[0].text).toContain('125000');
      expect(body1.result.content[0].text).not.toContain('current:');

      // Step 2: execution with requestState
      const req2 = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 41,
          method: 'tools/call',
          params: {
            name: 'balance_correct',
            arguments: {
              idempotency_key: idempotencyKey,
              requestState: body1.result.structuredContent.requestState
            }
          }
        })
      });

      const res2 = await mcpApp.fetch(req2, typedEnv, ctx as any);
      const body2: any = await res2.json();

      expect(body2.result.structuredContent.account_id).toBe(accountId);
      expect(body2.result.structuredContent.account).toBeUndefined();

      const accInDb = await env.DB.prepare('SELECT balance_minor FROM accounts WHERE id = ?').bind(accountId).first<{ balance_minor: number }>();
      expect(accInDb?.balance_minor).toBe(125000);
    });

    it('planned_item_add: creates a planned operation after MRTR confirmation', async () => {
      const idempotencyKey = 'key-planned-1';

      // Step 1: MRTR input_required
      const req1 = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 50,
          method: 'tools/call',
          params: {
            name: 'planned_item_add',
            arguments: {
              date: '2026-09-01',
              title: 'Аренда квартиры',
              amount_minor: -60000,
              account_id: accountId,
              category: 'Жилье',
              auto_confirm: false,
              idempotency_key: idempotencyKey
            }
          }
        })
      });

      const ctx = { props: { scopes: ['write'], clientId } };
      const res1 = await mcpApp.fetch(req1, typedEnv, ctx as any);
      const body1: any = await res1.json();

      expect(body1.result.structuredContent.resultType).toBe('input_required');
      expect(body1.result.content[0].text).toContain('Аренда квартиры');

      // Step 2: execution with requestState
      const req2 = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 51,
          method: 'tools/call',
          params: {
            name: 'planned_item_add',
            arguments: {
              idempotency_key: idempotencyKey,
              requestState: body1.result.structuredContent.requestState
            }
          }
        })
      });

      const res2 = await mcpApp.fetch(req2, typedEnv, ctx as any);
      const body2: any = await res2.json();

      expect(body2.result.structuredContent.planned_item.title).toBe('Аренда квартиры');
      expect(body2.result.structuredContent.planned_item.amount_minor).toBe(-60000);

      const plannedInDb = await env.DB.prepare('SELECT * FROM planned_items').first<any>();
      expect(plannedInDb).toBeDefined();
      expect(plannedInDb.title).toBe('Аренда квартиры');
      expect(plannedInDb.amount_minor).toBe(-60000);
    });

    it('ALE-7 P0: recurring_item_add creates the Nous -2000 rule only after MRTR, and a repeat does not duplicate it', async () => {
      const idempotencyKey = 'idem-ale-7-nous-recurring';
      const args = {
        title: 'Nous Research Inc. Plus',
        amount_minor: -2000,
        account_id: accountId,
        frequency: 'monthly',
        next_due_date: '2026-09-01',
        active: false,
        idempotency_key: idempotencyKey,
      };
      const ctx = { props: { scopes: ['write'], clientId } };
      const call = async (arguments_: Record<string, unknown>, id: number) => {
        const response = await mcpApp.fetch(new Request('http://localhost/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'recurring_item_add', arguments: arguments_ } }),
        }), typedEnv, ctx as any);
        return response.json() as Promise<any>;
      };

      const first = await call({ ...args, auto_confirm: false }, 701);
      expect(first.result.structuredContent.resultType).toBe('input_required');
      expect(first.result.structuredContent.written).toBe(false);
      expect(JSON.parse(first.result.content[0].text).requestState).toBe(first.result.structuredContent.requestState);
      expect(first.result._meta.ui.resourceUri).toBe('ui://write-confirm');
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM recurring_items').first<{ count: number }>())?.count).toBe(0);
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM planned_items').first<{ count: number }>())?.count).toBe(0);

      const confirmed = await call({ ...args, requestState: first.result.structuredContent.requestState }, 702);
      expect(confirmed.result.isError).toBeUndefined();
      expect(confirmed.result.structuredContent.written).toBe(true);
      expect(confirmed.result.structuredContent.recurring_item.amount_minor).toBe(-2000);
      expect(confirmed.result.structuredContent.recurring_item.frequency).toBe('monthly');
      expect(confirmed.result.structuredContent.recurring_item.active).toBe(false);
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM recurring_items').first<{ count: number }>())?.count).toBe(1);
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM planned_items').first<{ count: number }>())?.count).toBe(0);

      const replay = await call(args, 703);
      expect(replay.result.structuredContent.written).toBe(true);
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM recurring_items').first<{ count: number }>())?.count).toBe(1);
      const audit = await env.DB.prepare('SELECT status, tool_name FROM mcp_audit_log WHERE idempotency_key = ?')
        .bind(idempotencyKey).first<{ status: string; tool_name: string }>();
      expect(audit).toEqual({ status: 'success', tool_name: 'recurring_item_add' });
    });
  });

  describe('ALE-7: P1 recurring/planned write tools via the provider API', () => {
    let accountId: number;

    beforeEach(async () => {
      const account = await env.DB.prepare(
        `INSERT INTO accounts (name, currency, balance_minor, sort, archived, owner, country, balance_updated_at)
         VALUES ('EUR для ALE-7', 'EUR', 100000, 200, 0, 'Alex', 'RS', '2026-08-15T12:00:00Z')
         RETURNING id`,
      ).first<{ id: number }>();
      accountId = account!.id;
    });

    async function callWrite(name: string, args: Record<string, unknown>, id: number) {
      const response = await mcpApp.fetch(new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
      }), typedEnv, { props: { scopes: ['read', 'write'], clientId } } as any);
      return response.json() as Promise<any>;
    }

    async function confirm(name: string, args: Record<string, unknown>, key: string, id: number) {
      const step1Args = NO_AUTO_CONFIRM_WRITE_TOOLS.has(name)
        ? { ...args, idempotency_key: key }
        : { ...args, auto_confirm: false, idempotency_key: key };
      const pending = await callWrite(name, step1Args, id);
      expect(pending.result.structuredContent.resultType).toBe('input_required');
      expect(pending.result.structuredContent.written).toBe(false);
      expect(JSON.parse(pending.result.content[0].text).requestState).toBe(pending.result.structuredContent.requestState);
      const complete = await callWrite(name, {
        ...args,
        idempotency_key: key,
        requestState: pending.result.structuredContent.requestState,
      }, id + 1);
      expect(complete.result.isError, JSON.stringify(complete.result)).toBeUndefined();
      expect(complete.result.structuredContent.written).toBe(true);
      return complete;
    }

    it('rejects tampered and expired signed requestState before any write', async () => {
      const args = {
        title: 'Signed state', amount_minor: -2000, account_id: accountId,
        frequency: 'monthly', next_due_date: '2026-09-01',
      };
      const pending = await callWrite('recurring_item_add', {
        ...args, auto_confirm: false, idempotency_key: 'idem-ale-7-tamper',
      }, 704);
      const token = pending.result.structuredContent.requestState as string;
      const [payload, signature] = token.split('.');
      const tamperedPayload = `${payload.slice(0, -1)}${payload.endsWith('A') ? 'B' : 'A'}`;
      const tampered = await callWrite('recurring_item_add', {
        ...args,
        idempotency_key: 'idem-ale-7-tamper',
        requestState: `${tamperedPayload}.${signature}`,
      }, 705);
      expect(tampered.result.isError).toBe(true);
      expect(tampered.result.content[0].text).toMatch(/requestState/i);

      const now = Date.now();
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
      try {
        const expiring = await callWrite('recurring_item_add', {
          ...args, auto_confirm: false, idempotency_key: 'idem-ale-7-expired',
        }, 706);
        nowSpy.mockReturnValue(now + 16 * 60 * 1000);
        const expired = await callWrite('recurring_item_add', {
          ...args,
          idempotency_key: 'idem-ale-7-expired',
          requestState: expiring.result.structuredContent.requestState,
        }, 707);
        expect(expired.result.isError).toBe(true);
        expect(expired.result.content[0].text).toMatch(/requestState/i);
      } finally {
        nowSpy.mockRestore();
      }
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM recurring_items').first<{ count: number }>())?.count).toBe(0);
    });

    it('recurring update, skip, close and delete keep domain effects and idempotency', async () => {
      const seeded = await env.DB.prepare(
        `INSERT INTO recurring_items (title, amount_minor, currency, account_id, category, frequency, interval_count, day_of_month, month_of_year, next_due_date, end_date, active)
         VALUES ('Подписка', -2000, 'EUR', ?, 'Software', 'monthly', 1, 1, NULL, '2026-09-01', NULL, 1)
         RETURNING id`,
      ).bind(accountId).first<{ id: number }>();
      const recurringItemId = seeded!.id;

      const updated = await confirm('recurring_item_update', {
        recurring_item_id: recurringItemId, title: 'Nous Research Inc. Plus', amount_minor: -2000,
      }, 'idem-ale-7-recurring-update', 710);
      expect(updated.result.structuredContent.recurring_item.title).toBe('Nous Research Inc. Plus');

      const skipped = await confirm('recurring_item_skip_period', { recurring_item_id: recurringItemId }, 'idem-ale-7-recurring-skip', 720);
      expect(skipped.result.structuredContent.recurring_item.next_due_date).toBe('2026-10-01');
      expect(skipped.result.structuredContent.fulfillment).toMatchObject({
        recurring_item_id: recurringItemId,
        period_due_date: '2026-09-01',
        outcome: 'skipped',
        operation_ids: [],
      });
      expect(skipped.result.structuredContent.operation_count_unchanged).toBe(true);
      expect(skipped.result.structuredContent.balance_unchanged).toBe(true);
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM operations').first<{ count: number }>())?.count).toBe(0);
      expect((await env.DB.prepare('SELECT balance_minor FROM accounts WHERE id = ?').bind(accountId).first<{ balance_minor: number }>())?.balance_minor).toBe(100000);

      const closeArgs = {
        recurring_item_id: recurringItemId,
        date: '2026-10-01',
        amount_minor: -2000,
        account_id: accountId,
        item: 'Nous Research Inc. Plus',
        category: 'Software',
      };
      const closed = await confirm('recurring_item_close_period', closeArgs, 'idem-ale-7-recurring-close', 730);
      expect(closed.result.structuredContent.recurring_item.id).toBe(recurringItemId);
      expect(closed.result.structuredContent.operation.id).toBeTruthy();
      expect((await env.DB.prepare('SELECT next_due_date FROM recurring_items WHERE id = ?').bind(recurringItemId).first<{ next_due_date: string }>())?.next_due_date).toBe('2026-11-01');
      expect((await env.DB.prepare('SELECT balance_minor FROM accounts WHERE id = ?').bind(accountId).first<{ balance_minor: number }>())?.balance_minor).toBe(98000);

      const replay = await callWrite('recurring_item_close_period', { ...closeArgs, idempotency_key: 'idem-ale-7-recurring-close' }, 732);
      expect(replay.result.structuredContent.written).toBe(true);
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM operations').first<{ count: number }>())?.count).toBe(1);

      const deleted = await confirm('recurring_item_delete', { recurring_item_id: recurringItemId }, 'idem-ale-7-recurring-delete', 740);
      expect(deleted.result.structuredContent.success).toBe(true);
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM recurring_items WHERE id = ?').bind(recurringItemId).first<{ count: number }>())?.count).toBe(0);
    });

    it('cancel period fulfillment unlinks evidence and lets operation_delete succeed', async () => {
      const seeded = await env.DB.prepare(
        `INSERT INTO recurring_items (title, amount_minor, currency, account_id, category, frequency, interval_count, day_of_month, month_of_year, next_due_date, end_date, active)
         VALUES ('Ежедневные', -1000, 'EUR', ?, 'Food', 'daily', 1, NULL, NULL, '2026-09-20', NULL, 1)
         RETURNING id`,
      ).bind(accountId).first<{ id: number }>();
      const recurringItemId = seeded!.id;
      const closeArgs = {
        recurring_item_id: recurringItemId,
        date: '2026-09-20',
        amount_minor: -1000,
        account_id: accountId,
        item: 'Ежедневные',
        category: 'Food',
      };
      const closed = await confirm('recurring_item_close_period', closeArgs, 'idem-565-close-then-cancel', 750);
      const operationId = closed.result.structuredContent.operation.id as number;
      expect((await env.DB.prepare('SELECT next_due_date FROM recurring_items WHERE id = ?').bind(recurringItemId).first<{ next_due_date: string }>())?.next_due_date).toBe('2026-09-21');

      const blockedPending = await callWrite('operation_delete', {
        operation_id: operationId, idempotency_key: 'idem-565-delete-still-linked',
      }, 762);
      expect(blockedPending.result.structuredContent.resultType).toBe('input_required');
      const blockedComplete = await callWrite('operation_delete', {
        operation_id: operationId,
        idempotency_key: 'idem-565-delete-still-linked',
        requestState: blockedPending.result.structuredContent.requestState,
      }, 763);
      expect(blockedComplete.result.isError).toBe(true);

      const canceled = await confirm('recurring_item_cancel_period_fulfillment', {
        recurring_item_id: recurringItemId,
        period_due_date: '2026-09-20',
      }, 'idem-565-cancel', 770);
      expect(canceled.result.structuredContent.canceled).toMatchObject({
        recurring_item_id: recurringItemId,
        period_due_date: '2026-09-20',
        outcome: 'materialized',
        operation_ids: [operationId],
      });
      expect(canceled.result.structuredContent.recurring_item.next_due_date).toBe('2026-09-20');
      expect(canceled.result.structuredContent.operation_count_unchanged).toBe(true);
      expect(canceled.result.structuredContent.balance_unchanged).toBe(true);
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM operation_fulfillment_links').first<{ count: number }>())?.count).toBe(0);

      const deleted = await confirm('operation_delete', { operation_id: operationId }, 'idem-565-delete-after-cancel', 780);
      expect(deleted.result.structuredContent.success).toBe(true);
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM operations WHERE id = ?').bind(operationId).first<{ count: number }>())?.count).toBe(0);
    });

    it('links an existing operation to a plan only after MRTR and proves ledger invariants', async () => {
      const planned = await env.DB.prepare(
        `INSERT INTO planned_items (date, title, amount_minor, currency, account_id, category, done)
         VALUES ('2026-09-04', 'Страховка', -2500, 'EUR', ?, 'Insurance', 0) RETURNING id`,
      ).bind(accountId).first<{ id: number }>();
      const operation = await env.DB.prepare(
        `INSERT INTO operations (date, account_id, kind, item, category, amount_minor, source)
         VALUES ('2026-09-04', ?, 'expense', 'Страховка', 'Insurance', -2500, 'agent') RETURNING id`,
      ).bind(accountId).first<{ id: number }>();
      const args = { planned_item_id: planned!.id, operation_id: operation!.id };
      const pending = await callWrite('planned_item_fulfill_existing', {
        ...args, auto_confirm: false, idempotency_key: 'idem-fulfill-existing-planned-existing',
      }, 744);
      expect(pending.result.structuredContent).toMatchObject({ resultType: 'input_required', written: false });
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM operation_fulfillment_links').first<{ count: number }>())?.count).toBe(0);

      const complete = await callWrite('planned_item_fulfill_existing', {
        ...args,
        idempotency_key: 'idem-fulfill-existing-planned-existing',
        requestState: pending.result.structuredContent.requestState,
      }, 745);
      expect(complete.result.isError, JSON.stringify(complete.result)).toBeUndefined();
      expect(complete.result.structuredContent).toMatchObject({
        written: true,
        operation_count_unchanged: true,
        balance_unchanged: true,
        planned_item: { id: planned!.id, done: true, fulfillment: { type: 'linked', operation_id: operation!.id } },
        operation: { id: operation!.id, source: 'agent', planned_item_id: null },
      });
      expect((await env.DB.prepare('SELECT balance_minor FROM accounts WHERE id = ?').bind(accountId).first<{ balance_minor: number }>())?.balance_minor).toBe(100000);

      const replay = await callWrite('planned_item_fulfill_existing', {
        ...args, idempotency_key: 'idem-fulfill-existing-planned-existing',
      }, 746);
      expect(replay.result.structuredContent.written).toBe(true);
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM operation_fulfillment_links').first<{ count: number }>())?.count).toBe(1);
    });

    it('links an exact operation group to one recurring occurrence with durable read-back', async () => {
      const recurring = await env.DB.prepare(
        `INSERT INTO recurring_items (title, amount_minor, currency, account_id, category, frequency, interval_count, day_of_month, month_of_year, next_due_date, end_date, active)
         VALUES ('Продукты', -1300, 'EUR', ?, 'Продукты', 'daily', 1, NULL, NULL, '2026-09-05', NULL, 1)
         RETURNING id`,
      ).bind(accountId).first<{ id: number }>();
      const first = await env.DB.prepare(
        `INSERT INTO operations (date, account_id, kind, item, category, amount_minor, source)
         VALUES ('2026-09-05', ?, 'expense', 'Хлеб', 'Продукты', -600, 'agent') RETURNING id`,
      ).bind(accountId).first<{ id: number }>();
      const second = await env.DB.prepare(
        `INSERT INTO operations (date, account_id, kind, item, category, amount_minor, source)
         VALUES ('2026-09-05', ?, 'expense', 'Молоко', 'Продукты', -700, 'agent') RETURNING id`,
      ).bind(accountId).first<{ id: number }>();

      const completed = await confirm('recurring_item_fulfill_existing', {
        recurring_item_id: recurring!.id,
        period_due_date: '2026-09-05',
        operation_ids: [second!.id, first!.id],
      }, 'idem-fulfill-existing-recurring-existing', 747);
      expect(completed.result.structuredContent).toMatchObject({
        operation_count_unchanged: true,
        balance_unchanged: true,
        recurring_item: { id: recurring!.id, next_due_date: '2026-09-06' },
        fulfillment: {
          recurring_item_id: recurring!.id,
          period_due_date: '2026-09-05',
          outcome: 'linked',
          evidence_quantity: 1,
          operation_ids: [first!.id, second!.id],
        },
      });
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM operations').first<{ count: number }>())?.count).toBe(2);
      expect((await env.DB.prepare('SELECT balance_minor FROM accounts WHERE id = ?').bind(accountId).first<{ balance_minor: number }>())?.balance_minor).toBe(100000);
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM recurring_period_fulfillments').first<{ count: number }>())?.count).toBe(1);
    });

    it('advertised auto_confirm executes planned link, recurring link, and skip for an authorized agent', async () => {
      const planned = await env.DB.prepare(
        `INSERT INTO planned_items (date, title, amount_minor, currency, account_id, category, done)
         VALUES ('2026-09-10', 'Auto plan', -1000, 'EUR', ?, 'Food', 0) RETURNING id`,
      ).bind(accountId).first<{ id: number }>();
      const plannedOperation = await env.DB.prepare(
        `INSERT INTO operations (date, account_id, kind, item, category, amount_minor, source)
         VALUES ('2026-09-10', ?, 'expense', 'Auto plan', 'Food', -1000, 'agent') RETURNING id`,
      ).bind(accountId).first<{ id: number }>();
      const plannedResult = await callWrite('planned_item_fulfill_existing', {
        planned_item_id: planned!.id,
        operation_id: plannedOperation!.id,
        auto_confirm: true,
        idempotency_key: 'idem-fulfill-existing-auto-planned',
      }, 748);
      expect(plannedResult.result.structuredContent).toMatchObject({
        resultType: 'complete', written: true, operation_count_unchanged: true, balance_unchanged: true,
      });

      const recurring = await env.DB.prepare(
        `INSERT INTO recurring_items (title, amount_minor, currency, account_id, category, frequency, interval_count, day_of_month, month_of_year, next_due_date, end_date, active)
         VALUES ('Auto recurring', -1000, 'EUR', ?, 'Food', 'daily', 1, NULL, NULL, '2026-09-11', NULL, 1)
         RETURNING id`,
      ).bind(accountId).first<{ id: number }>();
      const recurringOperation = await env.DB.prepare(
        `INSERT INTO operations (date, account_id, kind, item, category, amount_minor, source)
         VALUES ('2026-09-11', ?, 'expense', 'Auto food', 'Food', -1000, 'agent') RETURNING id`,
      ).bind(accountId).first<{ id: number }>();
      const fulfilled = await callWrite('recurring_item_fulfill_existing', {
        recurring_item_id: recurring!.id,
        period_due_date: '2026-09-11',
        operation_ids: [recurringOperation!.id],
        auto_confirm: true,
        idempotency_key: 'idem-fulfill-existing-auto-recurring',
      }, 749);
      expect(fulfilled.result.structuredContent).toMatchObject({
        resultType: 'complete', written: true,
        recurring_item: { next_due_date: '2026-09-12' },
        operation_count_unchanged: true, balance_unchanged: true,
      });

      const skipped = await callWrite('recurring_item_skip_period', {
        recurring_item_id: recurring!.id,
        auto_confirm: true,
        idempotency_key: 'idem-fulfill-existing-auto-skip',
      }, 750);
      expect(skipped.result.structuredContent).toMatchObject({
        resultType: 'complete', written: true,
        recurring_item: { next_due_date: '2026-09-13' },
        operation_count_unchanged: true, balance_unchanged: true,
      });

      const invalidControl = await callWrite('recurring_item_skip_period', {
        recurring_item_id: recurring!.id,
        auto_confirm: 'yes',
        idempotency_key: 'idem-fulfill-existing-auto-invalid',
      }, 751);
      expect(invalidControl.result.isError).toBe(true);
      expect(invalidControl.result.structuredContent.error).toMatch(/auto_confirm.*boolean/);
    });

    it('planned update done materializes fact through domain API; delete is confirmed and destructive', async () => {
      const planned = await env.DB.prepare(
        `INSERT INTO planned_items (date, title, amount_minor, currency, account_id, category, done)
         VALUES ('2026-09-02', 'Лицензия', -5000, 'EUR', ?, 'Software', 0) RETURNING id`,
      ).bind(accountId).first<{ id: number }>();
      const completed = await confirm('planned_item_update', {
        planned_item_id: planned!.id, title: 'Лицензия Nous', done: true,
      }, 'idem-ale-7-planned-done', 750);
      expect(completed.result.structuredContent.planned_item.done).toBe(true);
      expect(completed.result.structuredContent.operation.source).toBe('planned');
      expect(completed.result.structuredContent.operation.planned_item_id).toBe(planned!.id);
      const operation = await env.DB.prepare('SELECT source, planned_item_id, amount_minor FROM operations WHERE planned_item_id = ?')
        .bind(planned!.id).first<{ source: string; planned_item_id: number; amount_minor: number }>();
      expect(operation).toEqual({ source: 'planned', planned_item_id: planned!.id, amount_minor: -5000 });

      const deletable = await env.DB.prepare(
        `INSERT INTO planned_items (date, title, amount_minor, currency, account_id, category, done)
         VALUES ('2026-09-03', 'Черновик', -100, 'EUR', ?, NULL, 0) RETURNING id`,
      ).bind(accountId).first<{ id: number }>();
      const deleted = await confirm('planned_item_delete', { planned_item_id: deletable!.id }, 'idem-ale-7-planned-delete', 760);
      expect(deleted.result.structuredContent.success).toBe(true);
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM planned_items WHERE id = ?').bind(deletable!.id).first<{ count: number }>())?.count).toBe(0);
    });

    it('planned_item_add and planned_item_update support pausing/resuming and validate done/active invariants before MRTR', async () => {
      await env.DB.prepare(
        "INSERT INTO settings (key, value) VALUES ('base_currency', 'EUR') ON CONFLICT(key) DO UPDATE SET value = 'EUR'",
      ).run();
      await env.DB.prepare(
        "INSERT INTO fx_rates (code, rate_e9, updated_at) VALUES ('EUR', 1000000000, '2026-10-01T00:00:00Z')",
      ).run();

      const today = new Date().toISOString().slice(0, 10);
      const futureDate = new Date(Date.now() + 3 * 86400_000).toISOString().slice(0, 10);

      // Unknown field on planned_item_add rejected before MRTR
      const unknownAdd = await callWrite('planned_item_add', {
        date: futureDate,
        title: 'Unknown field plan',
        amount_minor: -2500,
        account_id: accountId,
        unexpected_field: 'nope',
        idempotency_key: 'idem-planned-add-unknown',
      }, 7610);
      expect(unknownAdd.result.isError).toBe(true);
      expect(unknownAdd.result.structuredContent.requestState).toBeUndefined();

      // Invalid active type & done=true + active=false rejected before MRTR
      const nonBoolAdd = await callWrite('planned_item_add', {
        date: futureDate,
        title: 'Bad active type',
        amount_minor: -2500,
        account_id: accountId,
        active: 'no',
        idempotency_key: 'idem-planned-add-bad-active',
      }, 7611);
      expect(nonBoolAdd.result.isError).toBe(true);
      expect(nonBoolAdd.result.structuredContent.requestState).toBeUndefined();

      const donePausedAdd = await callWrite('planned_item_add', {
        date: futureDate,
        title: 'Done and paused',
        amount_minor: -2500,
        account_id: accountId,
        done: true,
        active: false,
        idempotency_key: 'idem-planned-add-done-paused',
      }, 7612);
      expect(donePausedAdd.result.isError).toBe(true);
      expect(donePausedAdd.result.structuredContent.requestState).toBeUndefined();

      // Create paused planned item via MRTR and verify description mentions (paused)
      const pendingAdd = await callWrite('planned_item_add', {
        date: futureDate,
        title: 'Optional desk',
        amount_minor: -4000,
        account_id: accountId,
        active: false,
        auto_confirm: false,
        idempotency_key: 'idem-planned-add-paused',
      }, 7613);
      expect(pendingAdd.result.structuredContent.resultType).toBe('input_required');
      expect(pendingAdd.result.structuredContent.description).toContain('(paused)');

      const createdPaused = await callWrite('planned_item_add', {
        date: futureDate,
        title: 'Optional desk',
        amount_minor: -4000,
        account_id: accountId,
        active: false,
        idempotency_key: 'idem-planned-add-paused',
        requestState: pendingAdd.result.structuredContent.requestState,
      }, 7614);
      expect(createdPaused.result.isError, JSON.stringify(createdPaused.result)).toBeUndefined();
      const pausedId = createdPaused.result.structuredContent.planned_item.id as number;
      expect(createdPaused.result.structuredContent.planned_item.active).toBe(false);
      expect((await env.DB.prepare('SELECT active FROM planned_items WHERE id = ?').bind(pausedId).first<{ active: number }>())?.active).toBe(0);

      // forecast_get excludes paused item from upcoming/cash_flow and exposes it in paused_upcoming
      const forecastReq = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 7615, method: 'tools/call', params: { name: 'forecast_get', arguments: { days: 14 } } }),
      });
      const forecastBody: any = await (await mcpApp.fetch(forecastReq, typedEnv, { props: { scopes: ['read'], clientId } } as any)).json();
      expect(forecastBody.result.isError).toBeUndefined();
      expect(forecastBody.result.structuredContent.upcoming).toEqual([]);
      expect(forecastBody.result.structuredContent.paused_upcoming).toEqual([
        expect.objectContaining({ source_id: pausedId, kind: 'planned', title: 'Optional desk', amount_minor: -4000 }),
      ]);

      // Reject marking paused planned item done (without active: true) and fulfilling paused item BEFORE MRTR
      const pausedDoneRejected = await callWrite('planned_item_update', {
        planned_item_id: pausedId,
        done: true,
        idempotency_key: 'idem-planned-paused-done',
      }, 7616);
      expect(pausedDoneRejected.result.isError).toBe(true);
      expect(pausedDoneRejected.result.structuredContent.requestState).toBeUndefined();

      const opForFulfill = await env.DB.prepare(
        `INSERT INTO operations (date, account_id, kind, item, category, amount_minor, source)
         VALUES (?, ?, 'expense', 'Optional desk', NULL, -4000, 'agent') RETURNING id`,
      ).bind(futureDate, accountId).first<{ id: number }>();
      const pausedFulfillRejected = await callWrite('planned_item_fulfill_existing', {
        planned_item_id: pausedId,
        operation_id: opForFulfill!.id,
        idempotency_key: 'idem-planned-paused-fulfill',
      }, 7617);
      expect(pausedFulfillRejected.result.isError).toBe(true);
      expect(pausedFulfillRejected.result.structuredContent.requestState).toBeUndefined();

      // Combined { done: true, active: false } rejected before MRTR
      const combinedInvalid = await callWrite('planned_item_update', {
        planned_item_id: pausedId,
        done: true,
        active: false,
        idempotency_key: 'idem-planned-combined-invalid',
      }, 7618);
      expect(combinedInvalid.result.isError).toBe(true);
      expect(combinedInvalid.result.structuredContent.requestState).toBeUndefined();

      // Resume paused planned item -> active becomes true and moves to upcoming
      const resumed = await confirm('planned_item_update', {
        planned_item_id: pausedId,
        active: true,
      }, 'idem-planned-resume', 7619);
      expect(resumed.result.structuredContent.planned_item.active).toBe(true);

      // Pause again -> active becomes false
      const pausedAgain = await confirm('planned_item_update', {
        planned_item_id: pausedId,
        active: false,
      }, 'idem-planned-pause-again', 7621);
      expect(pausedAgain.result.structuredContent.planned_item.active).toBe(false);

      // Atomic resume + mark done ({ active: true, done: true }) succeeds and materializes operation
      const resumedAndDone = await confirm('planned_item_update', {
        planned_item_id: pausedId,
        active: true,
        done: true,
      }, 'idem-planned-resume-done', 7623);
      expect(resumedAndDone.result.structuredContent.planned_item.active).toBe(true);
      expect(resumedAndDone.result.structuredContent.planned_item.done).toBe(true);
      expect(resumedAndDone.result.structuredContent.operation.planned_item_id).toBe(pausedId);

      // Reject pausing an already-done planned item before MRTR
      const pauseDoneRejected = await callWrite('planned_item_update', {
        planned_item_id: pausedId,
        active: false,
        idempotency_key: 'idem-planned-pause-done',
      }, 7625);
      expect(pauseDoneRejected.result.isError).toBe(true);
      expect(pauseDoneRejected.result.structuredContent.requestState).toBeUndefined();

      // Atomic un-complete + pause ({ done: false, active: false }) reverses operation and pauses item
      const reopenedPaused = await confirm('planned_item_update', {
        planned_item_id: pausedId,
        done: false,
        active: false,
      }, 'idem-planned-reopen-pause', 7626);
      expect(reopenedPaused.result.structuredContent.planned_item.done).toBe(false);
      expect(reopenedPaused.result.structuredContent.planned_item.active).toBe(false);
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM operations WHERE planned_item_id = ?').bind(pausedId).first<{ count: number }>())?.count).toBe(0);
      expect(today.length).toBe(10);
    });

    it('rejects recurring close and planned done when the confirmed financial snapshot changed', async () => {
      const recurring = await env.DB.prepare(
        `INSERT INTO recurring_items (title, amount_minor, currency, account_id, category, frequency, interval_count, day_of_month, month_of_year, next_due_date, end_date, active)
         VALUES ('Snapshot recurring', -2000, 'EUR', ?, 'Software', 'monthly', 1, 1, NULL, '2026-09-01', NULL, 1)
         RETURNING id`,
      ).bind(accountId).first<{ id: number }>();
      const snapshotClose = {
        recurring_item_id: recurring!.id,
        date: '2026-09-01',
        amount_minor: -2000,
        account_id: accountId,
        item: 'Snapshot recurring',
        category: 'Software',
      };
      const recurringPending = await callWrite('recurring_item_close_period', {
        ...snapshotClose, auto_confirm: false, idempotency_key: 'idem-ale-7-recurring-snapshot',
      }, 762);
      await env.DB.prepare('UPDATE recurring_items SET amount_minor = -9000 WHERE id = ?').bind(recurring!.id).run();
      const recurringRejected = await callWrite('recurring_item_close_period', {
        ...snapshotClose,
        idempotency_key: 'idem-ale-7-recurring-snapshot',
        requestState: recurringPending.result.structuredContent.requestState,
      }, 763);
      expect(recurringRejected.result.isError).toBe(true);
      expect(recurringRejected.result.content[0].text).toMatch(/changed after confirmation/i);

      const skippable = await env.DB.prepare(
        `INSERT INTO recurring_items (title, amount_minor, currency, account_id, category, frequency, interval_count, day_of_month, month_of_year, next_due_date, end_date, active)
         VALUES ('Snapshot skip', -1000, 'EUR', ?, 'Software', 'monthly', 1, 1, NULL, '2026-09-01', NULL, 1)
         RETURNING id`,
      ).bind(accountId).first<{ id: number }>();
      const skipPending = await callWrite('recurring_item_skip_period', {
        recurring_item_id: skippable!.id, auto_confirm: false, idempotency_key: 'idem-ale-7-skip-snapshot',
      }, 7631);
      await env.DB.prepare("UPDATE recurring_items SET next_due_date = '2026-10-01' WHERE id = ?").bind(skippable!.id).run();
      const skipRejected = await callWrite('recurring_item_skip_period', {
        recurring_item_id: skippable!.id,
        idempotency_key: 'idem-ale-7-skip-snapshot',
        requestState: skipPending.result.structuredContent.requestState,
      }, 7632);
      expect(skipRejected.result.isError).toBe(true);
      expect(skipRejected.result.content[0].text).toMatch(/changed after confirmation/i);
      expect((await env.DB.prepare('SELECT next_due_date FROM recurring_items WHERE id = ?').bind(skippable!.id).first<{ next_due_date: string }>())?.next_due_date).toBe('2026-10-01');

      const planned = await env.DB.prepare(
        `INSERT INTO planned_items (date, title, amount_minor, currency, account_id, category, done)
         VALUES ('2026-09-10', 'Snapshot planned', -3000, 'EUR', ?, 'Software', 0) RETURNING id`,
      ).bind(accountId).first<{ id: number }>();
      const plannedPending = await callWrite('planned_item_update', {
        planned_item_id: planned!.id, done: true, auto_confirm: false, idempotency_key: 'idem-ale-7-planned-snapshot',
      }, 764);
      await env.DB.prepare('UPDATE planned_items SET amount_minor = -8000 WHERE id = ?').bind(planned!.id).run();
      const plannedRejected = await callWrite('planned_item_update', {
        planned_item_id: planned!.id,
        done: true,
        idempotency_key: 'idem-ale-7-planned-snapshot',
        requestState: plannedPending.result.structuredContent.requestState,
      }, 765);
      expect(plannedRejected.result.isError).toBe(true);
      expect(plannedRejected.result.content[0].text).toMatch(/changed after confirmation/i);
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM operations').first<{ count: number }>())?.count).toBe(0);
      expect((await env.DB.prepare('SELECT balance_minor FROM accounts WHERE id = ?').bind(accountId).first<{ balance_minor: number }>())?.balance_minor).toBe(100000);
    });

    it('rejects planned update when the confirmed row changed before execution', async () => {
      const planned = await env.DB.prepare(
        `INSERT INTO planned_items (date, title, amount_minor, currency, account_id, category, done)
         VALUES ('2026-09-11', 'Confirmed planned', -3000, 'EUR', ?, 'Software', 0) RETURNING id`,
      ).bind(accountId).first<{ id: number }>();
      const key = 'idem-ale-7-planned-generic-snapshot';
      const pending = await callWrite('planned_item_update', {
        planned_item_id: planned!.id, title: 'Requested title', auto_confirm: false, idempotency_key: key,
      }, 7651);

      await env.DB.prepare("UPDATE planned_items SET title = 'Concurrent title' WHERE id = ?").bind(planned!.id).run();
      const rejected = await callWrite('planned_item_update', {
        planned_item_id: planned!.id,
        title: 'Requested title',
        idempotency_key: key,
        requestState: pending.result.structuredContent.requestState,
      }, 7652);

      expect(rejected.result.isError).toBe(true);
      expect(rejected.result.content[0].text).toMatch(/changed/i);
      expect((await env.DB.prepare('SELECT title FROM planned_items WHERE id = ?').bind(planned!.id).first<{ title: string }>())?.title).toBe('Concurrent title');

      // Snapshot drift when active changes between confirmation and execution
      const activeDriftPlan = await env.DB.prepare(
        `INSERT INTO planned_items (date, title, amount_minor, currency, account_id, category, done)
         VALUES ('2026-09-11', 'Active drift plan', -3000, 'EUR', ?, 'Software', 0) RETURNING id`,
      ).bind(accountId).first<{ id: number }>();
      const driftKey = 'idem-ale-7-planned-active-drift';
      const driftPending = await callWrite('planned_item_update', {
        planned_item_id: activeDriftPlan!.id, done: true, auto_confirm: false, idempotency_key: driftKey,
      }, 76521);
      await env.DB.prepare('UPDATE planned_items SET active = 0 WHERE id = ?').bind(activeDriftPlan!.id).run();
      const driftRejected = await callWrite('planned_item_update', {
        planned_item_id: activeDriftPlan!.id,
        done: true,
        idempotency_key: driftKey,
        requestState: driftPending.result.structuredContent.requestState,
      }, 76522);
      expect(driftRejected.result.isError).toBe(true);
      expect(driftRejected.result.content[0].text).toMatch(/changed/i);
      expect((await env.DB.prepare('SELECT done, active FROM planned_items WHERE id = ?').bind(activeDriftPlan!.id).first<{ done: number; active: number }>())).toEqual({ done: 0, active: 0 });

      // Snapshot drift when active changes between planned_item_fulfill_existing confirmation and execution
      const fulfillDriftPlan = await env.DB.prepare(
        `INSERT INTO planned_items (date, title, amount_minor, currency, account_id, category, done)
         VALUES ('2026-09-11', 'Fulfill drift plan', -3000, 'EUR', ?, 'Software', 0) RETURNING id`,
      ).bind(accountId).first<{ id: number }>();
      const fulfillDriftOp = await env.DB.prepare(
        `INSERT INTO operations (date, account_id, kind, item, category, amount_minor, source)
         VALUES ('2026-09-11', ?, 'expense', 'Fulfill drift plan', 'Software', -3000, 'agent') RETURNING id`,
      ).bind(accountId).first<{ id: number }>();
      const fulfillDriftKey = 'idem-ale-7-planned-fulfill-active-drift';
      const fulfillPending = await callWrite('planned_item_fulfill_existing', {
        planned_item_id: fulfillDriftPlan!.id,
        operation_id: fulfillDriftOp!.id,
        auto_confirm: false,
        idempotency_key: fulfillDriftKey,
      }, 76523);
      await env.DB.prepare('UPDATE planned_items SET active = 0 WHERE id = ?').bind(fulfillDriftPlan!.id).run();
      const fulfillRejected = await callWrite('planned_item_fulfill_existing', {
        planned_item_id: fulfillDriftPlan!.id,
        operation_id: fulfillDriftOp!.id,
        idempotency_key: fulfillDriftKey,
        requestState: fulfillPending.result.structuredContent.requestState,
      }, 76524);
      expect(fulfillRejected.result.isError).toBe(true);
      expect(fulfillRejected.result.content[0].text).toMatch(/changed/i);
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM operation_fulfillment_links WHERE planned_item_id = ?').bind(fulfillDriftPlan!.id).first<{ count: number }>())?.count).toBe(0);
    });

    it('rejects recurring update when the confirmed row changed before execution', async () => {
      const recurring = await env.DB.prepare(
        `INSERT INTO recurring_items (title, amount_minor, currency, account_id, category, frequency, interval_count, day_of_month, month_of_year, next_due_date, end_date, active)
         VALUES ('Confirmed recurring', -2000, 'EUR', ?, 'Software', 'monthly', 1, 1, NULL, '2026-09-01', NULL, 1)
         RETURNING id`,
      ).bind(accountId).first<{ id: number }>();
      const key = 'idem-ale-7-recurring-generic-snapshot';
      const pending = await callWrite('recurring_item_update', {
        recurring_item_id: recurring!.id, title: 'Requested rule', auto_confirm: false, idempotency_key: key,
      }, 7653);

      await env.DB.prepare("UPDATE recurring_items SET title = 'Concurrent rule' WHERE id = ?").bind(recurring!.id).run();
      const rejected = await callWrite('recurring_item_update', {
        recurring_item_id: recurring!.id,
        title: 'Requested rule',
        idempotency_key: key,
        requestState: pending.result.structuredContent.requestState,
      }, 7654);

      expect(rejected.result.isError).toBe(true);
      expect(rejected.result.content[0].text).toMatch(/changed/i);
      expect((await env.DB.prepare('SELECT title FROM recurring_items WHERE id = ?').bind(recurring!.id).first<{ title: string }>())?.title).toBe('Concurrent rule');
    });

    it('does not delete a replacement planned row that reused the confirmed id', async () => {
      const original = await env.DB.prepare(
        `INSERT INTO planned_items (date, title, amount_minor, currency, account_id, category, done, revision)
         VALUES ('2026-09-12', 'Original planned', -100, 'EUR', ?, NULL, 0, 'original-planned') RETURNING id`,
      ).bind(accountId).first<{ id: number }>();
      const key = 'idem-ale-7-planned-delete-reused-id';
      const pending = await callWrite('planned_item_delete', {
        planned_item_id: original!.id, idempotency_key: key,
      }, 7655);

      await env.DB.prepare('DELETE FROM planned_items WHERE id = ?').bind(original!.id).run();
      const replacement = await env.DB.prepare(
        `INSERT INTO planned_items (date, title, amount_minor, currency, account_id, category, done, revision)
         VALUES ('2026-09-12', 'Original planned', -100, 'EUR', ?, NULL, 0, 'replacement-planned') RETURNING id`,
      ).bind(accountId).first<{ id: number }>();
      expect(replacement!.id).toBe(original!.id);

      const rejected = await callWrite('planned_item_delete', {
        planned_item_id: original!.id,
        idempotency_key: key,
        requestState: pending.result.structuredContent.requestState,
      }, 7656);

      expect(rejected.result.isError).toBe(true);
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM planned_items WHERE id = ?').bind(original!.id).first<{ count: number }>())?.count).toBe(1);
    });

    it('does not delete a replacement recurring row that reused the confirmed id', async () => {
      const original = await env.DB.prepare(
        `INSERT INTO recurring_items (title, amount_minor, currency, account_id, category, frequency, interval_count, day_of_month, month_of_year, next_due_date, end_date, active, revision)
         VALUES ('Original recurring', -100, 'EUR', ?, NULL, 'monthly', 1, 1, NULL, '2026-09-01', NULL, 1, 'original-recurring')
         RETURNING id`,
      ).bind(accountId).first<{ id: number }>();
      const key = 'idem-ale-7-recurring-delete-reused-id';
      const pending = await callWrite('recurring_item_delete', {
        recurring_item_id: original!.id, idempotency_key: key,
      }, 7657);

      await env.DB.prepare('DELETE FROM recurring_items WHERE id = ?').bind(original!.id).run();
      const replacement = await env.DB.prepare(
        `INSERT INTO recurring_items (title, amount_minor, currency, account_id, category, frequency, interval_count, day_of_month, month_of_year, next_due_date, end_date, active, revision)
         VALUES ('Original recurring', -100, 'EUR', ?, NULL, 'monthly', 1, 1, NULL, '2026-09-01', NULL, 1, 'replacement-recurring')
         RETURNING id`,
      ).bind(accountId).first<{ id: number }>();
      expect(replacement!.id).toBe(original!.id);

      const rejected = await callWrite('recurring_item_delete', {
        recurring_item_id: original!.id,
        idempotency_key: key,
        requestState: pending.result.structuredContent.requestState,
      }, 7658);

      expect(rejected.result.isError).toBe(true);
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM recurring_items WHERE id = ?').bind(original!.id).first<{ count: number }>())?.count).toBe(1);
    });

    it('updates an already-done plan without requiring its historical operation to mirror the edited plan', async () => {
      const planned = await env.DB.prepare(
        `INSERT INTO planned_items (date, title, amount_minor, currency, account_id, category, done)
         VALUES ('2026-09-14', 'Old planned title', -500, 'EUR', ?, 'Software', 1) RETURNING id`,
      ).bind(accountId).first<{ id: number }>();
      await env.DB.prepare(
        `INSERT INTO operations (date, account_id, kind, item, category, amount_minor, source, planned_item_id)
         VALUES ('2026-09-14', ?, 'expense', 'Historical fact', 'Software', -500, 'planned', ?)`,
      ).bind(accountId, planned!.id).run();

      const completed = await confirm('planned_item_update', {
        planned_item_id: planned!.id, title: 'Edited planned title', done: true,
      }, 'idem-ale-7-done-edit-independent-fact', 7659);

      expect(completed.result.structuredContent.planned_item.title).toBe('Edited planned title');
      expect(completed.result.structuredContent.operation).toBeUndefined();
      expect((await env.DB.prepare('SELECT item FROM operations WHERE planned_item_id = ?').bind(planned!.id).first<{ item: string }>())?.item).toBe('Historical fact');
    });

    it('accepts repeated done=true after the linked operation was independently corrected', async () => {
      const planned = await env.DB.prepare(
        `INSERT INTO planned_items (date, title, amount_minor, currency, account_id, category, done)
         VALUES ('2026-09-15', 'Stable planned', -600, 'EUR', ?, 'Software', 1) RETURNING id`,
      ).bind(accountId).first<{ id: number }>();
      await env.DB.prepare(
        `INSERT INTO operations (date, account_id, kind, item, category, amount_minor, source, planned_item_id)
         VALUES ('2026-09-16', ?, 'expense', 'Corrected fact', 'Other', -700, 'planned', ?)`,
      ).bind(accountId, planned!.id).run();

      const completed = await confirm('planned_item_update', {
        planned_item_id: planned!.id, done: true,
      }, 'idem-ale-7-done-repeat-independent-fact', 7661);

      expect(completed.result.structuredContent.planned_item.done).toBe(true);
      expect(completed.result.structuredContent.operation).toBeUndefined();
      expect((await env.DB.prepare('SELECT item FROM operations WHERE planned_item_id = ?').bind(planned!.id).first<{ item: string }>())?.item).toBe('Corrected fact');
    });

    it('allows only one close for the same recurring period across different idempotency keys', async () => {
      const recurring = await env.DB.prepare(
        `INSERT INTO recurring_items (title, amount_minor, currency, account_id, category, frequency, interval_count, day_of_month, month_of_year, next_due_date, end_date, active)
         VALUES ('Concurrent recurring', -2000, 'EUR', ?, 'Software', 'monthly', 1, 1, NULL, '2026-09-01', NULL, 1)
         RETURNING id`,
      ).bind(accountId).first<{ id: number }>();
      const concurrentClose = {
        recurring_item_id: recurring!.id,
        date: '2026-09-01',
        amount_minor: -2000,
        account_id: accountId,
        item: 'Concurrent recurring',
        category: 'Software',
      };
      const firstPending = await callWrite('recurring_item_close_period', {
        ...concurrentClose, auto_confirm: false, idempotency_key: 'idem-ale-7-concurrent-a',
      }, 766);
      const secondPending = await callWrite('recurring_item_close_period', {
        ...concurrentClose, auto_confirm: false, idempotency_key: 'idem-ale-7-concurrent-b',
      }, 767);
      const [first, second] = await Promise.all([
        callWrite('recurring_item_close_period', {
          ...concurrentClose,
          idempotency_key: 'idem-ale-7-concurrent-a',
          requestState: firstPending.result.structuredContent.requestState,
        }, 768),
        callWrite('recurring_item_close_period', {
          ...concurrentClose,
          idempotency_key: 'idem-ale-7-concurrent-b',
          requestState: secondPending.result.structuredContent.requestState,
        }, 769),
      ]);
      expect([first, second].filter((result) => result.result.isError !== true)).toHaveLength(1);
      expect([first, second].filter((result) => result.result.isError === true)).toHaveLength(1);
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM recurring_period_fulfillments').first<{ count: number }>())?.count).toBe(1);
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM operations WHERE recurring_item_id = ?').bind(recurring!.id).first<{ count: number }>())?.count).toBe(1);
      expect((await env.DB.prepare('SELECT balance_minor FROM accounts WHERE id = ?').bind(accountId).first<{ balance_minor: number }>())?.balance_minor).toBe(98000);
      expect((await env.DB.prepare('SELECT next_due_date FROM recurring_items WHERE id = ?').bind(recurring!.id).first<{ next_due_date: string }>())?.next_due_date).toBe('2026-10-01');

      // Deterministically simulate a stale reader with the previous anchor: the unique
      // closure must roll back the operation, the balance delta, and the update entirely.
      await env.DB.prepare("UPDATE recurring_items SET next_due_date = '2026-09-01' WHERE id = ?").bind(recurring!.id).run();
      const stalePending = await callWrite('recurring_item_close_period', {
        ...concurrentClose, auto_confirm: false, idempotency_key: 'idem-ale-7-stale-period',
      }, 770);
      const stale = await callWrite('recurring_item_close_period', {
        ...concurrentClose,
        idempotency_key: 'idem-ale-7-stale-period',
        requestState: stalePending.result.structuredContent.requestState,
      }, 771);
      expect(stale.result.isError).toBe(true);
      expect(stale.result.content[0].text).toMatch(/RECURRING_PERIOD_ALREADY_CLOSED|already closed/i);
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM recurring_period_fulfillments').first<{ count: number }>())?.count).toBe(1);
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM operations WHERE recurring_item_id = ?').bind(recurring!.id).first<{ count: number }>())?.count).toBe(1);
      expect((await env.DB.prepare('SELECT balance_minor FROM accounts WHERE id = ?').bind(accountId).first<{ balance_minor: number }>())?.balance_minor).toBe(98000);
    });

    it('expires an orphaned write claim into fail-closed UNCERTAIN instead of pretending it is still running', async () => {
      const key = 'idem-ale-7-stale-claim';
      await env.DB.prepare(
        `INSERT INTO mcp_audit_log (id, client_id, tool_name, status, result_summary, idempotency_key, created_at)
         VALUES (?, ?, 'recurring_item_add', 'pending', 'CLAIMED', ?, datetime('now', '-2 minutes'))`,
      ).bind(crypto.randomUUID(), clientId, key).run();
      const result = await callWrite('recurring_item_add', {
        title: 'Must not run', amount_minor: -2000, account_id: accountId,
        frequency: 'monthly', next_due_date: '2026-09-01', idempotency_key: key,
      }, 779);
      expect(result.result.isError).toBe(true);
      expect(result.result.content[0].text).toMatch(/claim expired/i);
      const audit = await env.DB.prepare('SELECT result_summary FROM mcp_audit_log WHERE idempotency_key = ?')
        .bind(key).first<{ result_summary: string }>();
      expect(audit?.result_summary).toMatch(/^UNCERTAIN:/);
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM recurring_items').first<{ count: number }>())?.count).toBe(0);
    });

    it('rejects unknown update field before MRTR and rejects recurring write without scope', async () => {
      const invalid = await callWrite('recurring_item_update', {
        recurring_item_id: 1, title: 'x', source: 'agent', idempotency_key: 'idem-ale-7-invalid',
      }, 770);
      expect(invalid.result.isError).toBe(true);
      expect(invalid.result.structuredContent.requestState).toBeUndefined();

      const req = new Request('http://localhost/mcp', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 771, method: 'tools/call', params: {
          name: 'recurring_item_add',
          arguments: { title: 'Denied', amount_minor: -2000, account_id: accountId, frequency: 'monthly', next_due_date: '2026-09-01', idempotency_key: 'idem-ale-7-no-scope' },
        } }),
      });
      const denied: any = await (await mcpApp.fetch(req, typedEnv, { props: { scopes: ['read'], clientId } } as any)).json();
      expect(denied.error.code).toBe(-32302);
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM recurring_items').first<{ count: number }>())?.count).toBe(0);
    });

    it('analytical 16/17 reject close_period and fulfill_existing before MRTR', async () => {
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO recurring_items
             (id, title, amount_minor, currency, account_id, category, frequency, interval_count,
              day_of_month, month_of_year, next_due_date, end_date, active)
           VALUES (16, 'Продукты', -1000, 'EUR', ?, 'Продукты', 'daily', 1, NULL, NULL, '2026-09-20', NULL, 1)`,
        ).bind(accountId),
        env.DB.prepare(
          `INSERT INTO recurring_items
             (id, title, amount_minor, currency, account_id, category, frequency, interval_count,
              day_of_month, month_of_year, next_due_date, end_date, active)
           VALUES (17, 'Ежедневные', -1000, 'EUR', ?, 'Food', 'daily', 1, NULL, NULL, '2026-09-20', NULL, 1)`,
        ).bind(accountId),
      ]);
      await seedTestRecurringPolicies(env.DB, [16, 17]);
      for (const [name, args, key] of [
        ['recurring_item_close_period', { recurring_item_id: 16 }, 'idem-565-analytical-close-16'],
        ['recurring_item_close_period', { recurring_item_id: 17 }, 'idem-565-analytical-close-17'],
        ['recurring_item_fulfill_existing', {
          recurring_item_id: 16, period_due_date: '2026-09-20', operation_ids: [1],
        }, 'idem-565-analytical-fulfill-16'],
      ] as const) {
        const result = await callWrite(name, { ...args, idempotency_key: key }, 782);
        expect(result.result.isError, name).toBe(true);
        expect(result.result.structuredContent.requestState, name).toBeUndefined();
        expect(result.result.content[0].text).toMatch(/skip_period/i);
      }
      expect((await env.DB.prepare('SELECT next_due_date FROM recurring_items WHERE id = 16')
        .first<{ next_due_date: string }>())?.next_due_date).toBe('2026-09-20');
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM operations').first<{ count: number }>())?.count).toBe(0);
    });

    it('fails before MRTR for nonexistent recurring item on every mutation route', async () => {
      for (const [name, args, key] of [
        ['recurring_item_update', { recurring_item_id: 999999, title: 'missing' }, 'idem-ale-7-missing-update'],
        ['recurring_item_delete', { recurring_item_id: 999999 }, 'idem-ale-7-missing-delete'],
        ['recurring_item_skip_period', { recurring_item_id: 999999 }, 'idem-ale-7-missing-skip'],
        ['recurring_item_close_period', { recurring_item_id: 999999 }, 'idem-ale-7-missing-close'],
        ['recurring_item_cancel_period_fulfillment', { recurring_item_id: 999999, period_due_date: '2026-09-20' }, 'idem-565-missing-cancel'],
      ] as const) {
        const result = await callWrite(name, { ...args, idempotency_key: key }, 780);
        expect(result.result.isError, name).toBe(true);
        expect(result.result.structuredContent.requestState, name).toBeUndefined();
      }
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM recurring_items').first<{ count: number }>())?.count).toBe(0);
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM operations').first<{ count: number }>())?.count).toBe(0);
    });

    it('rejects an idempotency key previously completed by another tool', async () => {
      const key = 'idem-ale-7-cross-tool';
      await confirm('recurring_item_add', {
        title: 'First tool wins', amount_minor: -2000, account_id: accountId, frequency: 'monthly', next_due_date: '2026-09-01',
      }, key, 790);
      const collision = await callWrite('planned_item_add', {
        date: '2026-09-02', title: 'Must not be created', amount_minor: -100, account_id: accountId, idempotency_key: key,
      }, 792);
      expect(collision.result.isError).toBe(true);
      expect(collision.result.content[0].text).toContain('recurring_item_add');
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM planned_items').first<{ count: number }>())?.count).toBe(0);
    });

    it('keeps plan, operation and balance unchanged when done=true violates account currency', async () => {
      const usdPlan = await env.DB.prepare(
        `INSERT INTO planned_items (date, title, amount_minor, currency, account_id, category, done)
         VALUES ('2026-09-05', 'USD plan', -3000, 'USD', ?, 'Software', 0) RETURNING id`,
      ).bind(accountId).first<{ id: number }>();
      const pending = await callWrite('planned_item_update', {
        planned_item_id: usdPlan!.id, done: true, auto_confirm: false, idempotency_key: 'idem-ale-7-currency-refusal',
      }, 800);
      expect(pending.result.structuredContent.resultType).toBe('input_required');
      const refused = await callWrite('planned_item_update', {
        planned_item_id: usdPlan!.id, done: true, idempotency_key: 'idem-ale-7-currency-refusal',
        requestState: pending.result.structuredContent.requestState,
      }, 801);
      expect(refused.result.isError).toBe(true);
      expect(refused.result.content[0].text).toMatch(/PLANNED_CURRENCY_MISMATCH|currency matches the account currency/i);
      expect((await env.DB.prepare('SELECT done FROM planned_items WHERE id = ?').bind(usdPlan!.id).first<{ done: number }>())?.done).toBe(0);
      expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM operations WHERE planned_item_id = ?').bind(usdPlan!.id).first<{ count: number }>())?.count).toBe(0);
      expect((await env.DB.prepare('SELECT balance_minor FROM accounts WHERE id = ?').bind(accountId).first<{ balance_minor: number }>())?.balance_minor).toBe(100000);
    });
  });

  describe('ALE-5: operation_update and operation_delete via MCP write tools', () => {
    let eurAccountId: number;
    let usdAccountId: number;

    beforeEach(async () => {
      const eur = await env.DB.prepare(
        `INSERT INTO accounts (name, currency, balance_minor, sort, archived, owner, country, balance_updated_at)
         VALUES ('EUR счёт', 'EUR', 99000, 100, 0, 'Alex', 'RS', '2026-08-15T12:00:00Z')
         RETURNING id`
      ).first<{ id: number }>();
      eurAccountId = eur!.id;

      const usd = await env.DB.prepare(
        `INSERT INTO accounts (name, currency, balance_minor, sort, archived, owner, country, balance_updated_at)
         VALUES ('USD счёт', 'USD', 50000, 101, 0, 'Alex', 'US', '2026-08-15T12:00:00Z')
         RETURNING id`
      ).first<{ id: number }>();
      usdAccountId = usd!.id;
    });

    async function seedOperation(overrides: Record<string, unknown> = {}) {
      const values = {
        date: '2026-08-15',
        account_id: eurAccountId,
        kind: 'expense',
        store: 'Старый магазин',
        item: 'Старая покупка',
        category: 'Старая категория',
        subcategory: 'Старая подкатегория',
        amount_minor: -1000,
        source: 'manual',
        ...overrides,
      } as any;
      const row = await env.DB.prepare(
        `INSERT INTO operations (date, account_id, kind, store, item, category, subcategory, amount_minor, source)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING id`
      ).bind(
        values.date,
        values.account_id,
        values.kind,
        values.store,
        values.item,
        values.category,
        values.subcategory,
        values.amount_minor,
        values.source
      ).first<{ id: number }>();
      return row!.id;
    }

    async function callWrite(name: string, args: Record<string, unknown>, id = 4050) {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name, arguments: args }
        })
      });
      const res = await mcpApp.fetch(req, typedEnv, { props: { scopes: ['read', 'write'], clientId } } as any);
      return res.json() as Promise<any>;
    }

    it('operation_update: the MRTR first call does not write; the second call updates via the backend API and the audit is success', async () => {
      const operationId = await seedOperation();
      const idempotencyKey = 'idem-ale-5-update-happy';

      const body1 = await callWrite('operation_update', {
        operation_id: operationId,
        item: 'Новая покупка',
        store: 'Новый магазин',
        category: 'Новая категория',
        subcategory: 'Новая подкатегория',
        amount_minor: -1500,
        auto_confirm: false,
        idempotency_key: idempotencyKey
      }, 4051);

      expect(body1.result.structuredContent.resultType).toBe('input_required');
      expect(body1.result.structuredContent.written).toBe(false);
      expect(body1.result.structuredContent.tool).toBe('operation_update');
      expect(body1.result.structuredContent.arguments.operation_id).toBe(operationId);

      const before = await env.DB.prepare('SELECT item, amount_minor FROM operations WHERE id = ?')
        .bind(operationId).first<{ item: string; amount_minor: number }>();
      expect(before?.item).toBe('Старая покупка');
      expect(before?.amount_minor).toBe(-1000);

      const body2 = await callWrite('operation_update', {
        operation_id: operationId,
        idempotency_key: idempotencyKey,
        requestState: body1.result.structuredContent.requestState
      }, 4052);

      expect(body2.result.isError).toBeUndefined();
      expect(body2.result.structuredContent.resultType).toBe('complete');
      expect(body2.result.structuredContent.written).toBe(true);
      expect(body2.result.structuredContent.operation.id).toBe(operationId);
      expect(body2.result.structuredContent.operation.item).toBe('Новая покупка');
      expect(body2.result.structuredContent.operation.amount_minor).toBe(-1500);
      expect(body2.result.structuredContent.operation.source).toBe('manual');

      const account = await env.DB.prepare('SELECT balance_minor FROM accounts WHERE id = ?')
        .bind(eurAccountId).first<{ balance_minor: number }>();
      expect(account?.balance_minor).toBe(98500);

      const audit = await env.DB.prepare('SELECT status, tool_name FROM mcp_audit_log WHERE idempotency_key = ?')
        .bind(idempotencyKey).first<{ status: string; tool_name: string }>();
      expect(audit?.status).toBe('success');
      expect(audit?.tool_name).toBe('operation_update');
    });

    it('operation_update: happy path across several fields, and clearing nullable optional fields', async () => {
      const operationId = await seedOperation();
      const body1 = await callWrite('operation_update', {
        operation_id: operationId,
        date: '2026-08-16',
        store: null,
        category: null,
        subcategory: null,
        auto_confirm: false,
        idempotency_key: 'idem-ale-5-update-nullable'
      }, 4053);
      const body2 = await callWrite('operation_update', {
        operation_id: operationId,
        idempotency_key: 'idem-ale-5-update-nullable',
        requestState: body1.result.structuredContent.requestState
      }, 4054);

      expect(body2.result.isError).toBeUndefined();
      expect(body2.result.structuredContent.operation.date).toBe('2026-08-16');
      expect(body2.result.structuredContent.operation.store).toBeNull();
      expect(body2.result.structuredContent.operation.category).toBeNull();
      expect(body2.result.structuredContent.operation.subcategory).toBeNull();
    });

    it('operation_add and operation_update accept comment, receipt_url, and fiscal_receipt_id', async () => {
      const purs = 'https://suf.purs.gov.rs/v/?vl=abc';
      const add1 = await callWrite('operation_add', {
        date: '2026-08-15',
        account_id: eurAccountId,
        kind: 'expense',
        item: 'Пекарня',
        amount_minor: -500,
        comment: 'QR с чека',
        receipt_url: purs,
        fiscal_receipt_id: 'PFR-BAKERY-1',
        auto_confirm: false,
        idempotency_key: 'idem-557-add-pfr',
      }, 5571);
      const add2 = await callWrite('operation_add', {
        idempotency_key: 'idem-557-add-pfr',
        requestState: add1.result.structuredContent.requestState,
      }, 5572);
      expect(add2.result.structuredContent.operation.comment).toBe('QR с чека');
      expect(add2.result.structuredContent.operation.receipt_url).toBe(purs);
      expect(add2.result.structuredContent.operation.fiscal_receipt_id).toBe('PFR-BAKERY-1');

      const operationId = add2.result.structuredContent.operation.id;
      const upd1 = await callWrite('operation_update', {
        operation_id: operationId,
        comment: null,
        receipt_url: 'https://example.com/fiscal',
        fiscal_receipt_id: null,
        auto_confirm: false,
        idempotency_key: 'idem-557-upd-pfr',
      }, 5573);
      const upd2 = await callWrite('operation_update', {
        operation_id: operationId,
        idempotency_key: 'idem-557-upd-pfr',
        requestState: upd1.result.structuredContent.requestState,
      }, 5574);
      expect(upd2.result.structuredContent.operation.comment).toBeNull();
      expect(upd2.result.structuredContent.operation.receipt_url).toBe('https://example.com/fiscal');
      expect(upd2.result.structuredContent.operation.fiscal_receipt_id).toBeNull();

      const rejected = await callWrite('operation_add', {
        date: '2026-08-15',
        account_id: eurAccountId,
        kind: 'expense',
        item: 'Плохой URL',
        amount_minor: -100,
        receipt_url: 'javascript:alert(1)',
        idempotency_key: 'idem-557-bad-url',
      }, 5575);
      expect(rejected.result.isError).toBe(true);
      expect(rejected.result.structuredContent.error).toContain('receipt_url');
    });

    it('same-PFR multi-line operation_add succeeds; exact line is 409 ValidationError, not UNCERTAIN', async () => {
      const pfr = 'JDEKKL35-GESE6HO0-136069';
      const receiptUrl = 'https://suf.purs.gov.rs/v/?vl=corner-cafe-multiline';
      const lines = [
        { item: 'Espresso', amount_minor: -25000, key: 'idem-574-line-1' },
        { item: 'Croissant', amount_minor: -18000, key: 'idem-574-line-2' },
        { item: 'Water', amount_minor: -4000, key: 'idem-574-line-3' },
      ];
      const writtenIds: number[] = [];

      for (const [index, line] of lines.entries()) {
        const pending = await callWrite('operation_add', {
          date: '2026-09-20',
          account_id: eurAccountId,
          kind: 'expense',
          item: line.item,
          store: 'Corner Cafe',
          amount_minor: line.amount_minor,
          receipt_url: receiptUrl,
          fiscal_receipt_id: pfr,
          auto_confirm: false,
          idempotency_key: line.key,
        }, 5740 + index * 2);
        expect(pending.result.structuredContent.resultType, line.item).toBe('input_required');
        const complete = await callWrite('operation_add', {
          date: '2026-09-20',
          account_id: eurAccountId,
          kind: 'expense',
          item: line.item,
          store: 'Corner Cafe',
          amount_minor: line.amount_minor,
          receipt_url: receiptUrl,
          fiscal_receipt_id: pfr,
          idempotency_key: line.key,
          requestState: pending.result.structuredContent.requestState,
        }, 5741 + index * 2);
        expect(complete.result.isError, JSON.stringify(complete.result)).toBeUndefined();
        expect(complete.result.structuredContent.written).toBe(true);
        expect(complete.result.structuredContent.operation.fiscal_receipt_id).toBe(pfr);
        writtenIds.push(complete.result.structuredContent.operation.id);
      }

      expect(writtenIds).toHaveLength(3);
      expect(new Set(writtenIds).size).toBe(3);
      expect((await env.DB.prepare(
        'SELECT COUNT(*) AS count FROM operations WHERE fiscal_receipt_id = ?',
      ).bind(pfr).first<{ count: number }>())?.count).toBe(3);

      const dupPending = await callWrite('operation_add', {
        date: '2026-09-20',
        account_id: eurAccountId,
        kind: 'expense',
        item: 'Espresso',
        store: 'Corner Cafe',
        amount_minor: -25000,
        receipt_url: receiptUrl,
        fiscal_receipt_id: pfr,
        auto_confirm: false,
        idempotency_key: 'idem-574-dup-espresso',
      }, 5750);
      expect(dupPending.result.structuredContent.resultType).toBe('input_required');
      const duplicate = await callWrite('operation_add', {
        date: '2026-09-20',
        account_id: eurAccountId,
        kind: 'expense',
        item: 'Espresso',
        store: 'Corner Cafe',
        amount_minor: -25000,
        receipt_url: receiptUrl,
        fiscal_receipt_id: pfr,
        idempotency_key: 'idem-574-dup-espresso',
        requestState: dupPending.result.structuredContent.requestState,
      }, 5751);

      expect(duplicate.result.isError).toBe(true);
      expect(duplicate.result.structuredContent.error).toContain('DUPLICATE_EXPENSE');
      expect(duplicate.result.structuredContent.error).toContain(String(writtenIds[0]));
      expect(duplicate.result.structuredContent.error).not.toMatch(/UNCERTAIN/i);

      const claim = await env.DB.prepare(
        'SELECT status, result_summary FROM mcp_audit_log WHERE idempotency_key = ?',
      ).bind('idem-574-dup-espresso').first<{ status: string; result_summary: string | null }>();
      expect(claim).toBeNull();
      expect((await env.DB.prepare(
        `SELECT COUNT(*) AS count FROM mcp_audit_log WHERE result_summary LIKE 'UNCERTAIN:%'`,
      ).first<{ count: number }>())?.count).toBe(0);

      const nextPending = await callWrite('operation_add', {
        date: '2026-09-20',
        account_id: eurAccountId,
        kind: 'expense',
        item: 'Tea',
        store: 'Corner Cafe',
        amount_minor: -6000,
        receipt_url: receiptUrl,
        fiscal_receipt_id: pfr,
        idempotency_key: 'idem-574-line-4',
      }, 5752);
      const nextComplete = await callWrite('operation_add', {
        date: '2026-09-20',
        account_id: eurAccountId,
        kind: 'expense',
        item: 'Tea',
        store: 'Corner Cafe',
        amount_minor: -6000,
        receipt_url: receiptUrl,
        fiscal_receipt_id: pfr,
        idempotency_key: 'idem-574-line-4',
        requestState: nextPending.result.structuredContent.requestState,
      }, 5753);
      expect(nextComplete.result.isError, JSON.stringify(nextComplete.result)).toBeUndefined();
      expect((await env.DB.prepare(
        'SELECT COUNT(*) AS count FROM operations WHERE fiscal_receipt_id = ?',
      ).bind(pfr).first<{ count: number }>())?.count).toBe(4);
    });

    it('operation_add auto_confirm accepts a distinct delivery fee and still rejects a real duplicate', async () => {
      const rsd = await env.DB.prepare(
        `INSERT INTO accounts (name, currency, balance_minor, sort, archived, owner, country, balance_updated_at)
         VALUES ('RSD synthetic', 'RSD', 500000, 120, 0, 'Alex', 'RS', '2026-10-06T12:00:00Z')
         RETURNING id`,
      ).first<{ id: number }>();
      const accountId = rsd!.id;
      const seller = {
        date: '2026-10-06',
        account_id: accountId,
        kind: 'expense',
        store: 'Apoteka Synth',
        category: 'Pharmacy',
        comment: 'Delivery order SYNTH77',
        fiscal_receipt_id: 'SYNTH-PFR-SELLER-001',
        receipt_url: 'https://receipts.example.test/seller/synth-001',
        auto_confirm: true,
      };
      const goodsA = await callWrite('operation_add', {
        ...seller, item: 'Goods A', amount_minor: -18900, idempotency_key: 'idem-fee-goods-a',
      }, 5801);
      expect(goodsA.result.isError, JSON.stringify(goodsA.result)).toBeUndefined();
      expect(goodsA.result.structuredContent.written).toBe(true);
      const goodsAId = goodsA.result.structuredContent.operation.id as number;

      const goodsB = await callWrite('operation_add', {
        ...seller, item: 'Goods B', amount_minor: -79900, idempotency_key: 'idem-fee-goods-b',
      }, 5802);
      expect(goodsB.result.isError, JSON.stringify(goodsB.result)).toBeUndefined();

      const feeArgs = {
        date: '2026-10-06',
        account_id: accountId,
        kind: 'expense',
        item: 'Delivery fee',
        store: 'Wolt d.o.o.',
        category: 'Cafe',
        subcategory: 'Delivery',
        amount_minor: -8398,
        comment: 'Wolt order SYNTH77',
        fiscal_receipt_id: 'SYNTH-PFR-COURIER-002',
        receipt_url: 'https://receipts.example.test/courier/synth-002',
        auto_confirm: true,
        idempotency_key: 'idem-fee-courier-001',
      };
      const fee = await callWrite('operation_add', feeArgs, 5803);
      expect(fee.result.isError, JSON.stringify(fee.result)).toBeUndefined();
      expect(fee.result.structuredContent.written).toBe(true);
      expect(fee.result.structuredContent.resultType).toBe('complete');
      const feeId = fee.result.structuredContent.operation.id as number;
      expect(feeId).not.toBe(goodsAId);
      expect(fee.result.structuredContent.operation.amount_minor).toBe(-8398);

      const replay = await callWrite('operation_add', feeArgs, 5804);
      expect(replay.result.isError, JSON.stringify(replay.result)).toBeUndefined();
      expect(replay.result.structuredContent.written).toBe(true);
      expect(replay.result.structuredContent.operation.id).toBe(feeId);
      expect((await env.DB.prepare(
        'SELECT COUNT(*) AS count FROM operations WHERE amount_minor = -8398',
      ).first<{ count: number }>())?.count).toBe(1);

      const sameLine = await callWrite('operation_add', {
        ...feeArgs,
        comment: 'posted again',
        idempotency_key: 'idem-fee-courier-dup-line',
      }, 5805);
      expect(sameLine.result.isError).toBe(true);
      expect(sameLine.result.structuredContent.error).toContain('DUPLICATE_EXPENSE');
      expect(sameLine.result.structuredContent.error).toContain(String(feeId));

      const sameFingerprint = await callWrite('operation_add', {
        date: '2026-10-06',
        account_id: accountId,
        kind: 'expense',
        item: 'Relabeled fee',
        store: 'Wolt d.o.o.',
        amount_minor: -8398,
        fiscal_receipt_id: 'SYNTH-PFR-OTHER-003',
        receipt_url: 'https://receipts.example.test/courier/synth-003',
        auto_confirm: true,
        idempotency_key: 'idem-fee-courier-dup-fingerprint',
      }, 5806);
      expect(sameFingerprint.result.isError).toBe(true);
      expect(sameFingerprint.result.structuredContent.error).toContain('DUPLICATE_EXPENSE');

      const goodsAgain = await callWrite('operation_add', {
        ...seller,
        item: 'Goods A',
        amount_minor: -18900,
        idempotency_key: 'idem-fee-goods-a-dup',
      }, 5807);
      expect(goodsAgain.result.isError).toBe(true);
      expect(goodsAgain.result.structuredContent.error).toContain('DUPLICATE_EXPENSE');
      expect(goodsAgain.result.structuredContent.error).toContain(String(goodsAId));
      expect((await env.DB.prepare(
        'SELECT COUNT(*) AS count FROM operations WHERE account_id = ?',
      ).bind(accountId).first<{ count: number }>())?.count).toBe(3);
    });

    it('operation_update: unknown/system fields are rejected with an explicit error before MRTR', async () => {
      const operationId = await seedOperation();
      const body = await callWrite('operation_update', {
        operation_id: operationId,
        item: 'Попытка',
        source: 'agent',
        receipt_id: 123,
        unexpected_field: true,
        idempotency_key: 'idem-ale-5-update-system'
      }, 4055);

      expect(body.result.isError).toBe(true);
      expect(body.result.structuredContent.error).toContain('Allowed fields');
      expect(body.result.structuredContent.error).toContain('source');
      expect(body.result.structuredContent.requestState).toBeUndefined();
    });

    it('operation_update: not found and a validation error return an actionable error, not 500', async () => {
      const notFound = await callWrite('operation_update', {
        operation_id: 999999,
        item: 'Нет строки',
        idempotency_key: 'idem-ale-5-update-not-found'
      }, 4056);
      expect(notFound.result.isError).toBe(true);
      expect(notFound.result.structuredContent.error).toMatch(/not found/i);

      const operationId = await seedOperation();
      const invalid = await callWrite('operation_update', {
        operation_id: operationId,
        account_id: usdAccountId,
        idempotency_key: 'idem-ale-5-update-validation'
      }, 4057);
      expect(invalid.result.isError).toBe(true);
      expect(invalid.result.structuredContent.error).toContain('amount_minor');
    });

    it('operation_delete: the MRTR first call does not write; the second call deletes via the backend API, returns a snapshot, and the audit is success', async () => {
      const operationId = await seedOperation();
      const idempotencyKey = 'idem-ale-5-delete-happy';

      const body1 = await callWrite('operation_delete', {
        operation_id: operationId,
        idempotency_key: idempotencyKey
      }, 4058);

      expect(body1.result.structuredContent.resultType).toBe('input_required');
      expect(body1.result.structuredContent.written).toBe(false);
      expect(body1.result.structuredContent.tool).toBe('operation_delete');

      const existsBefore = await env.DB.prepare('SELECT COUNT(*) as count FROM operations WHERE id = ?')
        .bind(operationId).first<{ count: number }>();
      expect(existsBefore?.count).toBe(1);

      const body2 = await callWrite('operation_delete', {
        operation_id: operationId,
        idempotency_key: idempotencyKey,
        requestState: body1.result.structuredContent.requestState
      }, 4059);

      expect(body2.result.isError).toBeUndefined();
      expect(body2.result.structuredContent.resultType).toBe('complete');
      expect(body2.result.structuredContent.written).toBe(true);
      expect(body2.result.structuredContent.success).toBe(true);
      expect(body2.result.structuredContent.operation_id).toBe(operationId);
      expect(body2.result.structuredContent.deleted_operation.item).toBe('Старая покупка');

      const existsAfter = await env.DB.prepare('SELECT COUNT(*) as count FROM operations WHERE id = ?')
        .bind(operationId).first<{ count: number }>();
      expect(existsAfter?.count).toBe(0);
      const account = await env.DB.prepare('SELECT balance_minor FROM accounts WHERE id = ?')
        .bind(eurAccountId).first<{ balance_minor: number }>();
      expect(account?.balance_minor).toBe(100000);

      const audit = await env.DB.prepare('SELECT status, tool_name FROM mcp_audit_log WHERE idempotency_key = ?')
        .bind(idempotencyKey).first<{ status: string; tool_name: string }>();
      expect(audit?.status).toBe('success');
      expect(audit?.tool_name).toBe('operation_delete');
    });

    it('operation_delete: deleting again, or a missing operation, returns a stable error', async () => {
      const body = await callWrite('operation_delete', {
        operation_id: 999999,
        idempotency_key: 'idem-ale-5-delete-not-found'
      }, 4060);
      expect(body.result.isError).toBe(true);
      expect(body.result.structuredContent.error).toMatch(/not found/i);
    });

    it('operation_update without the write scope is rejected with a permission error', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 4061,
          method: 'tools/call',
          params: {
            name: 'operation_update',
            arguments: { operation_id: 1, item: 'x', idempotency_key: 'idem-no-write' }
          }
        })
      });
      const body: any = await (await mcpApp.fetch(req, typedEnv, { props: { scopes: ['read'], clientId } } as any)).json();
      expect(body.error.code).toBe(-32302);
      expect(body.error.message).toContain('"write" scope required');
    });
  });


  describe('MCP Apps & UI Resources (SEP-1865)', () => {
    it('forecast_get tool includes _meta.ui with a link to ui://pulse', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 60, method: 'tools/list', params: {} })
      });

      const ctx = { props: { scopes: ['read'], clientId } };
      const res = await mcpApp.fetch(req, typedEnv, ctx as any);
      const body: any = await res.json();

      expect(body.jsonrpc).toBe('2.0');
      const forecastTool = body.result.tools.find((t: any) => t.name === 'forecast_get');
      expect(forecastTool).toBeDefined();
      expect(forecastTool._meta).toBeDefined();
      expect(forecastTool._meta.ui).toBeDefined();
      expect(forecastTool._meta.ui.resourceUri).toBe('ui://pulse');
      expect(forecastTool._meta['ui/resourceUri']).toBe('ui://pulse');
      expect(forecastTool._meta.ui.visibility).toEqual(['model', 'app']);
    });

    it('resources/list without a scope rejects; with write it returns confirm, not Pulse', async () => {
      const emptyReq = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 61, method: 'resources/list', params: {} })
      });
      const denied: any = await (await mcpApp.fetch(emptyReq, typedEnv, { props: { scopes: [], clientId } } as any)).json();
      expect(denied.error).toBeDefined();
      expect(denied.error.code).toBe(-32302);

      const writeReq = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 61, method: 'resources/list', params: {} })
      });
      const writeOnly: any = await (await mcpApp.fetch(writeReq, typedEnv, { props: { scopes: ['write'], clientId } } as any)).json();
      expect(writeOnly.error).toBeUndefined();
      const uris = writeOnly.result.resources.map((r: any) => r.uri);
      expect(uris).toContain('ui://write-confirm');
      expect(uris).not.toContain('ui://pulse');
    });

    it('resources/list returns the UI resource list when the "read" scope is present', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 62, method: 'resources/list', params: {} })
      });

      const ctx = { props: { scopes: ['read'], clientId } };
      const res = await mcpApp.fetch(req, typedEnv, ctx as any);
      const body: any = await res.json();

      expect(body.jsonrpc).toBe('2.0');
      expect(body.result.resources).toBeDefined();
      expect(body.result.resources.length).toBeGreaterThan(0);
      const appResource = body.result.resources.find((r: any) => r.uri === 'ui://money-flow/app');
      expect(appResource).toBeDefined();
      expect(appResource.mimeType).toBe('text/html;profile=mcp-app');
      expect(appResource._meta.ui.prefersBorder).toBe(false);
      expect(appResource._meta.ui.csp).toEqual({ resourceDomains: [], connectDomains: [] });

      const pulseResource = body.result.resources.find((r: any) => r.uri === 'ui://pulse');
      expect(pulseResource).toBeDefined();
      expect(pulseResource.mimeType).toBe('text/html;profile=mcp-app');
      expect(pulseResource._meta.ui.prefersBorder).toBe(true);
      expect(pulseResource._meta.ui.csp).toEqual({ resourceDomains: [], connectDomains: [] });

      const analyticsResource = body.result.resources.find((r: any) => r.uri === 'ui://analytics');
      expect(analyticsResource).toBeDefined();
      expect(analyticsResource.mimeType).toBe('text/html;profile=mcp-app');
      expect(analyticsResource._meta.ui.prefersBorder).toBe(true);
      expect(analyticsResource._meta.ui.csp).toEqual({ resourceDomains: [], connectDomains: [] });
    });

    it('resources/read requires the "read" scope', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 63,
          method: 'resources/read',
          params: { uri: 'ui://pulse' }
        })
      });

      const ctx = { props: { scopes: [], clientId } };
      const res = await mcpApp.fetch(req, typedEnv, ctx as any);
      const body: any = await res.json();

      expect(body.error).toBeDefined();
      expect(body.error.code).toBe(-32302);
    });

    it('resources/read returns app.html from ASSETS for ui://money-flow/app, ui://pulse, and ui://analytics', async () => {
      const requestedPaths: string[] = [];
      const mockAppHtml = '<!DOCTYPE html><html lang="en"><body><div id="root"></div><!-- money-flow-app --></body></html>';
      const envWithAppAsset = {
        ...typedEnv,
        ASSETS: {
          fetch: async (r: Request) => {
            requestedPaths.push(new URL(r.url).pathname);
            return new Response(mockAppHtml, { status: 200, headers: { 'Content-Type': 'text/html' } });
          },
        } as unknown as Fetcher,
      };

      for (const uri of ['ui://money-flow/app', 'ui://pulse', 'ui://analytics']) {
        const req = new Request('http://localhost/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 64,
            method: 'resources/read',
            params: { uri }
          })
        });

        const res = await mcpApp.fetch(req, envWithAppAsset, { props: { scopes: ['read'], clientId } } as any);
        const body: any = await res.json();

        expect(body.jsonrpc).toBe('2.0');
        expect(body.result.contents).toHaveLength(1);
        const content = body.result.contents[0];
        expect(content.uri).toBe(uri);
        expect(content.mimeType).toBe('text/html;profile=mcp-app');
        expect(content.text).toBe(mockAppHtml);
        expect(content._meta?.ui?.csp).toEqual({ resourceDomains: [], connectDomains: [] });
        expect(content._meta?.ui?.prefersBorder).toBe(uri !== 'ui://money-flow/app');
      }
      expect(requestedPaths).toEqual(['/mcp-apps/app.html', '/mcp-apps/app.html', '/mcp-apps/app.html']);
    });

    it('money_flow_open exposes Antigravity entrypoints and hydrates pulse/analytics, while app_bootstrap and app_locale_get serve read payloads', async () => {
      await env.DB.prepare(
        `INSERT INTO settings (key, value) VALUES ('base_currency', 'EUR') ON CONFLICT(key) DO UPDATE SET value = 'EUR'`
      ).run();
      await env.DB.prepare(
        `INSERT INTO accounts (id, name, owner, country, currency, balance_minor, balance_updated_at) VALUES (1, 'Main EUR', 'Alex', 'MNE', 'EUR', 100000, '2026-08-10T12:00:00Z')`
      ).run();

      const initReq = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 641, method: 'initialize', params: { protocolVersion: '2026-07-28' } })
      });
      const initBody: any = await (await mcpApp.fetch(initReq, typedEnv, { props: { scopes: ['read'], clientId } } as any)).json();
      expect(initBody.result.capabilities?.extensions?.['io.modelcontextprotocol/ui']).toEqual({
        mimeTypes: ['text/html;profile=mcp-app'],
      });
      expect(initBody.result.instructions).toContain('money_flow_open');

      const listReq = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 642, method: 'tools/list', params: {} })
      });
      const listBody: any = await (await mcpApp.fetch(listReq, typedEnv, { props: { scopes: ['read'], clientId } } as any)).json();
      const openTool = listBody.result.tools.find((t: any) => t.name === 'money_flow_open');
      expect(openTool._meta.ui.resourceUri).toBe('ui://money-flow/app');
      expect(openTool._meta['ui/resourceUri']).toBe('ui://money-flow/app');
      expect(openTool._meta['openai/outputTemplate']).toBe('ui://money-flow/app');
      expect(openTool._meta['openai/widgetAccessible']).toBe(true);
      expect(openTool._meta['com.google.antigravity/ui']).toEqual({
        entrypoints: [
          { type: 'aux_pane', title: 'Money Flow' },
          { type: 'global', title: 'Money Flow' },
        ],
      });

      const openPulseReq = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 643, method: 'tools/call', params: { name: 'money_flow_open', arguments: {} } })
      });
      const openPulseBody: any = await (await mcpApp.fetch(openPulseReq, typedEnv, { props: { scopes: ['read'], clientId } } as any)).json();
      expect(openPulseBody.result.structuredContent.tab).toBe('pulse');
      expect(openPulseBody.result.structuredContent.app_origin).toBe('http://localhost');
      expect(openPulseBody.result.structuredContent.runtime_config).toBeDefined();
      expect(openPulseBody.result.structuredContent.forecast).toBeDefined();
      expect(openPulseBody.result._meta.ui.resourceUri).toBe('ui://money-flow/app');
      expect(openPulseBody.result._meta['ui/resourceUri']).toBe('ui://money-flow/app');

      const openAnalyticsReq = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 644, method: 'tools/call', params: { name: 'money_flow_open', arguments: { tab: 'analytics' } } })
      });
      const openAnalyticsBody: any = await (await mcpApp.fetch(openAnalyticsReq, typedEnv, { props: { scopes: ['read'], clientId } } as any)).json();
      expect(openAnalyticsBody.result.structuredContent.tab).toBe('analytics');
      expect(openAnalyticsBody.result.structuredContent.app_origin).toBe('http://localhost');
      expect(openAnalyticsBody.result.structuredContent.analytics).toBeDefined();

      const bootReq = new Request('https://custom.example.com/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Host: 'custom.example.com' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 645, method: 'tools/call', params: { name: 'app_bootstrap', arguments: {} } })
      });
      const bootBody: any = await (await mcpApp.fetch(bootReq, typedEnv, { props: { scopes: ['read'], clientId } } as any)).json();
      expect(bootBody.result.structuredContent.app_origin).toBe('https://custom.example.com');
      expect(bootBody.result.structuredContent.accounts.accounts).toHaveLength(1);
      expect(bootBody.result.structuredContent.forecast).toBeUndefined();

      const localeReq = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 646, method: 'tools/call', params: { name: 'app_locale_get', arguments: { locale: 'ru-RU' } } })
      });
      const localeBody: any = await (await mcpApp.fetch(localeReq, typedEnv, { props: { scopes: ['read'], clientId } } as any)).json();
      expect(localeBody.result.structuredContent.locale).toBe('ru');
      expect(localeBody.result.structuredContent.messages?.shell?.tabs?.pulse).toBe('Пульс');

      const fallbackLocaleReq = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 647, method: 'tools/call', params: { name: 'app_locale_get', arguments: { locale: 'ja-JP' } } })
      });
      const fallbackLocaleBody: any = await (await mcpApp.fetch(fallbackLocaleReq, typedEnv, { props: { scopes: ['read'], clientId } } as any)).json();
      expect(fallbackLocaleBody.result.structuredContent.locale).toBe('en');
      expect(bootBody.result.structuredContent.cron_schedule).toBeDefined();
    });

    it('attaches dual ui://money-flow/app inline bindings to all 9 domain list tools and executes Data read tools', async () => {
      const listReq = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 648, method: 'tools/list', params: {} })
      });
      const listBody: any = await (await mcpApp.fetch(listReq, typedEnv, { props: { scopes: ['read'], clientId } } as any)).json();

      for (const listToolName of [
        'operations_list',
        'accounts_list',
        'planned_items_list',
        'recurring_items_list',
        'fx_rates_list',
        'purchase_orders_list',
        'receipt_groups_list',
        'rule_sets_list',
        'template_list',
      ]) {
        const t = listBody.result.tools.find((item: any) => item.name === listToolName);
        expect(t, listToolName).toBeDefined();
        expect(t._meta?.ui?.resourceUri, listToolName).toBe('ui://money-flow/app');
        expect(t._meta?.['ui/resourceUri'], listToolName).toBe('ui://money-flow/app');
        expect(t._meta?.['openai/outputTemplate'], listToolName).toBe('ui://money-flow/app');
        expect(t._meta?.['openai/widgetAccessible'], listToolName).toBe(true);
      }

      for (const readToolName of ['accounts_list', 'operations_list']) {
        const callRes: any = await (await mcpApp.fetch(new Request('http://localhost/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 6481, method: 'tools/call', params: { name: readToolName, arguments: {} } })
        }), typedEnv, { props: { scopes: ['read'], clientId } } as any)).json();
        expect(callRes.result._meta?.ui?.resourceUri, readToolName).toBe('ui://money-flow/app');
        expect(callRes.result._meta?.['ui/resourceUri'], readToolName).toBe('ui://money-flow/app');
        expect(callRes.result._meta?.['openai/outputTemplate'], readToolName).toBe('ui://money-flow/app');
        expect(callRes.result._meta?.['openai/widgetAccessible'], readToolName).toBe(true);
      }

      // New S2a Data read tools + filtered operations_list
      const presetsRes: any = await (await mcpApp.fetch(new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 649, method: 'tools/call', params: { name: 'statement_import_presets', arguments: {} } })
      }), typedEnv, { props: { scopes: ['read'], clientId } } as any)).json();
      expect(presetsRes.result.isError).toBeUndefined();
      expect(presetsRes.result.structuredContent.limits).toBeDefined();

      const importsRes: any = await (await mcpApp.fetch(new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 650, method: 'tools/call', params: { name: 'statement_imports_list', arguments: {} } })
      }), typedEnv, { props: { scopes: ['read'], clientId } } as any)).json();
      expect(importsRes.result.structuredContent.batches).toEqual([]);

      const badBatchRes: any = await (await mcpApp.fetch(new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 651, method: 'tools/call', params: { name: 'statement_import_get', arguments: { batch_id: 0 } } })
      }), typedEnv, { props: { scopes: ['read'], clientId } } as any)).json();
      expect(badBatchRes.result.isError).toBe(true);

      const catRulesRes: any = await (await mcpApp.fetch(new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 652, method: 'tools/call', params: { name: 'category_rules_list', arguments: {} } })
      }), typedEnv, { props: { scopes: ['read'], clientId } } as any)).json();
      expect(catRulesRes.result.structuredContent.rules).toEqual([]);

      const filteredOpsRes: any = await (await mcpApp.fetch(new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 653,
          method: 'tools/call',
          params: { name: 'operations_list', arguments: { limit: 10, offset: 0, q: 'coffee', has_receipt: true } },
        }),
      }), typedEnv, { props: { scopes: ['read'], clientId } } as any)).json();
      expect(filteredOpsRes.result.isError).toBeUndefined();
      expect(filteredOpsRes.result.structuredContent.operations).toEqual([]);
    });

    it('exposes openai/widgetAccessible on app-used read/bootstrap/locale tools, excludes backup tools, and serves resources/templates/list', async () => {
      const readListRes: any = await (await mcpApp.fetch(new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 654, method: 'tools/list', params: {} }),
      }), typedEnv, { props: { scopes: ['read'], clientId } } as any)).json();

      for (const appOnlyTool of ['app_bootstrap', 'app_locale_get']) {
        const t = readListRes.result.tools.find((item: any) => item.name === appOnlyTool);
        expect(t, appOnlyTool).toBeDefined();
        expect(t._meta?.['openai/widgetAccessible'], appOnlyTool).toBe(true);
        expect(t._meta?.['openai/outputTemplate'], appOnlyTool).toBeUndefined();
        expect(t._meta?.ui, appOnlyTool).toEqual({ visibility: ['app'] });
      }

      for (const helperTool of [
        'config_runtime_get',
        'settings_get',
        'cron_schedule_get',
        'statement_import_presets',
        'category_rules_list',
        'rule_set_get',
        'purchase_order_get',
        'receipt_group_get',
      ]) {
        const t = readListRes.result.tools.find((item: any) => item.name === helperTool);
        expect(t, helperTool).toBeDefined();
        expect(t._meta?.['openai/widgetAccessible'], helperTool).toBe(true);
        expect(t._meta?.['openai/outputTemplate'], helperTool).toBeUndefined();
        expect(t._meta?.ui, helperTool).toBeUndefined();
      }

      const backupExportTool = readListRes.result.tools.find((item: any) => item.name === 'backup_export');
      expect(backupExportTool).toBeDefined();
      expect(backupExportTool._meta?.['openai/widgetAccessible']).toBeUndefined();

      const writeListRes: any = await (await mcpApp.fetch(new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 655, method: 'tools/list', params: {} }),
      }), typedEnv, { props: { scopes: ['write'], clientId } } as any)).json();
      const backupImportTool = writeListRes.result.tools.find((item: any) => item.name === 'backup_import');
      expect(backupImportTool).toBeDefined();
      expect(backupImportTool._meta?.['openai/widgetAccessible']).toBeUndefined();

      const tplRes: any = await (await mcpApp.fetch(new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 656, method: 'resources/templates/list', params: {} }),
      }), typedEnv, { props: { scopes: ['read'], clientId } } as any)).json();
      expect(tplRes.result).toEqual({ resourceTemplates: [] });

      const unauthTplRes: any = await (await mcpApp.fetch(new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 657, method: 'resources/templates/list', params: {} }),
      }), typedEnv, { props: { scopes: [], clientId } } as any)).json();
      expect(unauthTplRes.error?.code).toBe(-32302);
    });

    it('tools/call analytics_get returns analytics data', async () => {
      await env.DB.prepare(
        `INSERT INTO settings (key, value) VALUES ('base_currency', 'EUR') ON CONFLICT(key) DO UPDATE SET value = 'EUR'`
      ).run();
      await env.DB.prepare(
        `INSERT INTO accounts (id, name, owner, country, currency, balance_minor, balance_updated_at) VALUES (1, 'Main EUR', 'Alex', 'MNE', 'EUR', 100000, '2026-08-10T12:00:00Z')`
      ).run();
      await env.DB.prepare(
        `INSERT INTO operations (id, date, account_id, kind, item, amount_minor, category, source) 
         VALUES (1, '2026-08-10', 1, 'expense', 'Coffee', -350, 'Food', 'manual')`
      ).run();

      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 642,
          method: 'tools/call',
          params: {
            name: 'analytics_get',
            arguments: {
              start_date: '2026-08-01',
              end_date: '2026-08-31'
            }
          }
        })
      });

      const ctx = { props: { scopes: ['read'], clientId } };
      const res = await mcpApp.fetch(req, typedEnv, ctx as any);
      const body: any = await res.json();

      expect(body.jsonrpc).toBe('2.0');
      expect(body.result.structuredContent).toBeDefined();
      expect(body.result.structuredContent.stats.total_spent_minor).toBe(350);
      expect(body.result.structuredContent.categories[0].label).toBe('Food');
    });

    it('resources/read returns error 32602 for an unknown uri', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 65,
          method: 'resources/read',
          params: { uri: 'ui://unknown-resource' }
        })
      });

      const ctx = { props: { scopes: ['read'], clientId } };
      const res = await mcpApp.fetch(req, typedEnv, ctx as any);
      const body: any = await res.json();

      expect(body.error).toBeDefined();
      expect(body.error.code).toBe(-32602);
      expect(body.error.message).toContain('Resource not found');
    });
  });

  describe('structuredContent in every tools/call response', () => {
    let accountId: number;

    beforeEach(async () => {
      const acc = await env.DB.prepare(
        `INSERT INTO accounts (name, currency, balance_minor, sort, archived, owner, country, balance_updated_at)
         VALUES ('Тест', 'EUR', 100000, 100, 0, 'Alex', 'RS', '2026-08-15T12:00:00Z')
         RETURNING id`
      ).first<{ id: number }>();
      accountId = acc!.id;
    });

    it('fx_rate_set without requestState: 200, structuredContent is present, and the shape matches the schema (MRTR)', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 100,
          method: 'tools/call',
          params: {
            name: 'fx_rate_set',
            arguments: {
              auto_confirm: false,
              code: 'EUR',
              rate: 0.92,
              idempotency_key: 'idem-fx-324-1'
            }
          }
        })
      });

      const ctx = { props: { scopes: ['write'], clientId } };
      const res = await mcpApp.fetch(req, typedEnv, ctx as any);
      expect(res.status).toBe(200);
      const body: any = await res.json();

      expect(body.result.structuredContent.resultType).toBe('input_required');
      expect(body.result.requestState).toBeUndefined();
      // structuredContent is required by MCP 2025 — without it Gemini closes the transport
      expect(body.result.structuredContent).toBeDefined();
      expect(body.result.structuredContent.resultType).toBe('input_required');
      expect(body.result.structuredContent.requestState).toBeDefined();
      expect(typeof body.result.structuredContent.description).toBe('string');
    });

    it('operation_add without requestState: structuredContent is present (MRTR)', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 101,
          method: 'tools/call',
          params: {
            name: 'operation_add',
            arguments: {
              date: '2026-08-16',
              account_id: accountId,
              kind: 'expense',
              item: 'Кофе',
              amount_minor: -250,
              auto_confirm: false,
              idempotency_key: 'idem-op-324-1'
            }
          }
        })
      });

      const ctx = { props: { scopes: ['write'], clientId } };
      const res = await mcpApp.fetch(req, typedEnv, ctx as any);
      expect(res.status).toBe(200);
      const body: any = await res.json();

      expect(body.result.structuredContent.resultType).toBe('input_required');
      expect(body.result.structuredContent).toBeDefined();
      expect(body.result.structuredContent.resultType).toBe('input_required');
    });

    it('write tool: a validation error contains structuredContent', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 102,
          method: 'tools/call',
          params: {
            name: 'fx_rate_set',
            arguments: {
              code: 'TOOLONG',
              rate: 1.09,
              idempotency_key: 'idem-fx-324-err'
            }
          }
        })
      });

      const ctx = { props: { scopes: ['write'], clientId } };
      const res = await mcpApp.fetch(req, typedEnv, ctx as any);
      expect(res.status).toBe(200);
      const body: any = await res.json();

      expect(body.result.isError).toBe(true);
      expect(body.result.structuredContent).toBeDefined();
      expect(typeof body.result.structuredContent.error).toBe('string');
    });

    it('write tool: a missing idempotency_key contains structuredContent', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 103,
          method: 'tools/call',
          params: {
            name: 'fx_rate_set',
            arguments: { code: 'USD', rate: 1.09 }
          }
        })
      });

      const ctx = { props: { scopes: ['write'], clientId } };
      const res = await mcpApp.fetch(req, typedEnv, ctx as any);
      expect(res.status).toBe(200);
      const body: any = await res.json();

      expect(body.result.isError).toBe(true);
      expect(body.result.structuredContent).toBeDefined();
      expect(typeof body.result.structuredContent.error).toBe('string');
      expect(body.result.structuredContent.error).toContain('idempotency_key');
    });

    it('write tool: a malformed requestState contains structuredContent', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 104,
          method: 'tools/call',
          params: {
            name: 'fx_rate_set',
            arguments: {
              code: 'USD',
              rate: 1.09,
              idempotency_key: 'idem-fx-324-bad-state',
              requestState: 'notvalidbase64!!'
            }
          }
        })
      });

      const ctx = { props: { scopes: ['write'], clientId } };
      const res = await mcpApp.fetch(req, typedEnv, ctx as any);
      expect(res.status).toBe(200);
      const body: any = await res.json();

      expect(body.result.isError).toBe(true);
      expect(body.result.structuredContent).toBeDefined();
      expect(typeof body.result.structuredContent.error).toBe('string');
    });

    it('fx_rate_set without requestState does not write the rate; an audit row without a key is not success', async () => {
      await env.DB.prepare(
        `INSERT INTO fx_rates (code, rate_e9, updated_at) VALUES ('RSD', 9800000, '2026-08-12T14:34:29Z')`
      ).run();

      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 120,
          method: 'tools/call',
          params: {
            name: 'fx_rate_set',
            arguments: { auto_confirm: false, code: 'RSD', rate: 0.009868, idempotency_key: 'idem-fx-328-pending' }
          }
        })
      });

      const ctx = { props: { scopes: ['write'], clientId } };
      const res = await mcpApp.fetch(req, typedEnv, ctx as any);
      expect(res.status).toBe(200);
      const body: any = await res.json();

      expect(body.result.isError).toBeUndefined();
      expect(body.result.structuredContent.resultType).toBe('input_required');
      expect(body.result.structuredContent.written).toBe(false);
      expect(body.result.structuredContent.rate).toBeUndefined();
      expect(body.result.structuredContent.fx_rate).toBeUndefined();
      const parsedPending = JSON.parse(body.result.content[0].text);
      expect(parsedPending.resultType).toBe('input_required');
      expect(parsedPending.written).toBe(false);
      expect(parsedPending.requestState).toBe(body.result.structuredContent.requestState);
      expect(parsedPending.description).toMatch(/confirmation required/i);
      expect(body.result.content[0].text).not.toMatch(/do not tell the user/i);

      const row = await env.DB.prepare('SELECT code, rate_e9, updated_at FROM fx_rates WHERE code = ?')
        .bind('RSD')
        .first<{ code: string; rate_e9: number; updated_at: string }>();
      expect(row?.rate_e9).toBe(9_800_000);
      expect(row?.updated_at).toBe('2026-08-12T14:34:29Z');

      const byKey = await env.DB.prepare(
        'SELECT COUNT(*) as count FROM mcp_audit_log WHERE idempotency_key = ?'
      ).bind('idem-fx-328-pending').first<{ count: number }>();
      expect(byKey?.count).toBe(0);

      const audit = await env.DB.prepare(
        'SELECT status FROM mcp_audit_log WHERE tool_name LIKE ?'
      ).bind('fx_rate_%').first<{ status: string }>();
      expect(audit?.status).not.toBe('success');
    });

    it('fx_rate_set after requestState writes the rate and the audit is success', async () => {
      await env.DB.prepare(
        `INSERT INTO fx_rates (code, rate_e9, updated_at) VALUES ('RSD', 9800000, '2026-08-12T14:34:29Z')`
      ).run();

      const ctx = { props: { scopes: ['read', 'write'], clientId } };
      const req1 = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 121,
          method: 'tools/call',
          params: {
            name: 'fx_rate_set',
            arguments: { auto_confirm: false, code: 'RSD', rate: 0.009868, idempotency_key: 'idem-fx-328-confirm' }
          }
        })
      });
      const body1: any = await (await mcpApp.fetch(req1, typedEnv, ctx as any)).json();
      expect(body1.result.structuredContent.requestState).toBeDefined();

      const req2 = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 122,
          method: 'tools/call',
          params: {
            name: 'fx_rate_set',
            arguments: {
              code: 'RSD',
              rate: 0.009868,
              idempotency_key: 'idem-fx-328-confirm',
              requestState: body1.result.structuredContent.requestState
            }
          }
        })
      });
      const res2 = await mcpApp.fetch(req2, typedEnv, ctx as any);
      const body2: any = await res2.json();

      expect(body2.result.isError).toBeUndefined();
      expect(body2.result.structuredContent.resultType).toBe('complete');
      expect(body2.result.structuredContent.written).toBe(true);
      expect(body2.result.structuredContent.rate.code).toBe('RSD');

      const row = await env.DB.prepare('SELECT code, rate_e9 FROM fx_rates WHERE code = ?')
        .bind('RSD')
        .first<{ code: string; rate_e9: number }>();
      expect(row?.rate_e9).toBe(9_868_000);

      const audit = await env.DB.prepare(
        'SELECT status, tool_name FROM mcp_audit_log WHERE idempotency_key = ?'
      ).bind('idem-fx-328-confirm').first<{ status: string; tool_name: string }>();
      expect(audit?.status).toBe('success');
      expect(audit?.tool_name).toBe('fx_rate_set');
    });

    it('tools/list documents single-step authenticated defaults and declarative confirmation rules', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 123, method: 'tools/list', params: {} })
      });
      const ctx = { props: { scopes: ['write'], clientId } };
      const body: any = await (await mcpApp.fetch(req, typedEnv, ctx as any)).json();
      const writeNames = [
        'operation_add', 'operation_update', 'operation_delete', 'balance_correct',
        'planned_item_add', 'planned_item_update', 'planned_item_fulfill_existing', 'planned_item_delete',
        'recurring_item_add', 'recurring_item_update', 'recurring_item_delete',
        'recurring_item_close_period', 'recurring_item_fulfill_existing', 'recurring_item_skip_period',
        'recurring_item_cancel_period_fulfillment',
        'transfer_add', 'fx_rate_delete', 'fx_rates_refresh', 'data_reset',
        'account_add', 'account_update', 'account_delete',
        'account_alias_add', 'account_alias_delete', 'pending_account_bind',
        'transfer_update', 'transfer_delete', 'setting_set', 'cron_schedule_set', 'backup_import',
        'purchase_order_upsert', 'purchase_order_update', 'purchase_order_component_link',
        'purchase_order_component_update', 'purchase_order_component_reconfirm',
        'purchase_order_component_unlink', 'purchase_order_delete',
      ];
      for (const name of writeNames) {
        const tool = body.result.tools.find((t: any) => t.name === name);
        expect(tool, name).toBeDefined();
        expect(tool.description).toMatch(/auto_confirm=false/i);
        expect(tool.description).toMatch(/requestState/i);
        expect(tool.description).not.toMatch(/do not report|do not tell/i);
        expect(tool.outputSchema.properties.written).toEqual({ type: 'boolean' });
      }
      const fxRateSet = body.result.tools.find((t: any) => t.name === 'fx_rate_set');
      expect(fxRateSet, 'fx_rate_set').toBeDefined();
      expect(fxRateSet.description).toMatch(/authenticated clients execute in one call by default/i);
      expect(fxRateSet.description).toMatch(/auto_confirm: false/i);
      expect(fxRateSet.outputSchema.properties.written).toEqual({ type: 'boolean' });
      for (const name of [
        'operation_delete', 'planned_item_delete', 'recurring_item_delete', 'fx_rate_delete', 'data_reset',
        'account_delete', 'account_alias_delete', 'transfer_delete', 'backup_import',
        'template_delete', 'statement_import_undo',
        'purchase_order_component_unlink', 'purchase_order_delete',
        'receipt_group_receipt_unlink', 'receipt_group_delete',
      ]) {
        const tool = body.result.tools.find((t: any) => t.name === name);
        expect(tool.description, name).toMatch(/auto_confirm is not accepted/i);
        expect(tool.description, name).not.toMatch(/auto_confirm is accepted:/i);
      }
      const renameTool = body.result.tools.find((t: any) => t.name === 'receipt_group_rename');
      expect(renameTool.annotations.destructiveHint).toBe(true);
      expect(renameTool.description).not.toMatch(/auto_confirm is not accepted/i);
      const settingSet = body.result.tools.find((t: any) => t.name === 'setting_set');
      expect(settingSet.description).toMatch(/auto_confirm is refused for that key/i);
    });

    it('fx_rate_set full cycle: both steps return structuredContent', async () => {
      const ctx = { props: { scopes: ['read', 'write'], clientId } };

      // Step 1: MRTR
      const req1 = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 110,
          method: 'tools/call',
          params: {
            name: 'fx_rate_set',
            arguments: { auto_confirm: false, code: 'RSD', rate: 1.09, idempotency_key: 'idem-fx-full' }
          }
        })
      });
      const res1 = await mcpApp.fetch(req1, typedEnv, ctx as any);
      const body1: any = await res1.json();

      expect(body1.result.structuredContent).toBeDefined();
      expect(body1.result.structuredContent.resultType).toBe('input_required');

      // Step 2: confirmation
      const req2 = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 111,
          method: 'tools/call',
          params: {
            name: 'fx_rate_set',
            arguments: {
              code: 'RSD',
              rate: 1.09,
              idempotency_key: 'idem-fx-full',
              requestState: body1.result.structuredContent.requestState
            }
          }
        })
      });
      const res2 = await mcpApp.fetch(req2, typedEnv, ctx as any);
      const body2: any = await res2.json();

      expect(body2.result.isError).toBeUndefined();
      expect(body2.result.structuredContent).toBeDefined();
      expect(body2.result.structuredContent.rate).toBeDefined();
      expect(body2.result.structuredContent.rate.code).toBe('RSD');
      expect(body2.result.structuredContent.written).toBe(true);
      expect(body2.result.structuredContent.resultType).toBe('complete');
    });

    it('fx_rate_delete after requestState deletes the rate and returns success (a bodyless 204 does not break the response)', async () => {
      await env.DB.prepare(
        `INSERT INTO fx_rates (code, rate_e9, updated_at) VALUES ('USD', 1090000000, '2026-08-12T14:34:29Z')`
      ).run();

      const ctx = { props: { scopes: ['write'], clientId } };

      // Step 1: MRTR
      const req1 = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 130,
          method: 'tools/call',
          params: {
            name: 'fx_rate_delete',
            arguments: { code: 'USD', idempotency_key: 'idem-fx-327' }
          }
        })
      });
      const body1: any = await (await mcpApp.fetch(req1, typedEnv, ctx as any)).json();
      expect(body1.result.structuredContent.requestState).toBeDefined();
      expect(body1.result.structuredContent.written).toBe(false);

      // Step 2: confirmation → DELETE /fx-rates/USD responds 204 with no body
      const req2 = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 131,
          method: 'tools/call',
          params: {
            name: 'fx_rate_delete',
            arguments: {
              code: 'USD',
              idempotency_key: 'idem-fx-327',
              requestState: body1.result.structuredContent.requestState
            }
          }
        })
      });
      const res2 = await mcpApp.fetch(req2, typedEnv, ctx as any);
      const body2: any = await res2.json();

      expect(body2.result.isError).toBeUndefined();
      expect(body2.result.structuredContent.success).toBe(true);
      expect(body2.result.structuredContent.written).toBe(true);
      expect(body2.result.structuredContent.resultType).toBe('complete');

      const row = await env.DB.prepare('SELECT code FROM fx_rates WHERE code = ?').bind('USD').first<{ code: string }>();
      expect(row).toBeNull();

      const audit = await env.DB.prepare(
        'SELECT status FROM mcp_audit_log WHERE idempotency_key = ?'
      ).bind('idem-fx-327').first<{ status: string }>();
      expect(audit?.status).toBe('success');

      // Deleting an already deleted rate again → expected error with structuredContent (404), not a silent success
      const req3 = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 132,
          method: 'tools/call',
          params: {
            name: 'fx_rate_delete',
            arguments: { code: 'USD', idempotency_key: 'idem-fx-327-repeat' }
          }
        })
      });
      const body3: any = await (await mcpApp.fetch(req3, typedEnv, ctx as any)).json();
      expect(body3.result.structuredContent.requestState).toBeDefined();

      const req4 = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 133,
          method: 'tools/call',
          params: {
            name: 'fx_rate_delete',
            arguments: {
              code: 'USD',
              idempotency_key: 'idem-fx-327-repeat',
              requestState: body3.result.structuredContent.requestState
            }
          }
        })
      });
      const res4 = await mcpApp.fetch(req4, typedEnv, ctx as any);
      const body4: any = await res4.json();
      expect(body4.result.isError).toBe(true);
      expect(typeof body4.result.structuredContent.error).toBe('string');
    });
  });

  describe('data_reset wipes the ledger after MRTR + RESET phrase', () => {
    it('rejects a wrong phrase before issuing requestState', async () => {
      const ctx = { props: { scopes: ['write'], clientId } };
      const res = await mcpApp.fetch(new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 5791,
          method: 'tools/call',
          params: {
            name: 'data_reset',
            arguments: { confirm_phrase: 'wipe', idempotency_key: 'idem-reset-wrong' },
          },
        }),
      }), typedEnv, ctx as any);
      const body: any = await res.json();
      expect(body.result.isError).toBe(true);
      expect(String(body.result.structuredContent?.error ?? body.result.content?.[0]?.text ?? '')).toMatch(/RESET/);
    });

    it('empties accounts after confirmed reset and keeps OAuth client', async () => {
      await env.DB.prepare(
        `INSERT INTO accounts (name, currency, balance_minor, sort, archived, owner, country, balance_updated_at)
         VALUES ('Demo cash', 'USD', 1000, 1, 0, 'Owner', 'US', '2026-09-20T12:00:00Z')`,
      ).run();
      const ctx = { props: { scopes: ['read', 'write'], clientId } };
      const req1 = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 5792,
          method: 'tools/call',
          params: {
            name: 'data_reset',
            arguments: { confirm_phrase: 'RESET', idempotency_key: 'idem-reset-579' },
          },
        }),
      });
      const body1: any = await (await mcpApp.fetch(req1, typedEnv, ctx as any)).json();
      expect(body1.result.structuredContent.written).toBe(false);
      expect(body1.result.structuredContent.requestState).toBeDefined();

      const req2 = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 5793,
          method: 'tools/call',
          params: {
            name: 'data_reset',
            arguments: {
              confirm_phrase: 'RESET',
              idempotency_key: 'idem-reset-579',
              requestState: body1.result.structuredContent.requestState,
            },
          },
        }),
      });
      const body2: any = await (await mcpApp.fetch(req2, typedEnv, ctx as any)).json();
      expect(body2.result.isError).toBeUndefined();
      expect(body2.result.structuredContent.written).toBe(true);
      expect(body2.result.structuredContent.reset).toBe(true);

      const account = await env.DB.prepare('SELECT COUNT(*) AS n FROM accounts').first<{ n: number }>();
      expect(account?.n).toBe(0);
      const oauth = await env.DB.prepare('SELECT id FROM oauth_clients WHERE id = ?')
        .bind(clientId).first<{ id: string }>();
      expect(oauth?.id).toBe(clientId);
    });
  });

  describe('resultType in structuredContent, the write class, and MCP App confirm', () => {
    let accountId: number;

    beforeEach(async () => {
      const acc = await env.DB.prepare(
        `INSERT INTO accounts (name, currency, balance_minor, sort, archived, owner, country, balance_updated_at)
         VALUES ('Тест', 'EUR', 100000, 100, 0, 'Alex', 'RS', '2026-08-15T12:00:00Z')
         RETURNING id`
      ).first<{ id: number }>();
      accountId = acc!.id;
    });

    async function callWrite(name: string, args: Record<string, unknown>, extra?: Record<string, unknown>) {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: extra?.id ?? 200,
          method: 'tools/call',
          params: { name, arguments: args }
        })
      });
      const ctx = { props: { scopes: ['write'], clientId } };
      const res = await mcpApp.fetch(req, typedEnv, ctx as any);
      return res.json() as Promise<any>;
    }

    it('confirm puts resultType=complete into structuredContent', async () => {
      const body1 = await callWrite('fx_rate_set', { auto_confirm: false, code: 'RSD', rate: 0.009868, idempotency_key: 'idem-331-sc' }, { id: 201 });
      const body2 = await callWrite('fx_rate_set', {
        code: 'RSD',
        rate: 0.009868,
        idempotency_key: 'idem-331-sc',
        requestState: body1.result.structuredContent.requestState
      }, { id: 202 });
      expect(body2.result.isError).toBeUndefined();
      expect(body2.result.structuredContent.resultType).toBe('complete');
      expect(body2.result.structuredContent.written).toBe(true);
      expect(body2.result.structuredContent.resultType).toBe('complete');
    });

    it('every write without requestState writes neither to D1 nor to the audit log', async () => {
      await env.DB.prepare(
        `INSERT INTO fx_rates (code, rate_e9, updated_at) VALUES ('RSD', 9800000, '2026-08-12T14:34:29Z')`
      ).run();

      const cases: Array<{ name: string; args: Record<string, unknown>; check: () => Promise<void> }> = [
        {
          name: 'operation_add',
          args: {
            date: '2026-08-16',
            account_id: accountId,
            kind: 'expense',
            item: 'Кофе',
            amount_minor: -250,
            auto_confirm: false,
            idempotency_key: 'idem-331-op'
          },
          check: async () => {
            const n = await env.DB.prepare('SELECT COUNT(*) as count FROM operations').first<{ count: number }>();
            expect(n?.count).toBe(0);
          }
        },
        {
          name: 'balance_correct',
          args: { account_id: accountId, balance_minor: 1, auto_confirm: false, idempotency_key: 'idem-331-bal' },
          check: async () => {
            const row = await env.DB.prepare('SELECT balance_minor FROM accounts WHERE id = ?')
              .bind(accountId).first<{ balance_minor: number }>();
            expect(row?.balance_minor).toBe(100000);
          }
        },
        {
          name: 'planned_item_add',
          args: {
            date: '2026-09-01',
            title: 'Аренда',
            amount_minor: -60000,
            account_id: accountId,
            auto_confirm: false,
            idempotency_key: 'idem-331-pl'
          },
          check: async () => {
            const n = await env.DB.prepare('SELECT COUNT(*) as count FROM planned_items').first<{ count: number }>();
            expect(n?.count).toBe(0);
          }
        },
        {
          name: 'fx_rate_set',
          args: { auto_confirm: false, code: 'RSD', rate: 0.009868, idempotency_key: 'idem-331-fxs' },
          check: async () => {
            const row = await env.DB.prepare('SELECT rate_e9 FROM fx_rates WHERE code = ?')
              .bind('RSD').first<{ rate_e9: number }>();
            expect(row?.rate_e9).toBe(9_800_000);
          }
        },
        {
          name: 'fx_rate_delete',
          args: { code: 'RSD', idempotency_key: 'idem-331-fxd' },
          check: async () => {
            const row = await env.DB.prepare('SELECT code FROM fx_rates WHERE code = ?')
              .bind('RSD').first<{ code: string }>();
            expect(row?.code).toBe('RSD');
          }
        }
      ];

      for (const c of cases) {
        const body = await callWrite(c.name, c.args);
        expect(body.result.resultType, c.name).toBeUndefined();
        expect(body.result.structuredContent.resultType, c.name).toBe('input_required');
        expect(body.result.structuredContent.written, c.name).toBe(false);
        expect(body.result.structuredContent.tool, c.name).toBe(c.name);
        expect(body.result.structuredContent.idempotency_key, c.name).toBe(c.args.idempotency_key);
        expect(body.result.structuredContent.arguments, c.name).toBeDefined();
        expect(body.result._meta?.ui?.resourceUri, c.name).toBe('ui://write-confirm');
        expect(body.result._meta?.['ui/resourceUri'], c.name).toBe('ui://write-confirm');
        await c.check();
        const audit = await env.DB.prepare(
          'SELECT COUNT(*) as count FROM mcp_audit_log WHERE idempotency_key = ?'
        ).bind(c.args.idempotency_key as string).first<{ count: number }>();
        expect(audit?.count, c.name).toBe(0);
      }
    });

    it('write tools in tools/list reference ui://write-confirm', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 210, method: 'tools/list', params: {} })
      });
      const body: any = await (await mcpApp.fetch(req, typedEnv, { props: { scopes: ['write'], clientId } } as any)).json();
      for (const name of ['operation_add', 'balance_correct', 'planned_item_add', 'transfer_add', 'fx_rate_set', 'fx_rate_delete']) {
        const tool = body.result.tools.find((t: any) => t.name === name);
        expect(tool._meta.ui.resourceUri, name).toBe('ui://write-confirm');
        expect(tool._meta['ui/resourceUri'], name).toBe('ui://write-confirm');
      }
    });

    it('resources/list with write returns ui://write-confirm; resources/read returns the confirm HTML from ASSETS', async () => {
      const listReq = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 211, method: 'resources/list', params: {} })
      });
      const listBody: any = await (await mcpApp.fetch(listReq, typedEnv, { props: { scopes: ['write'], clientId } } as any)).json();
      const resource = listBody.result.resources.find((r: any) => r.uri === 'ui://write-confirm');
      expect(resource).toBeDefined();
      expect(resource.mimeType).toBe('text/html;profile=mcp-app');
      expect(resource._meta?.ui?.csp?.connectDomains).toEqual([]);
      expect(resource._meta?.ui?.csp?.resourceDomains).toEqual([]);

      const requestedPaths: string[] = [];
      const mockHtml = '<!DOCTYPE html><html lang="en"><body><div id="root"></div><!-- write-confirm --></body></html>';
      const envWithAssets = {
        ...typedEnv,
        ASSETS: {
          fetch: async (req: Request) => {
            requestedPaths.push(new URL(req.url).pathname);
            return new Response(mockHtml, { status: 200, headers: { 'Content-Type': 'text/html' } });
          },
        } as unknown as Fetcher,
      };

      const readReq = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 212, method: 'resources/read', params: { uri: 'ui://write-confirm' } })
      });
      const readBody: any = await (await mcpApp.fetch(readReq, envWithAssets, { props: { scopes: ['write'], clientId } } as any)).json();
      expect(requestedPaths).toEqual(['/mcp-apps/write-confirm.html']);
      expect(readBody.result.contents[0].text).toBe(mockHtml);
      expect(readBody.result.contents[0]._meta?.ui?.csp).toEqual({ resourceDomains: [], connectDomains: [] });
    });
  });

  describe('tools/call log (read + MRTR)', () => {
    it('accounts_list writes an audit success without an idempotency_key', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3251,
          method: 'tools/call',
          params: { name: 'accounts_list', arguments: {} }
        })
      });
      const envWithAppAsset = {
        ...typedEnv,
        ASSETS: {
          fetch: async () => new Response('<!DOCTYPE html><html><body>app</body></html>', { status: 200 }),
        } as unknown as Fetcher,
      };
      const res = await mcpApp.fetch(req, envWithAppAsset, { props: { scopes: ['read'], clientId } } as any);
      expect(res.status).toBe(200);
      const body: any = await res.json();
      expect(body.result.isError).toBeUndefined();

      const row = await env.DB.prepare(
        'SELECT tool_name, status, idempotency_key, result_summary FROM mcp_audit_log WHERE tool_name = ?'
      ).bind('accounts_list').first<{
        tool_name: string;
        status: string;
        idempotency_key: string | null;
        result_summary: string | null;
      }>();
      expect(row?.status).toBe('success');
      expect(row?.idempotency_key).toBeNull();
      expect(row?.result_summary).toBeTruthy();
    });

    it('a read without a scope writes an audit error', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3252,
          method: 'tools/call',
          params: { name: 'accounts_list', arguments: {} }
        })
      });
      await mcpApp.fetch(req, typedEnv, { props: { scopes: ['write'], clientId } } as any);

      const row = await env.DB.prepare(
        'SELECT status, idempotency_key FROM mcp_audit_log WHERE tool_name = ?'
      ).bind('accounts_list').first<{ status: string; idempotency_key: string | null }>();
      expect(row?.status).toBe('error');
      expect(row?.idempotency_key).toBeNull();
    });

    it('fx_rate_set without requestState writes an audit pending without a key and does not touch the rate', async () => {
      await env.DB.prepare(
        `INSERT INTO fx_rates (code, rate_e9, updated_at) VALUES ('RSD', 9800000, '2026-08-12T14:34:29Z')`
      ).run();

      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3253,
          method: 'tools/call',
          params: {
            name: 'fx_rate_set',
            arguments: { auto_confirm: false, code: 'RSD', rate: 0.009868, idempotency_key: 'idem-325-pending' }
          }
        })
      });
      const body: any = await (await mcpApp.fetch(req, typedEnv, { props: { scopes: ['write'], clientId } } as any)).json();
      expect(body.result.structuredContent.resultType).toBe('input_required');

      const fx = await env.DB.prepare('SELECT rate_e9 FROM fx_rates WHERE code = ?')
        .bind('RSD')
        .first<{ rate_e9: number }>();
      expect(fx?.rate_e9).toBe(9_800_000);

      const byKey = await env.DB.prepare(
        'SELECT COUNT(*) as count FROM mcp_audit_log WHERE idempotency_key = ?'
      ).bind('idem-325-pending').first<{ count: number }>();
      expect(byKey?.count).toBe(0);

      const pending = await env.DB.prepare(
        'SELECT status, idempotency_key, result_summary FROM mcp_audit_log WHERE tool_name = ?'
      ).bind('fx_rate_set').first<{
        status: string;
        idempotency_key: string | null;
        result_summary: string | null;
      }>();
      expect(pending?.status).toBe('pending');
      expect(pending?.idempotency_key).toBeNull();
      expect(pending?.result_summary).toMatch(/confirmation required/i);
    });
  });

  describe('CallToolResult 2025-11-25 and annotations', () => {
    it('first write: only CallToolResult keys at the top level, with MRTR inside structuredContent', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3341,
          method: 'tools/call',
          params: {
            name: 'fx_rate_set',
            arguments: { auto_confirm: false, code: 'RSD', rate: 0.009868, idempotency_key: 'idem-334-shape' }
          }
        })
      });
      const body: any = await (await mcpApp.fetch(req, typedEnv, { props: { scopes: ['write'], clientId } } as any)).json();
      expect(Object.keys(body.result).sort()).toEqual(['_meta', 'content', 'structuredContent'].sort());
      expect(body.result.resultType).toBeUndefined();
      expect(body.result.requestState).toBeUndefined();
      expect(body.result.structuredContent.resultType).toBe('input_required');
      expect(body.result.structuredContent.requestState).toBeDefined();
      expect(body.result.structuredContent.written).toBe(false);
    });

    it('tools/list: every tool has explicit annotations', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3342, method: 'tools/list', params: {} })
      });
      const body: any = await (await mcpApp.fetch(req, typedEnv, { props: { scopes: ['read', 'write'], clientId } } as any)).json();
      expect(body.result.tools.length).toBe(81 + RULES_READ_TOOLS.length + RULES_WRITE_TOOLS.length);
      for (const tool of body.result.tools) {
        expect(tool.annotations, tool.name).toBeDefined();
        expect(typeof tool.annotations.readOnlyHint, tool.name).toBe('boolean');
        expect(typeof tool.annotations.destructiveHint, tool.name).toBe('boolean');
        expect(typeof tool.annotations.idempotentHint, tool.name).toBe('boolean');
        expect(typeof tool.annotations.openWorldHint, tool.name).toBe('boolean');
      }
      const read = body.result.tools.find((t: any) => t.name === 'fx_rates_list');
      expect(read.annotations.readOnlyHint).toBe(true);
      expect(read.annotations.destructiveHint).toBe(false);
      const set = body.result.tools.find((t: any) => t.name === 'fx_rate_set');
      expect(set.annotations.readOnlyHint).toBe(false);
      expect(set.annotations.destructiveHint).toBe(true);
      expect(set.description).toMatch(/not a transfer or payment/i);
      for (const tool of body.result.tools) {
        expect(tool.annotations.destructiveHint, tool.name).toBe(!tool.annotations.readOnlyHint);
      }
      const del = body.result.tools.find((t: any) => t.name === 'fx_rate_delete');
      expect(del.annotations.destructiveHint).toBe(true);
      const reset = body.result.tools.find((t: any) => t.name === 'data_reset');
      expect(reset.annotations.destructiveHint).toBe(true);
    });
  });

  describe('transfer_add (MCP transfers between accounts, MRTR)', () => {
    let fromId: number;
    let toId: number;

    beforeEach(async () => {
      const from = await env.DB.prepare(
        `INSERT INTO accounts (name, currency, balance_minor, sort, archived, owner, country, balance_updated_at)
         VALUES ('Основной EUR', 'EUR', 100000, 100, 0, 'Alex', 'RS', '2026-08-15T12:00:00Z')
         RETURNING id`
      ).first<{ id: number }>();
      fromId = from!.id;
      const to = await env.DB.prepare(
        `INSERT INTO accounts (name, currency, balance_minor, sort, archived, owner, country, balance_updated_at)
         VALUES ('Наличные RSD', 'RSD', 20000, 101, 0, 'Alex', 'RS', '2026-08-15T12:00:00Z')
         RETURNING id`
      ).first<{ id: number }>();
      toId = to!.id;
    });

    it('requires an idempotency_key', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3380,
          method: 'tools/call',
          params: {
            name: 'transfer_add',
            arguments: {
              date: '2026-08-15',
              from_account_id: fromId,
              to_account_id: toId,
              from_amount_minor: 5000,
              to_amount_minor: 5000,
              item: 'Перевод'
            }
          }
        })
      });
      const ctx = { props: { scopes: ['write'], clientId } };
      const body: any = await (await mcpApp.fetch(req, typedEnv, ctx as any)).json();
      expect(body.result.isError).toBe(true);
      expect(body.result.content[0].text).toContain('idempotency_key');
    });

    it('rejects invalid parameters before asking for confirmation (MRTR step 1)', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3381,
          method: 'tools/call',
          params: {
            name: 'transfer_add',
            arguments: {
              date: '2026-08-15',
              from_account_id: fromId,
              to_account_id: fromId, // the same account!
              from_amount_minor: 5000,
              to_amount_minor: 5000,
              item: 'Перевод',
              idempotency_key: 'idem-338-same'
            }
          }
        })
      });
      const ctx = { props: { scopes: ['write'], clientId } };
      const body: any = await (await mcpApp.fetch(req, typedEnv, ctx as any)).json();
      expect(body.result.isError).toBe(true);
      expect(body.result.content[0].text).toContain('must differ');
      expect(body.result.resultType).toBeUndefined();
    });

    it('step 1 input_required does not write to the DB; step 2 creates a transfer plus 2 operations with source=agent; cascade on delete', async () => {
      const idempotencyKey = 'idem-338-transfer-1';

      // Step 1: MRTR input_required
      const req1 = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3382,
          method: 'tools/call',
          params: {
            name: 'transfer_add',
            arguments: {
              date: '2026-08-15',
              from_account_id: fromId,
              to_account_id: toId,
              from_amount_minor: 5000,
              to_amount_minor: 5000,
              item: 'Перевод на наличные',
              category: 'Переводы',
              auto_confirm: false,
              idempotency_key: idempotencyKey
            }
          }
        })
      });
      const ctx = { props: { scopes: ['read', 'write'], clientId } };
      const res1 = await mcpApp.fetch(req1, typedEnv, ctx as any);
      const body1: any = await res1.json();

      expect(body1.result.structuredContent.resultType).toBe('input_required');
      expect(body1.result.structuredContent.written).toBe(false);
      expect(body1.result.structuredContent.requestState).toBeDefined();
      expect(body1.result.content[0].text).toContain('Confirm the transfer');

      // The DB is still empty
      const countBefore = await env.DB.prepare('SELECT COUNT(*) as count FROM operations').first<{ count: number }>();
      expect(countBefore?.count).toBe(0);
      const transferBefore = await env.DB.prepare('SELECT COUNT(*) as count FROM transfers').first<{ count: number }>();
      expect(transferBefore?.count).toBe(0);

      // Step 2: confirmation
      const req2 = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3383,
          method: 'tools/call',
          params: {
            name: 'transfer_add',
            arguments: {
              idempotency_key: idempotencyKey,
              requestState: body1.result.structuredContent.requestState
            }
          }
        })
      });
      const res2 = await mcpApp.fetch(req2, typedEnv, ctx as any);
      const body2: any = await res2.json();

      expect(body2.result.isError).toBeUndefined();
      expect(body2.result.structuredContent.resultType).toBe('complete');
      expect(body2.result.structuredContent.written).toBe(true);
      expect(body2.result.structuredContent.transfer).toBeDefined();
      const transfer = body2.result.structuredContent.transfer;
      expect(transfer.from_operation.kind).toBe('transfer_out');
      expect(transfer.from_operation.amount_minor).toBe(-5000);
      expect(transfer.from_operation.source).toBe('agent');
      expect(transfer.to_operation.kind).toBe('transfer_in');
      expect(transfer.to_operation.amount_minor).toBe(5000);
      expect(transfer.to_operation.source).toBe('agent');

      // In the DB: 1 transfer + 2 operations
      const tCount = await env.DB.prepare('SELECT COUNT(*) as count FROM transfers').first<{ count: number }>();
      expect(tCount?.count).toBe(1);
      const ops = await env.DB.prepare('SELECT * FROM operations ORDER BY kind').all<any>();
      expect(ops.results.length).toBe(2);
      const outOp = ops.results.find((o: any) => o.kind === 'transfer_out');
      const inOp = ops.results.find((o: any) => o.kind === 'transfer_in');
      expect(outOp.source).toBe('agent');
      expect(inOp.source).toBe('agent');
      expect(outOp.transfer_id).toBe(inOp.transfer_id);
      expect(outOp.transfer_id).toBe(transfer.id);

      // Balances changed
      const fromBal = await env.DB.prepare('SELECT balance_minor FROM accounts WHERE id = ?').bind(fromId).first<{ balance_minor: number }>();
      const toBal = await env.DB.prepare('SELECT balance_minor FROM accounts WHERE id = ?').bind(toId).first<{ balance_minor: number }>();
      expect(fromBal?.balance_minor).toBe(95000); // 100000 - 5000
      expect(toBal?.balance_minor).toBe(25000); // 20000 + 5000

      // Audit success
      const audit = await env.DB.prepare('SELECT status, tool_name FROM mcp_audit_log WHERE idempotency_key = ?')
        .bind(idempotencyKey).first<{ status: string; tool_name: string }>();
      expect(audit?.status).toBe('success');
      expect(audit?.tool_name).toBe('transfer_add');

      // Cascade: deleting the transfer deletes both operations
      await env.DB.prepare('DELETE FROM transfers WHERE id = ?').bind(transfer.id).run();
      const opsAfter = await env.DB.prepare('SELECT COUNT(*) as count FROM operations').first<{ count: number }>();
      expect(opsAfter?.count).toBe(0);
    });

    it('a repeat call with the same idempotency_key does not duplicate the write (idempotency)', async () => {
      const idempotencyKey = 'idem-338-transfer-idem';

      const buildCall = (withState?: string, autoConfirm?: boolean) => new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3384,
          method: 'tools/call',
          params: {
            name: 'transfer_add',
            arguments: withState
              ? { idempotency_key: idempotencyKey, requestState: withState }
              : {
                  date: '2026-08-15',
                  from_account_id: fromId,
                  to_account_id: toId,
                  from_amount_minor: 3000,
                  to_amount_minor: 3000,
                  item: 'Перевод повтор',
                  ...(autoConfirm === undefined ? {} : { auto_confirm: autoConfirm }),
                  idempotency_key: idempotencyKey
                }
          }
        })
      });

      const ctx = { props: { scopes: ['read', 'write'], clientId } };
      const body1: any = await (await mcpApp.fetch(buildCall(undefined, false), typedEnv, ctx as any)).json();
      expect(body1.result.structuredContent.resultType).toBe('input_required');
      const body2: any = await (await mcpApp.fetch(buildCall(body1.result.structuredContent.requestState), typedEnv, ctx as any)).json();
      expect(body2.result.structuredContent.written).toBe(true);

      // A third call without state must return the cached success and must not create new rows
      const body3: any = await (await mcpApp.fetch(buildCall(), typedEnv, ctx as any)).json();
      expect(body3.result.structuredContent.written).toBe(true);
      expect(body3.result.structuredContent.resultType).toBe('complete');

      const tCount = await env.DB.prepare('SELECT COUNT(*) as count FROM transfers').first<{ count: number }>();
      expect(tCount?.count).toBe(1);
      const opCount = await env.DB.prepare('SELECT COUNT(*) as count FROM operations').first<{ count: number }>();
      expect(opCount?.count).toBe(2);
    });
  });

  describe('Mcp-Method and Mcp-Name HTTP routing headers (MCP 2026-07-28)', () => {
    it('handles tools/list via the Mcp-Method header', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Mcp-Method': 'tools/list',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 4581 }),
      });
      const res = await mcpApp.fetch(req, typedEnv, { props: { scopes: ['read', 'write'], clientId } } as any);
      expect(res.status).toBe(200);
      expect(res.headers.get('Mcp-Method')).toBe('tools/list');
      const body: any = await res.json();
      expect(body.error).toBeUndefined();
      expect(Array.isArray(body.result.tools)).toBe(true);
      expect(body.result.tools.length).toBeGreaterThan(0);
    });

    it('handles resources/list via the Mcp-Method header', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Mcp-Method': 'resources/list',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 4582 }),
      });
      const res = await mcpApp.fetch(req, typedEnv, { props: { scopes: ['read', 'write'], clientId } } as any);
      expect(res.status).toBe(200);
      expect(res.headers.get('Mcp-Method')).toBe('resources/list');
      const body: any = await res.json();
      expect(body.error).toBeUndefined();
      expect(Array.isArray(body.result.resources)).toBe(true);
      expect(body.result.resources.some((r: any) => r.uri === 'ui://pulse')).toBe(true);
    });

    it('handles resources/read via the Mcp-Method and Mcp-Name headers', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Mcp-Method': 'resources/read',
          'Mcp-Name': 'ui://pulse',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 4583 }),
      });
      const envWithAppAsset = {
        ...typedEnv,
        ASSETS: {
          fetch: async () => new Response('<!DOCTYPE html><html><body>app</body></html>', { status: 200 }),
        } as unknown as Fetcher,
      };
      const res = await mcpApp.fetch(req, envWithAppAsset, { props: { scopes: ['read'], clientId } } as any);
      expect(res.status).toBe(200);
      expect(res.headers.get('Mcp-Method')).toBe('resources/read');
      expect(res.headers.get('Mcp-Name')).toBe('ui://pulse');
      const body: any = await res.json();
      expect(body.error).toBeUndefined();
      expect(body.result.contents[0].uri).toBe('ui://pulse');
    });

    it('handles a read tools/call via Mcp-Method and Mcp-Name', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Mcp-Method': 'tools/call',
          'Mcp-Name': 'accounts_list',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 4584,
          params: { arguments: {} },
        }),
      });
      const envWithAppAsset = {
        ...typedEnv,
        ASSETS: {
          fetch: async () => new Response('<!DOCTYPE html><html><body>app</body></html>', { status: 200 }),
        } as unknown as Fetcher,
      };
      const res = await mcpApp.fetch(req, envWithAppAsset, { props: { scopes: ['read'], clientId } } as any);
      expect(res.status).toBe(200);
      expect(res.headers.get('Mcp-Method')).toBe('tools/call');
      expect(res.headers.get('Mcp-Name')).toBe('accounts_list');
      const body: any = await res.json();
      expect(body.error).toBeUndefined();
      expect(body.result.content[0].text).toBeTruthy();
    });

    it('handles a write tools/call with auto_confirm via Mcp-Method and Mcp-Name', async () => {
      const accountRes = await env.DB.prepare(
        "INSERT INTO accounts (name, currency, balance_minor, sort, archived, owner, country, balance_updated_at) VALUES ('Header Acc', 'EUR', 10000, 1, 0, 'Alex', 'ES', '2026-09-02T12:00:00Z') RETURNING id"
      ).first<{ id: number }>();
      const accountId = accountRes!.id;

      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Mcp-Method': 'tools/call',
          'Mcp-Name': 'operation_add',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 4585,
          params: {
            arguments: {
              account_id: accountId,
              date: '2026-09-02',
              kind: 'expense',
              amount_minor: -1500,
              store: 'Header Shop',
              item: 'Header Item',
              category: 'Other',
              auto_confirm: true,
              idempotency_key: 'idem-458-header-write',
            },
          },
        }),
      });
      const res = await mcpApp.fetch(req, typedEnv, { props: { scopes: ['write'], clientId } } as any);
      expect(res.status).toBe(200);
      expect(res.headers.get('Mcp-Method')).toBe('tools/call');
      expect(res.headers.get('Mcp-Name')).toBe('operation_add');
      const body: any = await res.json();
      expect(body.error).toBeUndefined();
      expect(body.result.structuredContent.written).toBe(true);

      const audit = await env.DB.prepare('SELECT status, tool_name FROM mcp_audit_log WHERE idempotency_key = ?')
        .bind('idem-458-header-write').first<{ status: string; tool_name: string }>();
      expect(audit?.status).toBe('success');
      expect(audit?.tool_name).toBe('operation_add');
    });

    it('returns error -32601 for an unknown tool via Mcp-Name', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Mcp-Method': 'tools/call',
          'Mcp-Name': 'non_existent_tool',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 4586 }),
      });
      const res = await mcpApp.fetch(req, typedEnv, { props: { scopes: ['read', 'write'], clientId } } as any);
      expect(res.status).toBe(200);
      const body: any = await res.json();
      expect(body.error).toBeDefined();
      expect(body.error.code).toBe(-32601);
    });
  });

  describe('S2b tools: account_balance_confirm and category_rule_*', () => {
    it('confirms an account balance without changing amount and updates balance_updated_at', async () => {
      const inserted = await env.DB.prepare(
        `INSERT INTO accounts (name, currency, balance_minor, sort, archived, owner, country, balance_updated_at)
         VALUES ('Confirm Acc', 'USD', 4200, 1, 0, 'Alex', 'RS', '2026-01-01T00:00:00Z') RETURNING id`,
      ).first<{ id: number }>();
      const accountId = inserted!.id;

      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 9101,
          method: 'tools/call',
          params: {
            name: 'account_balance_confirm',
            arguments: {
              account_id: accountId,
              auto_confirm: true,
              idempotency_key: 'idem-confirm-bal-1',
            },
          },
        }),
      });
      const res = await mcpApp.fetch(req, typedEnv, { props: { scopes: ['read', 'write'], clientId } } as any);
      const body: any = await res.json();
      expect(body.result.isError).toBeUndefined();
      expect(body.result.structuredContent.written).toBe(true);
      expect(body.result.structuredContent.account.balance_minor).toBe(4200);
      expect(body.result.structuredContent.account.balance_updated_at).not.toBe('2026-01-01T00:00:00Z');
    });

    it('creates, updates, and MRTR-deletes a category rule (rejecting auto_confirm on delete)', async () => {
      const callTool = async (name: string, args: Record<string, unknown>, id = 9110) => {
        const req = new Request('http://localhost/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id,
            method: 'tools/call',
            params: { name, arguments: args },
          }),
        });
        return (await (await mcpApp.fetch(req, typedEnv, { props: { scopes: ['read', 'write'], clientId } } as any)).json()) as any;
      };

      const created = await callTool('category_rule_create', {
        pattern: 'Lidl',
        match_field: 'merchant',
        category: 'Groceries',
        subcategory: 'Supermarket',
        priority: 50,
        auto_confirm: true,
        idempotency_key: 'idem-cat-create-1',
      }, 9111);
      expect(created.result.isError).toBeUndefined();
      expect(created.result.structuredContent.written).toBe(true);
      const ruleId = created.result.structuredContent.rule.id;
      expect(ruleId).toEqual(expect.any(Number));

      const updated = await callTool('category_rule_update', {
        rule_id: ruleId,
        priority: 20,
        auto_confirm: true,
        idempotency_key: 'idem-cat-update-1',
      }, 9112);
      expect(updated.result.isError).toBeUndefined();
      expect(updated.result.structuredContent.written).toBe(true);
      expect(updated.result.structuredContent.rule.priority).toBe(20);

      const deniedAuto = await callTool('category_rule_delete', {
        rule_id: ruleId,
        auto_confirm: true,
        idempotency_key: 'idem-cat-del-auto',
      }, 9113);
      expect(deniedAuto.result.isError).toBe(true);
      expect(deniedAuto.result.structuredContent.error).toContain('auto_confirm is not accepted for category_rule_delete');

      const step1 = await callTool('category_rule_delete', {
        rule_id: ruleId,
        idempotency_key: 'idem-cat-del-mrtr',
      }, 9114);
      expect(step1.result.structuredContent.resultType).toBe('input_required');
      expect(step1.result.structuredContent.written).toBe(false);

      const step2 = await callTool('category_rule_delete', {
        rule_id: ruleId,
        idempotency_key: 'idem-cat-del-mrtr',
        requestState: step1.result.structuredContent.requestState,
      }, 9115);
      expect(step2.result.isError).toBeUndefined();
      expect(step2.result.structuredContent.written).toBe(true);
      expect(step2.result.structuredContent.success).toBe(true);
      expect(step2.result.structuredContent.rule_id).toBe(ruleId);
    });
  });

  describe('Issue #802: single-step authenticated writes, TextContent MRTR, and PII-free receipt shorthands', () => {
    let rsdAccountId: number;
    let eurAccountId: number;

    beforeEach(async () => {
      const rsd = await env.DB.prepare(
        `INSERT INTO accounts (name, currency, balance_minor, sort, archived, owner, country, balance_updated_at)
         VALUES ('PSB-RSD', 'RSD', 100000, 1, 0, 'Alex', 'RS', '2026-11-26T12:00:00Z') RETURNING id`,
      ).first<{ id: number }>();
      const eur = await env.DB.prepare(
        `INSERT INTO accounts (name, currency, balance_minor, sort, archived, owner, country, balance_updated_at)
         VALUES ('PSB-EUR', 'EUR', 50000, 2, 0, 'Alex', 'RS', '2026-11-26T12:00:00Z') RETURNING id`,
      ).first<{ id: number }>();
      rsdAccountId = rsd!.id;
      eurAccountId = eur!.id;
    });

    async function callAs(name: string, args: Record<string, unknown>, id: number, callerClientId = clientId) {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
      });
      const res = await mcpApp.fetch(req, typedEnv, { props: { scopes: ['read', 'write'], clientId: callerClientId } } as any);
      expect(res.status).toBe(200);
      return res.json() as Promise<any>;
    }

    it('executes routine authenticated writes in 1 call by default and expands gmail:/gdrive: receipt shorthands', async () => {
      const op = await callAs('operation_add', {
        date: '2026-11-26',
        account_id: rsdAccountId,
        kind: 'expense',
        store: 'Wolt d.o.o.',
        item: 'Wolt+',
        category: 'Услуги',
        amount_minor: -39900,
        receipt_url: 'gmail:thread-f:1882927809449213418',
        idempotency_key: 'idem-802-op-1step',
      }, 8021);
      expect(op.result.isError).toBeUndefined();
      expect(op.result.structuredContent.resultType).toBe('complete');
      expect(op.result.structuredContent.written).toBe(true);
      expect(op.result.structuredContent.operation.receipt_url).toBe(
        'https://mail.google.com/mail/#all/thread-f:1882927809449213418',
      );
      const opId = op.result.structuredContent.operation.id;

      const updated = await callAs('operation_update', {
        operation_id: opId,
        receipt_url: 'drive:1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms',
        idempotency_key: 'idem-802-upd-1step',
      }, 8022);
      expect(updated.result.isError).toBeUndefined();
      expect(updated.result.structuredContent.resultType).toBe('complete');
      expect(updated.result.structuredContent.operation.receipt_url).toBe(
        'https://drive.google.com/file/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/view',
      );

      const badRef = await callAs('operation_add', {
        date: '2026-11-26',
        account_id: rsdAccountId,
        kind: 'expense',
        item: 'Bad receipt ref',
        amount_minor: -100,
        receipt_url: 'gmail:alex@example.com',
        idempotency_key: 'idem-802-bad-ref',
      }, 8023);
      expect(badRef.result.isError).toBe(true);
      expect(badRef.result.structuredContent.error).toMatch(/receipt_url/i);

      const rec = await callAs('recurring_item_add', {
        title: 'Wolt+',
        amount_minor: -39900,
        account_id: rsdAccountId,
        category: 'Услуги',
        frequency: 'monthly',
        next_due_date: '2026-12-26',
        idempotency_key: 'idem-802-rec-1step',
      }, 8024);
      expect(rec.result.isError).toBeUndefined();
      expect(rec.result.structuredContent.resultType).toBe('complete');
      expect(rec.result.structuredContent.written).toBe(true);

      const xfer = await callAs('transfer_add', {
        date: '2026-11-26',
        from_account_id: eurAccountId,
        to_account_id: rsdAccountId,
        from_amount_minor: 1000,
        to_amount_minor: 117000,
        item: 'Exchange',
        receipt_url: 'gdrive:1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms',
        idempotency_key: 'idem-802-xfer-1step',
      }, 8025);
      expect(xfer.result.isError).toBeUndefined();
      expect(xfer.result.structuredContent.resultType).toBe('complete');
      expect(xfer.result.structuredContent.written).toBe(true);
      expect(xfer.result.structuredContent.transfer.from_operation.receipt_url).toBe(
        'https://drive.google.com/file/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/view',
      );
    });

    it('keeps anonymous clients and NO_AUTO_CONFIRM tools on two-step MRTR with JSON TextContent', async () => {
      const anonStep1 = await callAs('operation_add', {
        date: '2026-11-26',
        account_id: rsdAccountId,
        kind: 'expense',
        item: 'Anon coffee',
        amount_minor: -300,
        idempotency_key: 'idem-802-anon-op',
      }, 8026, 'anonymous');
      expect(anonStep1.result.isError).toBeUndefined();
      expect(anonStep1.result.structuredContent.resultType).toBe('input_required');
      expect(anonStep1.result.structuredContent.written).toBe(false);
      const anonText = JSON.parse(anonStep1.result.content[0].text);
      expect(anonText.resultType).toBe('input_required');
      expect(anonText.written).toBe(false);
      expect(anonText.requestState).toBe(anonStep1.result.structuredContent.requestState);
      expect(anonText.idempotency_key).toBe('idem-802-anon-op');
      expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM operations').first<{ n: number }>())?.n).toBe(0);

      const created = await callAs('operation_add', {
        date: '2026-11-26',
        account_id: rsdAccountId,
        kind: 'expense',
        item: 'To delete',
        amount_minor: -500,
        idempotency_key: 'idem-802-seed-del',
      }, 8027);
      const opId = created.result.structuredContent.operation.id;

      const delStep1 = await callAs('operation_delete', {
        operation_id: opId,
        idempotency_key: 'idem-802-del-mrtr',
      }, 8028);
      expect(delStep1.result.structuredContent.resultType).toBe('input_required');
      expect(delStep1.result.structuredContent.written).toBe(false);
      const delText = JSON.parse(delStep1.result.content[0].text);
      expect(delText.requestState).toBe(delStep1.result.structuredContent.requestState);
      expect(delText.resultType).toBe('input_required');
    });

    it('declares additionalProperties: false on operation_add/transfer_add and keeps tool descriptions free of imperative model commands', async () => {
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 8029, method: 'tools/list', params: {} }),
      });
      const body: any = await (await mcpApp.fetch(req, typedEnv, { props: { scopes: ['read', 'write'], clientId } } as any)).json();
      const byName = new Map<string, any>(body.result.tools.map((t: any) => [t.name, t]));
      expect(byName.get('operation_add').inputSchema.additionalProperties).toBe(false);
      expect(byName.get('transfer_add').inputSchema.additionalProperties).toBe(false);
      expect(byName.get('planned_item_add').inputSchema.additionalProperties).toBe(false);
      for (const tool of body.result.tools) {
        expect(tool.description, tool.name).not.toMatch(/do not report|do not tell|write not performed/i);
        const autoConfirmDesc = tool.inputSchema?.properties?.auto_confirm?.description;
        if (autoConfirmDesc) {
          expect(autoConfirmDesc, tool.name).not.toMatch(/bypass|skip confirmation/i);
        }
      }
    });
  });
});
