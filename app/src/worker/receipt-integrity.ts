// Pure-read receipt/order invariant, hygiene, and orphan diagnostics. No ledger writes.

import { extractExpenseOrderTokens } from '../shared/booking-guards';
import { canonicalizePfr } from '../shared/fiscal-receipts';
import {
  analyzeOperationReceiptHygiene,
  freeTextReferencesOrderIdWithTokens,
  type ReceiptHygieneWarning,
} from '../shared/receipt-hygiene';
import { PURCHASE_ORDERS_EPOCH_KEY, isLedgerEpoch, type ProjectedOrder } from '../shared/purchase-orders';
import type { ReceiptGroup } from '../shared/receipt-groups';
import { ValidationError } from './api-error';
import { listProjectedOrders } from './purchase-orders';
import { listReceiptGroups } from './receipt-groups';
import { loadBookingGuardRules } from './rules-store';

export const INTEGRITY_REPORT_DEFAULT_LIMIT = 100;
export const INTEGRITY_REPORT_MAX_LIMIT = 500;

export type IntegrityViolationKind =
  | 'missing_op_token'
  | 'transfer_has_op_token'
  | 'pfr_component_missing_membership'
  | 'provider_pfr_membership_missing_component'
  | 'dangling_op_membership'
  | 'op_membership_has_pfr';

export interface IntegrityViolation {
  kind: IntegrityViolationKind;
  operation_id?: number;
  order_id?: number;
  component_id?: number;
  receipt_key?: string;
  pfr_canonical?: string;
}

export interface HygieneWarningRecord {
  operation_id: number;
  date: string;
  store: string | null;
  item: string;
  warnings: ReceiptHygieneWarning[];
}

export interface OrderAnomalyRecord {
  order_id: number;
  provider: string;
  provider_order_id: string;
  order_date: string | null;
  revision: number;
  status: ProjectedOrder['status'];
  conflict: boolean;
  difference_minor: number | null;
  unresolved_components: number;
  expected_missing_currencies: string[];
}

export interface GroupAnomalyRecord {
  group_id: number;
  name: string | null;
  place: string | null;
  date: string | null;
  member_count: number;
  single_member: boolean;
  incomplete: boolean;
  unresolved_receipt_keys: string[];
  missing_rates: string[];
}

export interface OrphanAdjustmentCandidate {
  operation_id: number;
  receipt_key: string;
  date: string;
  currency: string;
  amount_minor: number;
  store: string | null;
  item: string;
  comment: string | null;
  matched_orders: Array<{
    order_id: number;
    provider: string;
    provider_order_id: string;
    order_date: string | null;
    revision: number;
    difference_minor: number | null;
    match_reasons: Array<'order_token' | 'amount_and_date'>;
  }>;
}

export interface ReceiptsIntegrityReport {
  ok: boolean;
  limit: number;
  truncated: boolean;
  summary: {
    invariant_violations: number;
    hygiene_warnings: number;
    order_anomalies: number;
    group_anomalies: number;
    orphan_adjustment_candidates: number;
  };
  invariant_violations: IntegrityViolation[];
  hygiene_warnings: HygieneWarningRecord[];
  order_anomalies: OrderAnomalyRecord[];
  group_anomalies: GroupAnomalyRecord[];
  orphan_adjustment_candidates: OrphanAdjustmentCandidate[];
}

interface RawOpRow {
  id: number;
  date: string;
  kind: string;
  store: string | null;
  item: string;
  comment: string | null;
  amount_minor: number;
  receipt_url: string | null;
  fiscal_receipt_id: string | null;
  receipt_identity_token: string | null;
  currency: string;
}

interface RawMembershipRow {
  order_id: number;
  receipt_key: string;
  ledger_epoch: string;
  order_kind: string;
}

interface RawComponentRow {
  id: number;
  order_id: number;
  target_kind: string;
  pfr_canonical: string | null;
}

function isTransfer(kind: string): boolean {
  return kind === 'transfer_out' || kind === 'transfer_in';
}

export function normalizeIntegrityLimit(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return INTEGRITY_REPORT_DEFAULT_LIMIT;
  const num = typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : raw;
  if (
    typeof num !== 'number'
    || !Number.isInteger(num)
    || num < 1
    || num > INTEGRITY_REPORT_MAX_LIMIT
  ) {
    throw new ValidationError('RECEIPT_GROUP_FIELD_INVALID', { field: 'limit' });
  }
  return num;
}

export async function buildReceiptsIntegrityReport(
  db: D1Database,
  options: { limit?: number } = {},
): Promise<ReceiptsIntegrityReport> {
  const limit = normalizeIntegrityLimit(options.limit);

  const [
    projectedOrders,
    projectedGroupsPage,
    rules,
    opsRes,
    membershipsRes,
    componentsRes,
    epochRow,
  ] = await Promise.all([
    listProjectedOrders(db),
    listReceiptGroups(db, { q: '', limit: null, cursor: null }),
    loadBookingGuardRules(db),
    db.prepare(
      `SELECT o.id, o.date, o.kind, o.store, o.item, o.comment, o.amount_minor,
              o.receipt_url, o.fiscal_receipt_id, o.receipt_identity_token, a.currency
         FROM operations o
         JOIN accounts a ON a.id = o.account_id
        ORDER BY o.date DESC, o.id DESC`,
    ).all<RawOpRow>(),
    db.prepare(
      `SELECT m.order_id, m.receipt_key, m.ledger_epoch, po.kind AS order_kind
         FROM receipt_membership m
         JOIN purchase_orders po ON po.id = m.order_id
        ORDER BY m.order_id ASC, m.receipt_key ASC`,
    ).all<RawMembershipRow>(),
    db.prepare(
      `SELECT id, order_id, target_kind, pfr_canonical
         FROM purchase_order_components
        ORDER BY order_id ASC, id ASC`,
    ).all<RawComponentRow>(),
    db.prepare('SELECT value FROM settings WHERE key = ?')
      .bind(PURCHASE_ORDERS_EPOCH_KEY)
      .first<{ value: string }>(),
  ]);

  const activeEpoch = epochRow && isLedgerEpoch(epochRow.value) ? epochRow.value : null;
  const ops = opsRes.results ?? [];
  const memberships = membershipsRes.results ?? [];
  const components = componentsRes.results ?? [];
  const fiscalFormats = rules.fiscalFormats ?? [];
  const orderHints = rules.orderHints ?? [];

  const tokenToOp = new Map<string, RawOpRow>();
  const membershipByKey = new Map<string, RawMembershipRow>();
  for (const m of memberships) {
    membershipByKey.set(`${m.order_id}:${m.receipt_key}`, m);
  }
  const claimedOpKeys = new Set<string>();
  const pfrComponentKeys = new Set<string>();
  for (const c of components) {
    if (c.target_kind === 'pfr' && c.pfr_canonical) {
      pfrComponentKeys.add(`${c.order_id}:pfr:${c.pfr_canonical}`);
    }
  }

  const invariantViolations: IntegrityViolation[] = [];
  const hygieneWarnings: HygieneWarningRecord[] = [];

  for (const op of ops) {
    if (isTransfer(op.kind)) {
      if (op.receipt_identity_token !== null) {
        invariantViolations.push({ kind: 'transfer_has_op_token', operation_id: op.id });
      }
      continue;
    }
    if (!op.receipt_identity_token) {
      invariantViolations.push({ kind: 'missing_op_token', operation_id: op.id });
    } else {
      tokenToOp.set(op.receipt_identity_token, op);
    }
    if (!op.fiscal_receipt_id || !op.receipt_url) {
      const warnings = analyzeOperationReceiptHygiene(op, fiscalFormats);
      if (warnings.length > 0) {
        hygieneWarnings.push({
          operation_id: op.id,
          date: op.date,
          store: op.store,
          item: op.item,
          warnings,
        });
      }
    }
  }

  for (const c of components) {
    if (c.target_kind === 'pfr' && c.pfr_canonical) {
      const key = `${c.order_id}:pfr:${c.pfr_canonical}`;
      if (!membershipByKey.has(key)) {
        invariantViolations.push({
          kind: 'pfr_component_missing_membership',
          order_id: c.order_id,
          component_id: c.id,
          receipt_key: `pfr:${c.pfr_canonical}`,
          pfr_canonical: c.pfr_canonical,
        });
      }
    }
  }

  for (const m of memberships) {
    if (m.receipt_key.startsWith('pfr:')) {
      if (m.order_kind === 'provider' && !pfrComponentKeys.has(`${m.order_id}:${m.receipt_key}`)) {
        invariantViolations.push({
          kind: 'provider_pfr_membership_missing_component',
          order_id: m.order_id,
          receipt_key: m.receipt_key,
          pfr_canonical: m.receipt_key.slice(4),
        });
      }
      continue;
    }
    if (m.receipt_key.startsWith('op:')) {
      claimedOpKeys.add(m.receipt_key);
      const token = m.receipt_key.slice(3);
      const op = tokenToOp.get(token);
      if (!op) {
        // Stale epoch memberships after full-ledger reset are intentionally allowed until purged.
        if (activeEpoch === null || m.ledger_epoch === activeEpoch) {
          invariantViolations.push({
            kind: 'dangling_op_membership',
            order_id: m.order_id,
            receipt_key: m.receipt_key,
          });
        }
        continue;
      }
      const parsedPfr = canonicalizePfr(op.fiscal_receipt_id);
      if (parsedPfr.ok && parsedPfr.value) {
        invariantViolations.push({
          kind: 'op_membership_has_pfr',
          operation_id: op.id,
          order_id: m.order_id,
          receipt_key: m.receipt_key,
          pfr_canonical: parsedPfr.value,
        });
      }
    }
  }

  const orderAnomalies: OrderAnomalyRecord[] = [];
  const candidateOrders: ProjectedOrder[] = [];
  for (const order of projectedOrders) {
    const unresolvedComponents = order.components.filter((c) => !c.resolved).length;
    if (order.status === 'mismatch' || order.status === 'partial') {
      candidateOrders.push(order);
    }
    if (
      order.status === 'mismatch'
      || order.status === 'partial'
      || order.conflict
      || unresolvedComponents > 0
      || order.expected_missing.length > 0
    ) {
      orderAnomalies.push({
        order_id: order.id,
        provider: order.provider,
        provider_order_id: order.provider_order_id,
        order_date: order.order_date,
        revision: order.revision,
        status: order.status,
        conflict: order.conflict,
        difference_minor: order.difference_minor,
        unresolved_components: unresolvedComponents,
        expected_missing_currencies: order.expected_missing.map((e) => e.currency),
      });
    }
  }

  const groupAnomalies: GroupAnomalyRecord[] = [];
  for (const group of projectedGroupsPage.groups as ReceiptGroup[]) {
    const unresolvedKeys = group.receipts
      .filter((r) => r.resolution !== 'resolved')
      .map((r) => r.receipt_key);
    const singleMember = group.receipts.length === 1;
    if (singleMember || group.incomplete || unresolvedKeys.length > 0 || group.missing_rates.length > 0) {
      groupAnomalies.push({
        group_id: group.id,
        name: group.name,
        place: group.place,
        date: group.date,
        member_count: group.receipts.length,
        single_member: singleMember,
        incomplete: group.incomplete,
        unresolved_receipt_keys: unresolvedKeys,
        missing_rates: group.missing_rates,
      });
    }
  }

  const orphanCandidates: OrphanAdjustmentCandidate[] = [];
  if (candidateOrders.length > 0) {
    for (const op of ops) {
      if (isTransfer(op.kind) || !op.receipt_identity_token) continue;
      const parsedPfr = canonicalizePfr(op.fiscal_receipt_id);
      if (parsedPfr.ok && parsedPfr.value) continue;
      const receiptKey = `op:${op.receipt_identity_token}`;
      if (claimedOpKeys.has(receiptKey)) continue;

      const parts: Array<string | null> = [op.item, op.comment];
      const extractedTokens = new Set(
        extractExpenseOrderTokens(parts, orderHints).map((token) => token.toLowerCase()),
      );
      const matchedOrders: OrphanAdjustmentCandidate['matched_orders'] = [];
      for (const order of candidateOrders) {
        const matchReasons: Array<'order_token' | 'amount_and_date'> = [];
        if (freeTextReferencesOrderIdWithTokens(parts, extractedTokens, order.provider_order_id)) {
          matchReasons.push('order_token');
        }
        if (
          order.order_date !== null
          && order.order_date === op.date
          && order.order_total_currency !== null
          && order.order_total_currency === op.currency
          && order.difference_minor !== null
          && -op.amount_minor === order.difference_minor
        ) {
          matchReasons.push('amount_and_date');
        }
        if (matchReasons.length > 0) {
          matchedOrders.push({
            order_id: order.id,
            provider: order.provider,
            provider_order_id: order.provider_order_id,
            order_date: order.order_date,
            revision: order.revision,
            difference_minor: order.difference_minor,
            match_reasons: matchReasons,
          });
        }
      }
      if (matchedOrders.length > 0) {
        orphanCandidates.push({
          operation_id: op.id,
          receipt_key: receiptKey,
          date: op.date,
          currency: op.currency,
          amount_minor: op.amount_minor,
          store: op.store,
          item: op.item,
          comment: op.comment,
          matched_orders: matchedOrders,
        });
      }
    }
  }

  const summary = {
    invariant_violations: invariantViolations.length,
    hygiene_warnings: hygieneWarnings.length,
    order_anomalies: orderAnomalies.length,
    group_anomalies: groupAnomalies.length,
    orphan_adjustment_candidates: orphanCandidates.length,
  };

  const truncated =
    invariantViolations.length > limit
    || hygieneWarnings.length > limit
    || orderAnomalies.length > limit
    || groupAnomalies.length > limit
    || orphanCandidates.length > limit;

  return {
    ok: invariantViolations.length === 0,
    limit,
    truncated,
    summary,
    invariant_violations: invariantViolations.slice(0, limit),
    hygiene_warnings: hygieneWarnings.slice(0, limit),
    order_anomalies: orderAnomalies.slice(0, limit),
    group_anomalies: groupAnomalies.slice(0, limit),
    orphan_adjustment_candidates: orphanCandidates.slice(0, limit),
  };
}
