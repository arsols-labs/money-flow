import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../src/ui/api.js';
import PlannedSection from '../../src/ui/PlannedSection.jsx';
import RecurringSection from '../../src/ui/RecurringSection.jsx';
import Pulse from '../../src/ui/Pulse.jsx';
import { RefreshProvider } from '../../src/ui/RefreshContext.jsx';

const ACCOUNTS = [{ id: 1, name: 'Checking', currency: 'EUR', balance_minor: 200000, archived: 0 }];

describe('PlannedSection and RecurringSection interactive flows', () => {
  beforeEach(() => {
    vi.spyOn(api, 'listPlannedItems').mockResolvedValue({
      planned_items: [
        { id: 7, date: '2026-12-01', title: 'Car Insurance', amount_minor: -15000, currency: 'EUR', account_id: 1, done: 0, active: true },
      ],
    });
    vi.spyOn(api, 'listRecurringItems').mockResolvedValue({
      recurring_items: [
        {
          id: 9,
          title: 'Rent',
          amount_minor: -90000,
          currency: 'EUR',
          account_id: 1,
          active: 1,
          freq: 'monthly',
          interval_n: 1,
          day_of_month: 1,
          next_due_date: '2026-12-01',
        },
      ],
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('creates a planned expense item and toggles completion checkbox', async () => {
    const user = userEvent.setup();
    const createPlanned = vi.spyOn(api, 'createPlannedItem').mockResolvedValue({ id: 8 });
    const updatePlanned = vi.spyOn(api, 'updatePlannedItem').mockResolvedValue({ ok: true });
    const onFactChanged = vi.fn();

    render(
      <RefreshProvider>
        <PlannedSection
          accounts={ACCOUNTS}
          refreshAccounts={vi.fn().mockResolvedValue(undefined)}
          refreshRatesQuiet={vi.fn()}
          onFactChanged={onFactChanged}
          doneOpen={false}
          onToggleDoneOpen={vi.fn()}
          expanded
          onToggle={vi.fn()}
        />
      </RefreshProvider>,
    );

    expect(await screen.findByText('Car Insurance')).toBeInTheDocument();

    // Mark planned item done via checkbox
    await user.click(screen.getByRole('checkbox', { name: /Car Insurance/i }));
    await waitFor(() => {
      expect(updatePlanned).toHaveBeenCalledWith(7, { done: true });
    });
    expect(onFactChanged).toHaveBeenCalled();

    // Open New Planned form and create one
    const addPlannedBtn = document.querySelector('.data-section-header .btn-secondary') as HTMLButtonElement;
    await user.click(addPlannedBtn);
    await user.type(screen.getByPlaceholderText(/Rent, Insurance/i), 'Annual Tax');
    await user.type(screen.getByPlaceholderText('0.00'), '250');
    await user.click(screen.getByRole('button', { name: 'Create' }));

    await waitFor(() => {
      expect(createPlanned).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Annual Tax',
          amount_minor: -25000,
          account_id: 1,
        }),
      );
    });
  });

  it('pauses and resumes planned items via quick & expanded controls, hides checkbox on paused rows, and hides pause on done rows', async () => {
    const user = userEvent.setup();
    let currentItems = [
      { id: 7, date: '2026-12-01', title: 'Car Insurance', amount_minor: -15000, currency: 'EUR', account_id: 1, done: 0, active: true },
      { id: 8, date: '2026-12-10', title: 'Standing Desk', amount_minor: -40000, currency: 'EUR', account_id: 1, done: 0, active: false },
      { id: 9, date: '2026-11-15', title: 'Paid Bill', amount_minor: -5000, currency: 'EUR', account_id: 1, done: 1, active: true },
    ];
    vi.spyOn(api, 'listPlannedItems').mockImplementation(async () => ({ planned_items: currentItems }));
    const updatePlanned = vi.spyOn(api, 'updatePlannedItem').mockImplementation(async (id, patch) => {
      currentItems = currentItems.map((it) => (it.id === id ? { ...it, ...patch } : it));
      return { ok: true };
    });
    const refreshAccounts = vi.fn().mockResolvedValue(undefined);
    const onFactChanged = vi.fn();

    render(
      <RefreshProvider>
        <PlannedSection
          accounts={ACCOUNTS}
          refreshAccounts={refreshAccounts}
          refreshRatesQuiet={vi.fn()}
          onFactChanged={onFactChanged}
          expanded
          onToggle={vi.fn()}
        />
      </RefreshProvider>,
    );

    expect(await screen.findByText('Car Insurance')).toBeInTheDocument();

    // Paused (1) sits above Completed (1)
    const archiveButtons = document.querySelectorAll('.data-archive-toggle');
    expect(archiveButtons).toHaveLength(2);
    expect(archiveButtons[0]).toHaveTextContent('Paused (1)');
    expect(archiveButtons[1]).toHaveTextContent('Completed (1)');

    // Open Paused (1) and Completed (1)
    await user.click(archiveButtons[0]);
    await user.click(archiveButtons[1]);

    const pausedList = document.querySelector('.data-list--archived') as HTMLElement;
    expect(pausedList).toBeTruthy();
    const pausedRow = pausedList.querySelector('li.data-row--archived') as HTMLElement;
    expect(pausedRow).toBeTruthy();
    expect(within(pausedRow).getByText('Standing Desk')).toBeInTheDocument();
    // Checkbox hidden on paused rows
    expect(pausedRow.querySelector('input.data-row-check')).toBeNull();

    // Paused row form remains editable when expanded
    await user.click(pausedRow.querySelector('.data-row-top') as HTMLElement);
    const titleInput = within(pausedRow).getByLabelText('Title*') as HTMLInputElement;
    expect(titleInput).not.toBeDisabled();
    expect(within(pausedRow).getByRole('button', { name: 'Resume' })).toBeInTheDocument();

    // Done row keeps checkbox and hides Pause/Resume buttons (both quick and expanded)
    const doneRow = screen.getByText('Paid Bill').closest('li.data-row') as HTMLElement;
    expect(doneRow.querySelector('input.data-row-check')).not.toBeNull();
    expect(doneRow.querySelector('.icon-btn--toggle')).toBeNull();
    await user.click(doneRow.querySelector('.data-row-top') as HTMLElement);
    expect(within(doneRow).queryByRole('button', { name: /Pause|Resume/ })).toBeNull();

    // Quick Pause on active open item -> moves to Paused (2) without touching accounts/facts
    await user.click(screen.getByRole('button', { name: 'Pause “Car Insurance”' }));
    await waitFor(() => {
      expect(updatePlanned).toHaveBeenCalledWith(7, { active: false });
    });
    expect(refreshAccounts).not.toHaveBeenCalled();
    expect(onFactChanged).not.toHaveBeenCalled();
    expect(await screen.findByText('No pending planned items')).toBeInTheDocument();
    expect(document.querySelectorAll('.data-archive-toggle')[0]).toHaveTextContent('Paused (2)');

    // Re-expand Standing Desk and resume via expanded Resume button
    const standingDeskRow = screen.getByText('Standing Desk').closest('li.data-row') as HTMLElement;
    await user.click(standingDeskRow.querySelector('.data-row-top') as HTMLElement);
    await user.click(within(standingDeskRow).getByRole('button', { name: 'Resume' }));
    await waitFor(() => {
      expect(updatePlanned).toHaveBeenCalledWith(8, { active: true });
    });
    expect(await screen.findByText('Standing Desk')).toBeInTheDocument();
    expect(document.querySelectorAll('.data-archive-toggle')[0]).toHaveTextContent('Paused (1)');
  });

  it('filters paused planned items by search without showing false empty-search hint', async () => {
    vi.spyOn(api, 'listPlannedItems').mockResolvedValue({
      planned_items: [
        { id: 7, date: '2026-12-01', title: 'Car Insurance', amount_minor: -15000, currency: 'EUR', account_id: 1, done: 0, active: true },
        { id: 8, date: '2026-12-10', title: 'Standing Desk', amount_minor: -40000, currency: 'EUR', account_id: 1, done: 0, active: false },
      ],
    });

    render(
      <RefreshProvider>
        <PlannedSection
          accounts={ACCOUNTS}
          refreshAccounts={vi.fn().mockResolvedValue(undefined)}
          refreshRatesQuiet={vi.fn()}
          pausedOpen
          onTogglePausedOpen={vi.fn()}
          expanded
          onToggle={vi.fn()}
          search="Standing"
        />
      </RefreshProvider>,
    );

    expect(await screen.findByText('Standing Desk')).toBeInTheDocument();
    expect(screen.queryByText('Car Insurance')).toBeNull();
    expect(screen.queryByText(/Nothing found/)).toBeNull();
  });

  it('skips a recurring period when Skip period is clicked', async () => {
    const user = userEvent.setup();
    const skipPeriod = vi.spyOn(api, 'skipRecurringItemPeriod').mockResolvedValue({ ok: true });
    const onFactChanged = vi.fn();

    render(
      <RefreshProvider>
        <RecurringSection
          accounts={ACCOUNTS}
          refreshAccounts={vi.fn().mockResolvedValue(undefined)}
          refreshRatesQuiet={vi.fn()}
          onFactChanged={onFactChanged}
          pausedOpen={false}
          onTogglePausedOpen={vi.fn()}
          expanded
          onToggle={vi.fn()}
        />
      </RefreshProvider>,
    );

    const rentRow = await screen.findByText('Rent');
    await user.click(rentRow);

    await user.click(screen.getByRole('button', { name: 'Skip' }));
    await waitFor(() => {
      expect(skipPeriod).toHaveBeenCalledWith(9);
      expect(api.listRecurringItems).toHaveBeenCalledTimes(2);
    });
  });

  it('toggles pause/resume directly in Pulse Payments in place without showing loading skeleton', async () => {
    const user = userEvent.setup();
    const today = new Date().toISOString().slice(0, 10);
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const dayAfter = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    const activeItem = {
      kind: 'planned',
      source_id: 7,
      date: tomorrow,
      title: 'Car Insurance',
      amount_minor: -15000,
      currency: 'EUR',
      amount_base_minor: -15000,
      account_id: 1,
      account_name: 'Checking',
      occurrence_count: 1,
    };
    const recurringItem = {
      kind: 'recurring',
      source_id: 9,
      date: dayAfter,
      title: 'Gym',
      amount_minor: -3000,
      currency: 'EUR',
      amount_base_minor: -3000,
      account_id: 1,
      account_name: 'Checking',
      occurrence_count: 1,
    };

    let paused = false;
    const makeForecast = () => ({
      as_of: today,
      base_currency: 'EUR',
      net_worth_minor: 200000,
      cash_flow_minor: paused ? -3000 : -18000,
      cash_flow_days: 30,
      low_balance_threshold_minor: 50000,
      lowest: { date: dayAfter, amount_minor: paused ? 197000 : 182000 },
      missing_rates: [],
      warnings: [],
      countries: ['DE'],
      owners: ['Alex'],
      accounts: [{ id: 1, name: 'Checking', currency: 'EUR', balance_minor: 200000, balance_base_minor: 200000, owner: 'Alex', country: 'DE' }],
      series: [{ date: today, overall_minor: 200000, by_country: { DE: 200000 }, by_account: { 1: 200000 }, by_owner: { Alex: 200000 } }],
      upcoming: paused ? [recurringItem] : [activeItem, recurringItem],
      paused_upcoming: paused ? [activeItem] : [],
    });

    const getForecast = vi.spyOn(api, 'getForecast').mockImplementation(async () => makeForecast());
    vi.spyOn(api, 'listFxRates').mockResolvedValue({ rates: [] });
    vi.spyOn(api, 'getAnalytics').mockResolvedValue({ stats: { total_spent_minor: 0 } });
    const updatePlanned = vi.spyOn(api, 'updatePlannedItem').mockImplementation(async (_id, patch) => {
      paused = !patch.active;
      return { ok: true };
    });
    const updateRecurring = vi.spyOn(api, 'updateRecurringItem').mockResolvedValue({ ok: true });

    const { container } = render(
      <RefreshProvider>
        <Pulse />
      </RefreshProvider>,
    );

    expect(await screen.findByText('Car Insurance')).toBeInTheDocument();
    expect(container.querySelector('.skeleton-wrap')).toBeNull();

    // Pause planned item right on Pulse -> auto-opens Paused (1) and refreshes forecast silently
    await user.click(screen.getByRole('button', { name: 'Pause “Car Insurance”' }));

    await waitFor(() => {
      expect(updatePlanned).toHaveBeenCalledWith(7, { active: false });
      expect(getForecast).toHaveBeenCalledTimes(2);
    });
    expect(container.querySelector('.skeleton-wrap')).toBeNull();
    const pausedBtn = await screen.findByRole('button', { name: 'Paused (1)' });
    expect(pausedBtn).toHaveAttribute('aria-expanded', 'true');
    expect(document.querySelector('.upcoming-row--paused')).toBeTruthy();

    // Resume planned item from Paused (1)
    await user.click(screen.getByRole('button', { name: 'Resume “Car Insurance”' }));
    await waitFor(() => {
      expect(updatePlanned).toHaveBeenCalledWith(7, { active: true });
      expect(getForecast).toHaveBeenCalledTimes(3);
    });
    expect(screen.queryByRole('button', { name: /Paused \(/ })).toBeNull();

    // Error handling on failed toggle shows localized error banner
    updateRecurring.mockRejectedValueOnce(new Error('Network down'));
    await user.click(screen.getByRole('button', { name: 'Pause “Gym”' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Network down');
  });
});
