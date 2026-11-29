// Purchase-order storage. Grouping only: these statements never touch
// operations, accounts, balances, or the duplicate-expense tables.

import { ValidationError } from './api-error';
import { normalizeCurrencyCodeSyntax, type CurrencyCatalog } from '../shared/currency';
import { canonicalizePfr } from '../shared/fiscal-receipts';
import { loadForecastSettings, loadRates } from './forecast/load';
import { loadCurrencyCatalog, loadReceiptGroupRules } from './rules-store';
import {
  canonicalFromPfrKey,
  isReceiptIdentityToken,
  operationMembershipKey,
  pfrMembershipKey,
  tokenFromOperationKey,
  type ReceiptGroupRules,
} from '../shared/receipt-groups';
import {
  abortIfIntegrity,
  abortIfPfrTaken,
  membershipOrderForKey,
  membershipOrderForPfr,
  opMembershipDelete,
  opMembershipInsert,
  pfrMembershipDelete,
  pfrMembershipInsert,
  pfrMembershipUpdateMeta,
} from './receipt-groups';
import {
  COMPONENT_TYPES,
  OPERATION_LINK_UNSUPPORTED_MESSAGE,
  ORDER_TOTAL_SOURCES,
  PURCHASE_ORDERS_EPOCH_KEY,
  isAllowedProviderOrderSlug,
  isIsoDateOnly,
  isLedgerEpoch,
  projectOrders,
  type ComponentType,
  type OrderComponentRow,
  type OrderLedgerOp,
  type OrderMembershipRow,
  type OrderRow,
  type OrderTotalSource,
  type ProjectedOrder,
} from '../shared/purchase-orders';

export { PURCHASE_ORDERS_EPOCH_KEY, OPERATION_LINK_UNSUPPORTED_MESSAGE };

const COMPONENT_TYPE_SET = new Set<string>(COMPONENT_TYPES);
const SOURCE_SET = new Set<string>(ORDER_TOTAL_SOURCES);

export interface OrderWriteInput {
  provider: string;
  provider_order_id: string;
  order_date: string | null;
  order_total_minor: number | null;
  order_total_currency: string | null;
  order_total_source: OrderTotalSource | null;
  order_total_reference: string | null;
  display_name: string | null;
  note: string | null;
}

export interface LedgerProof {
  operation_count_unchanged: boolean;
  balance_unchanged: boolean;
}

function nowIso(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function asRecord(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new ValidationError('REQUEST_BODY_INVALID');
  }
  return body as Record<string, unknown>;
}

function optionalText(value: unknown, field: string, max: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new ValidationError('ORDER_FIELD_INVALID', { field });
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > max) throw new ValidationError('ORDER_FIELD_INVALID', { field });
  return trimmed;
}

function parseTotal(body: Record<string, unknown>): Pick<
  OrderWriteInput,
  'order_total_minor' | 'order_total_currency' | 'order_total_source' | 'order_total_reference'
> {
  const minorRaw = body.order_total_minor;
  const currencyRaw = body.order_total_currency;
  const sourceRaw = body.order_total_source;
  const reference = optionalText(body.order_total_reference, 'order_total_reference', 200);
  if (reference && /:\/\//.test(reference)) {
    throw new ValidationError('ORDER_FIELD_INVALID', { field: 'order_total_reference' });
  }
  const anyTotal = minorRaw !== undefined && minorRaw !== null
    || (typeof currencyRaw === 'string' && currencyRaw.trim() !== '')
    || (typeof sourceRaw === 'string' && sourceRaw.trim() !== '');
  const allMissing = (minorRaw === undefined || minorRaw === null)
    && (currencyRaw === undefined || currencyRaw === null || currencyRaw === '')
    && (sourceRaw === undefined || sourceRaw === null || sourceRaw === '');
  if (allMissing) {
    if (reference) throw new ValidationError('ORDER_FIELD_INVALID', { field: 'order_total_reference' });
    return {
      order_total_minor: null,
      order_total_currency: null,
      order_total_source: null,
      order_total_reference: null,
    };
  }
  if (!anyTotal) throw new ValidationError('ORDER_FIELD_INVALID', { field: 'order_total_minor' });
  if (typeof minorRaw !== 'number' || !Number.isSafeInteger(minorRaw) || minorRaw < 0) {
    throw new ValidationError('ORDER_FIELD_INVALID', { field: 'order_total_minor' });
  }
  const currency = normalizeCurrencyCodeSyntax(currencyRaw);
  if (!currency) throw new ValidationError('ORDER_FIELD_INVALID', { field: 'order_total_currency' });
  if (typeof sourceRaw !== 'string' || !SOURCE_SET.has(sourceRaw)) {
    throw new ValidationError('ORDER_FIELD_INVALID', { field: 'order_total_source' });
  }
  return {
    order_total_minor: minorRaw,
    order_total_currency: currency,
    order_total_source: sourceRaw as OrderTotalSource,
    order_total_reference: reference,
  };
}

export function parseOrderWrite(body: unknown, partial: boolean): OrderWriteInput {
  const record = asRecord(body);
  if ('provider' in record && partial) {
    throw new ValidationError('ORDER_FIELD_INVALID', { field: 'provider' });
  }
  if ('provider_order_id' in record && partial) {
    throw new ValidationError('ORDER_FIELD_INVALID', { field: 'provider_order_id' });
  }
  let provider = '';
  let providerOrderId = '';
  if (!partial) {
    if (typeof record.provider !== 'string' || !isAllowedProviderOrderSlug(record.provider)) {
      throw new ValidationError('ORDER_FIELD_INVALID', { field: 'provider' });
    }
    provider = record.provider;
    providerOrderId = optionalText(record.provider_order_id, 'provider_order_id', 128) ?? '';
    if (!providerOrderId || providerOrderId.length > 128) {
      throw new ValidationError('ORDER_FIELD_INVALID', { field: 'provider_order_id' });
    }
  }
  let orderDate: string | null = null;
  if (record.order_date !== undefined && record.order_date !== null) {
    if (typeof record.order_date !== 'string' || !isIsoDateOnly(record.order_date)) {
      throw new ValidationError('ORDER_FIELD_INVALID', { field: 'order_date' });
    }
    orderDate = record.order_date;
  }
  const displayName = optionalText(record.display_name, 'display_name', 120);
  const note = optionalText(record.note, 'note', 500);
  return {
    provider,
    provider_order_id: providerOrderId,
    order_date: orderDate,
    display_name: displayName,
    note,
    ...parseTotal(record),
  };
}

export interface OrderPatchInput extends OrderWriteInput {
  expected_revision: number | null;
  receipt_keys?: string[];
  components?: ComponentWrite[];
}

export function parseOrderPatch(body: unknown, current: OrderRow): OrderPatchInput {
  const record = asRecord(body);
  if ('provider' in record) throw new ValidationError('ORDER_FIELD_INVALID', { field: 'provider' });
  if ('provider_order_id' in record) {
    throw new ValidationError('ORDER_FIELD_INVALID', { field: 'provider_order_id' });
  }
  const allowedFields = new Set([
    'order_date',
    'order_total_minor',
    'order_total_currency',
    'order_total_source',
    'order_total_reference',
    'display_name',
    'note',
    'expected_revision',
    'receipt_keys',
    'components',
  ]);
  for (const key of Object.keys(record)) {
    if (!allowedFields.has(key)) throw new ValidationError('ORDER_FIELD_INVALID', { field: key });
  }
  if ('receipt_keys' in record && 'components' in record) {
    throw new ValidationError('ORDER_FIELD_INVALID', { field: 'components' });
  }

  let expectedRevision: number | null = null;
  if (record.expected_revision !== undefined && record.expected_revision !== null) {
    if (
      typeof record.expected_revision !== 'number'
      || !Number.isSafeInteger(record.expected_revision)
      || record.expected_revision < 0
    ) {
      throw new ValidationError('ORDER_FIELD_INVALID', { field: 'expected_revision' });
    }
    expectedRevision = record.expected_revision;
  }

  let receiptKeys: string[] | undefined;
  if ('receipt_keys' in record) {
    if (expectedRevision === null) {
      throw new ValidationError('ORDER_FIELD_INVALID', { field: 'expected_revision' });
    }
    if (!Array.isArray(record.receipt_keys) || record.receipt_keys.length > 100) {
      throw new ValidationError('ORDER_FIELD_INVALID', { field: 'receipt_keys' });
    }
    const normalized: string[] = [];
    const seen = new Set<string>();
    for (const rawKey of record.receipt_keys) {
      if (typeof rawKey !== 'string' || rawKey.length < 4 || rawKey.length > 170) {
        throw new ValidationError('ORDER_FIELD_INVALID', { field: 'receipt_keys' });
      }
      const pfr = canonicalFromPfrKey(rawKey);
      const token = tokenFromOperationKey(rawKey);
      const key = pfr ? pfrMembershipKey(pfr) : token ? operationMembershipKey(token) : null;
      if (!key || seen.has(key)) {
        throw new ValidationError('ORDER_FIELD_INVALID', { field: 'receipt_keys' });
      }
      seen.add(key);
      normalized.push(key);
    }
    receiptKeys = normalized;
  }

  let components: ComponentWrite[] | undefined;
  if ('components' in record) {
    if (expectedRevision === null) {
      throw new ValidationError('ORDER_FIELD_INVALID', { field: 'expected_revision' });
    }
    if (!Array.isArray(record.components) || record.components.length > 100) {
      throw new ValidationError('ORDER_FIELD_INVALID', { field: 'components' });
    }
    const parsedComponents: ComponentWrite[] = [];
    const seenKeys = new Set<string>();
    const seenOpIds = new Set<number>();
    const seenExpected = new Set<string>();
    for (const item of record.components) {
      const comp = parseComponentWrite(item);
      if (comp.target_kind === 'pfr') {
        const parsed = canonicalizePfr(comp.fiscal_receipt_id);
        if (!parsed.ok || !parsed.value) {
          throw new ValidationError('INVALID_FISCAL_RECEIPT_ID');
        }
        const key = pfrMembershipKey(parsed.value);
        if (seenKeys.has(key)) throw new ValidationError('ORDER_FIELD_INVALID', { field: 'components' });
        seenKeys.add(key);
      } else if (comp.target_kind === 'operation') {
        if (comp.receipt_key) {
          if (seenKeys.has(comp.receipt_key)) {
            throw new ValidationError('ORDER_FIELD_INVALID', { field: 'components' });
          }
          seenKeys.add(comp.receipt_key);
        }
        if (comp.operation_id !== null) {
          if (seenOpIds.has(comp.operation_id)) {
            throw new ValidationError('ORDER_FIELD_INVALID', { field: 'components' });
          }
          seenOpIds.add(comp.operation_id);
        }
      } else {
        const expectedKey = `${comp.component_type}\0${comp.expected_amount_minor}\0${comp.expected_currency}\0${comp.label ?? ''}`;
        if (seenExpected.has(expectedKey)) {
          throw new ValidationError('ORDER_FIELD_INVALID', { field: 'components' });
        }
        seenExpected.add(expectedKey);
      }
      parsedComponents.push(comp);
    }
    components = parsedComponents;
  }

  const next: Record<string, unknown> = {
    order_date: 'order_date' in record ? record.order_date : current.order_date,
    order_total_minor: 'order_total_minor' in record ? record.order_total_minor : current.order_total_minor,
    order_total_currency: 'order_total_currency' in record ? record.order_total_currency : current.order_total_currency,
    order_total_source: 'order_total_source' in record ? record.order_total_source : current.order_total_source,
    order_total_reference: 'order_total_reference' in record ? record.order_total_reference : current.order_total_reference,
    display_name: 'display_name' in record ? record.display_name : (current.display_name ?? null),
    note: 'note' in record ? record.note : current.note,
  };
  const parsed = parseOrderWrite(next, true);
  return {
    ...parsed,
    provider: current.provider,
    provider_order_id: current.provider_order_id,
    expected_revision: expectedRevision,
    ...(receiptKeys !== undefined ? { receipt_keys: receiptKeys } : {}),
    ...(components !== undefined ? { components } : {}),
  };
}

export interface ComponentWrite {
  component_type: ComponentType;
  target_kind: 'pfr' | 'expected' | 'operation';
  fiscal_receipt_id: string | null;
  operation_id: number | null;
  receipt_key: string | null;
  expected_amount_minor: number | null;
  expected_currency: string | null;
  label: string | null;
}

export function parseComponentWrite(body: unknown): ComponentWrite {
  const record = asRecord(body);
  if (typeof record.component_type !== 'string' || !COMPONENT_TYPE_SET.has(record.component_type)) {
    throw new ValidationError('ORDER_FIELD_INVALID', { field: 'component_type' });
  }
  const label = optionalText(record.label, 'label', 120);
  const kind = record.target_kind;
  if (kind !== undefined && kind !== 'pfr' && kind !== 'expected' && kind !== 'operation') {
    throw new ValidationError('ORDER_FIELD_INVALID', { field: 'target_kind' });
  }
  const hasExpected = record.expected_amount_minor !== undefined && record.expected_amount_minor !== null
    || (typeof record.expected_currency === 'string' && record.expected_currency.trim() !== '');
  const fiscal = record.fiscal_receipt_id;
  const hasPfr = fiscal !== undefined && fiscal !== null && fiscal !== '';
  const opIdRaw = record.operation_id;
  const hasOpId = opIdRaw !== undefined && opIdRaw !== null;
  const keyRaw = record.receipt_key;
  const hasKey = keyRaw !== undefined && keyRaw !== null && keyRaw !== '';

  if (hasKey) {
    if (typeof keyRaw !== 'string') throw new ValidationError('ORDER_FIELD_INVALID', { field: 'receipt_key' });
    if (hasPfr || hasOpId || hasExpected || kind === 'expected') {
      throw new ValidationError('ORDER_FIELD_INVALID', { field: 'receipt_key' });
    }
    const trimmedKey = keyRaw.trim();
    const pfr = canonicalFromPfrKey(trimmedKey);
    const token = tokenFromOperationKey(trimmedKey);
    if (pfr) {
      if (kind !== undefined && kind !== 'pfr') {
        throw new ValidationError('ORDER_FIELD_INVALID', { field: 'target_kind' });
      }
      return {
        component_type: record.component_type as ComponentType,
        target_kind: 'pfr',
        fiscal_receipt_id: pfr,
        operation_id: null,
        receipt_key: pfrMembershipKey(pfr),
        expected_amount_minor: null,
        expected_currency: null,
        label,
      };
    }
    if (token) {
      if (kind !== undefined && kind !== 'operation') {
        throw new ValidationError('ORDER_FIELD_INVALID', { field: 'target_kind' });
      }
      return {
        component_type: record.component_type as ComponentType,
        target_kind: 'operation',
        fiscal_receipt_id: null,
        operation_id: null,
        receipt_key: operationMembershipKey(token),
        expected_amount_minor: null,
        expected_currency: null,
        label,
      };
    }
    throw new ValidationError('ORDER_FIELD_INVALID', { field: 'receipt_key' });
  }

  if (hasOpId || kind === 'operation') {
    if (hasPfr || hasExpected) {
      throw new ValidationError('ORDER_FIELD_INVALID', { field: 'operation_id' });
    }
    if (typeof opIdRaw !== 'number' || !Number.isSafeInteger(opIdRaw) || opIdRaw <= 0) {
      throw new ValidationError('ORDER_FIELD_INVALID', { field: 'operation_id' });
    }
    return {
      component_type: record.component_type as ComponentType,
      target_kind: 'operation',
      fiscal_receipt_id: null,
      operation_id: opIdRaw,
      receipt_key: null,
      expected_amount_minor: null,
      expected_currency: null,
      label,
    };
  }

  if (hasPfr || kind === 'pfr') {
    if (hasExpected) throw new ValidationError('ORDER_FIELD_INVALID', { field: 'expected_amount_minor' });
    return {
      component_type: record.component_type as ComponentType,
      target_kind: 'pfr',
      fiscal_receipt_id: typeof fiscal === 'string' ? fiscal : null,
      operation_id: null,
      receipt_key: null,
      expected_amount_minor: null,
      expected_currency: null,
      label,
    };
  }
  if (typeof record.expected_amount_minor !== 'number' || !Number.isSafeInteger(record.expected_amount_minor) || record.expected_amount_minor === 0) {
    throw new ValidationError('ORDER_FIELD_INVALID', { field: 'expected_amount_minor' });
  }
  const currency = normalizeCurrencyCodeSyntax(record.expected_currency);
  if (!currency) throw new ValidationError('ORDER_FIELD_INVALID', { field: 'expected_currency' });
  return {
    component_type: record.component_type as ComponentType,
    target_kind: 'expected',
    fiscal_receipt_id: null,
    operation_id: null,
    receipt_key: null,
    expected_amount_minor: record.expected_amount_minor,
    expected_currency: currency,
    label,
  };
}

async function ledgerStamp(db: D1Database): Promise<string> {
  const [count, balances] = await Promise.all([
    db.prepare('SELECT COUNT(*) AS n FROM operations').first<{ n: number }>(),
    db.prepare('SELECT id, balance_minor FROM accounts ORDER BY id').all<{ id: number; balance_minor: number }>(),
  ]);
  return JSON.stringify({ n: count?.n ?? 0, b: balances.results ?? [] });
}

async function withProof<T extends Record<string, unknown>>(
  db: D1Database,
  fn: () => Promise<T>,
): Promise<T & LedgerProof> {
  const before = await ledgerStamp(db);
  const result = await fn();
  const after = await ledgerStamp(db);
  return {
    ...result,
    operation_count_unchanged: before === after,
    balance_unchanged: before === after,
  };
}

async function loadRows(db: D1Database): Promise<{
  orders: OrderRow[];
  components: OrderComponentRow[];
  memberships: OrderMembershipRow[];
  operations: OrderLedgerOp[];
  epoch: string | null;
  ratesE9: Map<string, number>;
  baseCurrency: string | null;
  currencyCatalog: CurrencyCatalog;
  groupRules: ReceiptGroupRules;
}> {
  const currencyCatalog = await loadCurrencyCatalog(db);
  const [orders, components, memberships, operations, epoch, ratesE9, settings, groupRules] = await Promise.all([
    db.prepare(
      `SELECT id, provider, provider_order_id, order_date, order_total_minor, order_total_currency,
              order_total_source, order_total_reference, display_name, note, revision
         FROM purchase_orders
        WHERE kind = 'provider'`,
    ).all<OrderRow>(),
    db.prepare(
      `SELECT id, order_id, component_type, target_kind, pfr_canonical, ledger_epoch,
              expected_amount_minor, expected_currency, label
         FROM purchase_order_components`,
    ).all<OrderComponentRow>(),
    db.prepare(
      `SELECT m.id, m.order_id, m.receipt_key, m.ledger_epoch, m.role, m.label
         FROM receipt_membership m
         JOIN purchase_orders po ON po.id = m.order_id
        WHERE po.kind = 'provider'`,
    ).all<OrderMembershipRow>(),
    db.prepare(
      `SELECT o.id, o.kind, o.amount_minor, o.store, o.fiscal_receipt_id, o.receipt_identity_token, a.currency AS currency
         FROM operations o
         JOIN accounts a ON a.id = o.account_id`,
    ).all<OrderLedgerOp>(),
    db.prepare('SELECT value FROM settings WHERE key = ?').bind(PURCHASE_ORDERS_EPOCH_KEY).first<{ value: string }>(),
    loadRates(db),
    loadForecastSettings(db, currencyCatalog),
    loadReceiptGroupRules(db),
  ]);
  return {
    orders: orders.results ?? [],
    components: (components.results ?? []).map((row) => {
      if (row.target_kind !== 'expected' && row.target_kind !== 'pfr') {
        throw new Error(`Unexpected purchase_order_components target_kind: ${String(row.target_kind)}`);
      }
      return {
        ...row,
        target_kind: row.target_kind,
      };
    }),
    memberships: memberships.results ?? [],
    operations: operations.results ?? [],
    epoch: epoch && isLedgerEpoch(epoch.value) ? epoch.value : null,
    ratesE9,
    baseCurrency: settings.baseCurrency,
    currencyCatalog,
    groupRules,
  };
}

export async function listProjectedOrders(db: D1Database): Promise<ProjectedOrder[]> {
  const loaded = await loadRows(db);
  return projectOrders(loaded.orders, loaded.components, loaded.operations, loaded.epoch, loaded.memberships, {
    ratesE9: loaded.ratesE9,
    baseCurrency: loaded.baseCurrency,
    fxAnchorCurrency: loaded.currencyCatalog.fxAnchorCode,
    currencyCatalog: loaded.currencyCatalog,
    rules: loaded.groupRules,
  });
}

async function requireOrder(db: D1Database, id: number): Promise<OrderRow & { revision: number }> {
  const row = await db.prepare(
    `SELECT id, provider, provider_order_id, order_date, order_total_minor, order_total_currency,
            order_total_source, order_total_reference, display_name, note, revision, kind
       FROM purchase_orders WHERE id = ?`,
  ).bind(id).first<OrderRow & { revision: number; kind: string }>();
  if (!row || row.kind !== 'provider') throw new ValidationError('ORDER_NOT_FOUND', undefined, 404);
  return row;
}

function orderOf(orders: ProjectedOrder[], id: number): ProjectedOrder {
  const order = orders.find((item) => item.id === id);
  if (!order) throw new ValidationError('ORDER_NOT_FOUND', undefined, 404);
  return order;
}

export async function upsertOrder(
  db: D1Database,
  input: OrderWriteInput,
  createdVia: 'api' | 'mcp',
): Promise<{ created: boolean; order: ProjectedOrder } & LedgerProof> {
  return withProof(db, async () => {
    const now = nowIso();
    const inserted = await db.prepare(
      `INSERT INTO purchase_orders (
         provider, provider_order_id, order_date, order_total_minor, order_total_currency,
         order_total_source, order_total_reference, display_name, note, created_via, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(provider, provider_order_id) DO NOTHING`,
    ).bind(
      input.provider,
      input.provider_order_id,
      input.order_date,
      input.order_total_minor,
      input.order_total_currency,
      input.order_total_source,
      input.order_total_reference,
      input.display_name,
      input.note,
      createdVia,
      now,
      now,
    ).run();
    const created = (inserted.meta.changes ?? 0) > 0;
    const row = await db.prepare(
      'SELECT id FROM purchase_orders WHERE provider = ? AND provider_order_id = ?',
    ).bind(input.provider, input.provider_order_id).first<{ id: number }>();
    if (!row) throw new ValidationError('ORDER_NOT_FOUND', undefined, 404);
    const orders = await listProjectedOrders(db);
    return { created, order: orderOf(orders, row.id) };
  });
}

function isTransfer(kind: string): boolean {
  return kind === 'transfer_out' || kind === 'transfer_in';
}

interface ResolvedOpTarget {
  target_kind: 'pfr' | 'operation';
  receipt_key: string;
  pfr_canonical: string | null;
  operation_token: string | null;
}

async function resolveOperationTarget(
  db: D1Database,
  input: { operation_id: number | null; receipt_key: string | null },
): Promise<ResolvedOpTarget> {
  if (input.operation_id !== null) {
    const op = await db.prepare(
      'SELECT id, kind, fiscal_receipt_id, receipt_identity_token FROM operations WHERE id = ?',
    ).bind(input.operation_id).first<{
      id: number;
      kind: string;
      fiscal_receipt_id: string | null;
      receipt_identity_token: string | null;
    }>();
    if (!op || isTransfer(op.kind)) {
      throw new ValidationError('LINK_TARGET_NOT_FOUND', undefined, 404);
    }
    const parsedPfr = canonicalizePfr(op.fiscal_receipt_id);
    if (parsedPfr.ok && parsedPfr.value) {
      return {
        target_kind: 'pfr',
        receipt_key: pfrMembershipKey(parsedPfr.value),
        pfr_canonical: parsedPfr.value,
        operation_token: null,
      };
    }
    if (!isReceiptIdentityToken(op.receipt_identity_token)) {
      throw new ValidationError('STALE_RECEIPT', undefined, 409);
    }
    return {
      target_kind: 'operation',
      receipt_key: operationMembershipKey(op.receipt_identity_token),
      pfr_canonical: null,
      operation_token: op.receipt_identity_token,
    };
  }
  const token = input.receipt_key ? tokenFromOperationKey(input.receipt_key) : null;
  if (!token) throw new ValidationError('ORDER_FIELD_INVALID', { field: 'receipt_key' });
  const op = await db.prepare(
    'SELECT id, kind, fiscal_receipt_id, receipt_identity_token FROM operations WHERE receipt_identity_token = ?',
  ).bind(token).first<{
    id: number;
    kind: string;
    fiscal_receipt_id: string | null;
    receipt_identity_token: string | null;
  }>();
  if (!op || isTransfer(op.kind)) {
    throw new ValidationError('LINK_TARGET_NOT_FOUND', undefined, 404);
  }
  const parsedPfr = canonicalizePfr(op.fiscal_receipt_id);
  if (parsedPfr.ok && parsedPfr.value) {
    throw new ValidationError('STALE_RECEIPT', undefined, 409);
  }
  return {
    target_kind: 'operation',
    receipt_key: operationMembershipKey(token),
    pfr_canonical: null,
    operation_token: token,
  };
}

function bumpOrderRevisionStmt(db: D1Database, orderId: number, now: string): D1PreparedStatement {
  return db.prepare(
    `UPDATE purchase_orders SET revision = revision + 1, updated_at = ? WHERE id = ? AND kind = 'provider'`,
  ).bind(now, orderId);
}

export async function patchOrder(
  db: D1Database,
  id: number,
  input: OrderPatchInput,
): Promise<{ order: ProjectedOrder } & LedgerProof> {
  return withProof(db, async () => {
    const current = await requireOrder(db, id);
    if (input.expected_revision !== null && input.expected_revision !== current.revision) {
      throw new ValidationError('ORDER_STALE', undefined, 409);
    }
    const now = nowIso();
    const epoch = crypto.randomUUID();
    const isDeclarative = input.receipt_keys !== undefined || input.components !== undefined;

    if (!isDeclarative) {
      const updated = await db.prepare(
        `UPDATE purchase_orders
            SET order_date = ?, order_total_minor = ?, order_total_currency = ?,
                order_total_source = ?, order_total_reference = ?, display_name = ?, note = ?,
                revision = revision + 1, updated_at = ?
          WHERE id = ? AND kind = 'provider' AND (? IS NULL OR revision = ?)`,
      ).bind(
        input.order_date,
        input.order_total_minor,
        input.order_total_currency,
        input.order_total_source,
        input.order_total_reference,
        input.display_name,
        input.note,
        now,
        id,
        input.expected_revision,
        input.expected_revision,
      ).run();
      if ((updated.meta.changes ?? 0) < 1) {
        const latest = await db.prepare('SELECT revision FROM purchase_orders WHERE id = ? AND kind = \'provider\'')
          .bind(id).first<{ revision: number }>();
        if (!latest) throw new ValidationError('ORDER_NOT_FOUND', undefined, 404);
        throw new ValidationError('ORDER_STALE', undefined, 409);
      }
      return { order: orderOf(await listProjectedOrders(db), id) };
    }

    const [existingMemberships, existingComponents] = await Promise.all([
      db.prepare('SELECT id, order_id, receipt_key, ledger_epoch, role, label FROM receipt_membership WHERE order_id = ?')
        .bind(id).all<OrderMembershipRow>(),
      db.prepare('SELECT id, order_id, component_type, target_kind, pfr_canonical, ledger_epoch, expected_amount_minor, expected_currency, label FROM purchase_order_components WHERE order_id = ?')
        .bind(id).all<OrderComponentRow>(),
    ]);
    const currentMembersByKey = new Map<string, OrderMembershipRow>();
    for (const row of existingMemberships.results ?? []) currentMembersByKey.set(row.receipt_key, row);
    const currentPfrComponentsByKey = new Map<string, OrderComponentRow>();
    const currentExpectedRows: OrderComponentRow[] = [];
    for (const row of existingComponents.results ?? []) {
      if (row.target_kind === 'pfr' && row.pfr_canonical) {
        currentPfrComponentsByKey.set(row.pfr_canonical, row);
      } else if (row.target_kind === 'expected') {
        currentExpectedRows.push(row);
      }
    }

    const desiredMembers = new Map<string, {
      target_kind: 'pfr' | 'operation';
      pfr_canonical: string | null;
      role: ComponentType;
      label: string | null;
    }>();
    const desiredExpected: Array<{
      component_type: ComponentType;
      expected_amount_minor: number;
      expected_currency: string;
      label: string | null;
    }> = [];

    if (input.receipt_keys !== undefined) {
      for (const rawKey of input.receipt_keys) {
        const pfr = canonicalFromPfrKey(rawKey);
        if (pfr) {
          await pfrIsLinked(db, pfr);
          const existingComp = currentPfrComponentsByKey.get(pfr);
          const existingMember = currentMembersByKey.get(rawKey);
          desiredMembers.set(rawKey, {
            target_kind: 'pfr',
            pfr_canonical: pfr,
            role: (existingComp?.component_type ?? existingMember?.role ?? 'other') as ComponentType,
            label: existingComp?.label ?? existingMember?.label ?? null,
          });
        } else {
          const resolved = await resolveOperationTarget(db, { operation_id: null, receipt_key: rawKey });
          const existingMember = currentMembersByKey.get(resolved.receipt_key);
          desiredMembers.set(resolved.receipt_key, {
            target_kind: 'operation',
            pfr_canonical: null,
            role: (existingMember?.role ?? 'other') as ComponentType,
            label: existingMember?.label ?? null,
          });
        }
      }
    } else if (input.components !== undefined) {
      for (const comp of input.components) {
        if (comp.target_kind === 'expected') {
          desiredExpected.push({
            component_type: comp.component_type,
            expected_amount_minor: comp.expected_amount_minor!,
            expected_currency: comp.expected_currency!,
            label: comp.label,
          });
          continue;
        }
        if (comp.target_kind === 'pfr') {
          const parsed = canonicalizePfr(comp.fiscal_receipt_id);
          if (!parsed.ok) throw new ValidationError('INVALID_FISCAL_RECEIPT_ID');
          if (!parsed.value) throw new ValidationError('LINK_TARGET_NOT_FOUND', undefined, 404);
          await pfrIsLinked(db, parsed.value);
          const key = pfrMembershipKey(parsed.value);
          if (desiredMembers.has(key)) throw new ValidationError('ORDER_FIELD_INVALID', { field: 'components' });
          desiredMembers.set(key, {
            target_kind: 'pfr',
            pfr_canonical: parsed.value,
            role: comp.component_type,
            label: comp.label,
          });
          continue;
        }
        const resolved = await resolveOperationTarget(db, {
          operation_id: comp.operation_id,
          receipt_key: comp.receipt_key,
        });
        if (resolved.target_kind === 'pfr' && resolved.pfr_canonical) {
          if (desiredMembers.has(resolved.receipt_key)) {
            throw new ValidationError('ORDER_FIELD_INVALID', { field: 'components' });
          }
          desiredMembers.set(resolved.receipt_key, {
            target_kind: 'pfr',
            pfr_canonical: resolved.pfr_canonical,
            role: comp.component_type,
            label: comp.label,
          });
        } else {
          if (desiredMembers.has(resolved.receipt_key)) {
            throw new ValidationError('ORDER_FIELD_INVALID', { field: 'components' });
          }
          desiredMembers.set(resolved.receipt_key, {
            target_kind: 'operation',
            pfr_canonical: null,
            role: comp.component_type,
            label: comp.label,
          });
        }
      }
    }

    for (const [key, entry] of desiredMembers) {
      const holder = await membershipOrderForKey(db, key);
      if (holder !== null && holder !== id) {
        throw new ValidationError('RECEIPT_ALREADY_GROUPED', undefined, 409);
      }
      if (entry.target_kind === 'pfr' && entry.pfr_canonical) {
        const compHolder = await db.prepare(
          'SELECT order_id FROM purchase_order_components WHERE pfr_canonical = ?',
        ).bind(entry.pfr_canonical).first<{ order_id: number }>();
        if (compHolder && compHolder.order_id !== id) {
          throw new ValidationError('DOCUMENT_ALREADY_IN_ORDER', undefined, 409);
        }
      }
    }

    const expectedAfterCount = input.components !== undefined ? desiredExpected.length : currentExpectedRows.length;
    const desiredPfrCount = [...desiredMembers.values()].filter((entry) => entry.target_kind === 'pfr').length;
    const desiredMemberCount = desiredMembers.size;

    const statements: D1PreparedStatement[] = [];
    if (desiredMemberCount > 0 || (input.components !== undefined && desiredExpected.length > 0)) {
      statements.push(db.prepare(
        `INSERT INTO settings (key, value)
         SELECT ?, ?
          WHERE NOT EXISTS (SELECT 1 FROM settings WHERE key = ?)`,
      ).bind(PURCHASE_ORDERS_EPOCH_KEY, epoch, PURCHASE_ORDERS_EPOCH_KEY));
    }

    const expectedRev = current.revision;
    statements.push(db.prepare(
      `UPDATE purchase_orders
          SET order_date = ?, order_total_minor = ?, order_total_currency = ?,
              order_total_source = ?, order_total_reference = ?, display_name = ?, note = ?,
              revision = revision + 1, updated_at = ?
        WHERE id = ? AND kind = 'provider' AND revision = ?`,
    ).bind(
      input.order_date,
      input.order_total_minor,
      input.order_total_currency,
      input.order_total_source,
      input.order_total_reference,
      input.display_name,
      input.note,
      now,
      id,
      expectedRev,
    ));
    statements.push(abortIfIntegrity(
      db,
      `NOT EXISTS (SELECT 1 FROM purchase_orders WHERE id = ? AND kind = 'provider' AND revision = ?)`,
      id,
      expectedRev + 1,
    ));

    for (const key of currentMembersByKey.keys()) {
      if (!desiredMembers.has(key)) {
        statements.push(db.prepare('DELETE FROM receipt_membership WHERE order_id = ? AND receipt_key = ?').bind(id, key));
      }
    }
    for (const [pfr, row] of currentPfrComponentsByKey) {
      if (!desiredMembers.has(pfrMembershipKey(pfr))) {
        statements.push(db.prepare('DELETE FROM purchase_order_components WHERE id = ? AND order_id = ?').bind(row.id, id));
      }
    }
    if (input.components !== undefined && currentExpectedRows.length > 0) {
      statements.push(db.prepare("DELETE FROM purchase_order_components WHERE order_id = ? AND target_kind = 'expected'").bind(id));
    }

    for (const [key, entry] of desiredMembers) {
      if (entry.target_kind === 'pfr' && entry.pfr_canonical) {
        const existingComp = currentPfrComponentsByKey.get(entry.pfr_canonical);
        if (existingComp) {
          statements.push(db.prepare(
            'UPDATE purchase_order_components SET component_type = ?, label = ? WHERE id = ? AND order_id = ?',
          ).bind(entry.role, entry.label, existingComp.id, id));
        } else {
          statements.push(db.prepare(
            `INSERT INTO purchase_order_components (
               order_id, component_type, target_kind, pfr_canonical, ledger_epoch, label, created_at
             )
             SELECT ?, ?, 'pfr', ?, s.value, ?, ?
               FROM settings s
              WHERE s.key = ?
                AND NOT EXISTS (SELECT 1 FROM purchase_order_components WHERE pfr_canonical = ?)
                AND NOT EXISTS (SELECT 1 FROM receipt_membership WHERE receipt_key = ?)`,
          ).bind(id, entry.role, entry.pfr_canonical, entry.label, now, PURCHASE_ORDERS_EPOCH_KEY, entry.pfr_canonical, key));
        }
        if (currentMembersByKey.has(key)) {
          statements.push(pfrMembershipUpdateMeta(db, id, entry.pfr_canonical, entry.role, entry.label));
        } else {
          statements.push(pfrMembershipInsert(db, id, entry.pfr_canonical, now, entry.role, entry.label));
        }
      } else if (entry.target_kind === 'operation') {
        const token = tokenFromOperationKey(key)!;
        if (currentMembersByKey.has(key)) {
          statements.push(db.prepare(
            'UPDATE receipt_membership SET role = ?, label = ? WHERE order_id = ? AND receipt_key = ?',
          ).bind(entry.role, entry.label, id, key));
        } else {
          statements.push(opMembershipInsert(db, id, token, now, entry.role, entry.label));
        }
      }
    }

    if (input.components !== undefined) {
      for (const expectedRow of desiredExpected) {
        statements.push(db.prepare(
          `INSERT INTO purchase_order_components (
             order_id, component_type, target_kind, ledger_epoch, expected_amount_minor,
             expected_currency, label, created_at
           )
           SELECT ?, ?, 'expected', s.value, ?, ?, ?, ?
             FROM settings s
            WHERE s.key = ?`,
        ).bind(
          id,
          expectedRow.component_type,
          expectedRow.expected_amount_minor,
          expectedRow.expected_currency,
          expectedRow.label,
          now,
          PURCHASE_ORDERS_EPOCH_KEY,
        ));
      }
    }

    statements.push(abortIfIntegrity(
      db,
      '(SELECT COUNT(*) FROM receipt_membership WHERE order_id = ?) <> ?',
      id,
      desiredMemberCount,
    ));
    statements.push(abortIfIntegrity(
      db,
      "(SELECT COUNT(*) FROM purchase_order_components WHERE order_id = ? AND target_kind = 'pfr') <> ?",
      id,
      desiredPfrCount,
    ));
    statements.push(abortIfIntegrity(
      db,
      '(SELECT COUNT(*) FROM purchase_order_components WHERE order_id = ?) <> ?',
      id,
      desiredPfrCount + expectedAfterCount,
    ));

    try {
      await db.batch(statements);
    } catch (error) {
      const latest = await db.prepare("SELECT revision FROM purchase_orders WHERE id = ? AND kind = 'provider'")
        .bind(id).first<{ revision: number }>();
      if (!latest) throw new ValidationError('ORDER_NOT_FOUND', undefined, 404);
      if (latest.revision !== expectedRev) throw new ValidationError('ORDER_STALE', undefined, 409);
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('UNIQUE') || message.includes('CONSTRAINT') || message.includes('CHECK') || message.includes('integrity_guard')) {
        throw new ValidationError('RECEIPT_ALREADY_GROUPED', undefined, 409);
      }
      throw error;
    }

    return { order: orderOf(await listProjectedOrders(db), id) };
  });
}

export async function deleteOrder(
  db: D1Database,
  id: number,
): Promise<{ ok: true } & LedgerProof> {
  return withProof(db, async () => {
    await requireOrder(db, id);
    await db.batch([
      db.prepare('DELETE FROM receipt_membership WHERE order_id = ?').bind(id),
      db.prepare('DELETE FROM purchase_order_components WHERE order_id = ?').bind(id),
      db.prepare('DELETE FROM purchase_orders WHERE id = ?').bind(id),
    ]);
    return { ok: true as const };
  });
}

async function pfrIsLinked(db: D1Database, pfr: string): Promise<void> {
  const { results } = await db.prepare(
    `SELECT o.id, o.kind, o.fiscal_receipt_id
       FROM operations o
      WHERE o.fiscal_receipt_id IS NOT NULL`,
  ).all<{ id: number; kind: string; fiscal_receipt_id: string }>();
  const found = (results ?? []).some((row) => {
    if (row.kind === 'transfer_out' || row.kind === 'transfer_in') return false;
    const parsed = canonicalizePfr(row.fiscal_receipt_id);
    return parsed.ok && parsed.value === pfr;
  });
  if (!found) throw new ValidationError('LINK_TARGET_NOT_FOUND', undefined, 404);
}

export async function linkComponent(
  db: D1Database,
  orderId: number,
  input: ComponentWrite,
): Promise<{ created: boolean; component_id: number | null; receipt_key: string | null; order: ProjectedOrder } & LedgerProof> {
  return withProof(db, async () => {
    await requireOrder(db, orderId);
    const now = nowIso();
    const epoch = crypto.randomUUID();
    let effective = input;
    if (input.target_kind === 'operation') {
      const resolved = await resolveOperationTarget(db, {
        operation_id: input.operation_id,
        receipt_key: input.receipt_key,
      });
      if (resolved.target_kind === 'pfr' && resolved.pfr_canonical) {
        effective = {
          ...input,
          target_kind: 'pfr',
          fiscal_receipt_id: resolved.pfr_canonical,
          receipt_key: resolved.receipt_key,
        };
      } else if (resolved.operation_token) {
        const opKey = resolved.receipt_key;
        const holder = await membershipOrderForKey(db, opKey);
        if (holder !== null && holder !== orderId) {
          throw new ValidationError('RECEIPT_ALREADY_GROUPED', undefined, 409);
        }
        if (holder === orderId) {
          return {
            created: false,
            component_id: null,
            receipt_key: opKey,
            order: orderOf(await listProjectedOrders(db), orderId),
          };
        }
        try {
          await db.batch([
            db.prepare(
              `INSERT INTO settings (key, value)
               SELECT ?, ?
                WHERE NOT EXISTS (SELECT 1 FROM settings WHERE key = ?)
                  AND NOT EXISTS (SELECT 1 FROM receipt_membership WHERE receipt_key = ?)`,
            ).bind(PURCHASE_ORDERS_EPOCH_KEY, epoch, PURCHASE_ORDERS_EPOCH_KEY, opKey),
            opMembershipInsert(db, orderId, resolved.operation_token, now, input.component_type, input.label),
            db.prepare(
              `UPDATE purchase_orders SET revision = revision + 1, updated_at = ? WHERE id = ? AND kind = 'provider' AND changes() = 1`,
            ).bind(now, orderId),
            abortIfIntegrity(
              db,
              `NOT EXISTS (SELECT 1 FROM receipt_membership WHERE order_id = ? AND receipt_key = ?)`,
              orderId,
              opKey,
            ),
          ]);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (message.includes('UNIQUE') || message.includes('CONSTRAINT') || message.includes('CHECK') || message.includes('integrity_guard')) {
            throw new ValidationError('RECEIPT_ALREADY_GROUPED', undefined, 409);
          }
          throw error;
        }
        return {
          created: true,
          component_id: null,
          receipt_key: opKey,
          order: orderOf(await listProjectedOrders(db), orderId),
        };
      }
    }
    if (effective.target_kind === 'pfr') {
      const parsed = canonicalizePfr(effective.fiscal_receipt_id);
      if (!parsed.ok) throw new ValidationError('INVALID_FISCAL_RECEIPT_ID');
      if (!parsed.value) throw new ValidationError('LINK_TARGET_NOT_FOUND', undefined, 404);
      await pfrIsLinked(db, parsed.value);
      const pfrKey = pfrMembershipKey(parsed.value);
      const batch = await db.batch([
        db.prepare(
          `INSERT INTO settings (key, value)
           SELECT ?, ?
           WHERE NOT EXISTS (SELECT 1 FROM settings WHERE key = ?)
             AND NOT EXISTS (
               SELECT 1 FROM purchase_order_components WHERE pfr_canonical = ?
             )
             AND NOT EXISTS (
               SELECT 1 FROM receipt_membership WHERE receipt_key = ?
             )`,
        ).bind(
          PURCHASE_ORDERS_EPOCH_KEY,
          epoch,
          PURCHASE_ORDERS_EPOCH_KEY,
          parsed.value,
          pfrKey,
        ),
        db.prepare(
          `INSERT INTO purchase_order_components (
             order_id, component_type, target_kind, pfr_canonical, ledger_epoch, label, created_at
           )
           SELECT ?, ?, 'pfr', ?, s.value, ?, ?
             FROM settings s
            WHERE s.key = ?
              AND NOT EXISTS (
                SELECT 1 FROM purchase_order_components WHERE pfr_canonical = ?
              )
              AND NOT EXISTS (
                SELECT 1 FROM receipt_membership WHERE receipt_key = ?
              )`,
        ).bind(
          orderId,
          effective.component_type,
          parsed.value,
          effective.label,
          now,
          PURCHASE_ORDERS_EPOCH_KEY,
          parsed.value,
          pfrKey,
        ),
        pfrMembershipInsert(db, orderId, parsed.value, now, effective.component_type, effective.label),
        db.prepare(
          `UPDATE purchase_orders SET revision = revision + 1, updated_at = ?
            WHERE id = ? AND kind = 'provider' AND changes() = 1`,
        ).bind(now, orderId),
      ]);
      const created = (batch[1]?.meta.changes ?? 0) > 0;
      const existing = await db.prepare(
        'SELECT id, order_id FROM purchase_order_components WHERE pfr_canonical = ?',
      ).bind(parsed.value).first<{ id: number; order_id: number }>();
      if (!existing) {
        const holder = await membershipOrderForPfr(db, parsed.value);
        if (holder !== null) throw new ValidationError('RECEIPT_ALREADY_GROUPED', undefined, 409);
        throw new ValidationError('LINK_TARGET_NOT_FOUND', undefined, 404);
      }
      if (existing.order_id !== orderId) {
        throw new ValidationError('DOCUMENT_ALREADY_IN_ORDER', undefined, 409);
      }
      return {
        created,
        component_id: existing.id,
        receipt_key: pfrKey,
        order: orderOf(await listProjectedOrders(db), orderId),
      };
    }
    const batch = await db.batch([
      db.prepare(
        `INSERT INTO settings (key, value)
         SELECT ?, ?
         WHERE NOT EXISTS (SELECT 1 FROM settings WHERE key = ?)
           AND NOT EXISTS (
             SELECT 1 FROM purchase_order_components
              WHERE order_id = ? AND target_kind = 'expected' AND component_type = ?
                AND expected_amount_minor = ? AND expected_currency = ?
                AND ifnull(label, '') = ifnull(?, '')
           )`,
      ).bind(
        PURCHASE_ORDERS_EPOCH_KEY,
        epoch,
        PURCHASE_ORDERS_EPOCH_KEY,
        orderId,
        effective.component_type,
        effective.expected_amount_minor,
        effective.expected_currency,
        effective.label,
      ),
      db.prepare(
        `INSERT INTO purchase_order_components (
           order_id, component_type, target_kind, ledger_epoch, expected_amount_minor,
           expected_currency, label, created_at
         )
         SELECT ?, ?, 'expected', s.value, ?, ?, ?, ?
           FROM settings s
          WHERE s.key = ?
            AND NOT EXISTS (
              SELECT 1 FROM purchase_order_components
               WHERE order_id = ? AND target_kind = 'expected' AND component_type = ?
                 AND expected_amount_minor = ? AND expected_currency = ?
                 AND ifnull(label, '') = ifnull(?, '')
            )`,
      ).bind(
        orderId,
        effective.component_type,
        effective.expected_amount_minor,
        effective.expected_currency,
        effective.label,
        now,
        PURCHASE_ORDERS_EPOCH_KEY,
        orderId,
        effective.component_type,
        effective.expected_amount_minor,
        effective.expected_currency,
        effective.label,
      ),
      db.prepare(
        `UPDATE purchase_orders SET revision = revision + 1, updated_at = ?
          WHERE id = ? AND kind = 'provider' AND changes() = 1`,
      ).bind(now, orderId),
    ]);
    if ((batch[1]?.meta.changes ?? 0) < 1) {
      throw new ValidationError('COMPONENT_DUPLICATE', undefined, 409);
    }
    const id = Number(batch[1]?.meta.last_row_id ?? 0);
    return {
      created: true,
      component_id: id,
      receipt_key: null,
      order: orderOf(await listProjectedOrders(db), orderId),
    };
  });
}

export interface OrderListQuery {
  q: string;
  limit: number | null;
  cursor: number | null;
}

export interface OrderListPage {
  orders: ProjectedOrder[];
  next_cursor: number | null;
  limit: number | null;
}

function orderSearchText(order: ProjectedOrder): string {
  return [
    order.provider,
    order.provider_order_id,
    order.display_name ?? '',
    order.place ?? '',
    order.note ?? '',
    order.order_date ?? '',
    ...order.components.flatMap((component) => [component.pfr_canonical ?? '', component.label ?? '']),
  ].join('\n').toLowerCase();
}

/** Filter and page already-projected orders. A date in `q` only filters text. */
export function pageProjectedOrders(orders: ProjectedOrder[], query: OrderListQuery): OrderListPage {
  const needle = query.q.trim().toLowerCase();
  const matched = needle.length === 0
    ? orders
    : orders.filter((order) => orderSearchText(order).includes(needle));
  const sorted = [...matched].sort((left, right) => left.id - right.id);
  const after = query.cursor === null ? sorted : sorted.filter((order) => order.id > query.cursor!);
  if (query.limit === null) return { orders: after, next_cursor: null, limit: null };
  const page = after.slice(0, query.limit);
  const next = after.length > query.limit ? page[page.length - 1]?.id ?? null : null;
  return { orders: page, next_cursor: next, limit: query.limit };
}

export async function listProjectedOrdersPage(db: D1Database, query: OrderListQuery): Promise<OrderListPage> {
  return pageProjectedOrders(await listProjectedOrders(db), query);
}

export interface OrderReceipt {
  operation_id: number;
  date: string;
  account_id: number;
  kind: string;
  store: string | null;
  item: string | null;
  amount_minor: number;
  currency: string;
  fiscal_receipt_id: string | null;
  pfr_canonical: string | null;
  receipt_key: string;
  component_ids: number[];
  counted: boolean;
}

export interface InspectedOrder extends ProjectedOrder {
  receipts: OrderReceipt[];
  difference_minor: number | null;
}

export async function getProjectedOrder(db: D1Database, id: number): Promise<InspectedOrder> {
  const order = orderOf(await listProjectedOrders(db), id);
  const rows = await db.prepare(
    `SELECT o.id, o.date, o.account_id, o.kind, o.store, o.item, o.amount_minor,
            o.fiscal_receipt_id, o.receipt_identity_token, a.currency AS currency
       FROM operations o
       JOIN accounts a ON a.id = o.account_id
      WHERE o.fiscal_receipt_id IS NOT NULL OR o.receipt_identity_token IS NOT NULL`,
  ).all<{
    id: number;
    date: string;
    account_id: number;
    kind: string;
    store: string | null;
    item: string | null;
    amount_minor: number;
    fiscal_receipt_id: string | null;
    receipt_identity_token: string | null;
    currency: string;
  }>();
  const linkedPfrs = new Set(
    order.components
      .filter((component) => component.target_kind === 'pfr' && Boolean(component.pfr_canonical))
      .map((component) => component.pfr_canonical as string),
  );
  const linkedTokens = new Set(
    order.components
      .filter((component) => component.target_kind === 'operation' && Boolean(component.operation_token))
      .map((component) => component.operation_token as string),
  );
  const counted = new Set(order.posted.flatMap((row) => row.operation_ids));
  const receipts: OrderReceipt[] = [];
  for (const row of rows.results ?? []) {
    const parsed = canonicalizePfr(row.fiscal_receipt_id);
    if (parsed.ok && parsed.value && linkedPfrs.has(parsed.value)) {
      receipts.push({
        operation_id: row.id,
        date: row.date,
        account_id: row.account_id,
        kind: row.kind,
        store: row.store,
        item: row.item,
        amount_minor: row.amount_minor,
        currency: row.currency,
        fiscal_receipt_id: row.fiscal_receipt_id,
        pfr_canonical: parsed.value,
        receipt_key: pfrMembershipKey(parsed.value),
        component_ids: order.components
          .filter((component) => component.pfr_canonical === parsed.value && component.id !== null)
          .map((component) => component.id as number),
        counted: counted.has(row.id),
      });
      continue;
    }
    if (row.receipt_identity_token && linkedTokens.has(row.receipt_identity_token)) {
      receipts.push({
        operation_id: row.id,
        date: row.date,
        account_id: row.account_id,
        kind: row.kind,
        store: row.store,
        item: row.item,
        amount_minor: row.amount_minor,
        currency: row.currency,
        fiscal_receipt_id: row.fiscal_receipt_id,
        pfr_canonical: null,
        receipt_key: operationMembershipKey(row.receipt_identity_token),
        component_ids: [],
        counted: counted.has(row.id),
      });
    }
  }
  receipts.sort((left, right) => left.operation_id - right.operation_id);
  return { ...order, receipts, difference_minor: order.difference_minor };
}

interface StoredComponent {
  id: number;
  component_type: string;
  target_kind: 'pfr' | 'expected';
  pfr_canonical: string | null;
  expected_amount_minor: number | null;
  expected_currency: string | null;
  label: string | null;
}

export interface ComponentPatch {
  component_type: ComponentType;
  label: string | null;
  pfr_canonical: string | null;
  expected_amount_minor: number | null;
  expected_currency: string | null;
}

export function parseComponentPatch(body: unknown, current: StoredComponent): ComponentPatch {
  const record = asRecord(body);
  const allowed = ['component_type', 'label', 'fiscal_receipt_id', 'expected_amount_minor', 'expected_currency'];
  const unknown = Object.keys(record).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) throw new ValidationError('ORDER_FIELD_INVALID', { field: unknown[0]! });
  if (record.target_kind !== undefined || record.operation_id !== undefined) {
    throw new ValidationError('OPERATION_LINK_UNSUPPORTED', undefined, 422);
  }
  if (Object.keys(record).length === 0) throw new ValidationError('ORDER_FIELD_INVALID', { field: 'body' });
  let componentType = current.component_type;
  if ('component_type' in record) {
    if (typeof record.component_type !== 'string' || !COMPONENT_TYPE_SET.has(record.component_type)) {
      throw new ValidationError('ORDER_FIELD_INVALID', { field: 'component_type' });
    }
    componentType = record.component_type;
  }
  const label = 'label' in record ? optionalText(record.label, 'label', 120) : current.label;
  if (current.target_kind === 'pfr') {
    if ('expected_amount_minor' in record || 'expected_currency' in record) {
      throw new ValidationError('ORDER_FIELD_INVALID', { field: 'expected_amount_minor' });
    }
    let pfr = current.pfr_canonical;
    if ('fiscal_receipt_id' in record) {
      if (typeof record.fiscal_receipt_id !== 'string' || record.fiscal_receipt_id.trim() === '') {
        throw new ValidationError('ORDER_FIELD_INVALID', { field: 'fiscal_receipt_id' });
      }
      const parsed = canonicalizePfr(record.fiscal_receipt_id);
      if (!parsed.ok || !parsed.value) throw new ValidationError('ORDER_FIELD_INVALID', { field: 'fiscal_receipt_id' });
      pfr = parsed.value;
    }
    return {
      component_type: componentType as ComponentType,
      label,
      pfr_canonical: pfr,
      expected_amount_minor: null,
      expected_currency: null,
    };
  }
  if ('fiscal_receipt_id' in record) {
    throw new ValidationError('ORDER_FIELD_INVALID', { field: 'fiscal_receipt_id' });
  }
  let amount = current.expected_amount_minor;
  let currency = current.expected_currency;
  if ('expected_amount_minor' in record) {
    if (typeof record.expected_amount_minor !== 'number' || !Number.isSafeInteger(record.expected_amount_minor) || record.expected_amount_minor === 0) {
      throw new ValidationError('ORDER_FIELD_INVALID', { field: 'expected_amount_minor' });
    }
    amount = record.expected_amount_minor;
  }
  if ('expected_currency' in record) {
    const next = normalizeCurrencyCodeSyntax(record.expected_currency);
    if (!next) throw new ValidationError('ORDER_FIELD_INVALID', { field: 'expected_currency' });
    currency = next;
  }
  return {
    component_type: componentType as ComponentType,
    label,
    pfr_canonical: null,
    expected_amount_minor: amount,
    expected_currency: currency,
  };
}

export async function updateComponent(
  db: D1Database,
  orderId: number,
  componentId: number,
  patch: ComponentPatch,
): Promise<{ component_id: number; order: ProjectedOrder } & LedgerProof> {
  return withProof(db, async () => {
    await requireOrder(db, orderId);
    const current = await db.prepare(
      'SELECT pfr_canonical FROM purchase_order_components WHERE id = ? AND order_id = ?',
    ).bind(componentId, orderId).first<{ pfr_canonical: string | null }>();
    if (!current) throw new ValidationError('COMPONENT_NOT_FOUND', undefined, 404);
    if (patch.pfr_canonical) {
      const taken = await db.prepare(
        'SELECT id FROM purchase_order_components WHERE pfr_canonical = ? AND id <> ?',
      ).bind(patch.pfr_canonical, componentId).first<{ id: number }>();
      if (taken) throw new ValidationError('DOCUMENT_ALREADY_IN_ORDER', undefined, 409);
      const holder = await membershipOrderForPfr(db, patch.pfr_canonical);
      if (holder !== null && holder !== orderId) {
        throw new ValidationError('RECEIPT_ALREADY_GROUPED', undefined, 409);
      }
    }
    const now = nowIso();
    const statements = [];
    if (patch.pfr_canonical) {
      statements.push(abortIfPfrTaken(db, patch.pfr_canonical, orderId, componentId));
    }
    if (current.pfr_canonical && current.pfr_canonical !== patch.pfr_canonical) {
      statements.push(pfrMembershipDelete(db, orderId, current.pfr_canonical));
    }
    statements.push(db.prepare(
      `UPDATE purchase_order_components
          SET component_type = ?, label = ?, pfr_canonical = ?,
              expected_amount_minor = ?, expected_currency = ?
        WHERE id = ? AND order_id = ?`,
    ).bind(
      patch.component_type,
      patch.label,
      patch.pfr_canonical,
      patch.expected_amount_minor,
      patch.expected_currency,
      componentId,
      orderId,
    ));
    if (patch.pfr_canonical) {
      if (current.pfr_canonical === patch.pfr_canonical) {
        statements.push(pfrMembershipUpdateMeta(db, orderId, patch.pfr_canonical, patch.component_type, patch.label));
      } else {
        statements.push(pfrMembershipInsert(db, orderId, patch.pfr_canonical, now, patch.component_type, patch.label));
      }
    }
    statements.push(bumpOrderRevisionStmt(db, orderId, now));
    try {
      await db.batch(statements);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('UNIQUE') || message.includes('CONSTRAINT') || message.includes('CHECK') || message.includes('integrity_guard')) {
        throw new ValidationError('RECEIPT_ALREADY_GROUPED', undefined, 409);
      }
      throw error;
    }
    return { component_id: componentId, order: orderOf(await listProjectedOrders(db), orderId) };
  });
}

export async function unlinkComponent(
  db: D1Database,
  orderId: number,
  componentId: number,
): Promise<{ ok: true; order: ProjectedOrder } & LedgerProof> {
  return withProof(db, async () => {
    await requireOrder(db, orderId);
    const current = await db.prepare(
      'SELECT pfr_canonical FROM purchase_order_components WHERE id = ? AND order_id = ?',
    ).bind(componentId, orderId).first<{ pfr_canonical: string | null }>();
    if (!current) throw new ValidationError('COMPONENT_NOT_FOUND', undefined, 404);
    const statements = [];
    if (current.pfr_canonical) statements.push(pfrMembershipDelete(db, orderId, current.pfr_canonical));
    statements.push(db.prepare(
      'DELETE FROM purchase_order_components WHERE id = ? AND order_id = ?',
    ).bind(componentId, orderId));
    statements.push(bumpOrderRevisionStmt(db, orderId, nowIso()));
    await db.batch(statements);
    return { ok: true as const, order: orderOf(await listProjectedOrders(db), orderId) };
  });
}

export interface ReceiptMetaPatch {
  component_type?: ComponentType;
  label?: string | null;
}

export function parseOrderReceiptPatch(body: unknown): ReceiptMetaPatch {
  const record = asRecord(body);
  const allowed = ['component_type', 'label'];
  const unknown = Object.keys(record).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) throw new ValidationError('ORDER_FIELD_INVALID', { field: unknown[0]! });
  if (Object.keys(record).length === 0) throw new ValidationError('ORDER_FIELD_INVALID', { field: 'body' });
  const patch: ReceiptMetaPatch = {};
  if ('component_type' in record) {
    if (typeof record.component_type !== 'string' || !COMPONENT_TYPE_SET.has(record.component_type)) {
      throw new ValidationError('ORDER_FIELD_INVALID', { field: 'component_type' });
    }
    patch.component_type = record.component_type as ComponentType;
  }
  if ('label' in record) {
    patch.label = optionalText(record.label, 'label', 120);
  }
  return patch;
}

export async function updateOrderReceipt(
  db: D1Database,
  orderId: number,
  receiptKey: string,
  patch: ReceiptMetaPatch,
): Promise<{ receipt_key: string; order: ProjectedOrder } & LedgerProof> {
  return withProof(db, async () => {
    await requireOrder(db, orderId);
    const existing = await db.prepare(
      'SELECT id, role, label FROM receipt_membership WHERE order_id = ? AND receipt_key = ?',
    ).bind(orderId, receiptKey).first<{ id: number; role: string | null; label: string | null }>();
    if (!existing) throw new ValidationError('COMPONENT_NOT_FOUND', undefined, 404);
    const nextRole = patch.component_type ?? existing.role ?? 'other';
    const nextLabel = 'label' in patch ? (patch.label ?? null) : existing.label;
    const now = nowIso();
    const statements = [
      db.prepare('UPDATE receipt_membership SET role = ?, label = ? WHERE order_id = ? AND receipt_key = ?')
        .bind(nextRole, nextLabel, orderId, receiptKey),
    ];
    const pfr = canonicalFromPfrKey(receiptKey);
    if (pfr) {
      statements.push(db.prepare(
        `UPDATE purchase_order_components SET component_type = ?, label = ? WHERE order_id = ? AND pfr_canonical = ?`,
      ).bind(nextRole, nextLabel, orderId, pfr));
    }
    statements.push(bumpOrderRevisionStmt(db, orderId, now));
    await db.batch(statements);
    return { receipt_key: receiptKey, order: orderOf(await listProjectedOrders(db), orderId) };
  });
}

export async function unlinkOrderReceipt(
  db: D1Database,
  orderId: number,
  receiptKey: string,
): Promise<{ ok: true; order: ProjectedOrder } & LedgerProof> {
  return withProof(db, async () => {
    await requireOrder(db, orderId);
    const pfr = canonicalFromPfrKey(receiptKey);
    const token = tokenFromOperationKey(receiptKey);
    if (!pfr && !token) throw new ValidationError('ORDER_FIELD_INVALID', { field: 'receipt_key' });
    const existing = await db.prepare(
      'SELECT id FROM receipt_membership WHERE order_id = ? AND receipt_key = ?',
    ).bind(orderId, receiptKey).first<{ id: number }>();
    if (!existing) throw new ValidationError('COMPONENT_NOT_FOUND', undefined, 404);
    const statements = [
      pfr ? pfrMembershipDelete(db, orderId, pfr) : opMembershipDelete(db, orderId, token!),
    ];
    if (pfr) {
      statements.push(db.prepare(
        'DELETE FROM purchase_order_components WHERE order_id = ? AND pfr_canonical = ?',
      ).bind(orderId, pfr));
    }
    statements.push(bumpOrderRevisionStmt(db, orderId, nowIso()));
    await db.batch(statements);
    return { ok: true as const, order: orderOf(await listProjectedOrders(db), orderId) };
  });
}
