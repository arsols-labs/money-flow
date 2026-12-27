// Manual receipt groups. Read-only projection: no ledger writes.
// A group is a purchase order with kind "manual". Membership is metadata.

import {
  EMPTY_CURRENCY_CATALOG,
  normalizeConfiguredCurrencyCode,
  normalizeCurrencyCodeSyntax,
  type CurrencyCatalog,
} from './currency';
import { canonicalizePfr, groupFiscalReceipts, fiscalReceiptMatchesQuery, type FiscalReceiptGroup, type FiscalReceiptOperation } from './fiscal-receipts';
import { minorBigIntToNumber } from './money';
import { matchPattern, stripPatternSuffix } from './rules/matcher';
import type { DeliveryServicePayload, ResolvedRuleEntry, VenueSuffixPayload } from './rules/types';
import { makeConverter } from '../worker/forecast/convert';

export const RECEIPT_GROUP_KIND = 'manual' as const;
export const RECEIPT_KEY_MAX = 100;

export interface ReceiptGroupRules {
  deliveryServices?: ReadonlyArray<ResolvedRuleEntry<DeliveryServicePayload>>;
  venueSuffixes?: ReadonlyArray<ResolvedRuleEntry<VenueSuffixPayload>>;
}

const TOKEN_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OP_KEY_RE = /^op:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CALENDAR_DATE_PREFIX_RE = /^(\d{4}-\d{2}-\d{2})(?:$|[T\s])/;

export type ReceiptResolution = 'resolved' | 'epoch_changed' | 'missing' | 'ambiguous';

export interface ReceiptIdentityOperation extends FiscalReceiptOperation {
  receipt_identity_token?: string | null;
}

export interface ReceiptGroupMemberView {
  receipt_key: string;
  resolution: ReceiptResolution;
  operation_ids: number[];
  fiscal_receipt_id: string | null;
  date?: string | null;
  store?: string | null;
  currency: string | null;
  posted_minor: number | null;
  base_minor: number | null;
}

export interface ReceiptGroupSubtotal {
  currency: string | null;
  posted_minor: number;
  document_minor: null;
  document_known: false;
}

export interface ReceiptGroup {
  id: number;
  kind: 'manual';
  name: string | null;
  place: string | null;
  date: string | null;
  number: number;
  receipts: ReceiptGroupMemberView[];
  subtotals: ReceiptGroupSubtotal[];
  base_currency: string | null;
  total_minor: number | null;
  total_currency: string | null;
  missing_rates: string[];
  incomplete: boolean;
  multi_currency: boolean;
}

export interface ReceiptGroupFx {
  ratesE9?: ReadonlyMap<string, number>;
  baseCurrency?: string | null;
  fxAnchorCurrency?: string | null;
  currencyCatalog?: CurrencyCatalog;
  rules?: ReceiptGroupRules;
}

export interface ManualGroupRow {
  id: number;
  display_name: string | null;
  order_date?: string | null;
  created_at?: string | null;
}

export interface MembershipClaim {
  id?: number;
  order_id: number;
  receipt_key: string;
  ledger_epoch: string;
  role?: string | null;
  label?: string | null;
}

/** Extracts a valid YYYY-MM-DD calendar date from a date or timestamp string. */
export function receiptCalendarDate(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = CALENDAR_DATE_PREFIX_RE.exec(value.trim());
  if (!match) return null;
  const iso = match[1]!;
  const [year, month, day] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(year!, month! - 1, day!));
  if (
    dt.getUTCFullYear() !== year
    || dt.getUTCMonth() !== month! - 1
    || dt.getUTCDate() !== day
    || year! < 1
  ) {
    return null;
  }
  return iso;
}

function normalizeStoreText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.normalize('NFKC').replace(/\s+/gu, ' ').trim();
}

/** True when a store label names a delivery intermediary configured in active D1 `delivery_services` rules. */
export function isDeliveryServiceStore(
  value: unknown,
  deliveryRules: ReadonlyArray<ResolvedRuleEntry<DeliveryServicePayload>> = [],
): boolean {
  if (deliveryRules.length === 0) return false;
  const normalized = normalizeStoreText(value);
  if (!normalized) return false;
  for (const rule of deliveryRules) {
    if (!rule.entry.pattern || !rule.entry.match_type) continue;
    if (matchPattern(rule.entry.match_type, rule.entry.pattern, normalized, {
      caseSensitive: rule.payload.case_sensitive,
    })) {
      return true;
    }
  }
  return false;
}

function stripVenueStationSuffix(
  store: string,
  venueSuffixRules: ReadonlyArray<ResolvedRuleEntry<VenueSuffixPayload>> = [],
): string {
  if (venueSuffixRules.length === 0) return store;
  for (const rule of venueSuffixRules) {
    if (!rule.entry.pattern || !rule.entry.match_type) continue;
    const stripped = stripPatternSuffix(rule.entry.match_type, rule.entry.pattern, store, {
      caseSensitive: rule.payload.case_sensitive,
      trimResult: rule.payload.trim_result ?? true,
    });
    if (stripped.matched) {
      return stripped.value.length >= 2 ? stripped.value : store;
    }
  }
  return store;
}

/**
 * Resolves the place where goods were bought for a manual receipt group.
 * - An explicit user-typed name always wins.
 * - Uses D1-configured `delivery_services` and `venue_suffixes` rules when present.
 * - When no rules match, preserves exact stored values without inventing normalization.
 */
export function resolveReceiptGroupPlace(
  cards: ReadonlyArray<{ store?: string | null }>,
  explicitName?: string | null,
  rules: ReceiptGroupRules = {},
): string | null {
  const typed = normalizeStoreText(explicitName);
  if (typed.length > 0) return typed;
  if (cards.length === 0) return null;
  const rawStores = cards.map((card) => (typeof card.store === 'string' ? card.store : ''));
  if (rawStores.some((store) => store.trim().length === 0)) return null;
  const deliveryRules = rules.deliveryServices ?? [];
  const venueRules = rules.venueSuffixes ?? [];
  const merchantStores = rawStores.filter((store) => !isDeliveryServiceStore(store, deliveryRules));
  if (merchantStores.length === 0) return null;
  const firstExact = merchantStores[0]!;
  if (merchantStores.every((store) => store.toLowerCase() === firstExact.toLowerCase())) {
    return firstExact;
  }
  const baseStores = merchantStores.map((store) => stripVenueStationSuffix(store, venueRules));
  const firstBase = baseStores[0]!;
  if (
    firstBase.length > 0
    && baseStores.every((store) => store.toLowerCase() === firstBase.toLowerCase())
  ) {
    return firstBase;
  }
  return null;
}

/**
 * Title saved by a rename.
 * A typed name is stored as given. An empty name stores nothing and the
 * caller shows the place resolved from the receipts. Null means that place
 * cannot be resolved, so the empty name must be refused and nothing saved.
 */
export function receiptGroupRenameTarget(
  cards: ReadonlyArray<{ store?: string | null }>,
  explicitName: string | null,
  rules: ReceiptGroupRules = {},
): { displayName: string | null; place: string } | null {
  const place = resolveReceiptGroupPlace(cards, explicitName, rules);
  if (!place) return null;
  const typed = typeof explicitName === 'string' && explicitName.trim().length > 0;
  return { displayName: typed ? place : null, place };
}

/**
 * Resolves the display and sort calendar date for a manual group.
 * Uses the latest member calendar date (preserving older groups whose members span dates),
 * falling back to the stored order_date/created_at when no member cards resolve.
 */
export function resolveReceiptGroupDate(
  cards: ReadonlyArray<{ date?: string | null }>,
  fallbackDate?: string | null,
): string | null {
  const dates: string[] = [];
  for (const card of cards) {
    const cal = receiptCalendarDate(card.date);
    if (cal) dates.push(cal);
  }
  if (dates.length > 0) {
    dates.sort();
    return dates[dates.length - 1]!;
  }
  return receiptCalendarDate(fallbackDate);
}

/** Checks whether all candidate receipts for a new group share the same calendar date. */
export function areReceiptsSameCalendarDate(
  cards: ReadonlyArray<{ date?: string | null; lines?: ReadonlyArray<{ date?: string | null }> }>,
): { ok: boolean; date: string | null } {
  if (cards.length === 0) return { ok: false, date: null };
  const dates = new Set<string>();
  for (const card of cards) {
    const cal = receiptCalendarDate(card.date);
    if (!cal) return { ok: false, date: null };
    dates.add(cal);
    for (const line of card.lines ?? []) {
      if (line.date !== undefined && line.date !== null) {
        const lineCal = receiptCalendarDate(line.date);
        if (!lineCal) return { ok: false, date: null };
        dates.add(lineCal);
      }
    }
  }
  if (dates.size !== 1) return { ok: false, date: null };
  return { ok: true, date: [...dates][0]! };
}

export type DatedReceiptFeedEntry<TGroup, TReceipt> =
  | { kind: 'group'; date: string; id: string; value: TGroup }
  | { kind: 'receipt'; date: string; id: string; value: TReceipt };

export function compareReceiptFeedItems(
  a: { kind: 'group' | 'receipt'; date: string; id: string },
  b: { kind: 'group' | 'receipt'; date: string; id: string },
): number {
  const aCal = receiptCalendarDate(a.date) ?? a.date;
  const bCal = receiptCalendarDate(b.date) ?? b.date;
  if (aCal !== bCal) return aCal < bCal ? 1 : -1;
  if (a.kind !== b.kind) return a.kind === 'group' ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function buildDatedReceiptFeed<
  TGroup extends { group: { id: number; date?: string | null; order_date?: string | null }; nested: ReadonlyArray<{ date?: string | null }> },
  TReceipt extends { id: string; date: string },
>(
  manualGroups: ReadonlyArray<TGroup>,
  ungroupedReceipts: ReadonlyArray<TReceipt>,
): Array<DatedReceiptFeedEntry<TGroup, TReceipt>> {
  const items: Array<DatedReceiptFeedEntry<TGroup, TReceipt>> = [
    ...manualGroups.map((item) => ({
      kind: 'group' as const,
      date: item.group.date || resolveReceiptGroupDate(item.nested, item.group.order_date ?? null) || '',
      id: `manual-${item.group.id}`,
      value: item,
    })),
    ...ungroupedReceipts.map((receipt) => ({
      kind: 'receipt' as const,
      date: receiptCalendarDate(receipt.date) ?? receipt.date ?? '',
      id: receipt.id,
      value: receipt,
    })),
  ];
  items.sort(compareReceiptFeedItems);
  return items;
}

export interface DatedReceiptLine {
  id: number;
  amount_minor: number;
  converted_minor: number | null;
}

/** A receipt card that can be nested under a manual group. Extra fields are kept. */
export interface DatedReceiptCard {
  id: string;
  date: string;
  fiscal_receipt_id?: string | null;
  lines: readonly DatedReceiptLine[];
  receipt_total_minor: number;
  receipt_total_base_minor: number;
  positions_count: number;
}

export interface NestedManualGroup<TReceipt> {
  group: ReceiptGroup;
  nested: TReceipt[];
}

export interface ReceiptMemberAssignment {
  ownerKey: string;
  memberKey: string;
  fiscalReceiptId: string | null;
  memberOrder: number;
}

export function withReceiptLines<T extends DatedReceiptCard>(
  receipt: T,
  lines: readonly DatedReceiptLine[],
  id: string,
  fiscalReceiptId?: string | null,
): T {
  let minor = 0;
  let base = 0;
  for (const line of lines) {
    minor += Math.abs(line.amount_minor);
    if (typeof line.converted_minor === 'number') base += Math.abs(line.converted_minor);
  }
  const next: T = {
    ...receipt,
    id,
    lines,
    receipt_total_minor: minor,
    receipt_total_base_minor: base,
    positions_count: lines.length,
  };
  if (fiscalReceiptId !== undefined) {
    next.fiscal_receipt_id = fiscalReceiptId;
  }
  return next;
}

/**
 * Partitions Analytics visit receipts into member-level nested cards (keyed by ownerKey + memberKey)
 * and remaining loose cards, preserving member order and existing split ID conventions.
 */
export function partitionReceiptsByMemberOwner<T extends DatedReceiptCard>(
  receipts: readonly T[],
  ownerByOpId: ReadonlyMap<number, ReceiptMemberAssignment>,
): { nestedByOwner: Map<string, T[]>; loose: T[] } {
  const nestedEntriesByOwner = new Map<string, Array<{ card: T; memberOrder: number; seq: number }>>();
  const loose: T[] = [];
  let seq = 0;

  for (const receipt of receipts) {
    if (receipt.lines.length === 0) {
      loose.push(receipt);
      continue;
    }
    const buckets = new Map<string, { assignment: ReceiptMemberAssignment; lines: DatedReceiptLine[] }>();
    const bucketCountByOwner = new Map<string, number>();
    const free: DatedReceiptLine[] = [];

    for (const line of receipt.lines) {
      const assigned = ownerByOpId.get(line.id);
      if (!assigned) {
        free.push(line);
        continue;
      }
      const bucketKey = `${assigned.ownerKey}\0${assigned.memberKey}`;
      let bucket = buckets.get(bucketKey);
      if (!bucket) {
        bucket = { assignment: assigned, lines: [] };
        buckets.set(bucketKey, bucket);
        bucketCountByOwner.set(assigned.ownerKey, (bucketCountByOwner.get(assigned.ownerKey) ?? 0) + 1);
      }
      bucket.lines.push(line);
    }

    const pieces = buckets.size + (free.length > 0 ? 1 : 0);
    if (free.length > 0) {
      loose.push(pieces > 1 ? withReceiptLines(receipt, free, `${receipt.id}::loose`) : receipt);
    }
    for (const bucket of buckets.values()) {
      const { ownerKey, memberKey, fiscalReceiptId, memberOrder } = bucket.assignment;
      const whole = pieces === 1 && bucket.lines.length === receipt.lines.length;
      const ownerBucketCount = bucketCountByOwner.get(ownerKey) ?? 1;
      const splitId = ownerBucketCount === 1
        ? `${receipt.id}::${ownerKey}`
        : `${receipt.id}::${ownerKey}::${memberKey}`;
      let piece: T;
      if (whole) {
        piece = fiscalReceiptId != null && receipt.fiscal_receipt_id !== fiscalReceiptId
          ? { ...receipt, fiscal_receipt_id: fiscalReceiptId }
          : receipt;
      } else {
        piece = withReceiptLines(receipt, bucket.lines, splitId, fiscalReceiptId);
      }
      const list = nestedEntriesByOwner.get(ownerKey) ?? [];
      list.push({ card: piece, memberOrder, seq: seq++ });
      nestedEntriesByOwner.set(ownerKey, list);
    }
  }

  const nestedByOwner = new Map<string, T[]>();
  for (const [ownerKey, entries] of nestedEntriesByOwner) {
    entries.sort((a, b) => a.memberOrder - b.memberOrder || a.seq - b.seq);
    nestedByOwner.set(ownerKey, entries.map((entry) => entry.card));
  }
  return { nestedByOwner, loose };
}

/** Records manual-group member operation claims into an assignment map in deterministic group order. */
export function assignManualGroupMembers(
  owner: Map<number, ReceiptMemberAssignment>,
  groups: ReadonlyArray<ReceiptGroup>,
): void {
  for (const group of [...groups].sort((a, b) => a.id - b.id)) {
    const ownerKey = `group-${group.id}`;
    for (let memberOrder = 0; memberOrder < group.receipts.length; memberOrder += 1) {
      const member = group.receipts[memberOrder]!;
      if (member.resolution !== 'resolved') continue;
      for (const opId of member.operation_ids) {
        if (!owner.has(opId)) {
          owner.set(opId, {
            ownerKey,
            memberKey: member.receipt_key,
            fiscalReceiptId: member.fiscal_receipt_id ?? null,
            memberOrder,
          });
        }
      }
    }
  }
}

/**
 * Places manual groups into a date-sorted receipt list.
 * Each group member receipt stays a separate nested card even when lines shared a visit card.
 * Receipts with no grouped lines stay loose. Sort matches Data.
 * This does not recompute analytics totals.
 */
export function nestManualGroupsInReceiptList<T extends DatedReceiptCard>(
  receipts: readonly T[],
  groups: readonly ReceiptGroup[],
): Array<DatedReceiptFeedEntry<NestedManualGroup<T>, T>> {
  const owner = new Map<number, ReceiptMemberAssignment>();
  assignManualGroupMembers(owner, groups);
  const { nestedByOwner, loose } = partitionReceiptsByMemberOwner(receipts, owner);
  const manual = groups
    .filter((group) => (nestedByOwner.get(`group-${group.id}`)?.length ?? 0) > 0)
    .map((group) => ({ group, nested: nestedByOwner.get(`group-${group.id}`) ?? [] }));
  return buildDatedReceiptFeed(manual, loose);
}

export function isReceiptIdentityToken(value: unknown): value is string {
  return typeof value === 'string' && TOKEN_RE.test(value);
}

export function pfrMembershipKey(canonical: string): string {
  return `pfr:${canonical}`;
}

export function operationMembershipKey(token: string): string {
  return `op:${token}`;
}

/** Stable server key for one receipt card. Null when a non-PFR card has no token yet. */
export function receiptCardKey(
  card: FiscalReceiptGroup,
  tokenByOperationId: ReadonlyMap<number, string | null | undefined>,
): string | null {
  if (card.grouping === 'fiscal_id') {
    const parsed = canonicalizePfr(card.fiscal_receipt_id);
    if (!parsed.ok || !parsed.value) return null;
    return pfrMembershipKey(parsed.value);
  }
  const opId = card.lines[0]?.id;
  if (opId === undefined) return null;
  const token = tokenByOperationId.get(opId);
  if (!isReceiptIdentityToken(token)) return null;
  return operationMembershipKey(token);
}

export function canonicalFromPfrKey(receiptKey: string): string | null {
  if (!receiptKey.startsWith('pfr:')) return null;
  const parsed = canonicalizePfr(receiptKey.slice(4));
  if (!parsed.ok || !parsed.value) return null;
  if (pfrMembershipKey(parsed.value) !== `pfr:${parsed.value}`) return null;
  return parsed.value;
}

export function tokenFromOperationKey(receiptKey: string): string | null {
  if (!OP_KEY_RE.test(receiptKey)) return null;
  return receiptKey.slice(3);
}

export function claimedOperationTokensFromKeys(keys: Iterable<string>): Set<string> {
  const tokens = new Set<string>();
  for (const key of keys) {
    const token = tokenFromOperationKey(key);
    if (token) tokens.add(token);
  }
  return tokens;
}

interface IndexedCards {
  byPfr: Map<string, FiscalReceiptGroup[]>;
  byToken: Map<string, FiscalReceiptGroup>;
}

function indexCards(operations: ReceiptIdentityOperation[], claimedTokens?: ReadonlySet<string>): IndexedCards {
  const cards = groupFiscalReceipts(
    operations,
    claimedTokens && claimedTokens.size > 0 ? { claimedOperationTokens: claimedTokens } : undefined,
  );
  const byPfr = new Map<string, FiscalReceiptGroup[]>();
  const byToken = new Map<string, FiscalReceiptGroup>();
  const tokenById = new Map<number, string | null>();
  for (const op of operations) {
    tokenById.set(op.id, op.receipt_identity_token ?? null);
  }
  for (const card of cards) {
    if (card.grouping === 'fiscal_id') {
      const parsed = canonicalizePfr(card.fiscal_receipt_id);
      if (!parsed.ok || !parsed.value) continue;
      const list = byPfr.get(parsed.value) ?? [];
      list.push(card);
      byPfr.set(parsed.value, list);
      continue;
    }
    const key = receiptCardKey(card, tokenById);
    const token = key?.startsWith('op:') ? key.slice(3) : null;
    if (token) byToken.set(token, card);
  }
  return { byPfr, byToken };
}

function addMinor(left: number, right: number): number {
  return minorBigIntToNumber(BigInt(left) + BigInt(right), 'posted_minor');
}

function cardPostedMinor(card: FiscalReceiptGroup): number {
  const seen = new Set<number>();
  let total = 0;
  for (const line of card.lines) {
    if (seen.has(line.id)) continue;
    seen.add(line.id);
    total = addMinor(total, line.amount_minor);
  }
  return total;
}

function subtotalsFor(
  cards: FiscalReceiptGroup[],
  currencyCatalog?: CurrencyCatalog,
): { subtotals: ReceiptGroupSubtotal[]; multiCurrency: boolean; currencyMissing: boolean } {
  const normalizeCode = (raw: unknown) =>
    currencyCatalog ? normalizeConfiguredCurrencyCode(raw, currencyCatalog) : normalizeCurrencyCodeSyntax(raw);
  const seen = new Set<number>();
  const buckets = new Map<string, number>();
  let currencyMissing = false;
  for (const card of cards) {
    for (const line of card.lines) {
      if (seen.has(line.id)) continue;
      seen.add(line.id);
      const currency = normalizeCode(card.account_currency);
      if (!currency) {
        currencyMissing = true;
        const next = addMinor(buckets.get('') ?? 0, line.amount_minor);
        buckets.set('', next);
        continue;
      }
      buckets.set(currency, addMinor(buckets.get(currency) ?? 0, line.amount_minor));
    }
  }
  const subtotals: ReceiptGroupSubtotal[] = [...buckets.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([currency, posted_minor]) => ({
      currency: currency.length > 0 ? currency : null,
      posted_minor,
      document_minor: null,
      document_known: false as const,
    }));
  const named = subtotals.filter((row) => row.currency !== null);
  return { subtotals, multiCurrency: named.length > 1, currencyMissing };
}

export function projectManualGroup(
  order: ManualGroupRow,
  members: MembershipClaim[],
  operations: ReceiptIdentityOperation[],
  currentEpoch: string | null,
  fx?: ReceiptGroupFx,
): ReceiptGroup {
  const currencyCatalog = fx?.currencyCatalog;
  const normalizeCode = (raw: unknown) =>
    currencyCatalog ? normalizeConfiguredCurrencyCode(raw, currencyCatalog) : normalizeCurrencyCodeSyntax(raw);
  const baseCurrency = normalizeCode(fx?.baseCurrency) ?? null;
  const ratesMap = new Map<string, number>();
  for (const [code, rate] of fx?.ratesE9 ?? []) {
    const normalized = normalizeCode(code);
    if (normalized) ratesMap.set(normalized, rate);
  }
  const mine = members
    .filter((member) => member.order_id === order.id)
    .slice()
    .sort((a, b) => a.receipt_key.localeCompare(b.receipt_key));
  const indexed = indexCards(
    operations,
    claimedOperationTokensFromKeys(mine.map((member) => member.receipt_key)),
  );
  const resolvedCards: FiscalReceiptGroup[] = [];
  const receipts: ReceiptGroupMemberView[] = mine.map((member) => {
    if (currentEpoch === null || member.ledger_epoch !== currentEpoch) {
      return {
        receipt_key: member.receipt_key,
        resolution: 'epoch_changed',
        operation_ids: [],
        fiscal_receipt_id: null,
        date: null,
        store: null,
        currency: null,
        posted_minor: null,
        base_minor: null,
      };
    }
    const canonical = canonicalFromPfrKey(member.receipt_key);
    if (canonical) {
      const matches = indexed.byPfr.get(canonical) ?? [];
      if (matches.length === 0) {
        return {
          receipt_key: member.receipt_key,
          resolution: 'missing',
          operation_ids: [],
          fiscal_receipt_id: canonical,
          date: null,
          store: null,
          currency: null,
          posted_minor: null,
          base_minor: null,
        };
      }
      if (matches.length > 1) {
        return {
          receipt_key: member.receipt_key,
          resolution: 'ambiguous',
          operation_ids: [],
          fiscal_receipt_id: canonical,
          date: null,
          store: null,
          currency: null,
          posted_minor: null,
          base_minor: null,
        };
      }
      const card = matches[0]!;
      resolvedCards.push(card);
      return {
        receipt_key: member.receipt_key,
        resolution: 'resolved',
        operation_ids: card.lines.map((line) => line.id).sort((a, b) => a - b),
        fiscal_receipt_id: canonical,
        date: receiptCalendarDate(card.date),
        store: card.store ?? null,
        currency: normalizeCode(card.account_currency),
        posted_minor: cardPostedMinor(card),
        base_minor: null,
      };
    }
    const token = tokenFromOperationKey(member.receipt_key);
    if (!token) {
      return {
        receipt_key: member.receipt_key,
        resolution: 'missing',
        operation_ids: [],
        fiscal_receipt_id: null,
        date: null,
        store: null,
        currency: null,
        posted_minor: null,
        base_minor: null,
      };
    }
    const card = indexed.byToken.get(token);
    if (!card) {
      return {
        receipt_key: member.receipt_key,
        resolution: 'missing',
        operation_ids: [],
        fiscal_receipt_id: null,
        date: null,
        store: null,
        currency: null,
        posted_minor: null,
        base_minor: null,
      };
    }
    resolvedCards.push(card);
    return {
      receipt_key: member.receipt_key,
      resolution: 'resolved',
      operation_ids: card.lines.map((line) => line.id).sort((a, b) => a - b),
      fiscal_receipt_id: null,
      date: receiptCalendarDate(card.date),
      store: card.store ?? null,
      currency: normalizeCode(card.account_currency),
      posted_minor: cardPostedMinor(card),
      base_minor: null,
    };
  });
  const totals = subtotalsFor(resolvedCards, currencyCatalog);
  const missingRates = new Set<string>();
  const converterCatalog = currencyCatalog ?? EMPTY_CURRENCY_CATALOG;
  const fxAnchor = fx?.fxAnchorCurrency ?? converterCatalog.fxAnchorCode ?? null;
  const convertTracked = makeConverter(ratesMap, baseCurrency, (code) => missingRates.add(code), {
    fxAnchorCurrency: fxAnchor,
    currencyCatalog: converterCatalog,
  });
  const convertQuiet = makeConverter(ratesMap, baseCurrency, undefined, {
    fxAnchorCurrency: fxAnchor,
    currencyCatalog: converterCatalog,
  });
  for (const receipt of receipts) {
    if (receipt.resolution !== 'resolved' || receipt.currency === null || receipt.posted_minor === null || baseCurrency === null) {
      continue;
    }
    const converted = totals.multiCurrency
      ? convertTracked(BigInt(receipt.posted_minor), receipt.currency, baseCurrency)
      : convertQuiet(BigInt(receipt.posted_minor), receipt.currency, baseCurrency);
    receipt.base_minor = converted === null ? null : minorBigIntToNumber(converted, 'base_minor');
  }
  const missing_rates = [...missingRates].sort();
  const unresolved = receipts.some((receipt) => receipt.resolution !== 'resolved');
  const incomplete = unresolved || totals.currencyMissing || missing_rates.length > 0 || (totals.multiCurrency && baseCurrency === null);
  const namedCurrencies = totals.subtotals
    .map((row) => row.currency)
    .filter((code): code is string => code !== null);
  const singleCurrency = namedCurrencies.length === 1 ? namedCurrencies[0]! : null;
  const total_currency = totals.multiCurrency ? baseCurrency : singleCurrency;
  let total_minor: number | null = null;
  if (!incomplete && resolvedCards.length > 0) {
    if (totals.multiCurrency) {
      total_minor = receipts.reduce((sum, receipt) => addMinor(sum, receipt.base_minor ?? 0), 0);
    } else if (singleCurrency !== null) {
      total_minor = totals.subtotals.find((row) => row.currency === singleCurrency)?.posted_minor ?? null;
    }
  }
  const place = resolveReceiptGroupPlace(resolvedCards, order.display_name, fx?.rules);
  const date = resolveReceiptGroupDate(resolvedCards, order.order_date ?? order.created_at ?? null);
  return {
    id: order.id,
    kind: 'manual',
    name: place,
    place,
    date,
    number: order.id,
    receipts,
    subtotals: totals.subtotals,
    base_currency: baseCurrency,
    total_minor,
    total_currency,
    missing_rates,
    incomplete,
    multi_currency: totals.multiCurrency,
  };
}

export function receiptGroupSearchText(
  group: ReceiptGroup,
  cards: FiscalReceiptGroup[],
): string {
  return [
    group.place ?? group.name ?? '',
    group.date ?? '',
    String(group.number),
    ...group.receipts.map((receipt) => receipt.receipt_key),
    ...cards.flatMap((card) => [
      card.fiscal_receipt_id ?? '',
      card.store ?? '',
      card.date ?? '',
      card.account_name,
      card.receipt_url ?? '',
      ...card.lines.map((line) => [line.item, line.category, line.subcategory, line.comment].filter(Boolean).join(' ')),
    ]),
  ].join('\n').toLowerCase();
}

export function receiptGroupSearchState(
  group: ReceiptGroup,
  cards: FiscalReceiptGroup[],
  query: string,
): { visible: boolean; expand: boolean } {
  const q = query.trim().toLowerCase();
  if (!q) return { visible: true, expand: false };
  const title = (group.place ?? group.name ?? '').toLowerCase();
  const date = (group.date ?? '').toLowerCase();
  const headerHit = title.includes(q)
    || date.includes(q)
    || String(group.number) === q;
  const innerHit = cards.some((card) => fiscalReceiptMatchesQuery(card, query))
    || group.receipts.some((receipt) => receipt.receipt_key.toLowerCase().includes(q));
  return { visible: headerHit || innerHit, expand: innerHit && !headerHit };
}

export function pageReceiptGroups<T extends { id: number }>(
  groups: T[],
  query: { limit: number | null; cursor: number | null },
): { groups: T[]; next_cursor: number | null; limit: number | null } {
  const sorted = [...groups].sort((a, b) => a.id - b.id);
  const after = query.cursor === null ? sorted : sorted.filter((group) => group.id > query.cursor!);
  if (query.limit === null) return { groups: after, next_cursor: null, limit: null };
  const page = after.slice(0, query.limit);
  const next = after.length > query.limit ? page[page.length - 1]?.id ?? null : null;
  return { groups: page, next_cursor: next, limit: query.limit };
}
