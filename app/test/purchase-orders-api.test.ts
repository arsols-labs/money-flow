import { env } from 'cloudflare:test';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import app from '../src/worker/index';
import mcpApp from '../src/worker/mcp-server';
import { createSessionCookie } from '../src/worker/auth';
import type { Env } from '../src/worker/types';
import { parseBackupDocument } from '../src/worker/backup';
import { PURCHASE_ORDERS_EPOCH_KEY } from '../src/shared/purchase-orders';
import { abortIfPfrTaken } from '../src/worker/receipt-groups';
import { expectErrorCode } from './api-error-helpers';
import { assertReceiptMembershipInvariants } from './receipt-membership-invariant';
import { seedAllTestRules } from './seed-test-rules';

let cookie: string;

beforeAll(async () => {
  cookie = (await createSessionCookie(env as unknown as Env, false)).split(';')[0]!;
});

beforeEach(async () => {
  await env.DB.batch([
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
  ]);
  await seedAllTestRules(env.DB);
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
  }, env as unknown as Env);
}

async function account() {
  const res = await api('POST', '/api/v2/accounts', {
    name: 'Synth RSD', currency: 'RSD', owner: 'Synth', country: 'SRB', balance_minor: 500000,
  });
  expect(res.status).toBe(201);
  return (await res.json() as { account: { id: number; balance_minor: number } }).account;
}

async function operation(accountId: number, body: Record<string, unknown>) {
  const res = await api('POST', '/api/v2/operations', {
    date: '2026-11-01', account_id: accountId, kind: 'expense', store: 'Synth shop', item: 'Goods', amount_minor: -1250,
    ...body,
  });
  expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
  return (await res.json() as { operation: { id: number; balance_minor?: number } }).operation;
}

async function createOrder(body: Record<string, unknown> = {}) {
  const res = await api('POST', '/api/v2/purchase-orders', {
    provider: 'wolt',
    provider_order_id: 'synthorder0001',
    order_date: '2026-11-01',
    order_total_minor: 1334,
    order_total_currency: 'RSD',
    order_total_source: 'provider_document',
    ...body,
  });
  expect(res.status).toBe(201);
  return (await res.json() as { order: { id: number } }).order;
}

const V235_TABLES = [
  'settings', 'accounts', 'fx_rates', 'receipts', 'pending_account_strings', 'account_aliases',
  'planned_items', 'recurring_items', 'transfers', 'operations', 'recurring_period_fulfillments',
  'imported_receipt_items', 'operation_fulfillment_links', 'import_batches', 'category_rules',
  'statement_templates',
];

function v235TableGate(doc: { format?: unknown; version?: unknown; tables?: Record<string, unknown> }): boolean {
  if (doc.format !== 'money-flow-v2-backup') return false;
  if (doc.version !== 1 && doc.version !== 2) return false;
  const tables = doc.tables ?? {};
  if (Object.keys(tables).some((name) => !V235_TABLES.includes(name))) return false;
  for (const name of V235_TABLES) {
    if (!Array.isArray(tables[name])) {
      if (name === 'statement_templates' && doc.version === 1) continue;
      if (name === 'import_batches' || name === 'category_rules') continue;
      return false;
    }
  }
  return true;
}

describe('purchase orders API', () => {
  it('refuses a no-PFR link because a reused id can match the fingerprint', async () => {
    const acc = await account();
    const created = await operation(acc.id, {
      item: 'Original goods', store: 'Store A', amount_minor: -1250, fiscal_receipt_id: null,
    });
    const before = await env.DB.prepare(
      'SELECT id, date, account_id, kind, amount_minor, item, store FROM operations WHERE id = ?',
    ).bind(created.id).first<{ id: number; date: string; account_id: number; kind: string; amount_minor: number; item: string; store: string }>();
    await env.DB.prepare('DELETE FROM operations WHERE id = ?').bind(created.id).run();
    await env.DB.prepare(
      `INSERT INTO operations (id, date, account_id, kind, item, store, amount_minor, source)
       VALUES (?, ?, ?, ?, 'Replacement goods', 'Store B', ?, 'manual')`,
    ).bind(before!.id, before!.date, before!.account_id, before!.kind, before!.amount_minor).run();
    const after = await env.DB.prepare(
      'SELECT id, date, account_id, kind, amount_minor, item, store FROM operations WHERE id = ?',
    ).bind(created.id).first<{ id: number; item: string; store: string; date: string; account_id: number; kind: string; amount_minor: number }>();
    expect(after?.id).toBe(before?.id);
    expect(after?.item).not.toBe(before?.item);
    const fingerprint = ['date', 'account_id', 'kind', 'amount_minor'] as const;
    expect(fingerprint.every((field) => before?.[field] === after?.[field])).toBe(true);
    const epochBefore = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(PURCHASE_ORDERS_EPOCH_KEY).first();
    expect(epochBefore).toBeNull();
    const order = await createOrder();
    const linkedOp = await api('POST', `/api/v2/purchase-orders/${order.id}/components`, {
      target_kind: 'operation',
      operation_id: created.id,
      component_type: 'goods',
    });
    expect(linkedOp.status).toBe(201);
    const linkBody = await linkedOp.json() as {
      created: boolean;
      component_id: number | null;
      receipt_key: string | null;
      order: { components: Array<{ target_kind: string; receipt_key: string | null; resolved: boolean }> };
    };
    expect(linkBody.created).toBe(true);
    expect(linkBody.component_id).toBeNull();
    expect(linkBody.receipt_key).toMatch(/^op:[0-9a-f-]+$/);
    expect(linkBody.order.components[0]?.resolved).toBe(true);
    // Deleting the linked operation releases op: membership via trigger; a replacement row with the same id gets a new token.
    await env.DB.prepare('DELETE FROM operations WHERE id = ?').bind(before!.id).run();
    await env.DB.prepare(
      `INSERT INTO operations (id, date, account_id, kind, item, store, amount_minor, source)
       VALUES (?, ?, ?, ?, 'After delete', 'Store C', ?, 'manual')`,
    ).bind(before!.id, before!.date, before!.account_id, before!.kind, before!.amount_minor).run();
    const released = await env.DB.prepare(
      'SELECT 1 FROM receipt_membership WHERE receipt_key = ?',
    ).bind(linkBody.receipt_key!).first();
    expect(released).toBeNull();
    const reconfirm = await api('POST', `/api/v2/purchase-orders/${order.id}/components/1/reconfirm`, {});
    expect(reconfirm.status).toBe(422);
    await expectErrorCode(reconfirm, 'OPERATION_LINK_UNSUPPORTED');
    const schema = await env.DB.prepare(
      "SELECT sql FROM sqlite_master WHERE name = 'purchase_order_components'",
    ).first<{ sql: string }>();
    expect(schema?.sql ?? '').not.toMatch(/operation_id/i);
    expect(schema?.sql ?? '').not.toMatch(/REFERENCES operations/i);
  });

  it('canonicalizes a PFR before the unique link and nets spend', async () => {
    const acc = await account();
    const balanceBefore = acc.balance_minor;
    await operation(acc.id, { item: 'Goods A', amount_minor: -1000, fiscal_receipt_id: 'aaaaaaaa-bbbbbbbb-1' });
    await operation(acc.id, { item: 'Goods B', amount_minor: -250, fiscal_receipt_id: 'AAAAAAAA-BBBBBBBB-1' });
    await operation(acc.id, { item: 'Fee', amount_minor: -84, store: 'Courier', fiscal_receipt_id: 'CCCCCCCC-DDDDDDDD-2' });
    const order = await createOrder();
    const repeat = await api('POST', '/api/v2/purchase-orders', {
      provider: 'wolt', provider_order_id: 'synthorder0001',
    });
    expect(repeat.status).toBe(200);
    expect((await repeat.json() as { created: boolean }).created).toBe(false);
    const goods = await api('POST', `/api/v2/purchase-orders/${order.id}/components`, {
      target_kind: 'pfr', component_type: 'goods', fiscal_receipt_id: 'aaaaaaaa-bbbbbbbb-1',
    });
    expect(goods.status).toBe(201);
    const fee = await api('POST', `/api/v2/purchase-orders/${order.id}/components`, {
      target_kind: 'pfr', component_type: 'service_fee', fiscal_receipt_id: 'cccccccc-dddddddd-2',
    });
    expect(fee.status).toBe(201);
    const listed = await api('GET', '/api/v2/purchase-orders');
    const body = await listed.json() as { orders: Array<{ posted: Array<{ posted_total_minor: number }>; status: string; conflict: boolean }> };
    expect(body.orders[0]?.posted[0]?.posted_total_minor).toBe(1334);
    expect(body.orders[0]?.status).toBe('complete');
    expect(body.orders[0]?.conflict).toBe(false);
    const other = await createOrder({ provider_order_id: 'synthorder0002', order_total_minor: null, order_total_currency: null, order_total_source: null });
    const duplicate = await api('POST', `/api/v2/purchase-orders/${other.id}/components`, {
      target_kind: 'pfr', component_type: 'goods', fiscal_receipt_id: '  AAAAAAAA-BBBBBBBB-1  ',
    });
    expect(duplicate.status).toBe(409);
    await expectErrorCode(duplicate, 'DOCUMENT_ALREADY_IN_ORDER');
    const nbsp = await api('POST', `/api/v2/purchase-orders/${other.id}/components`, {
      target_kind: 'pfr', component_type: 'goods', fiscal_receipt_id: '\u00A0AAAAAAAA-BBBBBBBB-1',
    });
    expect(nbsp.status).toBe(409);
    const refund = await operation(acc.id, {
      kind: 'refund', item: 'Refund', amount_minor: 100, fiscal_receipt_id: 'AAAAAAAA-BBBBBBBB-1',
    });
    expect(refund.id).toBeGreaterThan(0);
    const afterRefund = await api('GET', '/api/v2/purchase-orders');
    const refunded = await afterRefund.json() as { orders: Array<{ provider_order_id: string; posted: Array<{ posted_total_minor: number }>; status: string }> };
    expect(refunded.orders.find((item) => item.provider_order_id === 'synthorder0001')?.posted[0]?.posted_total_minor).toBe(1234);
    const balance = await env.DB.prepare('SELECT balance_minor FROM accounts WHERE id = ?').bind(acc.id).first<{ balance_minor: number }>();
    const opCount = await env.DB.prepare('SELECT COUNT(*) AS n FROM operations').first<{ n: number }>();
    const deleted = await api('DELETE', `/api/v2/purchase-orders/${order.id}`);
    expect(deleted.status).toBe(200);
    expect((await deleted.json() as { operation_count_unchanged: boolean; balance_unchanged: boolean }).operation_count_unchanged).toBe(true);
    const balanceAfter = await env.DB.prepare('SELECT balance_minor FROM accounts WHERE id = ?').bind(acc.id).first<{ balance_minor: number }>();
    const opCountAfter = await env.DB.prepare('SELECT COUNT(*) AS n FROM operations').first<{ n: number }>();
    expect(balanceAfter?.balance_minor).toBe(balance?.balance_minor);
    expect(opCountAfter?.n).toBe(opCount?.n);
    expect(balanceBefore).not.toBe(balanceAfter?.balance_minor);
  });

  it('creates one epoch for concurrent links and hides it from settings writes', async () => {
    const acc = await account();
    const ids = ['AAAAAAAA-BBBBBBBB-1', 'CCCCCCCC-DDDDDDDD-2', 'EEEEEEEE-FFFFFFFF-3', 'GGGGGGGG-HHHHHHHH-4'];
    for (const [index, pfr] of ids.entries()) {
      await operation(acc.id, { item: pfr, fiscal_receipt_id: pfr, amount_minor: -100 * (index + 1) });
    }
    const orders = await Promise.all(ids.map((pfr, index) => createOrder({ provider_order_id: `synthorder000${index + 1}` })));
    await Promise.all(orders.map((order, index) => api('POST', `/api/v2/purchase-orders/${order.id}/components`, {
      target_kind: 'pfr', component_type: 'goods', fiscal_receipt_id: ids[index],
    })));
    const epochs = await env.DB.prepare(
      'SELECT ledger_epoch FROM purchase_order_components',
    ).all<{ ledger_epoch: string }>();
    const values = new Set((epochs.results ?? []).map((row) => row.ledger_epoch));
    expect(values.size).toBe(1);
    const setting = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(PURCHASE_ORDERS_EPOCH_KEY).first<{ value: string }>();
    expect(setting?.value).toBe([...values][0]);
    const visible = await api('GET', '/api/v2/settings');
    const settings = (await visible.json() as { settings: Record<string, string> }).settings;
    expect(settings[PURCHASE_ORDERS_EPOCH_KEY]).toBeUndefined();
    const blocked = await api('PUT', `/api/v2/settings/${PURCHASE_ORDERS_EPOCH_KEY}`, { value: '22222222-2222-4222-8222-222222222222' });
    expect(blocked.status).toBe(403);
    await expectErrorCode(blocked, 'SETTING_KEY_RESERVED');
    const still = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(PURCHASE_ORDERS_EPOCH_KEY).first<{ value: string }>();
    expect(still?.value).toBe(setting?.value);
  });

  it('keeps a full backup consistent and makes the v2.35 export explicit', async () => {
    const acc = await account();
    await operation(acc.id, { fiscal_receipt_id: 'AAAAAAAA-BBBBBBBB-1', amount_minor: -1250 });
    const order = await createOrder();
    await api('POST', `/api/v2/purchase-orders/${order.id}/components`, {
      target_kind: 'pfr', component_type: 'goods', fiscal_receipt_id: 'AAAAAAAA-BBBBBBBB-1',
    });
    const full = await api('GET', '/api/v2/backup/export');
    const fullBody = await full.json() as { tables: Record<string, Array<Record<string, unknown>>>; omitted?: unknown };
    expect(fullBody.tables.purchase_orders).toHaveLength(1);
    expect(fullBody.tables.purchase_order_components).toHaveLength(1);
    expect(fullBody.tables.settings.some((row) => row.key === PURCHASE_ORDERS_EPOCH_KEY)).toBe(true);
    expect(v235TableGate(fullBody)).toBe(false);
    expect(parseBackupDocument({ confirm: true, backup: fullBody }).tables.purchase_orders).toHaveLength(1);

    const empty = await api('GET', '/api/v2/backup/export');
    await api('DELETE', `/api/v2/purchase-orders/${order.id}`);
    await env.DB.batch([
      env.DB.prepare('DELETE FROM rule_entries'),
      env.DB.prepare('DELETE FROM rule_sets'),
    ]);
    const emptyRes = await api('GET', '/api/v2/backup/export');
    const emptyBody = await emptyRes.json() as { tables: Record<string, unknown> };
    expect(emptyBody.tables.purchase_orders).toBeUndefined();
    expect(v235TableGate(emptyBody)).toBe(true);
    expect(empty.status).toBe(200);
    await seedAllTestRules(env.DB);

    await api('POST', '/api/v2/purchase-orders', {
      provider: 'wolt', provider_order_id: 'synthorder0001', order_total_minor: 1334,
      order_total_currency: 'RSD', order_total_source: 'provider_document',
    });
    const again = await api('POST', `/api/v2/purchase-orders/${(await (await api('GET', '/api/v2/purchase-orders')).json() as { orders: Array<{ id: number }> }).orders[0]!.id}/components`, {
      target_kind: 'pfr', component_type: 'goods', fiscal_receipt_id: 'AAAAAAAA-BBBBBBBB-1',
    });
    expect(again.status).toBe(201);
    const compat = await api('GET', '/api/v2/backup/export?compat=v2.35');
    const compatBody = await compat.json() as {
      tables: Record<string, Array<Record<string, unknown>>>;
      omitted: { purchase_orders: number; purchase_order_components: number };
      warning: string;
    };
    expect(compatBody.tables.purchase_orders).toBeUndefined();
    expect(compatBody.tables.settings.some((row) => row.key === PURCHASE_ORDERS_EPOCH_KEY)).toBe(false);
    expect(compatBody.omitted).toEqual({ purchase_orders: 1, purchase_order_components: 1 });
    expect(compatBody.warning).toMatch(/not included/i);
    expect(v235TableGate(compatBody)).toBe(true);

    const unconfirmed = await api('POST', '/api/v2/backup/import', { confirm: true, backup: compatBody });
    expect(unconfirmed.status).toBe(409);
    await expectErrorCode(unconfirmed, 'ORDER_GROUPINGS_REMOVAL_UNCONFIRMED');
    const stillThere = await env.DB.prepare('SELECT COUNT(*) AS n FROM purchase_orders').first<{ n: number }>();
    expect(stillThere?.n).toBe(1);
    const confirmed = await api('POST', '/api/v2/backup/import', {
      confirm: true, backup: compatBody, acknowledge_order_removal: true,
    });
    expect(confirmed.status).toBe(200);
    const gone = await env.DB.prepare('SELECT COUNT(*) AS n FROM purchase_orders').first<{ n: number }>();
    expect(gone?.n).toBe(0);

    const round = await api('GET', '/api/v2/backup/export');
    const roundBody = await round.json() as { tables: Record<string, unknown[]> };
    const restoredOrder = await api('POST', '/api/v2/purchase-orders', {
      provider: 'wolt', provider_order_id: 'synthorder0009',
    });
    expect(restoredOrder.status).toBe(201);
    const restoredId = (await restoredOrder.json() as { order: { id: number } }).order.id;
    const relink = await api('POST', `/api/v2/purchase-orders/${restoredId}/components`, {
      target_kind: 'pfr', component_type: 'goods', fiscal_receipt_id: 'AAAAAAAA-BBBBBBBB-1',
    });
    expect(relink.status).toBe(201);
    const withOrders = await api('GET', '/api/v2/backup/export');
    const withBody = await withOrders.json() as { tables: { purchase_order_components: Array<Record<string, unknown>> } };
    expect(withBody.tables.purchase_order_components[0]).toBeTruthy();
    withBody.tables.purchase_order_components = [{ ...withBody.tables.purchase_order_components[0], order_id: 999999 }];
    const badRef = await api('POST', '/api/v2/backup/import', { confirm: true, backup: withBody });
    expect(badRef.status).toBe(400);
    await expectErrorCode(badRef, 'BACKUP_REFERENCE_INVALID');
    expect(roundBody.tables).toBeTruthy();
  });

  it('leaves v2.35 reset SQL able to run and marks stale links unresolved', async () => {
    const acc = await account();
    await operation(acc.id, { fiscal_receipt_id: 'AAAAAAAA-BBBBBBBB-1' });
    const order = await createOrder();
    await api('POST', `/api/v2/purchase-orders/${order.id}/components`, {
      target_kind: 'pfr', component_type: 'goods', fiscal_receipt_id: 'AAAAAAAA-BBBBBBBB-1',
    });
    await env.DB.batch([
      env.DB.prepare('DELETE FROM operation_fulfillment_links'),
      env.DB.prepare('DELETE FROM imported_receipt_items'),
      env.DB.prepare('DELETE FROM recurring_period_fulfillments'),
      env.DB.prepare('DELETE FROM operations'),
      env.DB.prepare('DELETE FROM import_batches'),
      env.DB.prepare('DELETE FROM category_rules'),
      env.DB.prepare('DELETE FROM statement_templates'),
      env.DB.prepare('DELETE FROM transfers'),
      env.DB.prepare('DELETE FROM planned_items'),
      env.DB.prepare('DELETE FROM recurring_items'),
      env.DB.prepare('DELETE FROM account_aliases'),
      env.DB.prepare('DELETE FROM pending_account_strings'),
      env.DB.prepare('DELETE FROM receipts'),
      env.DB.prepare('DELETE FROM fx_rates'),
      env.DB.prepare('DELETE FROM accounts'),
      env.DB.prepare(`DELETE FROM settings WHERE key != 'auth_epoch' AND key NOT LIKE 'session_revoked:%' AND key NOT LIKE 'passkey_revoked:%' AND key NOT LIKE 'passkey_disabled:%'`),
    ]);
    const leftover = await env.DB.prepare('SELECT COUNT(*) AS n FROM purchase_order_components').first<{ n: number }>();
    expect(leftover?.n).toBe(1);
    const epoch = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(PURCHASE_ORDERS_EPOCH_KEY).first();
    expect(epoch).toBeNull();
    const listed = await api('GET', '/api/v2/purchase-orders');
    const body = await listed.json() as { orders: Array<{ status: string; conflict: boolean; components: Array<{ reason: string }>; posted: Array<{ posted_total_minor: number }> }> };
    expect(body.orders[0]?.components[0]?.reason).toBe('epoch_changed');
    expect(body.orders[0]?.posted[0]?.posted_total_minor).toBe(0);
    expect(body.orders[0]?.status).toBe('partial');
    expect(body.orders[0]?.conflict).toBe(false);
  });

  it('does not change analytics or the duplicate decision', async () => {
    const acc = await account();
    const seller = {
      date: '2026-10-06', account_id: acc.id, kind: 'expense', store: 'Apoteka Synth',
      comment: 'Delivery order SYNTH77', fiscal_receipt_id: 'SYNTH-PFR-SELLER-001',
    };
    expect((await api('POST', '/api/v2/operations', { ...seller, item: 'Goods A', amount_minor: -18900 })).status).toBe(201);
    const order = await createOrder({ provider_order_id: 'synth77order', order_total_minor: 107198, order_date: '2026-10-06' });
    await api('POST', `/api/v2/purchase-orders/${order.id}/components`, {
      target_kind: 'pfr', component_type: 'goods', fiscal_receipt_id: 'SYNTH-PFR-SELLER-001',
    });
    const fee = await api('POST', '/api/v2/operations', {
      ...seller, item: 'Service fee', amount_minor: -8398, store: 'Wolt Synth',
      fiscal_receipt_id: 'SYNTH-PFR-FEE-002',
    });
    expect(fee.status).toBe(201);
    const duplicate = await api('POST', '/api/v2/operations', {
      ...seller, item: 'Goods A', amount_minor: -18900,
    });
    expect(duplicate.status).toBe(409);
    const beforeLink = await (await api('POST', '/api/v2/analytics', {})).json();
    const linked = await api('POST', `/api/v2/purchase-orders/${order.id}/components`, {
      target_kind: 'pfr', component_type: 'service_fee', fiscal_receipt_id: 'SYNTH-PFR-FEE-002',
    });
    expect(linked.status).toBe(201);
    const afterLink = await (await api('POST', '/api/v2/analytics', {})).json();
    expect(afterLink).toEqual(beforeLink);
  });

  it('exports a missing epoch and restores stale links without healing them', async () => {
    const acc = await account();
    await operation(acc.id, { fiscal_receipt_id: 'AAAAAAAA-BBBBBBBB-1', amount_minor: -1250 });
    const order = await createOrder();
    const linked = await api('POST', `/api/v2/purchase-orders/${order.id}/components`, {
      target_kind: 'pfr', component_type: 'goods', fiscal_receipt_id: 'AAAAAAAA-BBBBBBBB-1',
    });
    expect(linked.status).toBe(201);
    const stored = await env.DB.prepare(
      'SELECT ledger_epoch FROM purchase_order_components',
    ).first<{ ledger_epoch: string }>();
    await legacyReset();
    const full = await api('GET', '/api/v2/backup/export');
    expect(full.status).toBe(200);
    const fullBody = await full.json() as {
      tables: { settings: Array<{ key: string; value: string }>; purchase_order_components: Array<{ ledger_epoch: string }> };
    };
    expect(fullBody.tables.purchase_order_components[0]?.ledger_epoch).toBe(stored?.ledger_epoch);
    expect(fullBody.tables.settings.some((row) => row.key === PURCHASE_ORDERS_EPOCH_KEY)).toBe(false);
    const compat = await api('GET', '/api/v2/backup/export?compat=v2.35');
    expect(compat.status).toBe(200);
    const compatBody = await compat.json() as { tables: Record<string, unknown>; omitted: { purchase_orders: number } };
    expect(compatBody.tables.purchase_orders).toBeUndefined();
    expect(compatBody.omitted.purchase_orders).toBe(1);

    const imported = await api('POST', '/api/v2/backup/import', { confirm: true, backup: fullBody });
    expect(imported.status).toBe(200);
    const epoch = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(PURCHASE_ORDERS_EPOCH_KEY).first();
    expect(epoch).toBeNull();
    const kept = await env.DB.prepare('SELECT ledger_epoch FROM purchase_order_components').first<{ ledger_epoch: string }>();
    expect(kept?.ledger_epoch).toBe(stored?.ledger_epoch);
    const fresh = await account();
    const added = await operation(fresh.id, { fiscal_receipt_id: 'AAAAAAAA-BBBBBBBB-1', amount_minor: -500, item: 'Later goods' });
    const listed = await api('GET', '/api/v2/purchase-orders');
    const body = await listed.json() as { orders: Array<{ components: Array<{ reason: string | null; resolved: boolean; operation_ids: number[] }>; posted: Array<{ posted_total_minor: number; operation_ids: number[] }> }> };
    expect(body.orders[0]?.components[0]?.reason).toBe('epoch_changed');
    expect(body.orders[0]?.components[0]?.resolved).toBe(false);
    expect(body.orders[0]?.components[0]?.operation_ids).not.toContain(added.id);
    expect(body.orders[0]?.posted[0]?.posted_total_minor).toBe(0);
    expect(body.orders[0]?.posted[0]?.operation_ids).not.toContain(added.id);
    const again = await api('GET', '/api/v2/backup/export');
    expect(again.status).toBe(200);
    const againBody = await again.json() as { tables: { settings: Array<{ key: string }>; purchase_order_components: Array<{ ledger_epoch: string }> } };
    expect(againBody.tables.purchase_order_components[0]?.ledger_epoch).toBe(stored?.ledger_epoch);
    expect(againBody.tables.settings.some((row) => row.key === PURCHASE_ORDERS_EPOCH_KEY)).toBe(false);
  });

  it('writes nothing for a no-op link or a cross-order 409, and one epoch wins a race', async () => {
    const acc = await account();
    await operation(acc.id, { item: 'Goods', fiscal_receipt_id: 'AAAAAAAA-BBBBBBBB-1', amount_minor: -1250 });
    await operation(acc.id, { item: 'Fee', fiscal_receipt_id: 'EEEEEEEE-FFFFFFFF-3', amount_minor: -300, store: 'Courier' });
    const first = await createOrder();
    const second = await createOrder({ provider_order_id: 'synthorder0002' });
    const linked = await api('POST', `/api/v2/purchase-orders/${first.id}/components`, {
      target_kind: 'pfr', component_type: 'goods', fiscal_receipt_id: 'AAAAAAAA-BBBBBBBB-1',
    });
    expect(linked.status).toBe(201);
    await env.DB.prepare('DELETE FROM settings WHERE key = ?').bind(PURCHASE_ORDERS_EPOCH_KEY).run();
    const before = await groupingRows();
    const repeat = await api('POST', `/api/v2/purchase-orders/${first.id}/components`, {
      target_kind: 'pfr', component_type: 'goods', fiscal_receipt_id: 'AAAAAAAA-BBBBBBBB-1',
    });
    expect(repeat.status).toBe(200);
    expect((await repeat.json() as { created: boolean }).created).toBe(false);
    expect(await groupingRows()).toEqual(before);
    const cross = await api('POST', `/api/v2/purchase-orders/${second.id}/components`, {
      target_kind: 'pfr', component_type: 'goods', fiscal_receipt_id: 'AAAAAAAA-BBBBBBBB-1',
    });
    expect(cross.status).toBe(409);
    await expectErrorCode(cross, 'DOCUMENT_ALREADY_IN_ORDER');
    expect(await groupingRows()).toEqual(before);
    const expected = await api('POST', `/api/v2/purchase-orders/${first.id}/components`, {
      target_kind: 'expected', component_type: 'service_fee', expected_amount_minor: 84, expected_currency: 'RSD', label: 'service fee',
    });
    expect(expected.status).toBe(201);
    await env.DB.prepare('DELETE FROM settings WHERE key = ?').bind(PURCHASE_ORDERS_EPOCH_KEY).run();
    const afterExpected = await groupingRows();
    const duplicateExpected = await api('POST', `/api/v2/purchase-orders/${first.id}/components`, {
      target_kind: 'expected', component_type: 'service_fee', expected_amount_minor: 84, expected_currency: 'RSD', label: 'service fee',
    });
    expect(duplicateExpected.status).toBe(409);
    await expectErrorCode(duplicateExpected, 'COMPONENT_DUPLICATE');
    expect(await groupingRows()).toEqual(afterExpected);

    const [valid, rejected] = await Promise.all([
      api('POST', `/api/v2/purchase-orders/${first.id}/components`, {
        target_kind: 'pfr', component_type: 'delivery_fee', fiscal_receipt_id: 'EEEEEEEE-FFFFFFFF-3',
      }),
      api('POST', `/api/v2/purchase-orders/${second.id}/components`, {
        target_kind: 'pfr', component_type: 'goods', fiscal_receipt_id: 'AAAAAAAA-BBBBBBBB-1',
      }),
    ]);
    expect([valid.status, rejected.status].sort()).toEqual([201, 409]);
    const epochs = await env.DB.prepare(
      'SELECT value FROM settings WHERE key = ?',
    ).bind(PURCHASE_ORDERS_EPOCH_KEY).all<{ value: string }>();
    expect(epochs.results).toHaveLength(1);
    const winner = epochs.results?.[0]?.value;
    const freshLink = await env.DB.prepare(
      'SELECT ledger_epoch FROM purchase_order_components WHERE pfr_canonical = ?',
    ).bind('EEEEEEEE-FFFFFFFF-3').first<{ ledger_epoch: string }>();
    expect(freshLink?.ledger_epoch).toBe(winner);
    const stale = await env.DB.prepare(
      'SELECT ledger_epoch FROM purchase_order_components WHERE pfr_canonical = ?',
    ).bind('AAAAAAAA-BBBBBBBB-1').first<{ ledger_epoch: string }>();
    expect(stale?.ledger_epoch).not.toBe(winner);
    const view = await api('GET', '/api/v2/purchase-orders');
    const orders = (await view.json() as { orders: Array<{ id: number; components: Array<{ pfr_canonical: string | null; resolved: boolean; reason: string | null }>; posted: Array<{ posted_total_minor: number; operation_ids: number[] }> }> }).orders;
    const home = orders.find((item) => item.id === first.id);
    expect(home?.components.find((component) => component.pfr_canonical === 'EEEEEEEE-FFFFFFFF-3')?.resolved).toBe(true);
    expect(home?.components.find((component) => component.pfr_canonical === 'AAAAAAAA-BBBBBBBB-1')?.reason).toBe('epoch_changed');
    expect(home?.posted.reduce((sum, row) => sum + row.posted_total_minor, 0)).toBe(300);
  });

  it('hides purchase_orders_epoch from every settings response but keeps it in a full backup', async () => {
    const acc = await account();
    await operation(acc.id, { fiscal_receipt_id: 'AAAAAAAA-BBBBBBBB-1' });
    const order = await createOrder();
    expect((await api('POST', `/api/v2/purchase-orders/${order.id}/components`, {
      target_kind: 'pfr', component_type: 'goods', fiscal_receipt_id: 'AAAAAAAA-BBBBBBBB-1',
    })).status).toBe(201);
    const epoch = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(PURCHASE_ORDERS_EPOCH_KEY).first<{ value: string }>();
    expect(epoch?.value).toBeTruthy();
    const read = await api('GET', '/api/v2/settings');
    const readBody = await read.json() as { settings: Record<string, string> };
    expect(readBody.settings[PURCHASE_ORDERS_EPOCH_KEY]).toBeUndefined();
    expect(JSON.stringify(readBody)).not.toContain(epoch!.value);
    for (const [key, value] of [['base_currency', 'EUR'], ['low_balance_threshold_minor', 50]] as const) {
      const written = await api('PUT', `/api/v2/settings/${key}`, { value });
      expect(written.status).toBe(200);
      const body = await written.json() as { settings: Record<string, string> };
      expect(body.settings[PURCHASE_ORDERS_EPOCH_KEY]).toBeUndefined();
      expect(JSON.stringify(body)).not.toContain(epoch!.value);
    }
    const reserved = await api('PUT', `/api/v2/settings/${PURCHASE_ORDERS_EPOCH_KEY}`, { value: '22222222-2222-4222-8222-222222222222' });
    expect(reserved.status).toBe(403);
    const reservedBody = await reserved.json();
    expect(JSON.stringify(reservedBody)).not.toContain(epoch!.value);
    expect(JSON.stringify(reservedBody)).not.toContain('22222222-2222-4222-8222-222222222222');
    const missing = await api('PUT', '/api/v2/settings/not_a_setting', { value: '1' });
    expect(missing.status).toBe(404);
    expect(JSON.stringify(await missing.json())).not.toContain(epoch!.value);
    const backup = await api('GET', '/api/v2/backup/export');
    const dump = await backup.json() as { tables: { settings: Array<{ key: string; value: string }> } };
    expect(dump.tables.settings).toContainEqual({ key: PURCHASE_ORDERS_EPOCH_KEY, value: epoch!.value });
  });

  it('rejects reserved provider slug "manual" on purchase-order creation', async () => {
    const res = await api('POST', '/api/v2/purchase-orders', {
      provider: 'manual',
      provider_order_id: 'collide-manual-1',
    });
    expect(res.status).toBe(400);
    await expectErrorCode(res, 'ORDER_FIELD_INVALID');
  });

  it('AC1: links URL-less operation to provider order and includes it in ?has_receipt=1', async () => {
    const acc = await account();
    await operation(acc.id, { item: 'Main basket', fiscal_receipt_id: 'PERSU-MAIN-1', amount_minor: -383388 });
    const adj = await operation(acc.id, {
      item: 'Weight diff', fiscal_receipt_id: null, receipt_url: null, amount_minor: -2502,
    });
    const adjRow = await env.DB.prepare('SELECT receipt_identity_token FROM operations WHERE id = ?').bind(adj.id).first<{ receipt_identity_token: string }>();
    expect(adjRow?.receipt_identity_token).toMatch(/^[0-9a-f-]{36}$/);

    // Before claiming, URL-less op without PFR is excluded from ?has_receipt=1
    const beforeFilter = await (await api('GET', '/api/v2/operations?has_receipt=1')).json() as { operations: Array<{ id: number }> };
    expect(beforeFilter.operations.map((o) => o.id)).not.toContain(adj.id);

    const order = await createOrder({ provider_order_id: 'persu-9', order_total_minor: 385890 });
    await api('POST', `/api/v2/purchase-orders/${order.id}/components`, {
      target_kind: 'pfr', component_type: 'goods', fiscal_receipt_id: 'PERSU-MAIN-1',
    });
    const linked = await api('POST', `/api/v2/purchase-orders/${order.id}/components`, {
      target_kind: 'operation', component_type: 'other', operation_id: adj.id, label: 'Order adjustment',
    });
    expect(linked.status).toBe(201);
    const body = await linked.json() as { order: { status: string; difference_minor: number; posted: Array<{ posted_total_minor: number }> } };
    expect(body.order.posted[0]?.posted_total_minor).toBe(385890);
    expect(body.order.status).toBe('complete');
    expect(body.order.difference_minor).toBe(0);

    const afterFilter = await (await api('GET', '/api/v2/operations?has_receipt=1')).json() as { operations: Array<{ id: number }> };
    expect(afterFilter.operations.map((o) => o.id)).toContain(adj.id);

    const inspected = await (await api('GET', `/api/v2/purchase-orders/${order.id}`)).json() as {
      order: { receipts: Array<{ operation_id: number; receipt_key: string; pfr_canonical: string | null }> };
    };
    expect(inspected.order.receipts.map((r) => r.operation_id)).toEqual([adj.id - 1, adj.id].sort((a, b) => a - b));
    expect(inspected.order.receipts.find((r) => r.operation_id === adj.id)?.receipt_key).toBe(`op:${adjRow!.receipt_identity_token}`);
  });

  it('AC7: atomically re-keys op:T -> pfr:X on PATCH /operations/:id, merges into same order, rejects cross-order 409, and trigger blocks raw SQL bypass', async () => {
    const acc = await account();
    const opA = await operation(acc.id, { item: 'Op A', fiscal_receipt_id: null, receipt_url: null, amount_minor: -1000 });
    const opB = await operation(acc.id, { item: 'Op B', fiscal_receipt_id: null, receipt_url: null, amount_minor: -500 });
    await operation(acc.id, { item: 'Other order op', fiscal_receipt_id: 'TAKEN-PFR-99', amount_minor: -700 });

    const order1 = await createOrder({ provider_order_id: 'rekey-1', order_total_minor: 1500 });
    const order2 = await createOrder({ provider_order_id: 'rekey-2', order_total_minor: 700 });
    await api('POST', `/api/v2/purchase-orders/${order1.id}/components`, {
      target_kind: 'operation', component_type: 'goods', operation_id: opA.id, label: 'Initial op',
    });
    await api('POST', `/api/v2/purchase-orders/${order2.id}/components`, {
      target_kind: 'pfr', component_type: 'goods', fiscal_receipt_id: 'TAKEN-PFR-99',
    });

    // Cross-order conflict -> 409 RECEIPT_ALREADY_GROUPED and op stays on op:T
    const conflict = await api('PATCH', `/api/v2/operations/${opA.id}`, { fiscal_receipt_id: 'taken-pfr-99' });
    expect(conflict.status).toBe(409);
    await expectErrorCode(conflict, 'RECEIPT_ALREADY_GROUPED');

    // Unclaimed PFR -> atomically re-keys op:T -> pfr:NEW-PFR-1 on order1 (revision bumped)
    const rekeyed = await api('PATCH', `/api/v2/operations/${opA.id}`, { fiscal_receipt_id: 'new-pfr-1' });
    expect(rekeyed.status).toBe(200);
    const viewed = await (await api('GET', `/api/v2/purchase-orders/${order1.id}`)).json() as {
      order: { revision: number; components: Array<{ target_kind: string; pfr_canonical: string | null; label: string | null }> };
    };
    expect(viewed.order.revision).toBe(2);
    expect(viewed.order.components).toHaveLength(1);
    expect(viewed.order.components[0]).toMatchObject({
      target_kind: 'pfr',
      pfr_canonical: 'NEW-PFR-1',
      label: 'Initial op',
    });

    // Adding a second op with the SAME PFR already on order1 merges opB's op: claim cleanly into order1
    await api('POST', `/api/v2/purchase-orders/${order1.id}/components`, {
      target_kind: 'operation', component_type: 'service_fee', operation_id: opB.id,
    });
    const merged = await api('PATCH', `/api/v2/operations/${opB.id}`, { fiscal_receipt_id: 'NEW-PFR-1' });
    expect(merged.status).toBe(200);
    const mergedOrder = await (await api('GET', `/api/v2/purchase-orders/${order1.id}`)).json() as {
      order: { posted: Array<{ posted_total_minor: number }>; components: Array<unknown> };
    };
    expect(mergedOrder.order.components).toHaveLength(1);
    expect(mergedOrder.order.posted[0]?.posted_total_minor).toBe(1500);

    // Raw SQL UPDATE adding PFR to a claimed op: must abort via trigger with RECEIPT_IN_GROUP
    const opC = await operation(acc.id, { item: 'Op C', fiscal_receipt_id: null, receipt_url: null, amount_minor: -300 });
    await api('POST', `/api/v2/purchase-orders/${order2.id}/components`, {
      target_kind: 'operation', component_type: 'other', operation_id: opC.id,
    });
    await expect(
      env.DB.prepare("UPDATE operations SET fiscal_receipt_id = 'BYPASS-PFR' WHERE id = ?").bind(opC.id).run(),
    ).rejects.toThrow(/RECEIPT_IN_GROUP/);
  });

  it('AC8: deleting an operation via API or statement_import_undo releases op: membership', async () => {
    const acc = await account();
    const manualOp = await operation(acc.id, { item: 'Temp fee', fiscal_receipt_id: null, receipt_url: null, amount_minor: -300 });
    const order = await createOrder({ provider_order_id: 'delete-release-1', order_total_minor: 300 });
    await api('POST', `/api/v2/purchase-orders/${order.id}/components`, {
      target_kind: 'operation', component_type: 'delivery_fee', operation_id: manualOp.id,
    });

    const del = await api('DELETE', `/api/v2/operations/${manualOp.id}`);
    expect(del.status).toBe(204);
    const afterDel = await (await api('GET', `/api/v2/purchase-orders/${order.id}`)).json() as {
      order: { components: unknown[] };
    };
    expect(afterDel.order.components).toEqual([]);

    // Now test statement import commit + trigger token mint + statement_import_undo release
    const imported = await api('POST', '/api/v2/statement-imports', {
      idempotency_key: 'idem-stmt-op-release',
      category_mode: 'manual',
      file_count: 1,
      rows: [{
        include: true,
        date: '2026-11-02',
        account_id: acc.id,
        kind: 'expense',
        store: 'Statement shop',
        description: 'Imported fee',
        category: 'Food',
        subcategory: null,
        amount_minor: -450,
        currency: 'RSD',
        bank_transaction_id: 'tx-stmt-rel-1',
      }],
    });
    expect(imported.status).toBe(201);
    const importBody = await imported.json() as { batch: { id: number }; inserted: Array<{ id: number }> };
    const impOpId = importBody.inserted[0]!.id;
    const impTokenRow = await env.DB.prepare('SELECT receipt_identity_token FROM operations WHERE id = ?')
      .bind(impOpId).first<{ receipt_identity_token: string | null }>();
    expect(impTokenRow?.receipt_identity_token).toMatch(/^[0-9a-f-]{36}$/);

    await api('POST', `/api/v2/purchase-orders/${order.id}/components`, {
      target_kind: 'operation', component_type: 'other', operation_id: impOpId,
    });
    const undo = await api('POST', `/api/v2/statement-imports/${importBody.batch.id}/undo`, {
      confirm: true, phrase: 'UNDO IMPORT',
    });
    expect(undo.status).toBe(200);
    const afterUndo = await env.DB.prepare('SELECT COUNT(*) AS n FROM receipt_membership WHERE order_id = ?')
      .bind(order.id).first<{ n: number }>();
    expect(afterUndo?.n).toBe(0);
  });

  it('mints receipt_identity_token eagerly on planned, recurring, POST, and raw SQL inserts (leaving transfers null)', async () => {
    const acc = await account();
    const acc2 = await account();
    const planned = await (await api('POST', '/api/v2/planned-items', {
      date: '2026-11-03', title: 'Planned buy', amount_minor: -500, currency: 'RSD', account_id: acc.id,
    })).json() as { planned_item: { id: number } };
    const matPlanned = await api('PATCH', `/api/v2/planned-items/${planned.planned_item.id}`, {
      done: true,
    });
    expect(matPlanned.status).toBe(200);

    const rec = await (await api('POST', '/api/v2/recurring-items', {
      title: 'Monthly plan', amount_minor: -600, currency: 'RSD', account_id: acc.id,
      frequency: 'monthly', day_of_month: 1, next_due_date: '2026-11-01',
    })).json() as { recurring_item: { id: number } };
    const matRec = await api('POST', `/api/v2/recurring-items/${rec.recurring_item.id}/close-period`, {
      date: '2026-11-01', account_id: acc.id, item: 'Monthly plan', amount_minor: -600,
    });
    expect([200, 201]).toContain(matRec.status);

    const transfer = await api('POST', '/api/v2/transfers', {
      date: '2026-11-04', from_account_id: acc.id, to_account_id: acc2.id,
      from_amount_minor: 1000, to_amount_minor: 1000, item: 'Move',
    });
    expect(transfer.status).toBe(201);

    const rows = await env.DB.prepare('SELECT kind, receipt_identity_token FROM operations').all<{
      kind: string; receipt_identity_token: string | null;
    }>();
    const transfers = rows.results.filter((r) => r.kind === 'transfer_out' || r.kind === 'transfer_in');
    const nonTransfers = rows.results.filter((r) => r.kind !== 'transfer_out' && r.kind !== 'transfer_in');
    expect(transfers.length).toBe(2);
    expect(nonTransfers.length).toBeGreaterThanOrEqual(2);
    expect(transfers.every((r) => r.receipt_identity_token === null)).toBe(true);
    expect(nonTransfers.every((r) => /^[0-9a-f-]{36}$/.test(r.receipt_identity_token ?? ''))).toBe(true);
  });

  it('AC10: executes read endpoints and MCP read tools with zero SQL writes', async () => {
    const acc = await account();
    await operation(acc.id, { item: 'Read test', fiscal_receipt_id: 'READ-PFR-1', amount_minor: -100 });
    const opNoPfr = await operation(acc.id, { item: 'Read URL-less', fiscal_receipt_id: null, receipt_url: null, amount_minor: -200 });
    const order = await createOrder({ provider_order_id: 'read-check-1' });
    await api('POST', `/api/v2/purchase-orders/${order.id}/components`, {
      target_kind: 'operation', component_type: 'other', operation_id: opNoPfr.id,
    });

    await env.DB.prepare(`INSERT INTO oauth_clients (id, name, created_at) VALUES ('read-audit-client', 'Read Audit', datetime('now'))`).run();

    let phase: 'rest' | 'mcp' = 'rest';
    const restWriteQueries: string[] = [];
    const mcpDomainWriteQueries: string[] = [];
    const spyingDb = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sqlText: string) => {
            if (/^\s*(?:with\b[\s\S]*?)?\b(insert|update|delete|replace)\b/i.test(sqlText)) {
              if (phase === 'rest') {
                restWriteQueries.push(sqlText);
              } else if (!/^\s*(?:UPDATE\s+oauth_tokens\b|(?:DELETE\s+FROM|INSERT\s+INTO)\s+mcp_audit_log\b)/i.test(sqlText)) {
                mcpDomainWriteQueries.push(sqlText);
              }
            }
            return target.prepare(sqlText);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const spyingEnv = { ...(env as unknown as Env), DB: spyingDb } as Env;

    for (const path of [
      '/api/v2/receipt-groups',
      '/api/v2/purchase-orders',
      `/api/v2/purchase-orders/${order.id}`,
      '/api/v2/operations?has_receipt=1',
      '/api/v2/receipts/integrity-report',
    ]) {
      const res = await app.request(path, { method: 'GET', headers: { Cookie: cookie } }, spyingEnv);
      expect(res.status, path).toBe(200);
    }
    phase = 'mcp';
    for (const [tool, args] of [
      ['receipt_groups_list', {}],
      ['purchase_orders_list', {}],
      ['purchase_order_get', { order_id: order.id }],
      ['operations_list', { has_receipt: true }],
      ['receipts_integrity_report', {}],
    ] as const) {
      const rpcRes = await mcpApp.fetch(new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }),
      }), spyingEnv, { props: { scopes: ['read'], clientId: 'read-audit-client' } } as any);
      expect(rpcRes.status, tool).toBe(200);
    }
    expect(restWriteQueries, 'REST read paths must emit zero write queries').toEqual([]);
    expect(mcpDomainWriteQueries, 'MCP read tools must emit zero domain/receipt SQL writes').toEqual([]);
  });

  it('aborts and rolls back batches via integrity_guard when constraints hold', async () => {
    const acc = await account();
    const order = await createOrder({ provider_order_id: 'guard-test-1' });
    await operation(acc.id, { item: 'Guard item', fiscal_receipt_id: 'GUARD-PFR-1', amount_minor: -900 });
    await api('POST', `/api/v2/purchase-orders/${order.id}/components`, {
      target_kind: 'pfr', component_type: 'goods', fiscal_receipt_id: 'GUARD-PFR-1',
    });

    // Direct integrity_guard abort rolls back preceding statements in batch
    await expect(
      env.DB.batch([
        env.DB.prepare("UPDATE purchase_orders SET note = 'Should roll back' WHERE id = ?").bind(order.id),
        env.DB.prepare('INSERT INTO integrity_guard (ok) SELECT 0 WHERE 1 = 1'),
      ]),
    ).rejects.toThrow();
    const noteAfter = await env.DB.prepare('SELECT note FROM purchase_orders WHERE id = ?').bind(order.id).first<{ note: string | null }>();
    expect(noteAfter?.note).toBeNull();

    // abortIfPfrTaken aborts batch via integrity_guard
    await expect(
      env.DB.batch([
        env.DB.prepare("UPDATE purchase_orders SET note = 'Conflict roll back' WHERE id = ?").bind(order.id),
        abortIfPfrTaken(env.DB, 'GUARD-PFR-1', order.id + 999, 999999),
      ]),
    ).rejects.toThrow();
    const noteAfterTaken = await env.DB.prepare('SELECT note FROM purchase_orders WHERE id = ?').bind(order.id).first<{ note: string | null }>();
    expect(noteAfterTaken?.note).toBeNull();
  });

  it('rejects malformed receipt_key encoding with 400 and bumps revision atomically on link', async () => {
    const acc = await account();
    const order = await createOrder({ provider_order_id: 'rev-atomic-1' });
    await operation(acc.id, { item: 'Milk', fiscal_receipt_id: 'REV-PFR-1', amount_minor: -300 });

    const pfrLink = await api('POST', `/api/v2/purchase-orders/${order.id}/components`, {
      target_kind: 'pfr', component_type: 'goods', fiscal_receipt_id: 'REV-PFR-1',
    });
    expect(pfrLink.status).toBe(201);
    expect(((await pfrLink.json()) as { order: { revision: number } }).order.revision).toBe(1);

    // Idempotent replay on same PFR does NOT increment revision
    const pfrReplay = await api('POST', `/api/v2/purchase-orders/${order.id}/components`, {
      target_kind: 'pfr', component_type: 'goods', fiscal_receipt_id: 'REV-PFR-1',
    });
    expect(pfrReplay.status).toBe(200);
    expect(((await pfrReplay.json()) as { order: { revision: number } }).order.revision).toBe(1);

    const expectedLink = await api('POST', `/api/v2/purchase-orders/${order.id}/components`, {
      target_kind: 'expected', component_type: 'delivery_fee', expected_amount_minor: 150, expected_currency: 'RSD',
    });
    expect(expectedLink.status).toBe(201);
    expect(((await expectedLink.json()) as { order: { revision: number } }).order.revision).toBe(2);

    const badPoKey = await api('DELETE', `/api/v2/purchase-orders/${order.id}/receipts/%E0%A4%A`);
    expect(badPoKey.status).toBe(400);
    await expectErrorCode(badPoKey, 'ORDER_FIELD_INVALID');

    const badGroupKey = await api('DELETE', '/api/v2/receipt-groups/1/receipts/%E0%A4%A?idempotency_key=idem-bad-pct');
    expect(badGroupKey.status).toBe(400);
    await expectErrorCode(badGroupKey, 'RECEIPT_GROUP_FIELD_INVALID');
  });

  it('persists, projects, and clears display_name and exposes place and FX base conversion on provider orders', async () => {
    const acc = await account();
    const rateRes = await api('PUT', '/api/v2/fx-rates/RSD', { rate: '0.01' });
    expect(rateRes.status).toBe(200);
    await operation(acc.id, {
      store: 'CRAFTER Karaburma',
      item: 'Hammer',
      amount_minor: -1500,
      fiscal_receipt_id: 'CRAFTER-PFR-1',
    });
    await operation(acc.id, {
      store: 'Wolt',
      item: 'Service fee',
      amount_minor: -500,
      fiscal_receipt_id: 'WOLT-FEE-PFR-1',
    });

    const createdRes = await api('POST', '/api/v2/purchase-orders', {
      provider: 'wolt',
      provider_order_id: 'display-name-order-1',
      order_date: '2026-11-01',
      order_total_minor: 2000,
      order_total_currency: 'RSD',
      order_total_source: 'provider_document',
      display_name: '  Custom Crafter Title  ',
    });
    expect(createdRes.status).toBe(201);
    const createdBody = await createdRes.json() as {
      order: { id: number; display_name: string | null; place: string | null; base_currency: string | null; posted_base_minor: number | null; revision: number };
    };
    expect(createdBody.order.display_name).toBe('Custom Crafter Title');

    await api('POST', `/api/v2/purchase-orders/${createdBody.order.id}/components`, {
      target_kind: 'pfr', component_type: 'goods', fiscal_receipt_id: 'CRAFTER-PFR-1',
    });
    await api('POST', `/api/v2/purchase-orders/${createdBody.order.id}/components`, {
      target_kind: 'pfr', component_type: 'service_fee', fiscal_receipt_id: 'WOLT-FEE-PFR-1',
    });

    // Updating unrelated field preserves display_name
    const notePatch = await api('PATCH', `/api/v2/purchase-orders/${createdBody.order.id}`, {
      note: 'Delivery note',
    });
    expect(notePatch.status).toBe(200);
    const noteBody = await notePatch.json() as {
      order: {
        display_name: string | null;
        place: string | null;
        base_currency: string | null;
        posted_base_minor: number | null;
        components: Array<{ base_minor?: number | null }>;
      };
    };
    expect(noteBody.order.display_name).toBe('Custom Crafter Title');
    expect(noteBody.order.place).toBe('CRAFTER Karaburma');
    expect(noteBody.order.base_currency).toBe('USD');
    expect(noteBody.order.posted_base_minor).toBe(20);
    expect(noteBody.order.components.map((c) => c.base_minor)).toEqual([-15, -5]);

    // Clearing display_name with null restores null while keeping derived place
    const clearPatch = await api('PATCH', `/api/v2/purchase-orders/${createdBody.order.id}`, {
      display_name: null,
    });
    expect(clearPatch.status).toBe(200);
    const clearBody = await clearPatch.json() as { order: { display_name: string | null; place: string | null } };
    expect(clearBody.order.display_name).toBeNull();
    expect(clearBody.order.place).toBe('CRAFTER Karaburma');

    // Overlong display_name rejected with 400
    const badTitle = await api('PATCH', `/api/v2/purchase-orders/${createdBody.order.id}`, {
      display_name: 'x'.repeat(121),
    });
    expect(badTitle.status).toBe(400);
  });
});

async function legacyReset(): Promise<void> {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM operation_fulfillment_links'),
    env.DB.prepare('DELETE FROM imported_receipt_items'),
    env.DB.prepare('DELETE FROM recurring_period_fulfillments'),
    env.DB.prepare('DELETE FROM operations'),
    env.DB.prepare('DELETE FROM import_batches'),
    env.DB.prepare('DELETE FROM category_rules'),
    env.DB.prepare('DELETE FROM statement_templates'),
    env.DB.prepare('DELETE FROM transfers'),
    env.DB.prepare('DELETE FROM planned_items'),
    env.DB.prepare('DELETE FROM recurring_items'),
    env.DB.prepare('DELETE FROM account_aliases'),
    env.DB.prepare('DELETE FROM pending_account_strings'),
    env.DB.prepare('DELETE FROM receipts'),
    env.DB.prepare('DELETE FROM fx_rates'),
    env.DB.prepare('DELETE FROM accounts'),
    env.DB.prepare(`DELETE FROM settings WHERE key != 'auth_epoch' AND key NOT LIKE 'session_revoked:%' AND key NOT LIKE 'passkey_revoked:%' AND key NOT LIKE 'passkey_disabled:%'`),
    env.DB.prepare(
      `INSERT INTO settings (key, value) VALUES ('base_currency', 'USD'), ('low_balance_threshold_minor', '100000')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ),
  ]);
}

async function groupingRows(): Promise<unknown> {
  const [settings, orders, components] = await Promise.all([
    env.DB.prepare('SELECT key, value FROM settings ORDER BY key').all(),
    env.DB.prepare(
      `SELECT id, provider, provider_order_id, order_date, order_total_minor, order_total_currency,
              order_total_source, order_total_reference, note, created_via, created_at, updated_at
         FROM purchase_orders ORDER BY id`,
    ).all(),
    env.DB.prepare(
      `SELECT id, order_id, component_type, target_kind, pfr_canonical, ledger_epoch,
              expected_amount_minor, expected_currency, label, created_at
         FROM purchase_order_components ORDER BY id`,
    ).all(),
  ]);
  return {
    settings: settings.results,
    orders: orders.results,
    components: components.results,
  };
}
