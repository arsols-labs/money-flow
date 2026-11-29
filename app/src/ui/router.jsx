// Lightweight router adapter supporting both browser hash navigation (PWA)
// and in-memory state routing (sandboxed MCP App iframes).
import React, { createContext, useContext, useEffect, useMemo, useState } from 'react';

function normalizeHash(value) {
  if (typeof value !== 'string' || value === '' || value === '#') return '';
  if (value.startsWith('#')) return value;
  return value.startsWith('/') ? `#${value}` : `#/${value}`;
}

function readWindowHash() {
  if (typeof window === 'undefined' || !window.location) return '';
  return normalizeHash(window.location.hash);
}

/**
 * Creates a hash-backed router wired to `window.location.hash` and `hashchange`.
 */
export function createHashRouter() {
  const listeners = new Set();

  const subscribe = (listener) => {
    listeners.add(listener);
    if (typeof window !== 'undefined' && listeners.size === 1) {
      window.addEventListener('hashchange', notifyAll);
    }
    return () => {
      listeners.delete(listener);
      if (typeof window !== 'undefined' && listeners.size === 0) {
        window.removeEventListener('hashchange', notifyAll);
      }
    };
  };

  function notifyAll() {
    const current = readWindowHash();
    for (const listener of listeners) {
      listener(current);
    }
  }

  return {
    mode: 'hash',
    getHash: readWindowHash,
    navigate(nextHash) {
      const normalized = normalizeHash(nextHash);
      if (typeof window !== 'undefined' && window.location) {
        if (normalizeHash(window.location.hash) !== normalized) {
          window.location.hash = normalized;
          return;
        }
      }
      notifyAll();
    },
    replace(nextHash) {
      const normalized = normalizeHash(nextHash);
      if (typeof window !== 'undefined' && window.location) {
        if (typeof window.history?.replaceState === 'function') {
          const base = `${window.location.pathname}${window.location.search}`;
          window.history.replaceState(null, '', `${base}${normalized}`);
          notifyAll();
          return;
        }
        window.location.hash = normalized;
        return;
      }
      notifyAll();
    },
    subscribe,
  };
}

/**
 * Creates an isolated in-memory router that never reads or mutates `window.location`.
 *
 * @param {string} [initialHash]
 */
export function createMemoryRouter(initialHash = '') {
  let currentHash = normalizeHash(initialHash);
  const listeners = new Set();

  const update = (nextHash) => {
    const normalized = normalizeHash(nextHash);
    if (normalized === currentHash) return;
    currentHash = normalized;
    for (const listener of listeners) {
      listener(currentHash);
    }
  };

  return {
    mode: 'memory',
    getHash: () => currentHash,
    navigate: update,
    replace: update,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const defaultHashRouter = createHashRouter();
const RouterContext = createContext(null);

/**
 * @param {{ router?: ReturnType<typeof createHashRouter>, children?: React.ReactNode }} props
 */
export function RouterProvider({ router, children }) {
  const activeRouter = router ?? defaultHashRouter;
  const [hash, setHash] = useState(() => activeRouter.getHash());

  useEffect(() => {
    setHash(activeRouter.getHash());
    return activeRouter.subscribe(setHash);
  }, [activeRouter]);

  const value = useMemo(
    () => ({
      hash,
      mode: activeRouter.mode,
      navigate: activeRouter.navigate,
      replace: activeRouter.replace,
    }),
    [hash, activeRouter],
  );

  return <RouterContext.Provider value={value}>{children}</RouterContext.Provider>;
}

/**
 * Reads current route state (`hash`, `navigate`, `replace`, `mode`).
 * Falls back to `window.location.hash` + `hashchange` when called outside `<RouterProvider>`
 * so standalone unit-tested components continue to work without wrapper boilerplate.
 */
export function useRouter() {
  const ctx = useContext(RouterContext);
  const [fallbackHash, setFallbackHash] = useState(() => (ctx ? ctx.hash : defaultHashRouter.getHash()));

  useEffect(() => {
    if (ctx) return undefined;
    setFallbackHash(defaultHashRouter.getHash());
    return defaultHashRouter.subscribe(setFallbackHash);
  }, [ctx]);

  return useMemo(() => {
    if (ctx) return ctx;
    return {
      hash: fallbackHash,
      mode: defaultHashRouter.mode,
      navigate: defaultHashRouter.navigate,
      replace: defaultHashRouter.replace,
    };
  }, [ctx, fallbackHash]);
}
