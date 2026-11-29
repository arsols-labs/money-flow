import { describe, expect, it } from 'vitest';
import { canonicalizePfr } from '../src/shared/fiscal-receipts';
import {
  formatProviderName,
  isAllowedProviderOrderSlug,
  orderSearchState,
  partitionReceiptCards,
  projectOrders,
  resolveProviderOrderPlace,
  type OrderComponentRow,
  type OrderLedgerOp,
  type OrderMembershipRow,
  type OrderRow,
} from '../src/shared/purchase-orders';
import { groupFiscalReceipts } from '../src/shared/fiscal-receipts';
import { TEST_CURRENCY_CATALOG } from './seed-test-rules';

const EPOCH = '11111111-1111-4111-8111-111111111111';

function order(partial: Partial<OrderRow> & Pick<OrderRow, 'id'>): OrderRow {
  return {
    provider: 'wolt',
    provider_order_id: 'synthorder0001',
    order_date: '2026-11-01',
    order_total_minor: 1334,
    order_total_currency: 'RSD',
    order_total_source: 'provider_document',
    order_total_reference: null,
    note: null,
    ...partial,
  };
}

function pfrComponent(partial: Partial<OrderComponentRow> & Pick<OrderComponentRow, 'id' | 'pfr_canonical'>): OrderComponentRow {
  return {
    order_id: 1,
    component_type: 'goods',
    target_kind: 'pfr',
    ledger_epoch: EPOCH,
    expected_amount_minor: null,
    expected_currency: null,
    label: null,
    ...partial,
  };
}

describe('canonicalizePfr', () => {
  it('maps case, NBSP, tabs, and spaces onto one document', () => {
    const variants = [
      'aaaaaaaa-bbbbbbbb-1',
      ' AAAAAAAA-BBBBBBBB-1 ',
      'AAAAAAAA-BBBBBBBB-1',
      'AAAAAAAA\u00A0BBBBBBBB-1'.replace(' ', ''),
      '\tAAAAAAAA  BBBBBBBB-1\t',
      'AAAAAAAA\u00A0\u00A0BBBBBBBB-1',
    ];
    const valueOf = (input: string) => {
      const parsed = canonicalizePfr(input);
      if (!parsed.ok) throw new Error(parsed.reason);
      return parsed.value;
    };
    expect(valueOf('aaaaaaaa-bbbbbbbb-1')).toBe(valueOf(' AAAAAAAA-BBBBBBBB-1 '));
    expect(valueOf('AAAAAAAA\u00A0BBBBBBBB-1')).toBe('AAAAAAAA BBBBBBBB-1');
    expect(valueOf('AAAAAAAA  BBBBBBBB-1')).toBe('AAAAAAAA BBBBBBBB-1');
    expect(valueOf('\tAAAAAAAA\tBBBBBBBB-1')).toBe('AAAAAAAA BBBBBBBB-1');
    expect(valueOf('\uFF21AAAAAAAA-BBBBBBBB-1')).toBe('AAAAAAAAA-BBBBBBBB-1');
    expect(valueOf('  ')).toBeNull();
    expect(canonicalizePfr(null)).toEqual({ ok: true, value: null });
    expect(canonicalizePfr('A'.repeat(129)).ok).toBe(false);
    expect(variants.every((item) => {
      const parsed = canonicalizePfr(item);
      return parsed.ok && (parsed.value === 'AAAAAAAA-BBBBBBBB-1' || parsed.value === 'AAAAAAAA BBBBBBBB-1');
    })).toBe(true);
  });
});

describe('posted_total', () => {
  const goods = pfrComponent({ id: 1, pfr_canonical: 'AAAAAAAA-BBBBBBBB-1', component_type: 'goods' });
  const fee = pfrComponent({ id: 2, pfr_canonical: 'CCCCCCCC-DDDDDDDD-2', component_type: 'service_fee' });
  const ops = (extra: OrderLedgerOp[] = []): OrderLedgerOp[] => [
    { id: 10, kind: 'expense', amount_minor: -1000, currency: 'RSD', fiscal_receipt_id: 'aaaaaaaa-bbbbbbbb-1' },
    { id: 11, kind: 'expense', amount_minor: -250, currency: 'RSD', fiscal_receipt_id: 'AAAAAAAA-BBBBBBBB-1' },
    { id: 12, kind: 'expense', amount_minor: -84, currency: 'RSD', fiscal_receipt_id: 'cccccccc-dddddddd-2' },
    ...extra,
  ];

  it('nets an expense of -12.50 and a fee of -0.84 to 13.34', () => {
    const [view] = projectOrders([order({ id: 1 })], [goods, fee], ops(), EPOCH);
    expect(view?.posted).toEqual([{ currency: 'RSD', posted_total_minor: 1334, operation_ids: [10, 11, 12] }]);
    expect(view?.status).toBe('complete');
    expect(view?.conflict).toBe(false);
  });

  it('subtracts a refund of +1.00 to 12.34 and does not count expected amounts', () => {
    const withRefund = ops([
      { id: 13, kind: 'refund', amount_minor: 100, currency: 'RSD', fiscal_receipt_id: 'AAAAAAAA-BBBBBBBB-1' },
    ]);
    const mismatched = projectOrders([order({ id: 1 })], [goods, fee], withRefund, EPOCH)[0];
    expect(mismatched?.posted[0]?.posted_total_minor).toBe(1234);
    expect(mismatched?.status).toBe('mismatch');

    const expected: OrderComponentRow = {
      id: 3,
      order_id: 1,
      component_type: 'service_fee',
      target_kind: 'expected',
      pfr_canonical: null,
      ledger_epoch: EPOCH,
      expected_amount_minor: 84,
      expected_currency: 'RSD',
      label: 'service fee',
    };
    const partial = projectOrders(
      [order({ id: 1, order_total_minor: 1334 })],
      [goods, expected],
      ops().filter((op) => op.id !== 12),
      EPOCH,
    )[0];
    expect(partial?.posted[0]?.posted_total_minor).toBe(1250);
    expect(partial?.expected_missing).toEqual([{ currency: 'RSD', amount_minor: 84 }]);
    expect(partial?.status).toBe('partial');
    expect(partial?.posted[0]?.posted_total_minor).not.toBe(1334);
  });

  it('keeps conflict beside partial and lists income without counting it', () => {
    const second = order({ id: 2, provider_order_id: 'synthorder0002', order_total_minor: null, order_total_currency: null, order_total_source: null });
    const other = pfrComponent({ id: 4, order_id: 2, pfr_canonical: 'EEEEEEEE-FFFFFFFF-3' });
    const expected: OrderComponentRow = {
      id: 5,
      order_id: 1,
      component_type: 'delivery_fee',
      target_kind: 'expected',
      pfr_canonical: null,
      ledger_epoch: EPOCH,
      expected_amount_minor: 50,
      expected_currency: 'RSD',
      label: null,
    };
    const shared: OrderLedgerOp[] = [
      { id: 7, kind: 'expense', amount_minor: -1250, currency: 'RSD', fiscal_receipt_id: 'AAAAAAAA-BBBBBBBB-1' },
      { id: 7, kind: 'expense', amount_minor: -1250, currency: 'RSD', fiscal_receipt_id: 'EEEEEEEE-FFFFFFFF-3' },
      { id: 8, kind: 'income', amount_minor: 10, currency: 'RSD', fiscal_receipt_id: 'CCCCCCCC-DDDDDDDD-2' },
      { id: 9, kind: 'income', amount_minor: 20, currency: 'RSD', fiscal_receipt_id: 'AAAAAAAA-BBBBBBBB-1' },
    ];
    const views = projectOrders([order({ id: 1 }), second], [goods, fee, other, expected], shared, EPOCH);
    const first = views.find((item) => item.id === 1);
    expect(first?.status).toBe('partial');
    expect(first?.conflict).toBe(true);
    expect(first?.components.find((component) => component.id === 1)?.conflict).toBe(true);
    expect(first?.components.find((component) => component.id === 1)?.reason).toBe('conflict');
    expect(first?.posted[0]?.posted_total_minor).toBe(0);
    expect(first?.posted.every((row) => !row.operation_ids.includes(7) && !row.operation_ids.includes(9))).toBe(true);
    expect(first?.not_counted).toEqual([
      { operation_id: 8, kind: 'income', currency: 'RSD', reason: 'kind_not_counted' },
      { operation_id: 9, kind: 'income', currency: 'RSD', reason: 'kind_not_counted' },
    ]);
    const multi = projectOrders(
      [order({ id: 1 })],
      [goods, { ...fee, pfr_canonical: 'CCCCCCCC-DDDDDDDD-2' }],
      [
        { id: 10, kind: 'expense', amount_minor: -1250, currency: 'RSD', fiscal_receipt_id: 'AAAAAAAA-BBBBBBBB-1' },
        { id: 12, kind: 'expense', amount_minor: -84, currency: 'EUR', fiscal_receipt_id: 'CCCCCCCC-DDDDDDDD-2' },
      ],
      EPOCH,
    )[0];
    expect(multi?.status).toBe('multi_currency');
    expect(multi?.posted).toHaveLength(2);
    expect(multi).not.toHaveProperty('blended_total_minor');
  });

  it('does not count an epoch mismatch', () => {
    const [view] = projectOrders([order({ id: 1 })], [goods], [
      { id: 10, kind: 'expense', amount_minor: -1250, currency: 'RSD', fiscal_receipt_id: 'AAAAAAAA-BBBBBBBB-1' },
    ], '22222222-2222-4222-8222-222222222222');
    expect(view?.components[0]?.reason).toBe('epoch_changed');
    expect(view?.components[0]?.resolved).toBe(false);
    expect(view?.posted[0]?.posted_total_minor).toBe(0);
    expect(view?.status).toBe('partial');
  });
});

describe('receipt partition', () => {
  it('nests a resolved document and leaves a conflicting one in the normal list', () => {
    const groups = groupFiscalReceipts([
      {
        id: 1, date: '2026-11-01', account_id: 1, kind: 'expense', store: 'Shop', item: 'Goods',
        category: null, subcategory: null, amount_minor: -1250, comment: null, receipt_url: null,
        fiscal_receipt_id: 'aaaaaaaa-bbbbbbbb-1', account_name: 'Card', currency: 'RSD',
      },
      {
        id: 2, date: '2026-11-01', account_id: 1, kind: 'expense', store: 'Courier', item: 'Fee',
        category: null, subcategory: null, amount_minor: -84, comment: null, receipt_url: 'https://example.test/fee',
        fiscal_receipt_id: 'CCCCCCCC-DDDDDDDD-2', account_name: 'Card', currency: 'RSD',
      },
    ]);
    const projected = projectOrders(
      [order({ id: 1 })],
      [
        pfrComponent({ id: 1, pfr_canonical: 'AAAAAAAA-BBBBBBBB-1' }),
        pfrComponent({ id: 2, pfr_canonical: 'CCCCCCCC-DDDDDDDD-2', component_type: 'service_fee' }),
      ],
      [
        { id: 1, kind: 'expense', amount_minor: -1250, currency: 'RSD', fiscal_receipt_id: 'aaaaaaaa-bbbbbbbb-1' },
        { id: 2, kind: 'expense', amount_minor: -84, currency: 'RSD', fiscal_receipt_id: 'CCCCCCCC-DDDDDDDD-2' },
      ],
      EPOCH,
    );
    projected[0]!.components[1]!.conflict = true;
    projected[0]!.components[1]!.resolved = false;
    projected[0]!.components[1]!.reason = 'conflict';
    projected[0]!.conflict = true;
    projected[0]!.status = 'partial';
    const view = partitionReceiptCards(groups, projected);
    expect(view.nested[0]?.cards.map((card) => card.fiscal_receipt_id)).toEqual(['aaaaaaaa-bbbbbbbb-1']);
    expect(view.nested[0]).not.toHaveProperty('conflictCards');
    expect(view.ungrouped.map((card) => card.fiscal_receipt_id)).toEqual(['CCCCCCCC-DDDDDDDD-2']);
    const renderedIds = [
      ...view.nested.flatMap((item) => item.cards.map((card) => card.id)),
      ...view.ungrouped.map((card) => card.id),
    ];
    expect(renderedIds).toEqual([...new Set(renderedIds)]);
    expect(renderedIds).toHaveLength(groups.length);
    const search = orderSearchState(projected[0]!, view.nested[0]!.cards, 'goods');
    expect(search.visible).toBe(true);
  });

  it('computes difference_minor in projectOrders and rejects reserved manual provider slug', () => {
    expect(isAllowedProviderOrderSlug('wolt')).toBe(true);
    expect(isAllowedProviderOrderSlug('manual')).toBe(false);

    const complete = projectOrders(
      [order({ id: 1, order_total_minor: 1250 })],
      [pfrComponent({ id: 1, pfr_canonical: 'AAAAAAAA-BBBBBBBB-1' })],
      [{ id: 10, kind: 'expense', amount_minor: -1250, currency: 'RSD', fiscal_receipt_id: 'AAAAAAAA-BBBBBBBB-1' }],
      EPOCH,
    )[0];
    expect(complete?.status).toBe('complete');
    expect(complete?.difference_minor).toBe(0);

    const mismatch = projectOrders(
      [order({ id: 2, order_total_minor: 1500 })],
      [pfrComponent({ id: 2, order_id: 2, pfr_canonical: 'AAAAAAAA-BBBBBBBB-1' })],
      [{ id: 10, kind: 'expense', amount_minor: -1250, currency: 'RSD', fiscal_receipt_id: 'AAAAAAAA-BBBBBBBB-1' }],
      EPOCH,
    )[0];
    expect(mismatch?.status).toBe('mismatch');
    expect(mismatch?.difference_minor).toBe(250);

    const unknown = projectOrders(
      [order({ id: 3, order_total_minor: null, order_total_currency: null, order_total_source: null })],
      [pfrComponent({ id: 3, order_id: 3, pfr_canonical: 'AAAAAAAA-BBBBBBBB-1' })],
      [{ id: 10, kind: 'expense', amount_minor: -1250, currency: 'RSD', fiscal_receipt_id: 'AAAAAAAA-BBBBBBBB-1' }],
      EPOCH,
    )[0];
    expect(unknown?.status).toBe('unknown');
    expect(unknown?.difference_minor).toBeNull();
  });

  it('projects op: memberships onto provider orders, nests url-less claimed ops, and detects cross-order conflicts', () => {
    const token = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000009';
    const membership: OrderMembershipRow = {
      id: 1,
      order_id: 1,
      receipt_key: `op:${token}`,
      ledger_epoch: EPOCH,
      role: 'other',
      label: 'Wolt adjustment',
    };
    const [okOrder] = projectOrders(
      [order({ id: 1, order_total_minor: 385890, revision: 2 })],
      [pfrComponent({ id: 1, pfr_canonical: 'AAAAAAAA-BBBBBBBB-1' })],
      [
        { id: 10, kind: 'expense', amount_minor: -383388, currency: 'RSD', fiscal_receipt_id: 'AAAAAAAA-BBBBBBBB-1' },
        { id: 11, kind: 'expense', amount_minor: -2502, currency: 'RSD', fiscal_receipt_id: null, receipt_identity_token: token },
      ],
      EPOCH,
      [membership],
    );
    expect(okOrder?.revision).toBe(2);
    expect(okOrder?.status).toBe('complete');
    expect(okOrder?.difference_minor).toBe(0);
    expect(okOrder?.posted[0]?.posted_total_minor).toBe(385890);
    expect(okOrder?.components).toHaveLength(2);
    expect(okOrder?.components[1]).toMatchObject({
      id: null,
      target_kind: 'operation',
      receipt_key: `op:${token}`,
      operation_token: token,
      label: 'Wolt adjustment',
      resolved: true,
      operation_ids: [11],
    });

    const cards = groupFiscalReceipts([
      {
        id: 10, date: '2026-11-01', account_id: 1, kind: 'expense', store: 'PerSu', item: 'Basket',
        category: null, subcategory: null, amount_minor: -383388, comment: null,
        receipt_url: 'https://suf.purs.gov.rs/v/9', fiscal_receipt_id: 'AAAAAAAA-BBBBBBBB-1',
        account_name: 'Card', currency: 'RSD', receipt_identity_token: null,
      },
      {
        id: 11, date: '2026-11-01', account_id: 1, kind: 'expense', store: 'PerSu', item: 'Price diff',
        category: null, subcategory: null, amount_minor: -2502, comment: null,
        receipt_url: null, fiscal_receipt_id: null,
        account_name: 'Card', currency: 'RSD', receipt_identity_token: token,
      },
    ], { claimedOperationTokens: new Set([token]) });
    const partitioned = partitionReceiptCards(cards, [okOrder!]);
    expect(partitioned.nested[0]?.cards).toHaveLength(2);
    expect(partitioned.ungrouped).toEqual([]);

    const [missingOpOrder] = projectOrders(
      [order({ id: 1 })],
      [],
      [],
      EPOCH,
      [membership],
    );
    expect(missingOpOrder?.components[0]?.reason).toBe('op_missing');
    expect(missingOpOrder?.status).toBe('partial');

    const conflictOrders = projectOrders(
      [order({ id: 1 }), order({ id: 2, provider_order_id: 'synthorder0002' })],
      [pfrComponent({ id: 2, order_id: 2, pfr_canonical: 'BBBBBBBB-CCCCCCCC-2' })],
      [{ id: 12, kind: 'expense', amount_minor: -500, currency: 'RSD', fiscal_receipt_id: 'BBBBBBBB-CCCCCCCC-2', receipt_identity_token: token }],
      EPOCH,
      [membership],
    );
    expect(conflictOrders.every((item) => item.conflict)).toBe(true);
    expect(conflictOrders.flatMap((item) => item.components).every((c) => c.reason === 'conflict')).toBe(true);
  });

  it('resolves provider names, merchant places, FX base amounts, and searchable display_name/place', () => {
    expect(formatProviderName('wolt')).toBe('Wolt');
    expect(formatProviderName('uber_eats')).toBe('Uber Eats');

    expect(
      resolveProviderOrderPlace(['CRAFTER Karaburma', 'Wolt'], 'wolt', 'fallback note'),
    ).toBe('CRAFTER Karaburma');
    expect(
      resolveProviderOrderPlace(['Wolt', null], 'wolt', 'PerSu Market Đeram'),
    ).toBe('PerSu Market Đeram');
    expect(
      resolveProviderOrderPlace(['Wolt'], 'wolt', 'Line 1\nLine 2'),
    ).toBeNull();

    const ratesE9 = new Map([['RSD', 10_000_000], ['EUR', 1_000_000_000]]);
    const [projected] = projectOrders(
      [order({ id: 1, order_total_minor: 2000, display_name: 'Crafter Supplies', note: 'CRAFTER' })],
      [
        pfrComponent({ id: 1, pfr_canonical: 'AAAAAAAA-BBBBBBBB-1' }),
        pfrComponent({ id: 2, pfr_canonical: 'CCCCCCCC-DDDDDDDD-2', component_type: 'service_fee' }),
      ],
      [
        { id: 10, kind: 'expense', amount_minor: -1500, currency: 'RSD', fiscal_receipt_id: 'AAAAAAAA-BBBBBBBB-1', store: 'CRAFTER Karaburma' },
        { id: 11, kind: 'expense', amount_minor: -500, currency: 'RSD', fiscal_receipt_id: 'CCCCCCCC-DDDDDDDD-2', store: 'Wolt' },
      ],
      EPOCH,
      [],
      {
        ratesE9,
        baseCurrency: 'USD',
        fxAnchorCurrency: TEST_CURRENCY_CATALOG.fxAnchorCode,
        currencyCatalog: TEST_CURRENCY_CATALOG,
      },
    );
    expect(projected?.display_name).toBe('Crafter Supplies');
    expect(projected?.place).toBe('CRAFTER Karaburma');
    expect(projected?.base_currency).toBe('USD');
    expect(projected?.posted_base_minor).toBe(20);
    expect(projected?.posted[0]?.base_minor).toBe(20);
    expect(projected?.components[0]?.base_minor).toBe(-15);
    expect(projected?.components[1]?.base_minor).toBe(-5);

    expect(orderSearchState(projected!, [], 'crafter supplies')).toEqual({ visible: true, expand: false });
    expect(orderSearchState(projected!, [], 'karaburma')).toEqual({ visible: true, expand: false });

    const [multiMissingRate] = projectOrders(
      [order({ id: 2, provider_order_id: 'multi-1' })],
      [
        pfrComponent({ id: 1, order_id: 2, pfr_canonical: 'AAAAAAAA-BBBBBBBB-1' }),
        pfrComponent({ id: 2, order_id: 2, pfr_canonical: 'CCCCCCCC-DDDDDDDD-2' }),
      ],
      [
        { id: 10, kind: 'expense', amount_minor: -1000, currency: 'RSD', fiscal_receipt_id: 'AAAAAAAA-BBBBBBBB-1' },
        { id: 11, kind: 'expense', amount_minor: -500, currency: 'JPY', fiscal_receipt_id: 'CCCCCCCC-DDDDDDDD-2' },
      ],
      EPOCH,
      [],
      {
        ratesE9,
        baseCurrency: 'USD',
        fxAnchorCurrency: TEST_CURRENCY_CATALOG.fxAnchorCode,
        currencyCatalog: TEST_CURRENCY_CATALOG,
      },
    );
    expect(multiMissingRate?.status).toBe('multi_currency');
    expect(multiMissingRate?.missing_rates).toEqual(['JPY']);
    expect(multiMissingRate?.posted_base_minor).toBeNull();
  });
});
