import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../src/ui/api.js';
import BackupSection from '../../src/ui/BackupSection.jsx';
import { RefreshProvider } from '../../src/ui/RefreshContext.jsx';
import ResetSection from '../../src/ui/ResetSection.jsx';

describe('BackupSection interactive flows', () => {
  beforeEach(() => {
    vi.spyOn(api, 'listPurchaseOrders').mockResolvedValue({ orders: [] });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-backup');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('exports backup JSON via api.exportBackup', async () => {
    const user = userEvent.setup();
    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL');
    const revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL');
    const anchorClickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click');
    const exportSpy = vi.spyOn(api, 'exportBackup').mockResolvedValue({
      format: 'money-flow-v2-backup',
      exported_at: '2026-11-25T00:00:00Z',
      tables: { accounts: [] },
    });

    render(
      <RefreshProvider>
        <BackupSection />
      </RefreshProvider>,
    );

    await user.click(screen.getByRole('button', { name: 'Download backup' }));
    await waitFor(() => {
      expect(exportSpy).toHaveBeenCalledTimes(1);
      expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
      expect(createObjectUrlSpy.mock.calls[0]?.[0]).toBeInstanceOf(Blob);
      expect(anchorClickSpy).toHaveBeenCalledTimes(1);
      expect(revokeObjectUrlSpy).toHaveBeenCalledWith('blob:mock-backup');
    });
  });

  it('rejects malformed backup JSON and confirms valid restore', async () => {
    const user = userEvent.setup();
    const importSpy = vi.spyOn(api, 'importBackup').mockResolvedValue({ ok: true });

    const { container } = render(
      <RefreshProvider>
        <BackupSection />
      </RefreshProvider>,
    );

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const badFile = new File(['not-json'], 'broken.json', { type: 'application/json' });
    fireEvent.change(fileInput, { target: { files: [badFile] } });
    expect(await screen.findByRole('alert')).toHaveTextContent(/not a Money Flow backup/i);

    const goodBackup = {
      format: 'money-flow-v2-backup',
      tables: { accounts: [{ id: 1, name: 'Cash' }] },
    };
    const goodFile = new File([JSON.stringify(goodBackup)], 'backup.json', { type: 'application/json' });
    fireEvent.change(fileInput, { target: { files: [goodFile] } });

    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(screen.getByText('backup.json')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Replace data' }));
    await waitFor(() => {
      expect(importSpy).toHaveBeenCalledWith(goodBackup, {});
    });
    expect(await screen.findByRole('status')).toHaveTextContent(/Backup restored/i);
  });
});

describe('ResetSection safety confirmation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps Reset confirm button disabled until exact RESET phrase is typed', async () => {
    const user = userEvent.setup();
    const resetSpy = vi.spyOn(api, 'resetData').mockResolvedValue({ ok: true });

    render(
      <RefreshProvider>
        <ResetSection />
      </RefreshProvider>,
    );

    await user.click(screen.getByRole('button', { name: 'Start from scratch' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    const confirmBtn = screen.getByRole('button', { name: 'Wipe data' });
    expect(confirmBtn).toBeDisabled();

    const phraseInput = screen.getByLabelText(/Type RESET to confirm/i);
    await user.type(phraseInput, 'reset');
    expect(confirmBtn).toBeDisabled();

    await user.clear(phraseInput);
    await user.type(phraseInput, 'RESET');
    expect(confirmBtn).toBeEnabled();

    await user.click(confirmBtn);
    await waitFor(() => {
      expect(resetSpy).toHaveBeenCalledTimes(1);
    });
  });
});
