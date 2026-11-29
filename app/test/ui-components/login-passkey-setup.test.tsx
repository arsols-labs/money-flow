import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../src/ui/api.js';
import Login from '../../src/ui/Login.jsx';
import PasskeySetup from '../../src/ui/PasskeySetup.jsx';

describe('Login interactive states', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders Passkey sign-in when hasPasskeys=true and expands registration on link click', async () => {
    const user = userEvent.setup();
    render(<Login hasPasskeys onSuccess={vi.fn()} />);

    expect(screen.getByRole('button', { name: 'Sign in with passkey' })).toBeInTheDocument();
    expect(screen.queryByPlaceholderText('Setup token')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Register a passkey/i }));
    expect(screen.getByPlaceholderText('Setup token')).toBeInTheDocument();
  });

  it('shows demo notice and disables passkey registration when demoMode=true', () => {
    render(<Login hasPasskeys={false} demoMode onSuccess={vi.fn()} />);
    expect(screen.getByText(/Passkey enrollment is disabled on this public demo/i)).toBeInTheDocument();
    expect(screen.queryByPlaceholderText('Setup token')).not.toBeInTheDocument();
  });

  it('shows error banner when passkey loginOptions fails', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'loginOptions').mockRejectedValueOnce(new Error('Challenge failed'));

    render(<Login hasPasskeys onSuccess={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Sign in with passkey' }));

    await waitFor(() => {
      expect(screen.getByText('Challenge failed')).toBeInTheDocument();
    });
  });
});

describe('PasskeySetup token fragment vs query handling', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('consumes #token= from URL fragment and strips it from window.location', () => {
    window.history.replaceState(null, '', '/setup/passkey#token=secret-frag-123');
    render(<PasskeySetup />);

    expect(screen.getByPlaceholderText('Setup token')).toHaveValue('secret-frag-123');
    expect(window.location.hash).toBe('');
    expect(screen.getByText(/taken from the address fragment/i)).toBeInTheDocument();
  });

  it('ignores ?token= query parameter and shows warning hint', () => {
    window.history.replaceState(null, '', '/setup/passkey?token=leaked-query-token');
    render(<PasskeySetup />);

    expect(screen.getByPlaceholderText('Setup token')).toHaveValue('');
    expect(window.location.search).toBe('');
    expect(screen.getByText(/setup token in the address query is ignored/i)).toBeInTheDocument();
  });
});
