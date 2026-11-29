import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../src/ui/api.js';
import OperationsSection from '../../src/ui/OperationsSection.jsx';
import { RefreshProvider } from '../../src/ui/RefreshContext.jsx';

const ACCOUNTS = [
  { id: 1, name: 'Main Card', currency: 'EUR', balance_minor: 50000, archived: 0 },
  { id: 2, name: 'Savings', currency: 'USD', balance_minor: 100000, archived: 0 },
];

describe('OperationsSection interactive flows', () => {
  beforeEach(() => {
    vi.spyOn(api, 'listOperations').mockResolvedValue({ operations: [], total: 0, has_more: false });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function renderSection() {
    const refreshAccounts = vi.fn().mockResolvedValue(undefined);
    const onOperationsChanged = vi.fn();
    render(
      <RefreshProvider>
        <OperationsSection
          accounts={ACCOUNTS}
          refreshAccounts={refreshAccounts}
          onOperationsChanged={onOperationsChanged}
          limit={10}
          onLimitChange={vi.fn()}
          expanded
          onToggle={vi.fn()}
        />
      </RefreshProvider>,
    );
    return { refreshAccounts, onOperationsChanged };
  }

  it('validates required item and non-zero amount before submitting expense', async () => {
    const user = userEvent.setup();
    const createOp = vi.spyOn(api, 'createOperation').mockResolvedValue({ id: 10 });
    renderSection();

    await screen.findByText('No operations yet');
    await user.click(screen.getByRole('button', { name: 'Add operation' }));

    await user.click(screen.getByRole('button', { name: 'Create' }));
    expect(document.querySelector('.data-form-error')).toHaveTextContent('What did you buy*');
    expect(createOp).not.toHaveBeenCalled();

    await user.type(screen.getByPlaceholderText('Groceries, Coffee, Fuel…'), 'Coffee');
    await user.type(screen.getByPlaceholderText('0.00'), '0');
    await user.click(screen.getByRole('button', { name: 'Create' }));
    expect(screen.getByText('Amount cannot be zero')).toBeInTheDocument();
    expect(createOp).not.toHaveBeenCalled();
  });

  it('submits a valid expense operation with negative minor units and refreshes', async () => {
    const user = userEvent.setup();
    const createOp = vi.spyOn(api, 'createOperation').mockResolvedValue({ id: 11 });
    const { refreshAccounts, onOperationsChanged } = renderSection();

    await screen.findByText('No operations yet');
    await user.click(screen.getByRole('button', { name: 'Add operation' }));

    await user.type(screen.getByPlaceholderText('Groceries, Coffee, Fuel…'), 'Espresso');
    await user.type(screen.getByPlaceholderText('0.00'), '4.50');
    await user.click(screen.getByRole('button', { name: 'Create' }));

    await waitFor(() => {
      expect(createOp).toHaveBeenCalledWith(
        expect.objectContaining({
          account_id: 1,
          kind: 'expense',
          item: 'Espresso',
          amount_minor: -450,
        }),
      );
    });
    expect(refreshAccounts).toHaveBeenCalled();
    expect(onOperationsChanged).toHaveBeenCalled();
  });

  it('switches to Transfer mode, validates distinct accounts, and submits createTransfer', async () => {
    const user = userEvent.setup();
    const createTransfer = vi.spyOn(api, 'createTransfer').mockResolvedValue({ transfer_id: 'tr-1' });
    renderSection();

    await screen.findByText('No operations yet');
    await user.click(screen.getByRole('button', { name: 'Add operation' }));
    await user.click(screen.getByRole('button', { name: 'Transfer' }));

    await user.type(screen.getByLabelText(/Debit amount/i), '100');
    await user.type(screen.getByLabelText(/Credit amount/i), '110');
    await user.click(screen.getByRole('button', { name: 'Create' }));

    await waitFor(() => {
      expect(createTransfer).toHaveBeenCalledWith(
        expect.objectContaining({
          from_account_id: 1,
          to_account_id: 2,
          from_amount_minor: 10000,
          to_amount_minor: 11000,
        }),
      );
    });
  });

  it('renders error panel and retries when listOperations fails', async () => {
    const user = userEvent.setup();
    const listSpy = vi
      .spyOn(api, 'listOperations')
      .mockRejectedValueOnce(new Error('Network down'))
      .mockResolvedValueOnce({ operations: [], total: 0, has_more: false });

    renderSection();
    expect(await screen.findByText('Network down')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('No operations yet')).toBeInTheDocument();
    expect(listSpy).toHaveBeenCalledTimes(2);
  });

  it('renders standalone create form without detail pane on empty ledger (#779)', async () => {
    const user = userEvent.setup();
    renderSection();

    await screen.findByText('No operations yet');
    await user.click(screen.getByRole('button', { name: 'Add operation' }));

    expect(document.querySelector('.ops-new-standalone')).toBeInTheDocument();
    expect(document.querySelector('.ops-new-inline')).not.toBeInTheDocument();
    expect(document.querySelector('.ops-detail-pane')).not.toBeInTheDocument();
  });

  it('renders standalone create form when search matches zero operations (#779)', async () => {
    const user = userEvent.setup();
    render(
      <RefreshProvider>
        <OperationsSection
          accounts={ACCOUNTS}
          refreshAccounts={vi.fn().mockResolvedValue(undefined)}
          onOperationsChanged={vi.fn()}
          limit={10}
          onLimitChange={vi.fn()}
          search="nonexistent-query"
          expanded
          onToggle={vi.fn()}
        />
      </RefreshProvider>,
    );

    await screen.findByText(/nonexistent-query/);
    await user.click(screen.getByRole('button', { name: /^Operation$/i }));

    expect(document.querySelector('.ops-new-standalone')).toBeInTheDocument();
    expect(document.querySelector('.ops-new-inline')).not.toBeInTheDocument();
  });

  it('uses ops-new-inline plus detail pane when operations exist (#779)', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'listOperations').mockResolvedValue({
      operations: [
        {
          id: 42,
          date: '2026-11-25',
          account_id: 1,
          kind: 'expense',
          item: 'Tea',
          amount_minor: -250,
          currency: 'EUR',
          store: null,
          category: 'Food',
          subcategory: null,
          comment: null,
          receipt_url: null,
          fiscal_receipt_id: null,
          transfer_id: null,
        },
      ],
      total: 1,
      has_more: false,
    });
    renderSection();

    await screen.findByText('Tea');
    await user.click(screen.getByRole('button', { name: /^Operation$/i }));

    expect(document.querySelector('.ops-new-standalone')).not.toBeInTheDocument();
    expect(document.querySelector('.ops-new-inline')).toBeInTheDocument();
    expect(document.querySelector('.ops-detail-pane form')).toBeInTheDocument();
  });
});
