/** Fiscal/verification URLs can exceed typical 2 KiB caps. */
export const RECEIPT_URL_MAX_LENGTH = 4096;

const GMAIL_SHORTHAND_RE = /^gmail:([A-Za-z0-9:_-]{6,128})$/i;
const GDRIVE_SHORTHAND_RE = /^(?:gdrive|drive):([A-Za-z0-9_-]{10,128})$/i;

/**
 * Accept only http(s) URLs so a stored value is safe to render as <a href>.
 * Empty/whitespace → null. Invalid protocol, unparseable string, or over-max
 * length → null (callers that need a 400 should distinguish before calling).
 */
export function parseHttpUrl(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (trimmed.length > RECEIPT_URL_MAX_LENGTH) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return trimmed;
  } catch {
    return null;
  }
}

/**
 * Normalizes a receipt or source document reference for storage and clickable UI links.
 * Accepts standard http(s) URLs unchanged, plus PII-free shorthands that expand to
 * canonical clickable URLs without passing email addresses:
 * - `gmail:<thread_or_message_id>` -> `https://mail.google.com/mail/#all/<id>`
 * - `gdrive:<file_id>` / `drive:<file_id>` -> `https://drive.google.com/file/d/<file_id>/view`
 */
export function normalizeReceiptUrl(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const gmailMatch = GMAIL_SHORTHAND_RE.exec(trimmed);
  if (gmailMatch) {
    return parseHttpUrl(`https://mail.google.com/mail/#all/${gmailMatch[1]}`);
  }
  const gdriveMatch = GDRIVE_SHORTHAND_RE.exec(trimmed);
  if (gdriveMatch) {
    return parseHttpUrl(`https://drive.google.com/file/d/${gdriveMatch[1]}/view`);
  }
  return parseHttpUrl(trimmed);
}
