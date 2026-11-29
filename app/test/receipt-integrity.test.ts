import { env } from 'cloudflare:test';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import app from '../src/worker/index';
import mcpApp from '../src/worker/mcp-server';
import { createSessionCookie } from '../src/worker/auth';
import type { Env } from '../src/worker/types';
import { PURCHASE_ORDERS_EPOCH_KEY } from '../src/shared/purchase-orders';
import { assertReceiptMembershipInvariants } from './receipt-membership-invariant';
import { seedAllTestRules } from './seed-test-rules';

let cookie: string;

async function resetDb() {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM mcp_audit_log'),
    env.DB.prepare('DELETE FROM receipt_group_requests'),
    env.DB.prepare('DELETE FROM rule_entries'),
    env.DB.prepare('DELETE FROM rule_sets'),
    env.DB.prepare('DELETE FROM receipt_membership'),
    env.DB.prepare('DELETE FROM purchase_order_components'),
    env.DB.prepare('DELETE FROM purchase_orders'),
    env.DB.prepare('DELETE FROM operation_fulfillment_links'),
    env.DB.prepare('DELETE FROM imported_receipt_items'),
    env.DB.prepare('DELETE FROM recurring_period_fulfillments'),
    env.DB.prepare('DELETE FROM operations'),
    env.DB.prepare('DELETE FROM transfers'),
    env.DB.prepare('DELETE FROM planned_items'),
    env.DB.prepare('DELETE FROM recurring_items'),
    env.DB.prepare('DELETE FROM account_aliases'),
    env.DB.prepare('DELETE FROM pending_account_strings'),
    env.DB.prepare('DELETE FROM receipts'),
    env.DB.prepare('DELETE FROM fx_rates'),
    env.DB.prepare('DELETE FROM accounts'),
    env.DB.prepare(`DELETE FROM settings WHERE key = ?`).bind(PURCHASE_ORDERS_EPOCH_KEY),
    env.DB.prepare(
      `INSERT INTO settings (key, value) VALUES ('base_currency', 'USD'), ('low_balance_threshold_minor', '100000')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ),
    env.DB.prepare(
      `INSERT INTO oauth_clients (id, name, created_at) VALUES ('integrity-test-client', 'Integrity Client', datetime('now'))
       ON CONFLICT(id) DO NOTHING`,
    ),
  ]);
  await seedAllTestRules(env.DB);
}

async function api(method: string, path: string, body?: unknown): Promise<Response> {
  return app.request(path, {
    method,
    headers: {
      Cookie: cookie,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }, env as unknown as Env);
}

async function createAccount() {
  const res = await api('POST', '/api/v2/accounts', {
    name: 'Synth RSD', currency: 'RSD', owner: 'Synth', country: 'SRB', balance_minor: 500000,
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { account: { id: number } }).account;
}

async function callMcp(name: string, args: Record<string, unknown>, id = 1) {
  const res = await mcpApp.fetch(new Request('http://localhost/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  }), env as unknown as Env, { props: { scopes: ['read', 'write'], clientId: 'integrity-test-client' } } as any);
  expect(res.status).toBe(200);
  return await res.json() as any;
}

beforeAll(async () => {
  cookie = (await createSessionCookie(env as unknown as Env, false)).split(';')[0]!;
});

describe('receipt hygiene warnings and integrity report API/MCP', () => {
  beforeEach(resetDb);
  afterEach(async () => {
    await assertReceiptMembershipInvariants(env.DB);
  });

  it('returns warnings[] + suggested_patch on POST/PATCH /operations and omits warnings when clean', async () => {
    const acc = await createAccount();

    const dirtyCreate = await api('POST', '/api/v2/operations', {
      date: '2026-11-24',
      account_id: acc.id,
      kind: 'expense',
      store: 'PerSu',
      item: 'Groceries PFR ABCDEFGH-12345678-901',
      comment: 'Check https://suf.purs.gov.rs/v/?vl=OpaqueToken9999',
      amount_minor: -1500,
    });
    expect(dirtyCreate.status).toBe(201);
    const createdBody = await dirtyCreate.json() as {
      operation: { id: number; fiscal_receipt_id: string | null; receipt_url: string | null };
      warnings?: Array<{ code: string; field: string; suggested_patch?: Record<string, string> }>;
    };
    // Must not silently auto-fill
    expect(createdBody.operation.fiscal_receipt_id).toBeNull();
    expect(createdBody.operation.receipt_url).toBeNull();
    expect(createdBody.warnings?.map((w) => w.code)).toEqual([
      'PFR_IN_FREE_TEXT',
      'URL_IN_FREE_TEXT',
    ]);
    expect(createdBody.warnings?.[0]?.suggested_patch).toEqual({
      fiscal_receipt_id: 'ABCDEFGH-12345678-901',
    });
    expect(createdBody.warnings?.[1]?.suggested_patch).toEqual({
      receipt_url: 'https://suf.purs.gov.rs/v/?vl=OpaqueToken9999',
    });

    // Apply suggested patch explicitly -> warnings clear
    const patched = await api('PATCH', `/api/v2/operations/${createdBody.operation.id}`, {
      fiscal_receipt_id: 'ABCDEFGH-12345678-901',
      receipt_url: 'https://suf.purs.gov.rs/v/?vl=OpaqueToken9999',
    });
    expect(patched.status).toBe(200);
    const patchedBody = await patched.json() as { warnings?: unknown[] };
    expect(patchedBody.warnings).toBeUndefined();

    // Clean create omits warnings entirely
    const cleanCreate = await api('POST', '/api/v2/operations', {
      date: '2026-11-24',
      account_id: acc.id,
      kind: 'expense',
      store: 'PerSu',
      item: 'Milk',
      amount_minor: -200,
      fiscal_receipt_id: 'ABCDEFGH-12345678-902',
      receipt_url: 'https://suf.purs.gov.rs/v/?vl=OpaqueToken9998',
    });
    expect(cleanCreate.status).toBe(201);
    const cleanBody = await cleanCreate.json() as { warnings?: unknown[] };
    expect(cleanBody.warnings).toBeUndefined();
  });

  it('surfaces hygiene warnings on MCP operation_add and operation_update without mutating fields', async () => {
    const acc = await createAccount();

    const pendingAdd = await callMcp('operation_add', {
      date: '2026-11-24',
      account_id: acc.id,
      kind: 'expense',
      item: 'Slip https://suf.purs.gov.rs/v/?vl=OpaqueToken8888',
      amount_minor: -500,
      idempotency_key: 'idem-hygiene-mcp-add',
    }, 10);
    const completeAdd = await callMcp('operation_add', {
      date: '2026-11-24',
      account_id: acc.id,
      kind: 'expense',
      item: 'Slip https://suf.purs.gov.rs/v/?vl=OpaqueToken8888',
      amount_minor: -500,
      idempotency_key: 'idem-hygiene-mcp-add',
      requestState: pendingAdd.result.structuredContent.requestState,
    }, 11);
    expect(completeAdd.result.structuredContent.operation.receipt_url).toBeNull();
    expect(completeAdd.result.structuredContent.warnings).toEqual([
      expect.objectContaining({
        code: 'URL_IN_FREE_TEXT',
        field: 'item',
        suggested_patch: { receipt_url: 'https://suf.purs.gov.rs/v/?vl=OpaqueToken8888' },
      }),
    ]);

    const opId = completeAdd.result.structuredContent.operation.id as number;
    const pendingUpd = await callMcp('operation_update', {
      operation_id: opId,
      item: 'Slip without URL',
      receipt_url: 'https://suf.purs.gov.rs/v/?vl=OpaqueToken8888',
      idempotency_key: 'idem-hygiene-mcp-upd',
    }, 12);
    const completeUpd = await callMcp('operation_update', {
      operation_id: opId,
      item: 'Slip without URL',
      receipt_url: 'https://suf.purs.gov.rs/v/?vl=OpaqueToken8888',
      idempotency_key: 'idem-hygiene-mcp-upd',
      requestState: pendingUpd.result.structuredContent.requestState,
    }, 13);
    expect(completeUpd.result.structuredContent.operation.fiscal_receipt_id).toBeNull();
    expect(completeUpd.result.structuredContent.warnings).toEqual([
      expect.objectContaining({
        code: 'FISCAL_URL_WITHOUT_PFR',
        field: 'fiscal_receipt_id',
      }),
    ]);
  });

  it('returns ok:true and empty anomalies on a clean ledger, then detects hygiene, order/group anomalies, and orphan candidates', async () => {
    const acc = await createAccount();

    const emptyRes = await api('GET', '/api/v2/receipts/integrity-report');
    expect(emptyRes.status).toBe(200);
    expect(await emptyRes.json()).toEqual({
      ok: true,
      limit: 100,
      truncated: false,
      summary: {
        invariant_violations: 0,
        hygiene_warnings: 0,
        order_anomalies: 0,
        group_anomalies: 0,
        orphan_adjustment_candidates: 0,
      },
      invariant_violations: [],
      hygiene_warnings: [],
      order_anomalies: [],
      group_anomalies: [],
      orphan_adjustment_candidates: [],
    });

    // Invalid limit rejected
    expect((await api('GET', '/api/v2/receipts/integrity-report?limit=0')).status).toBe(400);
    expect((await api('GET', '/api/v2/receipts/integrity-report?limit=501')).status).toBe(400);
    const mcpBadLimit = await callMcp('receipts_integrity_report', { limit: 501 }, 20);
    expect(mcpBadLimit.result.isError).toBe(true);

    // 1. Seed a Wolt order (#9 scenario) with fiscal receipt -383388, declared total 385890 -> difference +2502
    const poRes = await api('POST', '/api/v2/purchase-orders', {
      provider: 'wolt',
      provider_order_id: 'wolt-ord-6b05c7f151a9839487bdede8',
      order_date: '2026-11-24',
      order_total_minor: 385890,
      order_total_currency: 'RSD',
      order_total_source: 'provider_document',
    });
    const order = ((await poRes.json()) as { order: { id: number } }).order;

    await api('POST', '/api/v2/operations', {
      date: '2026-11-24',
      account_id: acc.id,
      kind: 'expense',
      store: 'PerSu',
      item: 'Groceries',
      fiscal_receipt_id: 'PERSU-PFR-100',
      amount_minor: -383388,
    });
    await api('POST', `/api/v2/purchase-orders/${order.id}/components`, {
      target_kind: 'pfr',
      component_type: 'goods',
      fiscal_receipt_id: 'PERSU-PFR-100',
    });

    // 2. Orphan adjustment matching BOTH amount_and_date (-2502 vs +2502 diff) and order_token
    const orphanRes = await api('POST', '/api/v2/operations', {
      date: '2026-11-24',
      account_id: acc.id,
      kind: 'expense',
      store: 'PerSu',
      item: 'Weight diff',
      comment: 'Wolt order wolt-ord-6b05c7f151a9839487bdede8; PFR ABCDEFGH-12345678-321',
      amount_minor: -2502,
    });
    const orphanOp = ((await orphanRes.json()) as { operation: { id: number } }).operation;

    // 3. Single-member manual group anomaly (via create with 2 ops then unlinking 1)
    await api('POST', '/api/v2/operations', {
      date: '2026-11-23',
      account_id: acc.id,
      kind: 'expense',
      store: 'Shop A',
      item: 'A',
      fiscal_receipt_id: 'SINGLE-GRP-1',
      amount_minor: -100,
    });
    await api('POST', '/api/v2/operations', {
      date: '2026-11-23',
      account_id: acc.id,
      kind: 'expense',
      store: 'Shop A',
      item: 'B',
      fiscal_receipt_id: 'SINGLE-GRP-2',
      amount_minor: -200,
    });
    const grpCreate = await api('POST', '/api/v2/receipt-groups', {
      receipt_keys: ['pfr:SINGLE-GRP-1', 'pfr:SINGLE-GRP-2'],
      name: 'Shop A',
      idempotency_key: 'idem-single-grp-create',
    });
    const grpId = ((await grpCreate.json()) as { group: { id: number } }).group.id;
    await api('DELETE', `/api/v2/receipt-groups/${grpId}/receipts/${encodeURIComponent('pfr:SINGLE-GRP-2')}?idempotency_key=idem-single-grp-unlink`);

    const reportRes = await callMcp('receipts_integrity_report', { limit: 10 }, 21);
    expect(reportRes.result.isError).toBeUndefined();
    const report = reportRes.result.structuredContent;
    expect(report.ok).toBe(true);
    expect(report.summary).toEqual({
      invariant_violations: 0,
      hygiene_warnings: 1,
      order_anomalies: 1,
      group_anomalies: 1,
      orphan_adjustment_candidates: 1,
    });
    expect(report.hygiene_warnings[0]).toMatchObject({
      operation_id: orphanOp.id,
      warnings: [expect.objectContaining({ code: 'PFR_IN_FREE_TEXT', field: 'comment' })],
    });
    expect(report.order_anomalies[0]).toMatchObject({
      order_id: order.id,
      status: 'mismatch',
      difference_minor: 2502,
    });
    expect(report.group_anomalies[0]).toMatchObject({
      group_id: grpId,
      single_member: true,
    });
    expect(report.orphan_adjustment_candidates[0]).toMatchObject({
      operation_id: orphanOp.id,
      matched_orders: [
        expect.objectContaining({
          order_id: order.id,
          match_reasons: ['order_token', 'amount_and_date'],
        }),
      ],
    });
  });
});

describe('integrity-report raw SQL invariant violation detection', () => {
  beforeEach(resetDb);

  it('reports ok:false and specific violation kinds when raw SQL corrupts invariants', async () => {
    const acc = await createAccount();
    const acc2 = await createAccount();
    const poRes = await api('POST', '/api/v2/purchase-orders', {
      provider: 'wolt',
      provider_order_id: 'corrupt-ord-1',
      order_date: '2026-11-24',
    });
    const orderId = ((await poRes.json()) as { order: { id: number } }).order.id;

    // 1. Valid transfer via API, then raw UPDATE sets bogus receipt_identity_token -> transfer_has_op_token
    const xferRes = await api('POST', '/api/v2/transfers', {
      date: '2026-11-24',
      from_account_id: acc.id,
      to_account_id: acc2.id,
      from_amount_minor: 500,
      to_amount_minor: 500,
      item: 'Transfer move',
    });
    expect(xferRes.status).toBe(201);
    await env.DB.prepare(
      `UPDATE operations SET receipt_identity_token = '11111111-1111-4111-8111-111111111111' WHERE kind = 'transfer_out'`,
    ).run();

    // 2. Non-transfer operation with token cleared via raw SQL -> missing_op_token
    const missingTokenOp = await api('POST', '/api/v2/operations', {
      date: '2026-11-24', account_id: acc.id, kind: 'expense', item: 'Missing token', amount_minor: -100,
    });
    const missingTokenId = ((await missingTokenOp.json()) as { operation: { id: number } }).operation.id;
    await env.DB.prepare('UPDATE operations SET receipt_identity_token = NULL WHERE id = ?').bind(missingTokenId).run();

    // 3. Active-epoch dangling op: membership -> dangling_op_membership
    let epoch = (await env.DB.prepare(`SELECT value FROM settings WHERE key = ?`).bind(PURCHASE_ORDERS_EPOCH_KEY).first<{ value: string }>())?.value ?? null;
    if (!epoch) {
      epoch = '11111111-1111-4111-8111-111111111119';
      await env.DB.prepare(`INSERT INTO settings (key, value) VALUES (?, ?)`).bind(PURCHASE_ORDERS_EPOCH_KEY, epoch).run();
    }
    await env.DB.prepare(
      `INSERT INTO receipt_membership (order_id, receipt_key, ledger_epoch, role, created_at)
       VALUES (?, 'op:22222222-2222-4222-8222-222222222222', ?, 'other', strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))`,
    ).bind(orderId, epoch).run();

    // 4. pfr_component_missing_membership + provider_pfr_membership_missing_component
    await env.DB.prepare(
      `INSERT INTO purchase_order_components (order_id, component_type, target_kind, pfr_canonical, ledger_epoch, created_at)
       VALUES (?, 'goods', 'pfr', 'ORPHAN-COMP-1', ?, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))`,
    ).bind(orderId, epoch).run();
    await env.DB.prepare(
      `INSERT INTO receipt_membership (order_id, receipt_key, ledger_epoch, role, created_at)
       VALUES (?, 'pfr:ORPHAN-MEMB-1', ?, 'goods', strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))`,
    ).bind(orderId, epoch).run();

    const res = await api('GET', '/api/v2/receipts/integrity-report');
    expect(res.status).toBe(200);
    const report = await res.json() as {
      ok: boolean;
      invariant_violations: Array<{ kind: string }>;
    };
    expect(report.ok).toBe(false);
    const kinds = new Set(report.invariant_violations.map((v) => v.kind));
    expect(kinds).toEqual(new Set([
      'transfer_has_op_token',
      'missing_op_token',
      'dangling_op_membership',
      'pfr_component_missing_membership',
      'provider_pfr_membership_missing_component',
    ]));
  });
});
