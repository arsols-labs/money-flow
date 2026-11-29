import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { AnalyticsDashboard } from '../../src/ui/Analytics.jsx';
import { ANALYTICS_BLOCK_DEFS } from '../../src/ui/analyticsLayout.js';
import DashboardSettingsModal from '../../src/ui/DashboardSettingsModal.jsx';
import { DASHBOARD_BLOCK_DEFS } from '../../src/ui/dashboardLayout.js';

describe('DashboardSettingsModal interactive behavior', () => {
  const baseConfig = [
    { id: 'metrics', visible: true, column: 'full' },
    { id: 'warnings', visible: true, column: 'left' },
    { id: 'forecast', visible: false, column: 'full' },
  ];

  it('toggles block visibility, updates column placement, reorders, resets, and closes', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const onReset = vi.fn();
    const onClose = vi.fn();

    render(
      <DashboardSettingsModal
        open
        onClose={onClose}
        config={baseConfig}
        onChange={onChange}
        onReset={onReset}
        title="Dashboard settings"
        description="Configure blocks"
        blockDefs={DASHBOARD_BLOCK_DEFS}
      />,
    );

    expect(screen.getByRole('dialog')).toBeInTheDocument();

    // Hide "Key metrics"
    await user.click(screen.getByRole('button', { name: /Hide block “Key metrics”/i }));
    expect(onChange).toHaveBeenLastCalledWith(
      expect.arrayContaining([expect.objectContaining({ id: 'metrics', visible: false })]),
    );

    // Move "Warnings" up
    await user.click(screen.getByRole('button', { name: /Move block “Warnings” up/i }));
    const reordered = onChange.mock.calls.at(-1)?.[0] as Array<{ id: string }>;
    expect(reordered[0].id).toBe('warnings');

    // Change column for "Warnings" to Right
    const warningsGroup = screen.getByRole('group', { name: /Column for block Warnings/i });
    const rightChip = warningsGroup.querySelector('button[title="Show in right column"]') as HTMLButtonElement;
    await user.click(rightChip);
    expect(onChange).toHaveBeenLastCalledWith(
      expect.arrayContaining([expect.objectContaining({ id: 'warnings', column: 'right' })]),
    );

    // Reset and Done
    await user.click(screen.getByRole('button', { name: 'Reset' }));
    expect(onReset).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: 'Done' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes on Escape key and backdrop click', () => {
    const onClose = vi.fn();
    render(
      <DashboardSettingsModal
        open
        onClose={onClose}
        config={baseConfig}
        onChange={vi.fn()}
        onReset={vi.fn()}
        title="Dashboard settings"
        description="Configure blocks"
        blockDefs={DASHBOARD_BLOCK_DEFS}
      />,
    );

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    const backdrop = document.querySelector('.dashboard-modal-backdrop') as HTMLElement;
    fireEvent.click(backdrop);
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

describe('AnalyticsDashboard hooks safety across empty -> non-empty transitions', () => {
  const hiddenConfig = [{ id: 'metrics', visible: false, column: 'full' }];
  const visibleConfig = [{ id: 'metrics', visible: true, column: 'full' }];
  const mockData = {
    base_currency: 'EUR',
    stats: {
      total_spent_minor: -15000,
      total_income_minor: 50000,
      avg_receipt_minor: -3000,
      per_day_minor: -500,
      receipts_count: 5,
      positions_count: 10,
    },
    series: { day: [], week: [], month: [] },
    top_items: { expense: [], income: [], refund: [] },
    categories: [],
    subcategories: [],
    merchants: [],
    plans: { items: [], categories: [] },
    recurring_details: [],
    recurring_operations: [],
    receipts: [],
    options: { categories: [], merchants: [], accounts: [], currencies: [] },
  };

  it('transitions from all-blocks-hidden to visible blocks without conditional hook errors', () => {
    const sharedProps = {
      data: mockData,
      stats: mockData.stats,
      baseCurrency: 'EUR',
      fxRates: [],
      receiptGroups: [],
      onRenameReceiptGroup: vi.fn(),
      state: { period: 'd30', q: '', cats: new Set<string>(), merchants: new Set<string>(), accounts: new Set<string>(), currencies: new Set<string>() },
      onSetState: vi.fn(),
      blockFilters: { period: 'd30', q: '', accounts: [], currencies: [] },
      onUpdateBlockFilter: vi.fn(),
      blockDefs: ANALYTICS_BLOCK_DEFS,
      onResetConfig: vi.fn(),
      onOpenSettings: vi.fn(),
    };

    const { rerender } = render(<AnalyticsDashboard {...sharedProps} config={hiddenConfig} />);
    expect(screen.getByText(/All analytics blocks are hidden/i)).toBeInTheDocument();

    expect(() => {
      rerender(<AnalyticsDashboard {...sharedProps} config={visibleConfig} />);
    }).not.toThrow();

    expect(screen.getByText('Spent')).toBeInTheDocument();
  });
});
