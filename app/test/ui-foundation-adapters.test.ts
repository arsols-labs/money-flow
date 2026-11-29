import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  createMemoryStorage,
  getSafeStorage,
  readStorageItem,
  writeStorageItem,
  removeStorageItem,
  resetMemoryStorage,
} from '../src/ui/storage.js';
import {
  RouterProvider,
  createHashRouter,
  createMemoryRouter,
  useRouter,
} from '../src/ui/router.jsx';
import {
  setExternalLinkHandler,
  resetExternalLinkHandler,
  getExternalLinkHandler,
  openExternalLink,
  handleExternalLinkClick,
} from '../src/ui/externalLink.js';
import {
  api,
  httpApiTransport,
  setApiTransport,
  resetApiTransport,
  getApiTransport,
} from '../src/ui/api.js';
import { RefreshProvider } from '../src/ui/RefreshContext.jsx';
import Shell from '../src/ui/Shell.jsx';
import i18n from '../src/ui/i18n.js';

describe('storage adapter', () => {
  const originalLocalStorageDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');

  beforeEach(() => {
    resetMemoryStorage();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (originalLocalStorageDesc) {
      Object.defineProperty(globalThis, 'localStorage', originalLocalStorageDesc);
    } else {
      delete (globalThis as any).localStorage;
    }
    resetMemoryStorage();
  });

  it('reads, writes, and removes items from available localStorage', () => {
    const data: Record<string, string> = {};
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => (k in data ? data[k] : null),
      setItem: (k: string, v: string) => { data[k] = String(v); },
      removeItem: (k: string) => { delete data[k]; },
    });

    writeStorageItem('mf_theme', 'dark');
    expect(data.mf_theme).toBe('dark');
    expect(readStorageItem('mf_theme')).toBe('dark');
    removeStorageItem('mf_theme');
    expect(readStorageItem('mf_theme')).toBeNull();
  });

  it('falls back transparently to in-memory storage when localStorage getter throws SecurityError', () => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        throw new DOMException('Blocked in opaque-origin iframe', 'SecurityError');
      },
    });

    const store = getSafeStorage();
    expect(store).not.toBeNull();
    writeStorageItem('mf_lang', 'ru');
    expect(readStorageItem('mf_lang')).toBe('ru');
    removeStorageItem('mf_lang');
    expect(readStorageItem('mf_lang')).toBeNull();
  });

  it('falls back to in-memory storage when default localStorage methods throw', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('SecurityError'); },
      setItem: () => { throw new Error('SecurityError'); },
      removeItem: () => { throw new Error('SecurityError'); },
    });

    writeStorageItem('mf_test', 'val');
    expect(readStorageItem('mf_test')).toBe('val');
    removeStorageItem('mf_test');
    expect(readStorageItem('mf_test')).toBeNull();
  });

  it('preserves explicit null as a no-op storage and creates isolated memory stores', () => {
    expect(getSafeStorage(null)).toBeNull();
    writeStorageItem('k', 'v', null);
    expect(readStorageItem('k', null)).toBeNull();

    const mem = createMemoryStorage();
    mem.setItem('a', '1');
    expect(mem.getItem('a')).toBe('1');
    expect(mem.length).toBe(1);
    mem.removeItem('a');
    expect(mem.getItem('a')).toBeNull();
  });
});

function RouterProbe() {
  const { hash, mode } = useRouter();
  return React.createElement(
    'div',
    null,
    React.createElement('span', { 'data-testid': 'mode' }, mode),
    React.createElement('span', { 'data-testid': 'hash' }, hash),
  );
}

describe('router adapter', () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    await i18n.changeLanguage('en');
  });

  it('isolates memory router navigation and subscriptions without touching window.location', () => {
    const router = createMemoryRouter('#/pulse');
    expect(router.mode).toBe('memory');
    expect(router.getHash()).toBe('#/pulse');

    const observed: string[] = [];
    const unsubscribe = router.subscribe((next: string) => observed.push(next));

    router.navigate('#/analytics');
    router.replace('data/rates');
    expect(router.getHash()).toBe('#/data/rates');
    expect(observed).toEqual(['#/analytics', '#/data/rates']);

    unsubscribe();
    router.navigate('#/access');
    expect(observed).toEqual(['#/analytics', '#/data/rates']);

    const html = renderToStaticMarkup(
      React.createElement(
        RouterProvider,
        { router },
        React.createElement(RouterProbe),
      ),
    );
    expect(html).toContain('data-testid="mode">memory<');
    expect(html).toContain('data-testid="hash">#/access<');
  });

  it('drives Shell active tab via RouterProvider memory router', async () => {
    await i18n.changeLanguage('en');
    const router = createMemoryRouter('#/analytics');
    const html = renderToStaticMarkup(
      React.createElement(
        RouterProvider,
        { router },
        React.createElement(
          RefreshProvider,
          null,
          React.createElement(Shell, { theme: 'dark', setTheme: () => {} }),
        ),
      ),
    );
    expect(html).toContain('<h1>Analytics</h1>');
    expect(html).toContain('nav-rail-item--active');
  });

  it('reads and updates window.location.hash in hash router and outside RouterProvider', () => {
    const listeners = new Map<string, Set<() => void>>();
    const mockLocation = {
      pathname: '/',
      search: '',
      _hash: '#/access',
      get hash() {
        return this._hash;
      },
      set hash(val: string) {
        this._hash = val;
        for (const fn of listeners.get('hashchange') ?? []) fn();
      },
    };
    vi.stubGlobal('window', {
      location: mockLocation,
      history: {
        replaceState: (_s: unknown, _t: string, url: string) => {
          const idx = url.indexOf('#');
          mockLocation._hash = idx >= 0 ? url.slice(idx) : '';
        },
      },
      addEventListener: (type: string, fn: () => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        listeners.get(type)?.delete(fn);
      },
    });

    const hashRouter = createHashRouter();
    expect(hashRouter.mode).toBe('hash');
    expect(hashRouter.getHash()).toBe('#/access');

    const html = renderToStaticMarkup(React.createElement(RouterProbe));
    expect(html).toContain('data-testid="mode">hash<');
    expect(html).toContain('data-testid="hash">#/access<');

    hashRouter.navigate('#/data/accounts');
    expect(mockLocation.hash).toBe('#/data/accounts');

    hashRouter.replace('#/data/rates');
    expect(mockLocation.hash).toBe('#/data/rates');
  });
});

describe('externalLink adapter', () => {
  afterEach(() => {
    resetExternalLinkHandler();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('leaves native link click untouched when no custom handler is registered', () => {
    expect(getExternalLinkHandler()).toBeNull();
    const preventDefault = vi.fn();
    const handled = handleExternalLinkClick({ preventDefault }, 'https://example.com/receipt');
    expect(handled).toBe(false);
    expect(preventDefault).not.toHaveBeenCalled();

    const openMock = vi.fn(() => null);
    vi.stubGlobal('window', { open: openMock });
    expect(openExternalLink('https://example.com/receipt')).toBe(true);
    expect(openMock).toHaveBeenCalledWith('https://example.com/receipt', '_blank', 'noopener,noreferrer');
  });

  it('intercepts clicks and validates http(s) URLs when a custom handler is registered', () => {
    const custom = vi.fn();
    setExternalLinkHandler(custom);
    expect(getExternalLinkHandler()).toBe(custom);

    const preventDefault = vi.fn();
    expect(handleExternalLinkClick({ preventDefault }, 'https://app.example.com/#/access')).toBe(true);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(custom).toHaveBeenCalledWith('https://app.example.com/#/access');

    const badPrevent = vi.fn();
    expect(handleExternalLinkClick({ preventDefault: badPrevent }, 'javascript:alert(1)')).toBe(false);
    expect(badPrevent).toHaveBeenCalledTimes(1);
    expect(openExternalLink('javascript:alert(1)')).toBe(false);
    expect(custom).toHaveBeenCalledTimes(1);
  });
});

describe('api pluggable transport', () => {
  afterEach(() => {
    resetApiTransport();
    vi.restoreAllMocks();
  });

  it('uses httpApiTransport by default and supports partial override + reset', async () => {
    expect(getApiTransport()).toBe(httpApiTransport);

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ accounts: [{ id: 1 }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const httpRes = await api.listAccounts();
    expect(httpRes.accounts).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const customListAccounts = vi.fn().mockResolvedValue({ accounts: [{ id: 99 }] });
    setApiTransport({ listAccounts: customListAccounts });
    expect(getApiTransport()).not.toBe(httpApiTransport);

    const mcpRes = await api.listAccounts();
    expect(mcpRes.accounts[0].id).toBe(99);
    expect(customListAccounts).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const spy = vi.spyOn(api, 'listFxRates').mockResolvedValue({ rates: [] });
    await api.listFxRates();
    expect(spy).toHaveBeenCalledTimes(1);

    resetApiTransport();
    expect(getApiTransport()).toBe(httpApiTransport);
  });
});
