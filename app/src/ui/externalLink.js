// Pluggable external link opener so sandboxed MCP App iframes can delegate
// navigation to `app.openLink({ url })` while the PWA keeps native browser links.
import { parseHttpUrl } from '../shared/http-url';

/** @type {((url: string) => void | Promise<unknown>) | null} */
let externalLinkHandler = null;

/**
 * Registers a custom external link handler (pass `null` to clear).
 * @param {((url: string) => void | Promise<unknown>) | null} handler
 */
export function setExternalLinkHandler(handler) {
  if (handler !== null && typeof handler !== 'function') {
    throw new TypeError('External link handler must be a function or null');
  }
  externalLinkHandler = handler;
}

export function resetExternalLinkHandler() {
  externalLinkHandler = null;
}

export function getExternalLinkHandler() {
  return externalLinkHandler;
}

/**
 * Opens an external http(s) URL through the registered handler if present,
 * or falls back to `window.open(..., '_blank', 'noopener,noreferrer')`.
 *
 * @param {unknown} url
 * @returns {boolean} true if a valid URL was dispatched
 */
export function openExternalLink(url) {
  if (typeof url !== 'string') return false;
  const href = parseHttpUrl(url);
  if (!href) return false;

  if (externalLinkHandler) {
    externalLinkHandler(href);
    return true;
  }

  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    window.open(href, '_blank', 'noopener,noreferrer');
    return true;
  }
  return false;
}

/**
 * Click handler for `<a target="_blank" ...>` elements.
 * When no custom handler is set (normal PWA), leaves native browser link
 * navigation untouched; when a custom handler is registered (MCP App),
 * prevents default navigation and routes the validated URL to the handler.
 *
 * @param {Event | { preventDefault?: () => void } | null | undefined} event
 * @param {unknown} url
 * @returns {boolean} true if handled via custom handler
 */
export function handleExternalLinkClick(event, url) {
  if (!externalLinkHandler) return false;
  if (event && typeof event.preventDefault === 'function') {
    event.preventDefault();
  }
  if (typeof url !== 'string') return false;
  const href = parseHttpUrl(url);
  if (!href) return false;
  externalLinkHandler(href);
  return true;
}
