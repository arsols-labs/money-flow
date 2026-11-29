import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../src/ui/api.js';
import * as confirmDialog from '../../src/ui/confirmDialog';
import FiscalReceiptsSection from '../../src/ui/FiscalReceiptsSection.jsx';
import { RefreshProvider } from '../../src/ui/RefreshContext.jsx';

const ACCOUNTS = [
  { id: 1, name: 'RSD Card', currency: 'RSD', balance_minor: 500000, archived: 0 },
];

const OPERATIONS = [
  {
    id: 4388,
    date: '2026-11-24',
    account_id: 1,
    kind: 'expense',
    store: 'CRAFTER Karaburma',
    item: 'Paint',
    category: 'Home',
    subcategory: null,
    amount_minor: -198600,
    comment: null,
    receipt_url: 'https://suf.purs.gov.rs/v/1',
    fiscal_receipt_id: '2492BC4V-2492BC4V-1785',
    receipt_identity_token: null,
  },
  {
    id: 4392,
    date: '2026-11-24',
    account_id: 1,
    kind: 'expense',
    store: 'Wolt',
    item: 'Service fee',
    category: 'Delivery',
    subcategory: null,
    amount_minor: -16881,
    comment: null,
    receipt_url: 'https://suf.purs.gov.rs/v/2',
    fiscal_receipt_id: 'UF2KCYLT-C38FDVO0-8129501',
    receipt_identity_token: null,
  },
  {
    id: 4401,
    date: '2026-11-24',
    account_id: 1,
    kind: 'expense',
    store: 'Apoteka Standalone',
    item: 'Vitamins',
    category: 'Health',
    subcategory: null,
    amount_minor: -95000,
    comment: null,
    receipt_url: 'https://suf.purs.gov.rs/v/3',
    fiscal_receipt_id: 'STANDALONE-PFR-1',
    receipt_identity_token: null,
  },
];

const PROVIDER_ORDER = {
  id: 8,
  provider: 'wolt',
  provider_order_id: '6b05c7f151a9839487bdede8',
  order_date: '2026-11-24',
  order_total_minor: 215481,
  order_total_currency: 'RSD',
  order_total_source: 'provider_document',
  order_total_reference: null,
  display_name: null,
  place: 'CRAFTER Karaburma',
  note: 'CRAFTER Karaburma',
  base_currency: 'USD',
  posted_base_minor: 2007,
  missing_rates: [],
  components: [
    {
      id: 4,
      component_type: 'goods',
      target_kind: 'pfr',
      pfr_canonical: '2492BC4V-2492BC4V-1785',
      label: null,
      expected_amount_minor: null,
      expected_currency: null,
      resolved: true,
      conflict: false,
      reason: null,
      operation_ids: [4388],
      base_minor: -1850,
    },
    {
      id: 5,
      component_type: 'service_fee',
      target_kind: 'pfr',
      pfr_canonical: 'UF2KCYLT-C38FDVO0-8129501',
      label: null,
      expected_amount_minor: null,
      expected_currency: null,
      resolved: true,
      conflict: false,
      reason: null,
      operation_ids: [4392],
      base_minor: -157,
    },
  ],
  posted: [{ currency: 'RSD', posted_total_minor: 215481, operation_ids: [4388, 4392], base_minor: 2007 }],
  expected_missing: [],
  not_counted: [],
  status: 'complete',
  conflict: false,
  difference_minor: 0,
};

describe('FiscalReceiptsSection provider order visibility and controls', () => {
  beforeEach(() => {
    vi.spyOn(api, 'listOperations').mockResolvedValue({ operations: OPERATIONS });
    vi.spyOn(api, 'listPurchaseOrders').mockResolvedValue({ orders: [PROVIDER_ORDER] });
    vi.spyOn(api, 'listReceiptGroups').mockResolvedValue({ groups: [] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function renderReceipts(search = '') {
    render(
      <RefreshProvider>
        <FiscalReceiptsSection
          accounts={ACCOUNTS as any}
          expanded
          onToggle={vi.fn()}
          search={search}
        />
      </RefreshProvider>,
    );
  }

  it('renders provider purchase orders with unified receipt-group icon, right-aligned total, and human title without raw ID in header', async () => {
    renderReceipts();

    const toggle = await screen.findByRole('button', { name: /Wolt order at CRAFTER Karaburma/ });
    const card = toggle.closest('.order-card') as HTMLElement;
    expect(card).toHaveAttribute('data-group-kind', 'provider');

    const titleEl = card.querySelector('.receipt-group-title') as HTMLElement;
    expect(titleEl).toHaveTextContent('Wolt order at CRAFTER Karaburma');
    expect(titleEl).not.toHaveTextContent('6b05c7f151a9839487bdede8');

    const kindEl = card.querySelector('.receipt-group-kind') as HTMLElement;
    expect(kindEl.querySelector('svg')).not.toBeNull();
    expect(kindEl).toHaveTextContent('Receipt group');

    const totalEl = card.querySelector('.receipt-total') as HTMLElement;
    expect(totalEl).toHaveTextContent('-RSD 2,154.81');
    expect(totalEl.querySelector('.receipt-usd')).toHaveTextContent('≈ -$20.07');

    const detailsEl = card.querySelector('.order-meta-details') as HTMLElement;
    expect(detailsEl).toHaveTextContent('6b05c7f151a9839487bdede8');

    expect(screen.getByText('Apoteka Standalone')).toBeInTheDocument();
    expect(screen.getByText('CRAFTER Karaburma')).toBeInTheDocument();
    expect(screen.queryByText('Link document')).not.toBeInTheDocument();
    expect(screen.queryByText('Add expected, not posted')).not.toBeInTheDocument();
    expect(document.querySelectorAll('.receipt')).toHaveLength(3);
    expect(api.listReceiptGroups).toHaveBeenCalledTimes(1);
  });

  it('supports inline title rename (set & reset) and per-receipt Exclude on provider orders', async () => {
    const user = userEvent.setup();
    const updateOrder = vi.spyOn(api, 'updatePurchaseOrder').mockResolvedValue({
      order: { ...PROVIDER_ORDER, display_name: 'Crafter Tools' },
    });
    const unlinkComp = vi.spyOn(api, 'unlinkPurchaseOrderComponent').mockResolvedValue({ ok: true });

    renderReceipts();

    const toggle = await screen.findByRole('button', { name: /Wolt order at CRAFTER Karaburma/ });
    await user.click(toggle);

    const renameBtn = screen.getByRole('button', { name: 'Edit the title' });
    await user.click(renameBtn);

    const input = screen.getByRole('textbox', { name: 'Edit the title' });
    await user.clear(input);
    await user.type(input, 'Crafter Tools');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(updateOrder).toHaveBeenCalledWith(8, { display_name: 'Crafter Tools' });
    });

    const excludeButtons = screen.getAllByRole('button', { name: 'Exclude' });
    expect(excludeButtons.length).toBeGreaterThanOrEqual(1);
    await user.click(excludeButtons[0]!);

    await waitFor(() => {
      expect(unlinkComp).toHaveBeenCalledWith(8, 4);
    });
  });

  it('nests op:-claimed adjustment operations without receipt_url inside provider order cards and supports Exclude via receipt_key', async () => {
    const token = 'aaaaaaaa-bbbb-4ccc-8ddd-000000004401';
    const unlinkReceipt = vi.spyOn(api, 'unlinkPurchaseOrderReceipt').mockResolvedValue({ ok: true });
    vi.spyOn(api, 'listOperations').mockResolvedValue({
      operations: [
        ...OPERATIONS,
        {
          id: 4409,
          date: '2026-11-24',
          account_id: 1,
          kind: 'expense',
          store: 'PerSu Market',
          item: 'Weight diff adjustment',
          category: 'Food',
          subcategory: null,
          amount_minor: -2502,
          comment: null,
          receipt_url: null,
          fiscal_receipt_id: null,
          receipt_identity_token: token,
        },
      ],
    });
    vi.spyOn(api, 'listPurchaseOrders').mockResolvedValue({
      orders: [
        {
          ...PROVIDER_ORDER,
          components: [
            ...PROVIDER_ORDER.components,
            {
              id: null,
              component_type: 'other',
              target_kind: 'operation',
              pfr_canonical: null,
              receipt_key: `op:${token}`,
              operation_token: token,
              label: 'Weight diff',
              expected_amount_minor: null,
              expected_currency: null,
              resolved: true,
              conflict: false,
              reason: null,
              operation_ids: [4409],
              base_minor: -23,
            },
          ],
        },
      ],
    });

    const user = userEvent.setup();
    renderReceipts();

    const header = await screen.findByRole('button', { name: /Wolt order at CRAFTER Karaburma/ });
    await user.click(header);
    const nestedReceiptButton = screen.getByRole('button', { name: /PerSu Market/ });
    expect(nestedReceiptButton).toBeInTheDocument();
    await user.click(nestedReceiptButton);
    expect(screen.getByText('Weight diff adjustment')).toBeInTheDocument();

    const excludeButtons = screen.getAllByRole('button', { name: 'Exclude' });
    await user.click(excludeButtons[excludeButtons.length - 1]!);
    await waitFor(() => {
      expect(unlinkReceipt).toHaveBeenCalledWith(8, `op:${token}`);
    });
  });

  it('confirms and ungroups a provider order via deletePurchaseOrder', async () => {
    const user = userEvent.setup();
    vi.spyOn(confirmDialog, 'confirmAction').mockReturnValue(true);
    const deleteOrder = vi.spyOn(api, 'deletePurchaseOrder').mockResolvedValue({ ok: true });

    renderReceipts();

    const header = await screen.findByRole('button', { name: /Wolt order at CRAFTER Karaburma/ });
    await user.click(header);
    await user.click(screen.getByRole('button', { name: 'Ungroup' }));

    await waitFor(() => {
      expect(deleteOrder).toHaveBeenCalledWith(8);
    });
  });
});
