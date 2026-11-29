// Safe storage helpers with transparent in-memory fallback for environments
// where localStorage is missing or throws SecurityError (e.g. Safari private mode
// or opaque-origin sandboxed MCP App iframes).

/**
 * Creates a Storage-compatible in-memory store backed by a Map.
 * @returns {Storage}
 */
export function createMemoryStorage() {
  /** @type {Map<string, string>} */
  const data = new Map();
  return /** @type {Storage} */ ({
    get length() {
      return data.size;
    },
    clear() {
      data.clear();
    },
    getItem(key) {
      const k = String(key);
      return data.has(k) ? /** @type {string} */ (data.get(k)) : null;
    },
    key(index) {
      return Array.from(data.keys())[index] ?? null;
    },
    removeItem(key) {
      data.delete(String(key));
    },
    setItem(key, value) {
      data.set(String(key), String(value));
    },
  });
}

const fallbackMemoryStorage = createMemoryStorage();

/**
 * Returns the browser localStorage if accessible, or an in-memory fallback.
 * When `explicitStorage` is passed explicitly (including `null` in tests),
 * that exact value is returned without falling back.
 *
 * @param {Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null | undefined} [explicitStorage]
 * @returns {Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null}
 */
export function getSafeStorage(explicitStorage) {
  if (explicitStorage !== undefined) return explicitStorage;
  try {
    const store = globalThis.localStorage;
    if (store && typeof store.getItem === 'function' && typeof store.setItem === 'function') {
      return store;
    }
  } catch {
    // Accessing globalThis.localStorage throws SecurityError in opaque-origin iframes.
  }
  return fallbackMemoryStorage;
}

/**
 * Reads an item safely. If reading from default `localStorage` throws, falls back
 * to the shared in-memory store; if an explicit storage throws, returns `null`.
 *
 * @param {string} key
 * @param {Pick<Storage, 'getItem'> | null | undefined} [explicitStorage]
 * @returns {string | null}
 */
export function readStorageItem(key, explicitStorage) {
  if (explicitStorage === null) return null;
  const store = getSafeStorage(explicitStorage);
  if (!store) return null;
  try {
    return store.getItem(key);
  } catch {
    if (explicitStorage === undefined && store !== fallbackMemoryStorage) {
      return fallbackMemoryStorage.getItem(key);
    }
    return null;
  }
}

/**
 * Writes an item safely. If writing to default `localStorage` throws, falls back
 * to the shared in-memory store; if an explicit storage throws, fails silently.
 *
 * @param {string} key
 * @param {string} value
 * @param {Pick<Storage, 'setItem'> | null | undefined} [explicitStorage]
 */
export function writeStorageItem(key, value, explicitStorage) {
  if (explicitStorage === null) return;
  const store = getSafeStorage(explicitStorage);
  if (!store) return;
  try {
    store.setItem(key, String(value));
  } catch {
    if (explicitStorage === undefined && store !== fallbackMemoryStorage) {
      fallbackMemoryStorage.setItem(key, String(value));
    }
  }
}

/**
 * Removes an item safely. If removing from default `localStorage` throws, falls back
 * to the shared in-memory store; if an explicit storage throws, fails silently.
 *
 * @param {string} key
 * @param {Pick<Storage, 'removeItem'> | null | undefined} [explicitStorage]
 */
export function removeStorageItem(key, explicitStorage) {
  if (explicitStorage === null) return;
  const store = getSafeStorage(explicitStorage);
  if (!store) return;
  try {
    store.removeItem(key);
  } catch {
    if (explicitStorage === undefined && store !== fallbackMemoryStorage) {
      fallbackMemoryStorage.removeItem(key);
    }
  }
}

/**
 * Resets the shared fallback in-memory storage (intended for tests).
 */
export function resetMemoryStorage() {
  fallbackMemoryStorage.clear();
}
