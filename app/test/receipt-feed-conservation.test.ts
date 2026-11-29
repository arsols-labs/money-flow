import { describe, expect, it } from 'vitest';
import { groupFiscalReceipts, type FiscalReceiptOperation } from '../src/shared/fiscal-receipts';
import {
  projectOrders,
  type OrderComponentRow,
  type OrderLedgerOp,
  type OrderMembershipRow,
  type OrderRow,
} from '../src/shared/purchase-orders';
import { layoutReceiptFeed, type ReceiptFeedCard } from '../src/shared/receipt-feed';
import { projectManualGroup, receiptCardKey, type MembershipClaim } from '../src/shared/receipt-groups';

const EPOCH = '11111111-1111-4111-8111-111111111111';

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function fakeUuid(index: number): string {
  const hex = index.toString(16).padStart(12, '0');
  return `aaaaaaaa-bbbb-4ccc-8ddd-${hex}`;
}

describe('receipt feed conservation property', () => {
  it('conserves every receipt card exactly once with matching total_minor across 120 generated ledgers', () => {
    const rand = makeRng(20261125);
    for (let trial = 0; trial < 120; trial += 1) {
      const opCount = Math.floor(rand() * 14);
      const ops: Array<FiscalReceiptOperation & { receipt_identity_token: string | null }> = [];
      const tokenById = new Map<number, string | null>();
      const availablePfrs: string[] = [];
      const availableTokens: string[] = [];

      for (let i = 1; i <= opCount; i += 1) {
        const day = 1 + Math.floor(rand() * 5);
        const date = `2026-11-0${day}`;
        const hasPfr = rand() < 0.6;
        const hasUrl = rand() < 0.7;
        const pfr = hasPfr ? `PFR-${Math.floor(rand() * Math.max(2, Math.ceil(opCount / 2))) + 1}` : null;
        const token = fakeUuid(trial * 100 + i);
        if (pfr && !availablePfrs.includes(pfr)) availablePfrs.push(pfr);
        if (!pfr) availableTokens.push(token);
        const kind = rand() < 0.15 ? 'refund' : 'expense';
        const mag = 100 + Math.floor(rand() * 5000);
        const amount_minor = kind === 'refund' ? mag : -mag;
        ops.push({
          id: i,
          date,
          account_id: 1,
          kind,
          store: rand() < 0.25 ? 'Wolt' : `Store ${1 + Math.floor(rand() * 3)}`,
          item: `Item ${i}`,
          category: null,
          subcategory: null,
          amount_minor,
          comment: null,
          receipt_url: hasUrl ? `https://receipt.test/${trial}/${i}` : null,
          fiscal_receipt_id: pfr,
          account_name: 'Main Card',
          currency: 'RSD',
          receipt_identity_token: token,
        });
        tokenById.set(i, token);
      }

      const claimedPfrs = new Set<string>();
      const claimedTokens = new Set<string>();
      const orderRows: OrderRow[] = [];
      const componentRows: OrderComponentRow[] = [];
      const orderMemberships: OrderMembershipRow[] = [];
      const orderCount = Math.floor(rand() * 3);
      let compId = 1;
      let memId = 1;
      for (let o = 1; o <= orderCount; o += 1) {
        orderRows.push({
          id: o,
          provider: 'wolt',
          provider_order_id: `ord-${trial}-${o}`,
          order_date: `2026-11-0${1 + Math.floor(rand() * 5)}`,
          order_total_minor: 1500,
          order_total_currency: 'RSD',
          order_total_source: 'provider_document',
          order_total_reference: null,
          note: null,
        });
        const wantCount = Math.min(2, availablePfrs.length);
        for (let c = 0; c < wantCount; c += 1) {
          const pfr = availablePfrs[Math.floor(rand() * availablePfrs.length)]!;
          if (claimedPfrs.has(pfr)) continue;
          claimedPfrs.add(pfr);
          componentRows.push({
            id: compId++,
            order_id: o,
            component_type: c === 0 ? 'goods' : 'service_fee',
            target_kind: 'pfr',
            pfr_canonical: pfr,
            ledger_epoch: EPOCH,
            expected_amount_minor: null,
            expected_currency: null,
            label: null,
          });
        }
        if (availableTokens.length > 0 && rand() < 0.5) {
          const token = availableTokens[Math.floor(rand() * availableTokens.length)]!;
          if (!claimedTokens.has(token)) {
            claimedTokens.add(token);
            orderMemberships.push({
              id: memId++,
              order_id: o,
              receipt_key: `op:${token}`,
              ledger_epoch: EPOCH,
              role: 'other',
              label: 'Adjustment',
            });
          }
        }
        if (rand() < 0.3) {
          componentRows.push({
            id: compId++,
            order_id: o,
            component_type: 'tip',
            target_kind: 'expected',
            pfr_canonical: null,
            ledger_epoch: EPOCH,
            expected_amount_minor: 100,
            expected_currency: 'RSD',
            label: 'Tip',
          });
        }
      }

      const orderOps: OrderLedgerOp[] = ops.map((op) => ({
        id: op.id,
        kind: op.kind,
        amount_minor: op.amount_minor,
        currency: op.currency ?? 'RSD',
        fiscal_receipt_id: op.fiscal_receipt_id,
        receipt_identity_token: op.receipt_identity_token,
      }));
      const projectedOrders = projectOrders(orderRows, componentRows, orderOps, EPOCH, orderMemberships);

      const claimedKeys = new Set<string>([
        ...[...claimedPfrs].map((p) => `pfr:${p}`),
        ...[...claimedTokens].map((t) => `op:${t}`),
      ]);
      const candidateKeys = [
        ...availablePfrs.map((p) => `pfr:${p}`),
        ...availableTokens.map((t) => `op:${t}`),
      ].filter((k) => !claimedKeys.has(k));

      const groups = [];
      if (candidateKeys.length >= 2) {
        const picked = candidateKeys.slice(0, Math.min(3, candidateKeys.length));
        const groupId = 1; // intentionally collides with orderRows[0].id to test prefix isolation
        const claims: MembershipClaim[] = picked.map((receipt_key) => ({
          order_id: groupId,
          receipt_key,
          ledger_epoch: EPOCH,
        }));
        for (const k of picked) {
          if (k.startsWith('op:')) claimedTokens.add(k.slice(3));
        }
        groups.push(
          projectManualGroup(
            { id: groupId, display_name: `Group ${trial}`, order_date: '2026-11-01', created_at: '2026-11-01T10:00:00Z' },
            claims,
            ops,
            EPOCH,
          ),
        );
      }

      const cards: ReceiptFeedCard[] = groupFiscalReceipts(ops, { claimedOperationTokens: claimedTokens }).map((card) => ({
        ...card,
        membershipKey: receiptCardKey(card, tokenById),
      }));

      const layout = layoutReceiptFeed({ cards, orders: projectedOrders, groups, search: '' });

      // Collision-free feed IDs even when order.id === group.id === 1
      const entryIds = layout.feed.map((entry) => entry.id);
      expect(entryIds, `trial ${trial} duplicate feed entry IDs`).toEqual([...new Set(entryIds)]);

      // Every card appears exactly once across provider orders, manual groups, and ungrouped receipts
      const renderedCards = layout.feed.flatMap((entry) => {
        if (entry.kind === 'order') return entry.value.cards;
        if (entry.kind === 'group') return entry.value.nested;
        return [entry.value];
      });
      const renderedIds = renderedCards.map((c) => c.id).sort();
      const expectedIds = cards.map((c) => c.id).sort();
      expect(renderedIds, `trial ${trial} card conservation`).toEqual(expectedIds);

      const renderedSum = renderedCards.reduce((sum, c) => sum + c.total_minor, 0);
      const expectedSum = cards.reduce((sum, c) => sum + c.total_minor, 0);
      expect(renderedSum, `trial ${trial} sum conservation`).toBe(expectedSum);
    }
  });
});
