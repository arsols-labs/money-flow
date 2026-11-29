// Purchase-order projection. Read-only: no ledger writes.
// posted_total is positive spend net of refunds. Expected amounts are display only.

import {
  EMPTY_CURRENCY_CATALOG,
  normalizeConfiguredCurrencyCode,
  normalizeCurrencyCodeSyntax,
  type CurrencyCatalog,
} from './currency';
import { canonicalizePfr, fiscalReceiptMatchesQuery, type FiscalReceiptGroup } from './fiscal-receipts';
import { minorBigIntToNumber } from './money';
import {
  isDeliveryServiceStore,
  resolveReceiptGroupPlace,
  type ReceiptGroupRules,
} from './receipt-groups';
import { makeConverter } from '../worker/forecast/convert';

export const PURCHASE_ORDERS_EPOCH_KEY = 'purchase_orders_epoch';

export const COMPONENT_TYPES = [
  'goods',
  'service_fee',
  'delivery_fee',
  'tip',
  'discount',
  'refund',
  'other',
] as const;

export const ORDER_TOTAL_SOURCES = ['provider_document', 'fiscal_document'] as const;

export const ORDER_STATUSES = [
  'complete',
  'partial',
  'mismatch',
  'unknown',
  'multi_currency',
] as const;

export type ComponentType = (typeof COMPONENT_TYPES)[number];
export type OrderTotalSource = (typeof ORDER_TOTAL_SOURCES)[number];
export type OrderStatus = (typeof ORDER_STATUSES)[number];
export type ComponentReason = 'epoch_changed' | 'pfr_missing' | 'op_missing' | 'conflict';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OP_KEY_RE = /^op:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PROVIDER_RE = /^[a-z0-9_-]{1,40}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export const RESERVED_ORDER_PROVIDERS = new Set<string>(['manual']);

export function isLedgerEpoch(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

export function isProviderSlug(value: string): boolean {
  return PROVIDER_RE.test(value);
}

export function isAllowedProviderOrderSlug(value: string): boolean {
  return isProviderSlug(value) && !RESERVED_ORDER_PROVIDERS.has(value);
}

export function isIsoDateOnly(value: string): boolean {
  if (!ISO_DATE.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(year!, month! - 1, day!));
  return dt.getUTCFullYear() === year
    && dt.getUTCMonth() === month! - 1
    && dt.getUTCDate() === day
    && year! >= 1;
}

export interface OrderComponentRow {
  id: number;
  order_id: number;
  component_type: string;
  target_kind: 'pfr' | 'expected';
  pfr_canonical: string | null;
  ledger_epoch: string;
  expected_amount_minor: number | null;
  expected_currency: string | null;
  label: string | null;
}

export interface OrderMembershipRow {
  id: number;
  order_id: number;
  receipt_key: string;
  ledger_epoch: string;
  role: string | null;
  label: string | null;
}

export interface OrderRow {
  id: number;
  provider: string;
  provider_order_id: string;
  order_date: string | null;
  order_total_minor: number | null;
  order_total_currency: string | null;
  order_total_source: string | null;
  order_total_reference: string | null;
  display_name?: string | null;
  note: string | null;
  revision?: number;
}

export interface OrderLedgerOp {
  id: number;
  kind: string;
  amount_minor: number;
  currency: string;
  fiscal_receipt_id: string | null;
  receipt_identity_token?: string | null;
  store?: string | null;
}

export interface OrderProjectionFx {
  ratesE9?: ReadonlyMap<string, number>;
  baseCurrency?: string | null;
  fxAnchorCurrency?: string | null;
  currencyCatalog?: CurrencyCatalog;
  rules?: ReceiptGroupRules;
}

export interface ProjectedComponent {
  id: number | null;
  component_type: string;
  target_kind: 'pfr' | 'expected' | 'operation';
  pfr_canonical: string | null;
  receipt_key?: string | null;
  operation_token?: string | null;
  membership_id?: number | null;
  label: string | null;
  expected_amount_minor: number | null;
  expected_currency: string | null;
  resolved: boolean;
  conflict: boolean;
  reason: ComponentReason | null;
  operation_ids: number[];
  base_minor?: number | null;
}

export interface PostedTotal {
  currency: string;
  posted_total_minor: number;
  operation_ids: number[];
  base_minor?: number | null;
}

export interface ExpectedMissing {
  currency: string;
  amount_minor: number;
}

export interface NotCountedOp {
  operation_id: number;
  kind: string;
  currency: string;
  reason: 'kind_not_counted';
}

export interface ProjectedOrder {
  id: number;
  provider: string;
  provider_order_id: string;
  order_date: string | null;
  order_total_minor: number | null;
  order_total_currency: string | null;
  order_total_source: string | null;
  order_total_reference: string | null;
  display_name: string | null;
  place: string | null;
  note: string | null;
  revision: number;
  components: ProjectedComponent[];
  posted: PostedTotal[];
  expected_missing: ExpectedMissing[];
  not_counted: NotCountedOp[];
  status: OrderStatus;
  conflict: boolean;
  difference_minor: number | null;
  base_currency: string | null;
  posted_base_minor: number | null;
  missing_rates: string[];
}

interface Member {
  id: number;
  kind: string;
  amount_minor: number;
  currency: string;
  store?: string | null;
}

/** Formats a provider slug (e.g. "wolt", "uber_eats") into a display label ("Wolt", "Uber Eats"). */
export function formatProviderName(slug: string): string {
  const words = String(slug ?? '')
    .trim()
    .split(/[_-]+/)
    .filter((part) => part.length > 0);
  if (words.length === 0) return '';
  return words
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

function matchesProviderStore(store: string, provider: string): boolean {
  const normalizedStore = store.normalize('NFKC').replace(/\s+/gu, ' ').trim().toLowerCase();
  const normalizedSlug = provider.trim().toLowerCase();
  const formatted = formatProviderName(provider).toLowerCase();
  for (const candidate of [normalizedSlug, formatted]) {
    if (!candidate) continue;
    if (normalizedStore === candidate) return true;
    for (const sep of [' ', '-', '.', ':', '/']) {
      if (normalizedStore.startsWith(`${candidate}${sep}`)) return true;
    }
  }
  return false;
}

/**
 * Resolves a human-friendly merchant/store place for a provider purchase order.
 * Filters out empty strings, provider slugs (e.g. "Wolt"), and active delivery-service rules,
 * delegates merchant disambiguation to `resolveReceiptGroupPlace`, and falls back to short single-line notes.
 */
export function resolveProviderOrderPlace(
  stores: ReadonlyArray<string | null | undefined>,
  provider: string,
  note?: string | null,
  rules: ReceiptGroupRules = {},
): string | null {
  const deliveryRules = rules.deliveryServices ?? [];
  const filtered = stores
    .map((raw) => (typeof raw === 'string' ? raw.normalize('NFKC').replace(/\s+/gu, ' ').trim() : ''))
    .filter((store) => store.length > 0)
    .filter((store) => !isDeliveryServiceStore(store, deliveryRules))
    .filter((store) => !matchesProviderStore(store, provider));

  const resolved = resolveReceiptGroupPlace(
    filtered.map((store) => ({ store })),
    null,
    rules,
  );
  if (resolved) return resolved;

  if (typeof note === 'string') {
    const trimmed = note.normalize('NFKC').replace(/[ \t]+/gu, ' ').trim();
    if (
      trimmed.length > 0
      && trimmed.length <= 80
      && !/[\r\n]/.test(trimmed)
      && !isDeliveryServiceStore(trimmed, deliveryRules)
      && !matchesProviderStore(trimmed, provider)
    ) {
      return trimmed;
    }
  }
  return null;
}

function isTransfer(kind: string): boolean {
  return kind === 'transfer_out' || kind === 'transfer_in';
}

function canonicalOf(op: OrderLedgerOp): string | null {
  const parsed = canonicalizePfr(op.fiscal_receipt_id);
  return parsed.ok ? parsed.value : null;
}

function addMinor(left: number, right: number, field: string): number {
  return minorBigIntToNumber(BigInt(left) + BigInt(right), field);
}

function spendContribution(amountMinor: number): number {
  return minorBigIntToNumber(-BigInt(amountMinor), 'posted_total_minor');
}

interface Draft {
  orderId: number;
  componentId: number | null;
  membershipId: number | null;
  componentType: string;
  targetKind: 'pfr' | 'expected' | 'operation';
  pfrCanonical: string | null;
  receiptKey: string | null;
  operationToken: string | null;
  label: string | null;
  expectedAmountMinor: number | null;
  expectedCurrency: string | null;
  reason: ComponentReason | null;
  opGainedPfr?: boolean;
  members: Member[];
  allOps: OrderLedgerOp[];
}

function tokenOfOperationKey(key: string): string | null {
  return OP_KEY_RE.test(key) ? key.slice(3) : null;
}

/**
 * Build order cards from stored rows and the current ledger.
 * Conflict is its own flag. It stays set when status is partial or multi_currency.
 * Expected amounts are never added to posted_total.
 */
export function projectOrders(
  orders: OrderRow[],
  components: OrderComponentRow[],
  operations: OrderLedgerOp[],
  currentEpoch: string | null,
  memberships: OrderMembershipRow[] = [],
  fx?: OrderProjectionFx,
): ProjectedOrder[] {
  const opsByPfr = new Map<string, OrderLedgerOp[]>();
  const opsByToken = new Map<string, OrderLedgerOp[]>();
  for (const op of operations) {
    const pfr = canonicalOf(op);
    if (pfr) {
      const bucket = opsByPfr.get(pfr);
      if (bucket) bucket.push(op);
      else opsByPfr.set(pfr, [op]);
    }
    if (typeof op.receipt_identity_token === 'string' && UUID_RE.test(op.receipt_identity_token)) {
      const bucket = opsByToken.get(op.receipt_identity_token);
      if (bucket) bucket.push(op);
      else opsByToken.set(op.receipt_identity_token, [op]);
    }
  }

  const providerOrderIds = new Set(orders.map((order) => order.id));
  const membershipByOrderAndKey = new Map<string, OrderMembershipRow>();
  for (const row of memberships) {
    membershipByOrderAndKey.set(`${row.order_id}:${row.receipt_key}`, row);
  }

  const drafts: Draft[] = [];
  for (const component of components) {
    const key = component.target_kind === 'pfr' && component.pfr_canonical
      ? `pfr:${component.pfr_canonical}`
      : null;
    const memberRow = key ? membershipByOrderAndKey.get(`${component.order_id}:${key}`) : undefined;
    const baseDraft = {
      orderId: component.order_id,
      componentId: component.id,
      membershipId: memberRow?.id ?? null,
      componentType: component.component_type,
      targetKind: component.target_kind,
      pfrCanonical: component.pfr_canonical,
      receiptKey: key,
      operationToken: null,
      label: component.label,
      expectedAmountMinor: component.expected_amount_minor,
      expectedCurrency: component.expected_currency,
    };
    if (component.ledger_epoch !== currentEpoch) {
      drafts.push({
        ...baseDraft,
        reason: 'epoch_changed',
        members: [],
        allOps: [],
      });
      continue;
    }
    if (component.target_kind === 'expected') {
      drafts.push({
        ...baseDraft,
        reason: null,
        members: [],
        allOps: [],
      });
      continue;
    }
    const matched = component.pfr_canonical ? (opsByPfr.get(component.pfr_canonical) ?? []) : [];
    const nonTransfer = matched.filter((op) => !isTransfer(op.kind));
    if (nonTransfer.length === 0) {
      drafts.push({
        ...baseDraft,
        reason: 'pfr_missing',
        members: [],
        allOps: [],
      });
      continue;
    }
    drafts.push({
      ...baseDraft,
      reason: null,
      members: nonTransfer.map((op) => ({
        id: op.id,
        kind: op.kind,
        amount_minor: op.amount_minor,
        currency: op.currency,
        store: op.store ?? null,
      })),
      allOps: matched,
    });
  }

  for (const member of memberships) {
    if (!providerOrderIds.has(member.order_id)) continue;
    const token = tokenOfOperationKey(member.receipt_key);
    if (!token) continue;
    const baseDraft = {
      orderId: member.order_id,
      componentId: null,
      membershipId: member.id,
      componentType: member.role ?? 'other',
      targetKind: 'operation' as const,
      pfrCanonical: null,
      receiptKey: member.receipt_key,
      operationToken: token,
      label: member.label,
      expectedAmountMinor: null,
      expectedCurrency: null,
    };
    if (member.ledger_epoch !== currentEpoch) {
      drafts.push({
        ...baseDraft,
        reason: 'epoch_changed',
        members: [],
        allOps: [],
      });
      continue;
    }
    const matched = opsByToken.get(token) ?? [];
    const nonTransfer = matched.filter((op) => !isTransfer(op.kind));
    if (nonTransfer.length === 0) {
      drafts.push({
        ...baseDraft,
        reason: 'op_missing',
        members: [],
        allOps: [],
      });
      continue;
    }
    const gainedPfr = nonTransfer.some((op) => canonicalOf(op) !== null);
    drafts.push({
      ...baseDraft,
      reason: null,
      opGainedPfr: gainedPfr,
      members: nonTransfer.map((op) => ({
        id: op.id,
        kind: op.kind,
        amount_minor: op.amount_minor,
        currency: op.currency,
        store: op.store ?? null,
      })),
      allOps: matched,
    });
  }

  const ordersByOp = new Map<number, Set<number>>();
  for (const draft of drafts) {
    if (draft.reason !== null || (draft.targetKind !== 'pfr' && draft.targetKind !== 'operation')) continue;
    for (const op of draft.allOps) {
      const set = ordersByOp.get(op.id) ?? new Set<number>();
      set.add(draft.orderId);
      ordersByOp.set(op.id, set);
    }
  }
  for (const draft of drafts) {
    if (draft.reason !== null || (draft.targetKind !== 'pfr' && draft.targetKind !== 'operation')) continue;
    if (draft.allOps.some((op) => (ordersByOp.get(op.id)?.size ?? 0) > 1)) {
      draft.reason = 'conflict';
    } else if (draft.opGainedPfr) {
      draft.reason = 'op_missing';
      draft.members = [];
      draft.allOps = [];
    }
  }

  const byOrder = new Map<number, Draft[]>();
  for (const draft of drafts) {
    const list = byOrder.get(draft.orderId) ?? [];
    list.push(draft);
    byOrder.set(draft.orderId, list);
  }

  return orders
    .map((order) => projectOne(order, byOrder.get(order.id) ?? [], fx))
    .sort((a, b) => {
      const aDate = a.order_date ?? '';
      const bDate = b.order_date ?? '';
      if (aDate !== bDate) return aDate < bDate ? 1 : -1;
      return b.id - a.id;
    });
}

function compareDrafts(a: Draft, b: Draft): number {
  if (a.componentId !== null && b.componentId !== null) return a.componentId - b.componentId;
  if (a.componentId !== null) return -1;
  if (b.componentId !== null) return 1;
  const aKey = a.receiptKey ?? '';
  const bKey = b.receiptKey ?? '';
  return aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
}

function projectOne(order: OrderRow, drafts: Draft[], fx?: OrderProjectionFx): ProjectedOrder {
  const hasFx = fx !== undefined;
  const currencyCatalog = fx?.currencyCatalog;
  const normalizeCode = (raw: unknown) =>
    currencyCatalog ? normalizeConfiguredCurrencyCode(raw, currencyCatalog) : normalizeCurrencyCodeSyntax(raw);
  const baseCurrency = hasFx ? (normalizeCode(fx?.baseCurrency) ?? null) : null;
  const ratesMap = new Map<string, number>();
  if (hasFx) {
    for (const [code, rate] of fx?.ratesE9 ?? []) {
      const normalized = normalizeCode(code);
      if (normalized) ratesMap.set(normalized, rate);
    }
  }
  const missingRates = new Set<string>();
  const converterCatalog = currencyCatalog ?? EMPTY_CURRENCY_CATALOG;
  const fxAnchor = fx?.fxAnchorCurrency ?? converterCatalog.fxAnchorCode ?? null;
  const convertTracked = hasFx
    ? makeConverter(ratesMap, baseCurrency, (code) => missingRates.add(code), {
      fxAnchorCurrency: fxAnchor,
      currencyCatalog: converterCatalog,
    })
    : null;
  const convertQuiet = hasFx
    ? makeConverter(ratesMap, baseCurrency, undefined, {
      fxAnchorCurrency: fxAnchor,
      currencyCatalog: converterCatalog,
    })
    : null;

  const counted = new Map<number, Member>();
  const notCounted = new Map<number, NotCountedOp>();
  const resolvedStores: Array<string | null> = [];
  const components: ProjectedComponent[] = drafts
    .slice()
    .sort(compareDrafts)
    .map((draft) => {
      const conflict = draft.reason === 'conflict';
      const resolved = (draft.targetKind === 'pfr' || draft.targetKind === 'operation') && draft.reason === null;
      const componentOps: Member[] = [];
      if (resolved) {
        for (const member of draft.members) {
          resolvedStores.push(member.store ?? null);
          if (member.kind === 'expense' || member.kind === 'refund') {
            componentOps.push(member);
            if (!counted.has(member.id)) counted.set(member.id, member);
          }
        }
      }
      if (resolved || conflict) {
        for (const op of draft.allOps) {
          if (op.kind === 'expense' || op.kind === 'refund') continue;
          if (!notCounted.has(op.id)) {
            notCounted.set(op.id, {
              operation_id: op.id,
              kind: op.kind,
              currency: op.currency,
              reason: 'kind_not_counted',
            });
          }
        }
      }
      let componentBaseMinor: number | null | undefined;
      if (hasFx) {
        if (resolved && componentOps.length > 0 && baseCurrency !== null && convertQuiet) {
          let sum = 0n;
          let allConverted = true;
          for (const op of componentOps) {
            const from = normalizeCode(op.currency);
            if (!from) {
              allConverted = false;
              break;
            }
            const converted = convertQuiet(BigInt(op.amount_minor), from, baseCurrency);
            if (converted === null) {
              allConverted = false;
              break;
            }
            sum += converted;
          }
          componentBaseMinor = allConverted ? minorBigIntToNumber(sum, 'component_base_minor') : null;
        } else {
          componentBaseMinor = null;
        }
      }
      return {
        id: draft.componentId,
        component_type: draft.componentType,
        target_kind: draft.targetKind,
        pfr_canonical: draft.pfrCanonical,
        receipt_key: draft.receiptKey,
        operation_token: draft.operationToken,
        ...(draft.membershipId !== null ? { membership_id: draft.membershipId } : {}),
        label: draft.label,
        expected_amount_minor: draft.expectedAmountMinor,
        expected_currency: draft.expectedCurrency,
        resolved,
        conflict,
        reason: draft.reason,
        operation_ids: resolved || conflict ? draft.allOps.map((op) => op.id).sort((a, b) => a - b) : [],
        ...(componentBaseMinor !== undefined ? { base_minor: componentBaseMinor } : {}),
      };
    });

  const postedByCurrency = new Map<string, { total: number; ids: number[] }>();
  for (const member of counted.values()) {
    const bucket = postedByCurrency.get(member.currency) ?? { total: 0, ids: [] };
    bucket.total = addMinor(bucket.total, spendContribution(member.amount_minor), 'posted_total_minor');
    bucket.ids.push(member.id);
    postedByCurrency.set(member.currency, bucket);
  }
  if (
    order.order_total_currency
    && !postedByCurrency.has(order.order_total_currency)
    && components.some((component) => component.target_kind === 'pfr' || component.target_kind === 'operation')
  ) {
    postedByCurrency.set(order.order_total_currency, { total: 0, ids: [] });
  }

  const expectedByCurrency = new Map<string, number>();
  for (const draft of drafts) {
    if (draft.targetKind !== 'expected' || draft.reason !== null) continue;
    const currency = draft.expectedCurrency;
    const amount = draft.expectedAmountMinor;
    if (!currency || amount === null) continue;
    expectedByCurrency.set(
      currency,
      addMinor(expectedByCurrency.get(currency) ?? 0, amount, 'expected_missing_minor'),
    );
  }

  const postedDraft = [...postedByCurrency.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([currency, bucket]) => ({
      currency,
      posted_total_minor: bucket.total,
      operation_ids: bucket.ids.sort((a, b) => a - b),
    }));
  const isMultiPostedCurrency = postedDraft.length > 1;
  let postedBaseSum = 0n;
  let allPostedConverted = hasFx && baseCurrency !== null && postedDraft.length > 0;
  const posted: PostedTotal[] = postedDraft.map((row) => {
    if (!hasFx) return row;
    let baseMinor: number | null = null;
    const converter = isMultiPostedCurrency ? convertTracked : convertQuiet;
    if (baseCurrency !== null && converter) {
      const from = normalizeCode(row.currency);
      const converted = from ? converter(BigInt(row.posted_total_minor), from, baseCurrency) : null;
      if (converted !== null) {
        baseMinor = minorBigIntToNumber(converted, 'posted_base_minor');
        postedBaseSum += converted;
      } else {
        allPostedConverted = false;
      }
    } else {
      allPostedConverted = false;
    }
    return {
      ...row,
      base_minor: baseMinor,
    };
  });
  const posted_base_minor = allPostedConverted ? minorBigIntToNumber(postedBaseSum, 'posted_base_minor') : null;

  const expected_missing: ExpectedMissing[] = [...expectedByCurrency.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([currency, amount_minor]) => ({ currency, amount_minor }));

  const currencies = new Set<string>();
  if (order.order_total_currency) currencies.add(order.order_total_currency);
  for (const row of posted) currencies.add(row.currency);
  for (const row of expected_missing) currencies.add(row.currency);

  const hasExpected = expected_missing.length > 0;
  const hasUnresolved = components.some((component) => component.reason !== null);
  const conflict = components.some((component) => component.conflict);
  let status: OrderStatus;
  if (currencies.size > 1) status = 'multi_currency';
  else if (hasUnresolved || hasExpected) status = 'partial';
  else if (order.order_total_minor === null) status = 'unknown';
  else {
    const postedMinor = posted.length === 1
      ? posted[0]!.posted_total_minor
      : (posted.find((row) => row.currency === order.order_total_currency)?.posted_total_minor ?? 0);
    status = postedMinor === order.order_total_minor ? 'complete' : 'mismatch';
  }
  const postedForDeclared = order.order_total_currency
    ? (posted.find((row) => row.currency === order.order_total_currency)?.posted_total_minor ?? 0)
    : null;
  const difference_minor = status === 'multi_currency' || order.order_total_minor === null || postedForDeclared === null
    ? null
    : minorBigIntToNumber(BigInt(order.order_total_minor) - BigInt(postedForDeclared), 'difference_minor');

  const place = resolveProviderOrderPlace(resolvedStores, order.provider, order.note, fx?.rules);

  return {
    id: order.id,
    provider: order.provider,
    provider_order_id: order.provider_order_id,
    order_date: order.order_date,
    order_total_minor: order.order_total_minor,
    order_total_currency: order.order_total_currency,
    order_total_source: order.order_total_source,
    order_total_reference: order.order_total_reference,
    display_name: order.display_name ?? null,
    place,
    note: order.note,
    revision: order.revision ?? 0,
    components,
    posted,
    expected_missing,
    not_counted: [...notCounted.values()].sort((a, b) => a.operation_id - b.operation_id),
    status,
    conflict,
    difference_minor,
    base_currency: baseCurrency,
    posted_base_minor,
    missing_rates: [...missingRates].sort(),
  };
}

export function partitionReceiptCards(groups: FiscalReceiptGroup[], orders: ProjectedOrder[]): {
  nested: Array<{ order: ProjectedOrder; cards: FiscalReceiptGroup[] }>;
  ungrouped: FiscalReceiptGroup[];
} {
  const hidden = new Set<string>();
  const nested = orders.map((order) => {
    const cards: FiscalReceiptGroup[] = [];
    const seenCardIds = new Set<string>();
    for (const component of order.components) {
      if (!component.resolved || component.conflict) continue;
      let matches: FiscalReceiptGroup[] = [];
      if (component.target_kind === 'pfr' && component.pfr_canonical) {
        matches = groups.filter((group) => {
          const parsed = canonicalizePfr(group.fiscal_receipt_id);
          return parsed.ok && parsed.value === component.pfr_canonical;
        });
      } else if (component.target_kind === 'operation' && component.operation_ids.length > 0) {
        const wanted = new Set(component.operation_ids);
        matches = groups.filter((group) => (
          group.grouping === 'single_op' && group.lines.some((line) => wanted.has(line.id))
        ));
      }
      for (const group of matches) {
        if (!seenCardIds.has(group.id)) {
          seenCardIds.add(group.id);
          cards.push(group);
        }
        hidden.add(group.id);
      }
    }
    return { order, cards };
  });
  return { nested, ungrouped: groups.filter((group) => !hidden.has(group.id)) };
}

export function orderSearchState(
  order: ProjectedOrder,
  cards: FiscalReceiptGroup[],
  query: string,
): { visible: boolean; expand: boolean } {
  const q = query.trim().toLowerCase();
  if (!q) return { visible: true, expand: false };
  const header = [
    order.provider,
    formatProviderName(order.provider),
    order.provider_order_id,
    order.display_name ?? '',
    order.place ?? '',
    order.note ?? '',
    order.order_date ?? '',
  ]
    .join(' ')
    .toLowerCase();
  const headerHit = header.includes(q);
  const innerHit = cards.some((group) => fiscalReceiptMatchesQuery(group, query))
    || order.components.some((component) => (
      (component.pfr_canonical ?? '').toLowerCase().includes(q)
      || (component.receipt_key ?? '').toLowerCase().includes(q)
      || (component.label ?? '').toLowerCase().includes(q)
    ));
  return { visible: headerHit || innerHit, expand: innerHit };
}

export const OPERATION_LINK_UNSUPPORTED_MESSAGE =
  'OPERATION_LINK_UNSUPPORTED: Linking an operation without a fiscal receipt id is not supported. Operation ids are reused after the newest row is deleted, and a fingerprint of date, account, kind, amount, and currency does not identify the replacement row. Link the fiscal receipt id (PFR) instead.';
