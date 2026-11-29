import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../src/ui/api.js';
import PlannedSection from '../../src/ui/PlannedSection.jsx';
import RecurringSection from '../../src/ui/RecurringSection.jsx';
import { RefreshProvider } from '../../src/ui/RefreshContext.jsx';

const ACCOUNTS = [{ id: 1, name: 'Checking', currency: 'EUR', balance_minor: 200000, archived: 0 }];

describe('PlannedSection and RecurringSection interactive flows', () => {
  beforeEach(() => {
    vi.spyOn(api, 'listPlannedItems').mockResolvedValue({
      planned_items: [
        { id: 7, date: '2026-12-01', title: 'Car Insurance', amount_minor: -15000, currency: 'EUR', account_id: 1, done: 0 },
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
});
