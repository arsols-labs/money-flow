import { expect } from 'vitest';

/**
 * Asserts the core database invariants for receipt membership and purchase orders.
 * Intended for `afterEach` hooks in worker API/MCP/backup tests.
 */
export async function assertReceiptMembershipInvariants(db: D1Database): Promise<void> {
  const [
    orphanOps,
    opClaimWithPfr,
    pfrCompWithoutMembership,
    providerPfrMemberWithoutComp,
    manualWithComponents,
    doubleClaimedOps,
    providerKindMismatch,
  ] = await Promise.all([
    // 1. op: keys whose token has no non-transfer operation in operations
    db.prepare(
      `SELECT m.id, m.order_id, m.receipt_key
         FROM receipt_membership m
        WHERE m.receipt_key LIKE 'op:%'
          AND NOT EXISTS (
            SELECT 1 FROM operations o
             WHERE o.receipt_identity_token = substr(m.receipt_key, 4)
               AND o.kind NOT IN ('transfer_out', 'transfer_in')
          )`,
    ).all(),
    // 2. Claimed op: keys whose operation now carries a fiscal_receipt_id
    db.prepare(
      `SELECT m.id, m.order_id, m.receipt_key, o.id AS operation_id, o.fiscal_receipt_id
         FROM receipt_membership m
         JOIN operations o ON o.receipt_identity_token = substr(m.receipt_key, 4)
        WHERE m.receipt_key LIKE 'op:%'
          AND o.fiscal_receipt_id IS NOT NULL
          AND length(trim(o.fiscal_receipt_id)) > 0`,
    ).all(),
    // 3a. Provider PFR components without matching receipt_membership row
    db.prepare(
      `SELECT c.id, c.order_id, c.pfr_canonical
         FROM purchase_order_components c
         JOIN purchase_orders po ON po.id = c.order_id
        WHERE po.kind = 'provider'
          AND c.target_kind = 'pfr'
          AND NOT EXISTS (
            SELECT 1 FROM receipt_membership m
             WHERE m.order_id = c.order_id
               AND m.receipt_key = 'pfr:' || c.pfr_canonical
          )`,
    ).all(),
    // 3b. Provider pfr: membership rows without matching purchase_order_components row
    db.prepare(
      `SELECT m.id, m.order_id, m.receipt_key
         FROM receipt_membership m
         JOIN purchase_orders po ON po.id = m.order_id
        WHERE po.kind = 'provider'
          AND m.receipt_key LIKE 'pfr:%'
          AND NOT EXISTS (
            SELECT 1 FROM purchase_order_components c
             WHERE c.order_id = m.order_id
               AND c.target_kind = 'pfr'
               AND 'pfr:' || c.pfr_canonical = m.receipt_key
          )`,
    ).all(),
    // 3c. Any purchase_order_components attached to a manual group
    db.prepare(
      `SELECT c.id, c.order_id
         FROM purchase_order_components c
         JOIN purchase_orders po ON po.id = c.order_id
        WHERE po.kind <> 'provider'`,
    ).all(),
    // 4. One operation reachable from more than one order via pfr: or op: claims
    db.prepare(
      `WITH claimed_ops AS (
         SELECT DISTINCT m.order_id, o.id AS operation_id
           FROM receipt_membership m
           JOIN operations o
             ON (
               (m.receipt_key LIKE 'op:%' AND o.receipt_identity_token = substr(m.receipt_key, 4))
               OR (
                 m.receipt_key LIKE 'pfr:%'
                 AND o.fiscal_receipt_id IS NOT NULL
                 AND upper(trim(o.fiscal_receipt_id)) = substr(m.receipt_key, 5)
               )
             )
          WHERE o.kind NOT IN ('transfer_out', 'transfer_in')
       )
       SELECT operation_id, COUNT(DISTINCT order_id) AS order_count
         FROM claimed_ops
        GROUP BY operation_id
       HAVING COUNT(DISTINCT order_id) > 1`,
    ).all(),
    // 5. kind <-> provider='manual' parity
    db.prepare(
      `SELECT id, kind, provider
         FROM purchase_orders
        WHERE (kind = 'manual' AND provider <> 'manual')
           OR (kind = 'provider' AND provider = 'manual')`,
    ).all(),
  ]);

  expect(orphanOps.results ?? [], 'orphan op: membership rows').toEqual([]);
  expect(opClaimWithPfr.results ?? [], 'op: membership pointing at op with PFR').toEqual([]);
  expect(pfrCompWithoutMembership.results ?? [], 'provider PFR component missing receipt_membership').toEqual([]);
  expect(providerPfrMemberWithoutComp.results ?? [], 'provider pfr: membership missing component').toEqual([]);
  expect(manualWithComponents.results ?? [], 'manual group with purchase_order_components').toEqual([]);
  expect(doubleClaimedOps.results ?? [], 'operation reachable from multiple orders').toEqual([]);
  expect(providerKindMismatch.results ?? [], 'purchase_orders kind/provider mismatch').toEqual([]);
}
