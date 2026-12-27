import { describe, expect, it } from 'vitest';
import {
  areReceiptsSameCalendarDate,
  buildDatedReceiptFeed,
  nestManualGroupsInReceiptList,
  projectManualGroup,
  receiptCardKey,
  receiptGroupRenameTarget,
  resolveReceiptGroupDate,
  resolveReceiptGroupPlace,
  type DatedReceiptCard,
  type ReceiptGroup,
  type ReceiptIdentityOperation,
} from '../src/shared/receipt-groups';
import type { ProjectedOrder } from '../src/shared/purchase-orders';
import { nestReceiptGroupsAndOrdersInReceiptList } from '../src/shared/receipt-feed';

import {
  makeTestResolvedRuleEntry,
  TEST_CURRENCY_CATALOG,
  TEST_DELIVERY_SERVICES,
  TEST_VENUE_SUFFIXES,
} from './seed-test-rules';

const RECEIPT_GROUP_RULES = {
  deliveryServices: TEST_DELIVERY_SERVICES.map((d, i) =>
    makeTestResolvedRuleEntry('delivery_services', d.key, 'contains', d.pattern, d.payload, (i + 1) * 10),
  ),
  venueSuffixes: TEST_VENUE_SUFFIXES.map((v, i) =>
    makeTestResolvedRuleEntry('venue_suffixes', v.key, 'suffix', v.pattern, v.payload, (i + 1) * 10),
  ),
};

const EPOCH = '11111111-1111-4111-8111-111111111111';
const TOKEN_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TOKEN_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function op(overrides: Partial<ReceiptIdentityOperation> & Pick<ReceiptIdentityOperation, 'id'>): ReceiptIdentityOperation {
  return {
    date: '2026-11-01',
    account_id: 1,
    kind: 'expense',
    store: 'Synth shop',
    item: 'Goods',
    category: null,
    subcategory: null,
    amount_minor: -1000,
    comment: null,
    receipt_url: 'https://receipts.example/synth',
    fiscal_receipt_id: null,
    account_name: 'Synth RSD',
    currency: 'RSD',
    receipt_identity_token: null,
    ...overrides,
  };
}

describe('manual receipt group projection', () => {
  it('sums each operation once, keeps refund signs, and does not invent a document total', () => {
    const operations = [
      op({ id: 1, fiscal_receipt_id: 'SYNTH-PFR-1', amount_minor: -1000, receipt_url: null }),
      op({ id: 2, fiscal_receipt_id: 'SYNTH-PFR-1', amount_minor: -250, item: 'Fee', receipt_url: null }),
      op({ id: 3, kind: 'refund', fiscal_receipt_id: 'SYNTH-PFR-2', amount_minor: 400, item: 'Refund', receipt_url: null }),
    ];
    const group = projectManualGroup(
      { id: 7, display_name: null },
      [
        { order_id: 7, receipt_key: 'pfr:SYNTH-PFR-1', ledger_epoch: EPOCH },
        { order_id: 7, receipt_key: 'pfr:SYNTH-PFR-2', ledger_epoch: EPOCH },
      ],
      operations,
      EPOCH,
    );
    expect(group.name).toBe('Synth shop');
    expect(group.place).toBe('Synth shop');
    expect(group.date).toBe('2026-11-01');
    expect(group.number).toBe(7);
    expect(group.subtotals).toEqual([
      { currency: 'RSD', posted_minor: -850, document_minor: null, document_known: false },
    ]);
    expect(group.total_currency).toBe('RSD');
    expect(group.total_minor).toBe(-850);
    expect(group.missing_rates).toEqual([]);
    expect(group.multi_currency).toBe(false);
    expect(group.incomplete).toBe(false);
    expect(group.receipts.find((receipt) => receipt.receipt_key === 'pfr:SYNTH-PFR-1')?.operation_ids).toEqual([1, 2]);
  });

  it('converts mixed currencies to the base currency and sums the exact per-receipt converted amounts', () => {
    const operations = [
      op({ id: 1, currency: 'EUR', account_name: 'Synth EUR', amount_minor: -100, fiscal_receipt_id: 'SYNTH-EUR-1', receipt_url: null }),
      op({ id: 2, currency: 'EUR', account_name: 'Synth EUR', amount_minor: -100, fiscal_receipt_id: 'SYNTH-EUR-2', receipt_url: null }),
      op({ id: 3, currency: 'USD', account_name: 'Synth USD', amount_minor: -50, fiscal_receipt_id: 'SYNTH-USD-1', receipt_url: null }),
    ];
    const group = projectManualGroup(
      { id: 4, display_name: 'Mixed FX' },
      [
        { order_id: 4, receipt_key: 'pfr:SYNTH-EUR-1', ledger_epoch: EPOCH },
        { order_id: 4, receipt_key: 'pfr:SYNTH-EUR-2', ledger_epoch: EPOCH },
        { order_id: 4, receipt_key: 'pfr:SYNTH-USD-1', ledger_epoch: EPOCH },
      ],
      operations,
      EPOCH,
      {
        baseCurrency: 'USD',
        ratesE9: new Map([['EUR', 1_004_000_000]]),
        currencyCatalog: TEST_CURRENCY_CATALOG,
      },
    );
    expect(group.multi_currency).toBe(true);
    expect(group.incomplete).toBe(false);
    expect(group.missing_rates).toEqual([]);
    expect(group.base_currency).toBe('USD');
    expect(group.total_currency).toBe('USD');
    expect(group.receipts.map((receipt) => receipt.base_minor)).toEqual([-100, -100, -50]);
    expect(group.total_minor).toBe(-250);
  });

  it('names a missing needed exchange rate and marks a mixed-currency total incomplete without inventing a total', () => {
    const operations = [
      op({ id: 1, currency: 'RSD', amount_minor: -1000, receipt_identity_token: TOKEN_A, fiscal_receipt_id: null }),
      op({ id: 2, currency: 'USD', account_name: 'Synth USD', amount_minor: -50, receipt_identity_token: TOKEN_B }),
    ];
    const group = projectManualGroup(
      { id: 5, display_name: 'Missing FX' },
      [
        { order_id: 5, receipt_key: `op:${TOKEN_A}`, ledger_epoch: EPOCH },
        { order_id: 5, receipt_key: `op:${TOKEN_B}`, ledger_epoch: EPOCH },
      ],
      operations,
      EPOCH,
      {
        baseCurrency: 'USD',
        ratesE9: new Map(),
        currencyCatalog: TEST_CURRENCY_CATALOG,
      },
    );
    expect(group.multi_currency).toBe(true);
    expect(group.incomplete).toBe(true);
    expect(group.missing_rates).toEqual(['RSD']);
    expect(group.total_currency).toBe('USD');
    expect(group.total_minor).toBeNull();
    expect(group.receipts.find((r) => r.receipt_key === `op:${TOKEN_A}`)?.base_minor).toBeNull();
    expect(group.receipts.find((r) => r.receipt_key === `op:${TOKEN_B}`)?.base_minor).toBe(-50);
  });

  it('keeps currencies apart and marks a blank currency incomplete', () => {
    const operations = [
      op({ id: 1, currency: 'RSD', amount_minor: -100, receipt_identity_token: TOKEN_A, fiscal_receipt_id: null }),
      op({ id: 2, currency: 'USD', account_name: 'Synth USD', amount_minor: -50, receipt_identity_token: TOKEN_B }),
      op({ id: 3, currency: '', amount_minor: -5, receipt_identity_token: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' }),
    ];
    const group = projectManualGroup(
      { id: 3, display_name: 'Market run' },
      [
        { order_id: 3, receipt_key: `op:${TOKEN_A}`, ledger_epoch: EPOCH },
        { order_id: 3, receipt_key: `op:${TOKEN_B}`, ledger_epoch: EPOCH },
        { order_id: 3, receipt_key: 'op:cccccccc-cccc-4ccc-8ccc-cccccccccccc', ledger_epoch: EPOCH },
      ],
      operations,
      EPOCH,
    );
    expect(group.multi_currency).toBe(true);
    expect(group.incomplete).toBe(true);
    expect(group.subtotals.map((row) => row.currency)).toEqual([null, 'RSD', 'USD']);
    expect(group.subtotals.every((row) => row.document_known === false && row.document_minor === null)).toBe(true);
  });

  it('does not count an epoch mismatch, a missing token, or an ambiguous PFR', () => {
    const operations = [
      op({ id: 1, fiscal_receipt_id: 'synth-pfr-9', receipt_url: null }),
      op({ id: 2, fiscal_receipt_id: 'SYNTH-PFR-9', receipt_url: null, amount_minor: -20 }),
      op({ id: 4, receipt_identity_token: TOKEN_A }),
    ];
    const group = projectManualGroup(
      { id: 9, display_name: null },
      [
        { order_id: 9, receipt_key: 'pfr:SYNTH-PFR-9', ledger_epoch: EPOCH },
        { order_id: 9, receipt_key: `op:${TOKEN_B}`, ledger_epoch: EPOCH },
        { order_id: 9, receipt_key: `op:${TOKEN_A}`, ledger_epoch: '22222222-2222-4222-8222-222222222222' },
      ],
      operations,
      EPOCH,
    );
    expect(group.receipts.map((receipt) => receipt.resolution)).toEqual(['epoch_changed', 'missing', 'ambiguous']);
    expect(group.subtotals).toEqual([]);
    expect(group.incomplete).toBe(true);
  });

  it('uses the stored token, not the reusable operation id, as the card key', () => {
    const card = {
      id: 'op:4',
      grouping: 'single_op' as const,
      fiscal_receipt_id: null,
      date: '2026-11-01',
      store: 'Synth',
      account_id: 1,
      account_name: 'Synth',
      account_currency: 'RSD',
      receipt_url: 'https://receipts.example/4',
      total_minor: -100,
      positions_count: 1,
      lines: [{ id: 4, item: 'Goods', category: null, subcategory: null, amount_minor: -100, kind: 'expense', comment: null, receipt_url: 'https://receipts.example/4' }],
    };
    expect(receiptCardKey(card, new Map([[4, TOKEN_A]]))).toBe(`op:${TOKEN_A}`);
    expect(receiptCardKey(card, new Map([[4, null]]))).toBeNull();
  });

  it('titles a restaurant kitchen + bar visit with the restaurant and a pharmacy + Wolt delivery with the pharmacy', () => {
    expect(resolveReceiptGroupPlace([
      { store: 'Restoran Synth Kitchen' },
      { store: 'Restoran Synth Bar' },
    ], null, RECEIPT_GROUP_RULES)).toBe('Restoran Synth');
    expect(resolveReceiptGroupPlace([
      { store: 'Ресторан Синт — кухня' },
      { store: 'Ресторан Синт — бар' },
    ], null, RECEIPT_GROUP_RULES)).toBe('Ресторан Синт');
    expect(resolveReceiptGroupPlace([
      { store: 'Wolt d.o.o.' },
      { store: 'Apoteka Synth' },
    ], null, RECEIPT_GROUP_RULES)).toBe('Apoteka Synth');
    expect(resolveReceiptGroupPlace([
      { store: 'Apoteka Synth' },
      { store: 'Wolt' },
    ], null, RECEIPT_GROUP_RULES)).toBe('Apoteka Synth');
    expect(resolveReceiptGroupPlace([
      { store: 'Apoteka Synth' },
      { store: 'Pekara Synth' },
    ], 'Typed visit name', RECEIPT_GROUP_RULES)).toBe('Typed visit name');
    expect(resolveReceiptGroupPlace([
      { store: 'Apoteka Synth' },
      { store: 'Pekara Synth' },
    ], null, RECEIPT_GROUP_RULES)).toBeNull();
    expect(resolveReceiptGroupPlace([
      { store: 'Wolt' },
      { store: 'Wolt d.o.o.' },
    ], null, RECEIPT_GROUP_RULES)).toBeNull();
    expect(resolveReceiptGroupPlace([
      { store: 'Apoteka Synth' },
      { store: null },
    ], null, RECEIPT_GROUP_RULES)).toBeNull();
  });

  it('accepts same calendar date with different times of day and rejects different calendar dates', () => {
    expect(areReceiptsSameCalendarDate([
      { date: '2026-11-07T11:20:00Z' },
      { date: '2026-11-07T21:45:00Z' },
    ])).toEqual({ ok: true, date: '2026-11-07' });
    expect(areReceiptsSameCalendarDate([
      { date: '2026-11-07' },
      { date: '2026-11-08' },
    ])).toEqual({ ok: false, date: null });
  });

  it('places an older multi-date group on its latest member date and sorts groups with ordinary receipts by date', () => {
    const operations = [
      op({ id: 1, date: '2026-11-02', fiscal_receipt_id: 'SYNTH-OLD-1', receipt_url: null }),
      op({ id: 2, date: '2026-11-05', fiscal_receipt_id: 'SYNTH-OLD-2', receipt_url: null }),
    ];
    const olderGroup = projectManualGroup(
      { id: 12, display_name: null },
      [
        { order_id: 12, receipt_key: 'pfr:SYNTH-OLD-1', ledger_epoch: EPOCH },
        { order_id: 12, receipt_key: 'pfr:SYNTH-OLD-2', ledger_epoch: EPOCH },
      ],
      operations,
      EPOCH,
    );
    expect(olderGroup.date).toBe('2026-11-05');
    expect(resolveReceiptGroupDate([{ date: '2026-11-02' }, { date: '2026-11-05' }])).toBe('2026-11-05');

    const feed = buildDatedReceiptFeed(
      [
        {
          group: olderGroup,
          nested: [{ date: '2026-11-02' }, { date: '2026-11-05' }],
        },
      ],
      [
        { id: 'pfr:NEWEST', date: '2026-11-08' },
        { id: 'pfr:MIDDLE', date: '2026-11-04' },
        { id: 'pfr:OLDEST', date: '2026-11-01' },
      ],
    );
    expect(feed.map((item) => `${item.kind}:${item.id}:${item.date}`)).toEqual([
      'receipt:pfr:NEWEST:2026-11-08',
      'group:manual-12:2026-11-05',
      'receipt:pfr:MIDDLE:2026-11-04',
      'receipt:pfr:OLDEST:2026-11-01',
    ]);
  });
});

function manualGroup(id: number, operationIds: number[], date = '2026-11-01'): ReceiptGroup {
  return {
    id,
    kind: 'manual',
    name: 'Synth shop',
    place: 'Synth shop',
    date,
    number: id,
    receipts: [{
      receipt_key: `op:key-${id}`,
      resolution: 'resolved',
      operation_ids: operationIds,
      fiscal_receipt_id: null,
      date,
      store: 'Synth shop',
      currency: 'RSD',
      posted_minor: -1000,
      base_minor: -10,
    }],
    subtotals: [],
    base_currency: 'USD',
    total_minor: -1000,
    total_currency: 'RSD',
    missing_rates: [],
    incomplete: false,
    multi_currency: false,
  };
}

describe('receipt group rename target and analytics nesting', () => {
  it('stores a typed name and falls back to a resolved place without inventing one', () => {
    const cards = [{ store: 'Apoteka Synth' }, { store: 'Wolt' }];
    expect(receiptGroupRenameTarget(cards, '  Weekend market  ', RECEIPT_GROUP_RULES)).toEqual({
      displayName: 'Weekend market',
      place: 'Weekend market',
    });
    expect(receiptGroupRenameTarget(cards, null, RECEIPT_GROUP_RULES)).toEqual({
      displayName: null,
      place: 'Apoteka Synth',
    });
    expect(receiptGroupRenameTarget(cards, '   ', RECEIPT_GROUP_RULES)).toEqual({
      displayName: null,
      place: 'Apoteka Synth',
    });
    expect(receiptGroupRenameTarget([{ store: 'Wolt' }, { store: 'Glovo' }], null, RECEIPT_GROUP_RULES)).toBeNull();
    expect(receiptGroupRenameTarget([{ store: '' }, { store: 'Apoteka Synth' }], '', RECEIPT_GROUP_RULES)).toBeNull();
  });

  it('nests grouped lines once, keeps a later loose receipt first, and leaves whole-card totals alone', () => {
    const member = {
      id: 'receipt-member',
      date: '2026-11-01',
      store: 'Synth shop',
      merchant: 'Member shop',
      receipt_total_minor: 999,
      receipt_total_base_minor: 888,
      positions_count: 1,
      lines: [{ id: 4, amount_minor: -1000, converted_minor: -10 }],
    };
    const loose = {
      id: 'receipt-later',
      date: '2026-11-12',
      store: 'Later shop',
      merchant: 'Later shop',
      receipt_total_minor: 500,
      receipt_total_base_minor: 5,
      positions_count: 1,
      lines: [{ id: 99, amount_minor: -500, converted_minor: -5 }],
    };
    const split = {
      id: 'receipt-split',
      date: '2026-11-01',
      store: 'Synth shop',
      merchant: 'Split shop',
      receipt_total_minor: 300,
      receipt_total_base_minor: 3,
      positions_count: 2,
      lines: [
        { id: 7, amount_minor: -200, converted_minor: -2 },
        { id: 8, amount_minor: -100, converted_minor: -1 },
      ],
    };
    const feed = nestManualGroupsInReceiptList(
      [member, loose, split],
      [manualGroup(8, [4, 7]), manualGroup(15, [404], '2026-11-03')],
    );
    expect(feed.map((item) => `${item.kind}:${item.date}:${item.kind === 'receipt' ? item.value.id : item.value.group.id}`)).toEqual([
      'receipt:2026-11-12:receipt-later',
      'group:2026-11-01:8',
      'receipt:2026-11-01:receipt-split::loose',
    ]);
    const grouped = feed[1];
    expect(grouped?.kind).toBe('group');
    if (grouped?.kind !== 'group') return;
    expect(grouped.value.nested.map((card) => card.id)).toEqual(['receipt-member', 'receipt-split::group-8']);
    expect(grouped.value.nested[0]).toBe(member);
    expect(member.receipt_total_minor).toBe(999);
    const looseEntry = feed[0];
    expect(looseEntry?.kind).toBe('receipt');
    if (looseEntry?.kind !== 'receipt') return;
    expect(looseEntry.value.id).toBe('receipt-later');
    expect(split.receipt_total_minor).toBe(300);
    const splitPiece = grouped.value.nested[1];
    expect(splitPiece?.lines.map((line) => line.id)).toEqual([7]);
    expect(splitPiece?.receipt_total_minor).toBe(200);
  });

  it('nests BOTH provider purchase orders (including op: adjustments) and manual groups in Analytics without duplicating or losing lines', () => {
    const providerOpCard = {
      id: 'receipt_PERSU-1',
      date: '2026-11-24',
      store: 'PerSu Market',
      merchant: 'PerSu Market',
      receipt_total_minor: 383388,
      receipt_total_base_minor: 3560,
      positions_count: 1,
      lines: [{ id: 101, amount_minor: -383388, converted_minor: -3560 }],
    };
    const providerAdjCard = {
      id: 'manual_2026-11-24_1_PerSu Market',
      date: '2026-11-24',
      store: 'PerSu Market',
      merchant: 'PerSu Market',
      receipt_total_minor: 2502,
      receipt_total_base_minor: 23,
      positions_count: 1,
      lines: [{ id: 102, amount_minor: -2502, converted_minor: -23 }],
    };
    const manualMemberCard = {
      id: 'receipt_MANUAL-1',
      date: '2026-11-22',
      store: 'Apoteka',
      merchant: 'Apoteka',
      receipt_total_minor: 1400,
      receipt_total_base_minor: 13,
      positions_count: 1,
      lines: [{ id: 103, amount_minor: -1400, converted_minor: -13 }],
    };
    const standaloneCard = {
      id: 'receipt_LOOSE-1',
      date: '2026-11-23',
      store: 'Bakery',
      merchant: 'Bakery',
      receipt_total_minor: 450,
      receipt_total_base_minor: 4,
      positions_count: 1,
      lines: [{ id: 104, amount_minor: -450, converted_minor: -4 }],
    };

    const providerOrder: ProjectedOrder = {
      id: 9,
      provider: 'wolt',
      provider_order_id: 'wolt-order-9',
      order_date: '2026-11-24',
      order_total_minor: 385890,
      order_total_currency: 'RSD',
      order_total_source: 'provider_document',
      order_total_reference: null,
      display_name: null,
      place: 'PerSu Market',
      note: 'PerSu Market',
      revision: 1,
      components: [
        {
          id: 1,
          component_type: 'goods',
          target_kind: 'pfr',
          pfr_canonical: 'PERSU-1',
          label: null,
          expected_amount_minor: null,
          expected_currency: null,
          resolved: true,
          conflict: false,
          reason: null,
          operation_ids: [101],
        },
        {
          id: null,
          component_type: 'other',
          target_kind: 'operation',
          pfr_canonical: null,
          receipt_key: 'op:aaaaaaaa-aaaa-4aaa-8aaa-000000000102',
          operation_token: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000102',
          label: 'Weight adjustment',
          expected_amount_minor: null,
          expected_currency: null,
          resolved: true,
          conflict: false,
          reason: null,
          operation_ids: [102],
        },
      ],
      posted: [{ currency: 'RSD', posted_total_minor: 385890, operation_ids: [101, 102], base_minor: 3583 }],
      expected_missing: [],
      not_counted: [],
      status: 'complete',
      conflict: false,
      difference_minor: 0,
      base_currency: 'USD',
      posted_base_minor: 3583,
      missing_rates: [],
    };
    const filteredOutOrder: ProjectedOrder = {
      ...providerOrder,
      id: 99,
      order_date: '2026-11-25',
      components: [{
        ...providerOrder.components[0]!,
        operation_ids: [999],
      }],
    };

    const feed = nestReceiptGroupsAndOrdersInReceiptList(
      [providerOpCard, providerAdjCard, manualMemberCard, standaloneCard],
      [manualGroup(5, [103], '2026-11-22')],
      [providerOrder, filteredOutOrder],
    );
    expect(feed.map((entry) => `${entry.kind}:${entry.id}:${entry.date}`)).toEqual([
      'order:order-9:2026-11-24',
      'receipt:receipt_LOOSE-1:2026-11-23',
      'group:manual-5:2026-11-22',
    ]);
    const orderEntry = feed[0];
    expect(orderEntry?.kind).toBe('order');
    if (orderEntry?.kind === 'order') {
      expect(orderEntry.value.nested.map((c) => c.id)).toEqual([
        'receipt_PERSU-1',
        'manual_2026-11-24_1_PerSu Market',
      ]);
    }
  });

  it('splits a same-store same-day Analytics visit card per manual group member in member order without loose duplicates', () => {
    const visitCard: DatedReceiptCard & { store: string; merchant: string } = {
      id: 'manual_2026-12-03_1_Boutique',
      date: '2026-12-03',
      store: 'Boutique',
      merchant: 'Boutique',
      receipt_total_minor: 342100,
      receipt_total_base_minor: 3154,
      positions_count: 5,
      lines: [
        { id: 4486, amount_minor: -2500, converted_minor: 23 },
        { id: 4489, amount_minor: -39900, converted_minor: 368 },
        { id: 4490, amount_minor: -39900, converted_minor: 368 },
        { id: 4491, amount_minor: -99900, converted_minor: 921 },
        { id: 4492, amount_minor: -159900, converted_minor: 1474 },
      ],
    };
    const sameStoreGroup: ReceiptGroup = {
      id: 22,
      kind: 'manual',
      name: 'Boutique',
      place: 'Boutique',
      date: '2026-12-03',
      number: 22,
      receipts: [
        {
          receipt_key: 'pfr:PFR-A-10613',
          resolution: 'resolved',
          operation_ids: [4486, 4489, 4490, 4492],
          fiscal_receipt_id: 'PFR-A-10613',
          date: '2026-12-03',
          store: 'Boutique',
          currency: 'RSD',
          posted_minor: -242200,
          base_minor: -2233,
        },
        {
          receipt_key: 'pfr:PFR-B-10617',
          resolution: 'resolved',
          operation_ids: [4491],
          fiscal_receipt_id: 'PFR-B-10617',
          date: '2026-12-03',
          store: 'Boutique',
          currency: 'RSD',
          posted_minor: -99900,
          base_minor: -921,
        },
      ],
      subtotals: [{ currency: 'RSD', posted_minor: -342100, document_minor: null, document_known: false }],
      base_currency: 'USD',
      total_minor: -342100,
      total_currency: 'RSD',
      missing_rates: [],
      incomplete: false,
      multi_currency: false,
    };

    for (const feed of [
      nestManualGroupsInReceiptList([visitCard], [sameStoreGroup]),
      nestReceiptGroupsAndOrdersInReceiptList([visitCard], [sameStoreGroup], []),
    ]) {
      expect(feed).toHaveLength(1);
      const entry = feed[0];
      expect(entry?.kind).toBe('group');
      if (entry?.kind !== 'group') return;
      expect(entry.value.nested).toHaveLength(2);
      expect(entry.value.nested.map((card) => ({
        id: card.id,
        fiscal_receipt_id: card.fiscal_receipt_id,
        positions_count: card.positions_count,
        receipt_total_minor: card.receipt_total_minor,
        receipt_total_base_minor: card.receipt_total_base_minor,
        lineIds: card.lines.map((line) => line.id),
      }))).toEqual([
        {
          id: 'manual_2026-12-03_1_Boutique::group-22::pfr:PFR-A-10613',
          fiscal_receipt_id: 'PFR-A-10613',
          positions_count: 4,
          receipt_total_minor: 242200,
          receipt_total_base_minor: 2233,
          lineIds: [4486, 4489, 4490, 4492],
        },
        {
          id: 'manual_2026-12-03_1_Boutique::group-22::pfr:PFR-B-10617',
          fiscal_receipt_id: 'PFR-B-10617',
          positions_count: 1,
          receipt_total_minor: 99900,
          receipt_total_base_minor: 921,
          lineIds: [4491],
        },
      ]);
    }
  });

  it('splits 2 grouped PFR members + 1 loose operation on the same visit card with full line conservation', () => {
    const visitCard: DatedReceiptCard & { store: string; merchant: string } = {
      id: 'manual_2026-12-03_1_Boutique',
      date: '2026-12-03',
      store: 'Boutique',
      merchant: 'Boutique',
      receipt_total_minor: 2500,
      receipt_total_base_minor: 25,
      positions_count: 3,
      lines: [
        { id: 11, amount_minor: -1000, converted_minor: -10 },
        { id: 12, amount_minor: -800, converted_minor: -8 },
        { id: 13, amount_minor: -700, converted_minor: -7 },
      ],
    };
    const group: ReceiptGroup = {
      ...manualGroup(31, [11], '2026-12-03'),
      receipts: [
        {
          receipt_key: 'pfr:PFR-1',
          resolution: 'resolved',
          operation_ids: [11],
          fiscal_receipt_id: 'PFR-1',
          date: '2026-12-03',
          store: 'Boutique',
          currency: 'RSD',
          posted_minor: -1000,
          base_minor: -10,
        },
        {
          receipt_key: 'pfr:PFR-2',
          resolution: 'resolved',
          operation_ids: [12],
          fiscal_receipt_id: 'PFR-2',
          date: '2026-12-03',
          store: 'Boutique',
          currency: 'RSD',
          posted_minor: -800,
          base_minor: -8,
        },
      ],
    };

    const feed = nestReceiptGroupsAndOrdersInReceiptList([visitCard], [group], []);
    expect(feed.map((entry) => entry.kind)).toEqual(['group', 'receipt']);
    const [groupEntry, looseEntry] = feed;
    expect(groupEntry?.kind).toBe('group');
    expect(looseEntry?.kind).toBe('receipt');
    if (groupEntry?.kind !== 'group' || looseEntry?.kind !== 'receipt') return;

    expect(groupEntry.value.nested.map((c) => c.fiscal_receipt_id)).toEqual(['PFR-1', 'PFR-2']);
    expect(looseEntry.value.id).toBe('manual_2026-12-03_1_Boutique::loose');
    expect(looseEntry.value.lines.map((l) => l.id)).toEqual([13]);
    expect(looseEntry.value.receipt_total_minor).toBe(700);
    expect(looseEntry.value.receipt_total_base_minor).toBe(7);

    const seenLineIds = [
      ...groupEntry.value.nested.flatMap((c) => c.lines.map((l) => l.id)),
      ...looseEntry.value.lines.map((l) => l.id),
    ].sort((a, b) => a - b);
    expect(seenLineIds).toEqual([11, 12, 13]);
  });

  it('splits a provider order PFR component and op: adjustment sharing the same visit card', () => {
    const sharedVisitCard: DatedReceiptCard & { store: string; merchant: string } = {
      id: 'manual_2026-11-24_1_PerSu Market',
      date: '2026-11-24',
      store: 'PerSu Market',
      merchant: 'PerSu Market',
      receipt_total_minor: 385890,
      receipt_total_base_minor: 3583,
      positions_count: 2,
      lines: [
        { id: 101, amount_minor: -383388, converted_minor: 3560 },
        { id: 102, amount_minor: -2502, converted_minor: 23 },
      ],
    };
    const order: ProjectedOrder = {
      id: 9,
      provider: 'wolt',
      provider_order_id: 'wolt-order-9',
      order_date: '2026-11-24',
      order_total_minor: 385890,
      order_total_currency: 'RSD',
      order_total_source: 'provider_document',
      order_total_reference: null,
      display_name: null,
      place: 'PerSu Market',
      note: 'PerSu Market',
      revision: 1,
      components: [
        {
          id: 1,
          component_type: 'goods',
          target_kind: 'pfr',
          pfr_canonical: 'PERSU-1',
          label: null,
          expected_amount_minor: null,
          expected_currency: null,
          resolved: true,
          conflict: false,
          reason: null,
          operation_ids: [101],
        },
        {
          id: null,
          component_type: 'other',
          target_kind: 'operation',
          pfr_canonical: null,
          receipt_key: 'op:aaaaaaaa-aaaa-4aaa-8aaa-000000000102',
          operation_token: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000102',
          label: 'Weight adjustment',
          expected_amount_minor: null,
          expected_currency: null,
          resolved: true,
          conflict: false,
          reason: null,
          operation_ids: [102],
        },
      ],
      posted: [{ currency: 'RSD', posted_total_minor: 385890, operation_ids: [101, 102], base_minor: 3583 }],
      expected_missing: [],
      not_counted: [],
      status: 'complete',
      conflict: false,
      difference_minor: 0,
      base_currency: 'USD',
      posted_base_minor: 3583,
      missing_rates: [],
    };

    const feed = nestReceiptGroupsAndOrdersInReceiptList([sharedVisitCard], [], [order]);
    expect(feed).toHaveLength(1);
    const entry = feed[0];
    expect(entry?.kind).toBe('order');
    if (entry?.kind !== 'order') return;
    expect(entry.value.nested).toHaveLength(2);
    expect(entry.value.nested[0]?.fiscal_receipt_id).toBe('PERSU-1');
    expect(entry.value.nested[0]?.receipt_total_minor).toBe(383388);
    expect(entry.value.nested[1]?.fiscal_receipt_id).toBeNull();
    expect(entry.value.nested[1]?.receipt_total_minor).toBe(2502);
  });

  it('splits two same-store op: receipts without PFR in one manual group into separate nested cards', () => {
    const visitCard: DatedReceiptCard & { store: string; merchant: string } = {
      id: 'manual_2026-11-04_2_Notion',
      date: '2026-11-04',
      store: 'Notion Labs',
      merchant: 'Notion Labs',
      receipt_total_minor: 6070,
      receipt_total_base_minor: 6070,
      positions_count: 2,
      lines: [
        { id: 4140, amount_minor: -3035, converted_minor: 3035 },
        { id: 4142, amount_minor: -3035, converted_minor: 3035 },
      ],
    };
    const group: ReceiptGroup = {
      ...manualGroup(5, [4140], '2026-11-04'),
      receipts: [
        {
          receipt_key: 'op:2391a63b-b2cb-4b63-9836-a31755104b96',
          resolution: 'resolved',
          operation_ids: [4140],
          fiscal_receipt_id: null,
          date: '2026-11-04',
          store: 'Notion Labs',
          currency: 'USD',
          posted_minor: -3035,
          base_minor: -3035,
        },
        {
          receipt_key: 'op:c32ea8dc-c790-45a7-8ffa-36d90f5db6a4',
          resolution: 'resolved',
          operation_ids: [4142],
          fiscal_receipt_id: null,
          date: '2026-11-04',
          store: 'Notion Labs',
          currency: 'USD',
          posted_minor: -3035,
          base_minor: -3035,
        },
      ],
    };

    const feed = nestReceiptGroupsAndOrdersInReceiptList([visitCard], [group], []);
    expect(feed).toHaveLength(1);
    const entry = feed[0];
    expect(entry?.kind).toBe('group');
    if (entry?.kind !== 'group') return;
    expect(entry.value.nested).toHaveLength(2);
    expect(entry.value.nested.map((c) => c.id)).toEqual([
      'manual_2026-11-04_2_Notion::group-5::op:2391a63b-b2cb-4b63-9836-a31755104b96',
      'manual_2026-11-04_2_Notion::group-5::op:c32ea8dc-c790-45a7-8ffa-36d90f5db6a4',
    ]);
    expect(entry.value.nested.map((c) => c.fiscal_receipt_id)).toEqual([null, null]);
  });
});
