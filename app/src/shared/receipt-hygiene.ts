import { extractExpenseOrderTokens } from './booking-guards';
import {
  findFiscalIdInText,
  identityFromReceiptUrl,
  matchFiscalFormatForUrl,
  normalizeFiscalReceiptId,
} from './fiscal-identity';
import { parseHttpUrl } from './http-url';
import type { FiscalFormatPayload, OrderHintPayload, ResolvedRuleEntry } from './rules/types';

export type ReceiptHygieneWarningCode =
  | 'PFR_IN_FREE_TEXT'
  | 'URL_IN_FREE_TEXT'
  | 'PFR_EXTRACTABLE_FROM_URL'
  | 'FISCAL_URL_WITHOUT_PFR';

export interface ReceiptHygieneWarning {
  code: ReceiptHygieneWarningCode;
  field: 'item' | 'comment' | 'receipt_url' | 'fiscal_receipt_id';
  message: string;
  suggested_patch?: {
    fiscal_receipt_id?: string;
    receipt_url?: string;
  };
}

export interface OperationHygieneInput {
  kind?: string | null;
  item?: string | null;
  comment?: string | null;
  receipt_url?: string | null;
  fiscal_receipt_id?: string | null;
}

const HTTP_URL_RE = /https?:\/\/[^\s<>"]+/iu;
const TRAILING_PUNCTUATION_RE = /[),.;:\]}]+$/u;

/** Extract the first valid HTTP(S) URL from free text, or return null. */
export function extractHttpUrlFromText(text: string | null | undefined): string | null {
  if (!text) return null;
  const match = text.slice(0, 4096).match(HTTP_URL_RE);
  if (!match?.[0]) return null;
  const cleaned = match[0].replace(TRAILING_PUNCTUATION_RE, '');
  return parseHttpUrl(cleaned);
}

function unwrapFiscalFormats(
  formats: ReadonlyArray<FiscalFormatPayload | ResolvedRuleEntry<FiscalFormatPayload>>,
): FiscalFormatPayload[] {
  return formats.map((entry) => ('payload' in entry ? entry.payload : entry));
}

/**
 * Inspect an operation for misplaced or missing fiscal metadata without mutating input.
 * Returns advisory warnings with optional `suggested_patch` objects for explicit caller confirmation.
 */
export function analyzeOperationReceiptHygiene(
  input: OperationHygieneInput,
  fiscalFormats: ReadonlyArray<FiscalFormatPayload | ResolvedRuleEntry<FiscalFormatPayload>> = [],
): ReceiptHygieneWarning[] {
  if (input.kind === 'transfer_out' || input.kind === 'transfer_in') return [];

  const formats = unwrapFiscalFormats(fiscalFormats);
  const warnings: ReceiptHygieneWarning[] = [];
  const hasPfr = Boolean(normalizeFiscalReceiptId(input.fiscal_receipt_id));
  const hasUrl = Boolean(input.receipt_url?.trim());

  if (!hasPfr && hasUrl) {
    const resolved = identityFromReceiptUrl(input.receipt_url, formats);
    if (resolved?.kind === 'pfr') {
      warnings.push({
        code: 'PFR_EXTRACTABLE_FROM_URL',
        field: 'receipt_url',
        message: `Fiscal receipt ID ${resolved.value} can be extracted from receipt_url into fiscal_receipt_id.`,
        suggested_patch: { fiscal_receipt_id: resolved.value },
      });
    } else if (matchFiscalFormatForUrl(input.receipt_url, formats)) {
      warnings.push({
        code: 'FISCAL_URL_WITHOUT_PFR',
        field: 'fiscal_receipt_id',
        message: 'receipt_url matches a fiscal verification host, but fiscal_receipt_id is not set.',
      });
    }
  }

  if (!hasPfr) {
    for (const field of ['item', 'comment'] as const) {
      const value = input[field];
      if (!value) continue;
      for (const format of formats) {
        const extracted = findFiscalIdInText(value, format);
        if (extracted) {
          warnings.push({
            code: 'PFR_IN_FREE_TEXT',
            field,
            message: `Field "${field}" contains fiscal receipt ID ${extracted}; store it in fiscal_receipt_id instead of free text.`,
            suggested_patch: { fiscal_receipt_id: extracted },
          });
          break;
        }
      }
    }
  }

  if (!hasUrl) {
    for (const field of ['item', 'comment'] as const) {
      const value = input[field];
      if (!value) continue;
      const url = extractHttpUrlFromText(value);
      if (url) {
        warnings.push({
          code: 'URL_IN_FREE_TEXT',
          field,
          message: `Field "${field}" contains a receipt URL; store it in receipt_url instead of free text.`,
          suggested_patch: { receipt_url: url },
        });
      }
    }
  }

  return warnings;
}

/** Check whether free text references a provider order using pre-extracted lowercase tokens. */
export function freeTextReferencesOrderIdWithTokens(
  parts: Array<string | null | undefined>,
  extractedLowerTokens: ReadonlySet<string>,
  providerOrderId: string,
): boolean {
  const target = providerOrderId.trim().toLowerCase();
  if (!target) return false;
  if (extractedLowerTokens.has(target)) return true;
  if (target.length >= 6) {
    return parts.some((part) => (part ?? '').toLowerCase().includes(target));
  }
  return false;
}

/** Check whether free text references a provider order via configured order_hints or a long order ID. */
export function freeTextReferencesOrderId(
  parts: Array<string | null | undefined>,
  providerOrderId: string,
  orderHints: ReadonlyArray<ResolvedRuleEntry<OrderHintPayload>> = [],
): boolean {
  const extracted = new Set(extractExpenseOrderTokens(parts, orderHints).map((token) => token.toLowerCase()));
  return freeTextReferencesOrderIdWithTokens(parts, extracted, providerOrderId);
}
