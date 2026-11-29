import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AnalyticsReceiptList } from '../../src/ui/Analytics.jsx';

const PROVIDER_ORDER = {
  id: 9,
  provider: 'wolt',
  provider_order_id: '6b05e2aeb9e4ed4577b2596a',
  order_date: '2026-11-24',
  order_total_minor: 385890,
  order_total_currency: 'RSD',
  order_total_source: 'provider_document',
  order_total_reference: null,
  display_name: null,
  place: 'PerSu Market Đeram',
  note: 'PerSu Market Đeram',
  base_currency: 'USD',
  posted_base_minor: 3583,
  missing_rates: [],
  components: [
    {
      id: 1,
      component_type: 'goods',
      target_kind: 'pfr',
      pfr_canonical: 'PERSU-PFR-9',
      label: null,
      expected_amount_minor: null,
      expected_currency: null,
      resolved: true,
      conflict: false,
      reason: null,
      operation_ids: [4399],
      base_minor: -3560,
    },
    {
      id: null,
      component_type: 'other',
      target_kind: 'operation',
      pfr_canonical: null,
      receipt_key: 'op:81eeaddb-86fe-44c2-a29b-bdc73bdb76f5',
      operation_token: '81eeaddb-86fe-44c2-a29b-bdc73bdb76f5',
      label: 'Weight adjustment',
      expected_amount_minor: null,
      expected_currency: null,
      resolved: true,
      conflict: false,
      reason: null,
      operation_ids: [4401],
      base_minor: -23,
    },
  ],
  posted: [{ currency: 'RSD', posted_total_minor: 385890, operation_ids: [4399, 4401], base_minor: 3583 }],
  expected_missing: [],
  not_counted: [],
  status: 'complete',
  conflict: false,
  difference_minor: 0,
};

const RECEIPTS = [
  {
    id: 'receipt_PERSU-9',
    date: '2026-11-24',
    store: 'PerSu Market Đeram',
    merchant: 'PerSu Market Đeram',
    account_name: 'RSD Card',
    account_currency: 'RSD',
    receipt_total_minor: 383388,
    receipt_total_base_minor: 3560,
    positions_count: 1,
    lines: [{
      id: 4399,
      item: 'Groceries',
      category: 'Food',
      subcategory: null,
      amount_minor: -383388,
      kind: 'expense',
      converted_minor: -3560,
      comment: null,
      receipt_url: null,
    }],
  },
  {
    id: 'manual_2026-11-24_1_PerSu Market Đeram',
    date: '2026-11-24',
    store: 'PerSu Market Đeram',
    merchant: 'PerSu Market Đeram',
    account_name: 'RSD Card',
    account_currency: 'RSD',
    receipt_total_minor: 2502,
    receipt_total_base_minor: 23,
    positions_count: 1,
    lines: [{
      id: 4401,
      item: 'Price adjustment',
      category: 'Food',
      subcategory: null,
      amount_minor: -2502,
      kind: 'expense',
      converted_minor: -23,
      comment: null,
      receipt_url: null,
    }],
  },
  {
    id: 'receipt_STANDALONE',
    date: '2026-11-23',
    store: 'Standalone Shop',
    merchant: 'Standalone Shop',
    account_name: 'RSD Card',
    account_currency: 'RSD',
    receipt_total_minor: 5000,
    receipt_total_base_minor: 46,
    positions_count: 1,
    lines: [{
      id: 4410,
      item: 'Coffee',
      category: 'Dining',
      subcategory: null,
      amount_minor: -5000,
      kind: 'expense',
      converted_minor: -46,
      comment: null,
      receipt_url: null,
    }],
  },
];

describe('AnalyticsReceiptList provider order grouping and inline rename', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('waits for both receiptGroups and purchaseOrders before revealing the feed', () => {
    render(
      <AnalyticsReceiptList
        receipts={RECEIPTS}
        receiptGroups={[]}
        purchaseOrders={null as any}
        baseCurrency="USD"
      />,
    );
    expect(screen.queryByText('Standalone Shop')).not.toBeInTheDocument();
  });

  it('nests provider purchase orders (PFR + op: adjustments) in Analytics with group icon, right-aligned total, read-only membership, and inline rename', async () => {
    const user = userEvent.setup();
    const onRenameOrder = vi.fn().mockResolvedValue(undefined);

    render(
      <AnalyticsReceiptList
        receipts={RECEIPTS}
        receiptGroups={[]}
        purchaseOrders={[PROVIDER_ORDER]}
        baseCurrency="USD"
        onRenameOrder={onRenameOrder}
      />,
    );

    const toggle = screen.getByRole('button', { name: /Wolt order at PerSu Market Đeram/ });
    const card = toggle.closest('.order-card') as HTMLElement;
    expect(card).toHaveAttribute('data-group-kind', 'provider');

    const titleEl = card.querySelector('.receipt-group-title') as HTMLElement;
    expect(titleEl).toHaveTextContent('Wolt order at PerSu Market Đeram');
    expect(titleEl).not.toHaveTextContent('6b05e2aeb9e4ed4577b2596a');

    const kindEl = card.querySelector('.receipt-group-kind') as HTMLElement;
    expect(kindEl.querySelector('svg')).not.toBeNull();
    expect(kindEl).toHaveTextContent('Receipt group');

    const totalEl = card.querySelector('.receipt-total') as HTMLElement;
    expect(totalEl).toHaveTextContent('-RSD 3,858.90');
    expect(totalEl.querySelector('.receipt-usd')).toHaveTextContent('≈ -$35.83');

    // Member receipts are nested inside the collapsed order card, not duplicated loose
    expect(document.querySelectorAll('.receipt')).toHaveLength(3);
    expect(screen.queryByRole('button', { name: 'Exclude' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Ungroup' })).not.toBeInTheDocument();

    // Expand to reveal both nested receipts (PFR + op: adjustment) and inline rename pencil
    await user.click(toggle);
    expect(card.querySelector('.order-meta-details')).toHaveTextContent('6b05e2aeb9e4ed4577b2596a');

    const nestedButtons = card.querySelectorAll('.order-card-body .receipt-head');
    expect(nestedButtons).toHaveLength(2);
    await user.click(nestedButtons[0]!);
    await user.click(nestedButtons[1]!);
    expect(screen.getByText('Groceries')).toBeInTheDocument();
    expect(screen.getByText('Price adjustment')).toBeInTheDocument();

    // Inline rename invokes onRenameOrder
    await user.click(screen.getByRole('button', { name: 'Edit the title' }));
    const input = screen.getByRole('textbox', { name: 'Edit the title' });
    await user.clear(input);
    await user.type(input, 'Weekly PerSu Delivery');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(onRenameOrder).toHaveBeenCalledWith(9, 'Weekly PerSu Delivery');
    });
  });
});
