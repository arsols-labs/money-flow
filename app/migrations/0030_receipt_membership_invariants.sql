-- Additive receipt-membership invariants, purchase-order revisions, eager tokens, and operation triggers.
-- Forward-only and strictly additive: no table rebuilds or mutations to prior migrations.

ALTER TABLE receipt_membership ADD COLUMN role TEXT
  CHECK (role IS NULL OR role IN ('goods', 'service_fee', 'delivery_fee', 'tip', 'discount', 'refund', 'other'));

ALTER TABLE receipt_membership ADD COLUMN label TEXT
  CHECK (label IS NULL OR length(label) <= 120);

ALTER TABLE purchase_orders ADD COLUMN revision INTEGER NOT NULL DEFAULT 0
  CHECK (revision >= 0);

CREATE TABLE integrity_guard (
  ok INTEGER NOT NULL CHECK (ok = 1)
);

-- One-time backfill of UUIDv4 identity tokens for all non-transfer operations.
UPDATE operations
   SET receipt_identity_token =
     lower(hex(randomblob(4))) || '-' ||
     lower(hex(randomblob(2))) || '-4' ||
     substr(lower(hex(randomblob(2))), 2) || '-' ||
     substr('89ab', (random() & 3) + 1, 1) ||
     substr(lower(hex(randomblob(2))), 2) || '-' ||
     lower(hex(randomblob(6)))
 WHERE receipt_identity_token IS NULL
   AND kind NOT IN ('transfer_out', 'transfer_in');

-- Backfill missing receipt_membership rows for legacy 0025-era PFR components.
INSERT INTO receipt_membership (order_id, receipt_key, ledger_epoch, role, label, created_at)
SELECT c.order_id, 'pfr:' || c.pfr_canonical, c.ledger_epoch, c.component_type, c.label, c.created_at
  FROM purchase_order_components c
  JOIN purchase_orders po ON po.id = c.order_id AND po.kind = 'provider'
 WHERE c.target_kind = 'pfr'
   AND c.pfr_canonical IS NOT NULL
   AND NOT EXISTS (
     SELECT 1 FROM receipt_membership m WHERE m.receipt_key = 'pfr:' || c.pfr_canonical
   );

-- Backfill role and label on existing PFR membership claims from provider order components.
UPDATE receipt_membership
   SET role = (
         SELECT c.component_type
           FROM purchase_order_components c
          WHERE c.order_id = receipt_membership.order_id
            AND c.target_kind = 'pfr'
            AND 'pfr:' || c.pfr_canonical = receipt_membership.receipt_key
          LIMIT 1
       ),
       label = (
         SELECT c.label
           FROM purchase_order_components c
          WHERE c.order_id = receipt_membership.order_id
            AND c.target_kind = 'pfr'
            AND 'pfr:' || c.pfr_canonical = receipt_membership.receipt_key
          LIMIT 1
       )
 WHERE role IS NULL
   AND label IS NULL
   AND EXISTS (
     SELECT 1
       FROM purchase_order_components c
      WHERE c.order_id = receipt_membership.order_id
        AND c.target_kind = 'pfr'
        AND 'pfr:' || c.pfr_canonical = receipt_membership.receipt_key
   );

CREATE TRIGGER trg_operations_mint_receipt_token
AFTER INSERT ON operations
WHEN NEW.receipt_identity_token IS NULL
 AND NEW.kind NOT IN ('transfer_out', 'transfer_in')
BEGIN
  UPDATE operations
     SET receipt_identity_token =
       lower(hex(randomblob(4))) || '-' ||
       lower(hex(randomblob(2))) || '-4' ||
       substr(lower(hex(randomblob(2))), 2) || '-' ||
       substr('89ab', (random() & 3) + 1, 1) ||
       substr(lower(hex(randomblob(2))), 2) || '-' ||
       lower(hex(randomblob(6)))
   WHERE id = NEW.id
     AND receipt_identity_token IS NULL;
END;

CREATE TRIGGER trg_operations_release_membership_on_delete
AFTER DELETE ON operations
WHEN OLD.receipt_identity_token IS NOT NULL
BEGIN
  DELETE FROM receipt_membership
   WHERE receipt_key = 'op:' || OLD.receipt_identity_token;
END;

CREATE TRIGGER trg_operations_guard_claimed_identity_update
BEFORE UPDATE OF fiscal_receipt_id, kind ON operations
WHEN OLD.receipt_identity_token IS NOT NULL
 AND EXISTS (
   SELECT 1
     FROM receipt_membership
    WHERE receipt_key = 'op:' || OLD.receipt_identity_token
 )
 AND (
   (NEW.fiscal_receipt_id IS NOT NULL AND length(trim(NEW.fiscal_receipt_id)) > 0)
   OR NEW.kind IN ('transfer_out', 'transfer_in')
 )
BEGIN
  SELECT RAISE(ABORT, 'RECEIPT_IN_GROUP');
END;
