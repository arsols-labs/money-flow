import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../src/ui/api.js';
import CronScheduleSection from '../../src/ui/CronScheduleSection.jsx';
import McpAccess from '../../src/ui/McpAccess.jsx';
import { RefreshProvider } from '../../src/ui/RefreshContext.jsx';

describe('CronScheduleSection interactive validation and save', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('validates timezone, submits updated schedule, and renders demo notice when demoMode=true', async () => {
    const user = userEvent.setup();
    const updatedSchedule = {
      timezone: 'Europe/Berlin',
      fx_auto_update_hour: 4,
      recurring_auto_skip_hour: 6,
    };
    const updateSpy = vi.spyOn(api, 'updateCronSchedule').mockResolvedValue(updatedSchedule);
    const onScheduleUpdated = vi.fn();

    const schedule = {
      timezone: 'UTC',
      fx_auto_update_hour: 2,
      recurring_auto_skip_hour: 2,
      jobs: { fx_refresh: { last_run_local_date: null }, recurring_auto_skip: { last_run_local_date: null } },
    } as any;

    render(
      <CronScheduleSection
        demoMode
        schedule={schedule}
        onScheduleUpdated={onScheduleUpdated}
      />,
    );

    expect(screen.getByText(/Demo mode: background cron execution is disabled/i)).toBeInTheDocument();

    const tzInput = screen.getByLabelText(/Timezone/i);
    await user.clear(tzInput);
    await user.type(tzInput, 'Mars/Olympus');
    await user.click(screen.getByRole('button', { name: /Save schedule/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/timezone|IANA/i);
    expect(updateSpy).not.toHaveBeenCalled();

    await user.clear(tzInput);
    await user.type(tzInput, 'Europe/Berlin');
    await user.selectOptions(screen.getByLabelText(/FX auto-refresh hour/i), '4');
    await user.selectOptions(screen.getByLabelText(/Recurring auto-skip hour/i), '6');
    await user.click(screen.getByRole('button', { name: /Save schedule/i }));

    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith(updatedSchedule);
    });
    expect(onScheduleUpdated).toHaveBeenCalledWith(updatedSchedule);
  });
});

describe('McpAccess client creation and audit search', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('filters audit log entries and creates a new OAuth MCP client', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'listPasskeys').mockResolvedValue({ credentials: [] });
    vi.spyOn(api, 'getMcpAccess').mockResolvedValue({
      clients: [
        {
          id: 'c1',
          name: 'Claude Desktop',
          client_host: 'localhost',
          tokens: [{ id: 't1', scopes: ['read'], created_at: '2026-11-01T10:00:00Z' }],
        },
      ],
    });
    vi.spyOn(api, 'getMcpAudit').mockResolvedValue({
      logs: [
        { id: 1, created_at: '2026-11-01T10:01:00Z', client_id: 'c1', client_name: 'Claude Desktop', tool_name: 'forecast_get', status: 'ok', result_summary: 'Forecast loaded' },
        { id: 2, created_at: '2026-11-01T10:02:00Z', client_id: 'c1', client_name: 'Claude Desktop', tool_name: 'operation_add', status: 'error', result_summary: 'Invalid amount' },
      ],
      total: 2,
    });
    const createClientSpy = vi.spyOn(api, 'createMcpClient').mockResolvedValue({
      clientId: 'new-cid',
      clientSecret: 'new-csecret',
      clientName: 'Cursor Agent',
      authorize_url: 'https://example.com/authorize',
    });

    render(
      <RefreshProvider>
        <McpAccess />
      </RefreshProvider>,
    );

    expect((await screen.findAllByText('Claude Desktop')).length).toBeGreaterThan(0);

    // Filter audit log by search text
    const searchInput = screen.getByLabelText('Search log');
    await user.type(searchInput, 'forecast_get');
    expect(screen.getByText('Forecast loaded')).toBeInTheDocument();
    expect(screen.queryByText('Invalid amount')).not.toBeInTheDocument();

    // Open Connect app modal and create client
    await user.click(screen.getAllByRole('button', { name: 'Connect' })[0]);
    await user.type(screen.getByLabelText(/App name/i), 'Cursor Agent');
    await user.click(screen.getByRole('button', { name: 'Issue credentials' }));

    await waitFor(() => {
      expect(createClientSpy).toHaveBeenCalledWith({ name: 'Cursor Agent' });
    });
    expect(await screen.findByText('new-cid')).toBeInTheDocument();
    expect(screen.getByText('new-csecret')).toBeInTheDocument();
  });
});
