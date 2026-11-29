import { env } from 'cloudflare:test';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import app from '../src/worker/index';
import mcpApp from '../src/worker/mcp-server';
import { createSessionCookie } from '../src/worker/auth';
import type { Env } from '../src/worker/types';
import { PURCHASE_ORDERS_EPOCH_KEY } from '../src/shared/purchase-orders';
import { assertReceiptMembershipInvariants } from './receipt-membership-invariant';
import { seedAllTestRules } from './seed-test-rules';

const typedEnv = env as unknown as Env;
const clientId = 'client-purchase-orders';

let cookie = '';

beforeAll(async () => {
  cookie = (await createSessionCookie(typedEnv, false)).split(';')[0]!;
});

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM mcp_audit_log'),
    env.DB.prepare('DELETE FROM receipt_group_requests'),
    env.DB.prepare('DELETE FROM receipt_membership'),
    env.DB.prepare('DELETE FROM purchase_order_components'),
    env.DB.prepare('DELETE FROM purchase_orders'),
    env.DB.prepare('DELETE FROM operation_fulfillment_links'),
    env.DB.prepare('DELETE FROM operations'),
    env.DB.prepare('DELETE FROM accounts'),
    env.DB.prepare('DELETE FROM oauth_tokens'),
    env.DB.prepare('DELETE FROM oauth_clients'),
    env.DB.prepare('DELETE FROM rule_entries'),
    env.DB.prepare('DELETE FROM rule_sets'),
    env.DB.prepare('DELETE FROM settings WHERE key = ?').bind(PURCHASE_ORDERS_EPOCH_KEY),
  ]);
  await seedAllTestRules(env.DB);
  await env.DB.prepare(
    `INSERT INTO oauth_clients (id, name, created_at) VALUES (?, 'Purchase orders', datetime('now'))`,
  ).bind(clientId).run();
});

afterEach(async () => {
  await assertReceiptMembershipInvariants(env.DB);
});

async function api(method: string, path: string, body?: unknown): Promise<Response> {
  return app.request(path, {
    method,
    headers: {
      Cookie: cookie,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }, typedEnv);
}

function rpc(method: string, params: unknown, id: number, scopes: string[]) {
  return mcpApp.fetch(new Request('http://localhost/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  }), typedEnv, { props: { scopes, clientId } } as any);
}

async function call(name: string, args: Record<string, unknown>, id: number, scopes = ['read', 'write']) {
  const response = await rpc('tools/call', { name, arguments: args }, id, scopes);
  return response.json() as Promise<any>;
}

import { NO_AUTO_CONFIRM_WRITE_TOOLS } from '../src/shared/mcp-write-policy';

async function confirm(name: string, args: Record<string, unknown>, key: string, id: number) {
  const step1Args = NO_AUTO_CONFIRM_WRITE_TOOLS.has(name)
    ? { ...args, idempotency_key: key }
    : { ...args, idempotency_key: key, auto_confirm: false };
  const pending = await call(name, step1Args, id);
  expect(pending.result?.structuredContent?.resultType, JSON.stringify(pending)).toBe('input_required');
  expect(pending.result.structuredContent.written).toBe(false);
  expect(JSON.parse(pending.result.content[0].text).requestState).toBe(pending.result.structuredContent.requestState);
  const complete = await call(name, {
    ...args,
    idempotency_key: key,
    requestState: pending.result.structuredContent.requestState,
  }, id + 1);
  expect(complete.result?.isError, JSON.stringify(complete.result)).toBeUndefined();
  expect(complete.result.structuredContent.written).toBe(true);
  expect(complete.result.structuredContent.operation_count_unchanged).toBe(true);
  expect(complete.result.structuredContent.balance_unchanged).toBe(true);
  return complete;
}

describe('MCP purchase-order lifecycle', () => {
  it('lists the lifecycle tools and keeps a read token from the write tools', async () => {
    const both = await (await rpc('tools/list', {}, 1, ['read', 'write'])).json() as any;
    const names = both.result.tools.map((tool: { name: string }) => tool.name);
    for (const name of [
      'purchase_orders_list',
      'purchase_order_get',
      'purchase_order_upsert',
      'purchase_order_update',
      'purchase_order_component_link',
      'purchase_order_component_update',
      'purchase_order_component_unlink',
      'purchase_order_delete',
    ]) {
      expect(names, name).toContain(name);
    }
    const listed = both.result.tools.find((tool: { name: string }) => tool.name === 'purchase_orders_list');
    expect(listed.description).toMatch(/shared date does not create a group/i);
    expect(listed.inputSchema.properties.limit).toBeDefined();
    expect(listed.inputSchema.properties.cursor).toBeDefined();
    const inspect = both.result.tools.find((tool: { name: string }) => tool.name === 'purchase_order_get');
    expect(inspect.inputSchema.required).toEqual(['order_id']);
    const readOnly = await (await rpc('tools/list', {}, 2, ['read'])).json() as any;
    const readNames = readOnly.result.tools.map((tool: { name: string }) => tool.name);
    expect(readNames).toContain('purchase_order_get');
    expect(readNames).not.toContain('purchase_order_update');
    expect(readNames).not.toContain('purchase_order_delete');
  });

  it('creates, inspects, edits, adds, removes, and deletes without changing the ledger', async () => {
    const account = await api('POST', '/api/v2/accounts', {
      name: 'Synth RSD', currency: 'RSD', owner: 'Synth', country: 'SRB', balance_minor: 500000,
    });
    const accountId = ((await account.json()) as { account: { id: number } }).account.id;
    const specs = [
      { item: 'Synth goods', store: 'Synth Market', amount_minor: -1250, fiscal_receipt_id: 'SYNTH-PFR-ORDER-0001' },
      { item: 'Synth delivery', store: 'Synth Market', amount_minor: -84, fiscal_receipt_id: 'SYNTH-PFR-ORDER-0002' },
      { item: 'Synth coffee', store: 'Synth Cafe', amount_minor: -300, fiscal_receipt_id: 'SYNTH-PFR-OTHER-0009' },
    ];
    for (const spec of specs) {
      const created = await api('POST', '/api/v2/operations', {
        date: '2026-11-07', account_id: accountId, kind: 'expense', ...spec,
      });
      expect(created.status).toBe(201);
    }
    const beforeOps = await env.DB.prepare('SELECT id, amount_minor, fiscal_receipt_id FROM operations ORDER BY id').all();
    const beforeBalance = await env.DB.prepare('SELECT balance_minor FROM accounts WHERE id = ?').bind(accountId).first<{ balance_minor: number }>();

    const created = await confirm('purchase_order_upsert', {
      provider: 'synth',
      provider_order_id: 'QA-398',
      order_date: '2026-11-07',
      order_total_minor: 1334,
      order_total_currency: 'RSD',
      order_total_source: 'provider_document',
    }, 'idem-po-create', 10);
    const orderId = created.result.structuredContent.order.id as number;
    expect(created.result.structuredContent.created).toBe(true);

    const repeat = await confirm('purchase_order_upsert', {
      provider: 'synth',
      provider_order_id: 'QA-398',
      note: 'must not overwrite',
    }, 'idem-po-repeat', 20);
    expect(repeat.result.structuredContent.created).toBe(false);
    expect(repeat.result.structuredContent.order.note).toBeNull();

    const linked = await confirm('purchase_order_component_link', {
      order_id: orderId,
      component_type: 'goods',
      fiscal_receipt_id: ' synth-pfr-order-0001 ',
    }, 'idem-po-link-1', 30);
    const goodsId = linked.result.structuredContent.component_id as number;
    expect(linked.result.structuredContent.order.posted[0].posted_total_minor).toBe(1250);

    const again = await confirm('purchase_order_component_link', {
      order_id: orderId,
      component_type: 'goods',
      fiscal_receipt_id: 'SYNTH-PFR-ORDER-0001',
    }, 'idem-po-link-1-repeat', 40);
    expect(again.result.structuredContent.created).toBe(false);

    const inspected = await call('purchase_order_get', { order_id: orderId }, 50);
    expect(inspected.result.structuredContent.order.receipts).toEqual([
      expect.objectContaining({
        pfr_canonical: 'SYNTH-PFR-ORDER-0001',
        item: 'Synth goods',
        amount_minor: -1250,
        counted: true,
      }),
    ]);
    expect(inspected.result.structuredContent.order.difference_minor).toBe(84);
    expect(inspected.result.structuredContent.order.receipts.map((row: { item: string }) => row.item)).not.toContain('Synth coffee');

    const edited = await confirm('purchase_order_update', {
      order_id: orderId,
      note: 'Checked against the provider slip',
    }, 'idem-po-edit', 60);
    expect(edited.result.structuredContent.order.note).toBe('Checked against the provider slip');
    expect(edited.result.structuredContent.order.provider_order_id).toBe('QA-398');

    const role = await confirm('purchase_order_component_update', {
      order_id: orderId,
      component_id: goodsId,
      component_type: 'other',
    }, 'idem-po-role', 70);
    expect(role.result.structuredContent.order.components.find((row: { id: number }) => row.id === goodsId).component_type).toBe('other');

    const delivery = await confirm('purchase_order_component_link', {
      order_id: orderId,
      component_type: 'delivery_fee',
      fiscal_receipt_id: 'SYNTH-PFR-ORDER-0002',
    }, 'idem-po-link-2', 80);
    const deliveryId = delivery.result.structuredContent.component_id as number;
    const complete = await call('purchase_order_get', { order_id: orderId }, 90);
    expect(complete.result.structuredContent.order.posted[0].posted_total_minor).toBe(1334);
    expect(complete.result.structuredContent.order.status).toBe('complete');
    expect(complete.result.structuredContent.order.receipts).toHaveLength(2);

    const other = await confirm('purchase_order_upsert', {
      provider: 'synth',
      provider_order_id: 'QA-399',
    }, 'idem-po-other', 96);
    const otherId = other.result.structuredContent.order.id as number;
    const pendingConflict = await call('purchase_order_component_link', {
      order_id: otherId,
      component_type: 'goods',
      fiscal_receipt_id: 'SYNTH-PFR-ORDER-0002',
      idempotency_key: 'idem-po-conflict',
    }, 100);
    const conflict = await call('purchase_order_component_link', {
      order_id: otherId,
      component_type: 'goods',
      fiscal_receipt_id: 'SYNTH-PFR-ORDER-0002',
      idempotency_key: 'idem-po-conflict',
      requestState: pendingConflict.result.structuredContent.requestState,
    }, 101);
    expect(conflict.result.isError, JSON.stringify(conflict.result)).toBe(true);
    expect(JSON.stringify(conflict.result)).toMatch(/DOCUMENT_ALREADY_IN_ORDER/);
    const untouched = await env.DB.prepare(
      'SELECT order_id FROM purchase_order_components WHERE pfr_canonical = ?',
    ).bind('SYNTH-PFR-ORDER-0002').all<{ order_id: number }>();
    expect(untouched.results.map((row) => row.order_id)).toEqual([orderId]);

    const removed = await confirm('purchase_order_component_unlink', {
      order_id: orderId,
      component_id: deliveryId,
    }, 'idem-po-unlink', 110);
    expect(removed.result.structuredContent.order.components.some((row: { id: number }) => row.id === deliveryId)).toBe(false);
    const stillThere = await env.DB.prepare(
      'SELECT id FROM operations WHERE fiscal_receipt_id = ?',
    ).bind('SYNTH-PFR-ORDER-0002').first<{ id: number }>();
    expect(stillThere?.id).toBeTruthy();

    await confirm('purchase_order_delete', { order_id: orderId }, 'idem-po-delete', 120);
    const gone = await call('purchase_order_get', { order_id: orderId }, 130);
    expect(gone.result.isError).toBe(true);
    expect(JSON.stringify(gone.result)).toMatch(/ORDER_NOT_FOUND/);

    const afterOps = await env.DB.prepare('SELECT id, amount_minor, fiscal_receipt_id FROM operations ORDER BY id').all();
    const afterBalance = await env.DB.prepare('SELECT balance_minor FROM accounts WHERE id = ?').bind(accountId).first<{ balance_minor: number }>();
    expect(afterOps.results).toEqual(beforeOps.results);
    expect(afterBalance?.balance_minor).toBe(beforeBalance?.balance_minor);
  });

  it('pages search results and does not treat a shared date as one group', async () => {
    for (const providerOrderId of ['A', 'B', 'C']) {
      await confirm('purchase_order_upsert', {
        provider: 'synth',
        provider_order_id: providerOrderId,
        order_date: '2026-11-07',
      }, `idem-po-page-${providerOrderId}`, providerOrderId.charCodeAt(0));
    }
    const page = await call('purchase_orders_list', { q: '2026-11-07', limit: 1 }, 200);
    expect(page.result.structuredContent.orders).toHaveLength(1);
    expect(page.result.structuredContent.next_cursor).toBeTypeOf('number');
    const rest = await call('purchase_orders_list', {
      q: '2026-11-07',
      limit: 10,
      cursor: page.result.structuredContent.next_cursor,
    }, 201);
    const ids = [
      page.result.structuredContent.orders[0].id,
      ...rest.result.structuredContent.orders.map((order: { id: number }) => order.id),
    ];
    expect(new Set(ids).size).toBe(3);
    expect(rest.result.structuredContent.next_cursor).toBeNull();
    const bad = await call('purchase_orders_list', { limit: 0 }, 202);
    expect(bad.result.isError).toBe(true);
  });

  it('rejects a missing order, a read-only write, and reconfirm; supports op links and declarative updates (AC1/AC3/AC4/AC11)', async () => {
    const missing = await call('purchase_order_get', { order_id: 999999 }, 300);
    expect(missing.result.isError).toBe(true);
    expect(JSON.stringify(missing.result)).toMatch(/ORDER_NOT_FOUND/);
    const denied = await call('purchase_order_update', {
      order_id: 1,
      note: 'no',
      idempotency_key: 'idem-po-denied',
    }, 301, ['read']);
    expect(denied.error.code).toBe(-32302);
    const unsupported = await call('purchase_order_component_reconfirm', {
      order_id: 1,
      component_id: 1,
      idempotency_key: 'idem-po-reconfirm',
    }, 302);
    expect(unsupported.result.structuredContent.resultType).not.toBe('input_required');
    expect(JSON.stringify(unsupported.result)).toMatch(/OPERATION_LINK_UNSUPPORTED/);

    // AC1: Link non-fiscal URL-less adjustment operation via operation_id and verify complete order
    const accRes = await api('POST', '/api/v2/accounts', {
      name: 'Synth PO RSD', currency: 'RSD', owner: 'Synth', country: 'SRB', balance_minor: 500000,
    });
    const accId = ((await accRes.json()) as { account: { id: number } }).account.id;
    await api('POST', '/api/v2/operations', {
      date: '2026-11-24', account_id: accId, kind: 'expense', store: 'PerSu',
      item: 'Groceries', fiscal_receipt_id: 'PERSU-PFR-9', amount_minor: -383388,
    });
    const adjRes = await api('POST', '/api/v2/operations', {
      date: '2026-11-24', account_id: accId, kind: 'expense', store: 'Wolt',
      item: 'Weight adjustment', fiscal_receipt_id: null, receipt_url: null, amount_minor: -2502,
    });
    const adj = ((await adjRes.json()) as { operation: { id: number } }).operation;
    const order = await confirm('purchase_order_upsert', {
      provider: 'wolt',
      provider_order_id: 'wolt-order-9',
      order_date: '2026-11-24',
      order_total_minor: 385890,
      order_total_currency: 'RSD',
      order_total_source: 'provider_document',
    }, 'idem-po-9', 310);
    const orderId = order.result.structuredContent.order.id as number;

    const addGoods = await call('purchase_order_update', {
      order_id: orderId,
      expected_revision: 0,
      receipt_keys: ['pfr:PERSU-PFR-9'],
      idempotency_key: 'idem-po-9-decl-add-pfr',
      auto_confirm: true,
    }, 311);
    expect(addGoods.result.structuredContent.written).toBe(true);
    expect(addGoods.result.structuredContent.order.revision).toBe(1);
    expect(addGoods.result.structuredContent.order.status).toBe('mismatch');
    expect(addGoods.result.structuredContent.order.difference_minor).toBe(2502);

    // AC3/AC4/AC11: Additive declarative update with auto_confirm:true succeeds in 1 RTT without destructive/unlink tools
    const staleAttempt = await call('purchase_order_update', {
      order_id: orderId,
      expected_revision: 0,
      components: [
        { component_type: 'goods', fiscal_receipt_id: 'PERSU-PFR-9' },
        { component_type: 'other', operation_id: adj.id, label: 'Weight adjustment' },
      ],
      idempotency_key: 'idem-po-9-stale',
      auto_confirm: true,
    }, 312);
    expect(staleAttempt.result.isError).toBe(true);
    expect(JSON.stringify(staleAttempt.result)).toMatch(/ORDER_STALE/);

    const additiveWithOp = await call('purchase_order_update', {
      order_id: orderId,
      expected_revision: 1,
      components: [
        { component_type: 'goods', fiscal_receipt_id: 'PERSU-PFR-9' },
        { component_type: 'other', operation_id: adj.id, label: 'Weight adjustment' },
      ],
      idempotency_key: 'idem-po-9-decl-add-op',
      auto_confirm: true,
    }, 313);
    expect(additiveWithOp.result.structuredContent.written).toBe(true);
    expect(additiveWithOp.result.structuredContent.order.status).toBe('complete');
    expect(additiveWithOp.result.structuredContent.order.difference_minor).toBe(0);
    const opComp = additiveWithOp.result.structuredContent.order.components.find(
      (c: { target_kind: string }) => c.target_kind === 'operation',
    );
    expect(opComp.receipt_key).toMatch(/^op:/);

    // Role update on op: receipt via receipt_key
    const roleEdit = await confirm('purchase_order_component_update', {
      order_id: orderId,
      receipt_key: opComp.receipt_key,
      component_type: 'service_fee',
      label: 'Updated label',
    }, 'idem-po-9-role-key', 314);
    expect(roleEdit.result.structuredContent.order.components.find(
      (c: { receipt_key: string | null }) => c.receipt_key === opComp.receipt_key,
    )).toMatchObject({ component_type: 'service_fee', label: 'Updated label' });

    // Removal diff MUST block auto_confirm and force MRTR input_required with diff in description
    const removalPending = await call('purchase_order_update', {
      order_id: orderId,
      expected_revision: 3,
      receipt_keys: ['pfr:PERSU-PFR-9'],
      idempotency_key: 'idem-po-9-remove',
      auto_confirm: true,
    }, 315);
    expect(removalPending.result.structuredContent.resultType).toBe('input_required');
    expect(removalPending.result.structuredContent.written).toBe(false);
    expect(removalPending.result.structuredContent.description).toMatch(/remove 1/);
    const removalDone = await call('purchase_order_update', {
      order_id: orderId,
      expected_revision: 3,
      receipt_keys: ['pfr:PERSU-PFR-9'],
      idempotency_key: 'idem-po-9-remove',
      requestState: removalPending.result.structuredContent.requestState,
    }, 316);
    expect(removalDone.result.structuredContent.written).toBe(true);
    expect(removalDone.result.structuredContent.order.components).toHaveLength(1);
    expect(removalDone.result.structuredContent.order.revision).toBe(4);

    // Non-destructive display_name rename via MCP purchase_order_update
    const renamed = await confirm('purchase_order_update', {
      order_id: orderId,
      display_name: 'Заказ через Wolt в PerSu',
    }, 'idem-po-9-rename', 317);
    expect(renamed.result.structuredContent.order.display_name).toBe('Заказ через Wolt в PerSu');
  });
});
