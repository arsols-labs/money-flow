import { describe, expect, it } from 'vitest';
import {
  analyzeOperationReceiptHygiene,
  extractHttpUrlFromText,
  freeTextReferencesOrderId,
} from '../src/shared/receipt-hygiene';
import type { FiscalFormatPayload, OrderHintPayload, ResolvedRuleEntry } from '../src/shared/rules/types';

const SERBIAN_FISCAL_FORMAT: FiscalFormatPayload = {
  id: 'srb-purs',
  label: 'Serbia eFiskalizacija',
  canonical_scheme: 'https',
  canonical_host: 'suf.purs.gov.rs',
  allowed_hosts: ['suf.purs.gov.rs'],
  allow_subdomains: true,
  allowed_ports: [443],
  canonical_path: '/v/',
  query_param: 'vl',
  pfr_in_text_pattern: '[A-Z0-9]{8}-[A-Z0-9]{8}-\\d+',
  pfr_canonical_uppercase: true,
  vl_token_pattern: '[A-Za-z0-9_-]{8,}',
  vl_base64_scan: true,
  default_currency: 'RSD',
};

const WOLT_ORDER_HINT: ResolvedRuleEntry<OrderHintPayload> = {
  set: {
    id: 1,
    domain: 'order_hints',
    scope_country: 'SHARED',
    scope_locale: 'all',
    set_key: 'default',
    version: 1,
    state: 'active',
    priority: 100,
    allow_shared_fallback: 1,
    label: 'Order hints',
    description: null,
    effective_from: null,
    effective_to: null,
    provenance_source: 'api',
    provenance_actor: null,
    revision: 1,
    activated_at: '2026-01-01T00:00:00Z',
    retired_at: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  },
  specificity: 1,
  entry: {
    id: 1,
    rule_set_id: 1,
    entry_key: 'wolt-order',
    priority: 100,
    enabled: 1,
    match_field: 'any',
    match_type: 'regex_safe',
    pattern: '\\bwolt\\s+order\\s+([0-9a-f]{24})\\b',
    payload_json: '{}',
    meta_json: null,
    revision: 1,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  },
  payload: {
    label: 'Wolt order',
    case_sensitive: false,
    token_group: 1,
    uppercase: false,
  },
};

describe('shared receipt hygiene analyzer', () => {
  it('returns [] for transfers and clean operations without mutating input', () => {
    const clean = {
      kind: 'expense',
      item: 'Milk 1L (молоко)',
      comment: 'Weekly groceries',
      receipt_url: 'https://suf.purs.gov.rs/v/?vl=abc',
      fiscal_receipt_id: 'ABCDEFGH-12345678-900',
    };
    const snapshot = { ...clean };
    expect(analyzeOperationReceiptHygiene(clean, [SERBIAN_FISCAL_FORMAT])).toEqual([]);
    expect(clean).toEqual(snapshot);

    expect(
      analyzeOperationReceiptHygiene(
        {
          kind: 'transfer_out',
          item: 'ABCDEFGH-12345678-900 https://suf.purs.gov.rs/v/?vl=token',
          fiscal_receipt_id: null,
          receipt_url: null,
        },
        [SERBIAN_FISCAL_FORMAT],
      ),
    ).toEqual([]);
  });

  it('emits PFR_EXTRACTABLE_FROM_URL and suggested_patch when receipt_url encodes a PFR', () => {
    const warnings = analyzeOperationReceiptHygiene(
      {
        kind: 'expense',
        item: 'Groceries',
        receipt_url: 'https://suf.purs.gov.rs/v/?vl=ABCDEFGH-12345678-111',
        fiscal_receipt_id: null,
      },
      [SERBIAN_FISCAL_FORMAT],
    );
    expect(warnings).toEqual([
      expect.objectContaining({
        code: 'PFR_EXTRACTABLE_FROM_URL',
        field: 'receipt_url',
        suggested_patch: { fiscal_receipt_id: 'ABCDEFGH-12345678-111' },
      }),
    ]);
  });

  it('emits FISCAL_URL_WITHOUT_PFR when URL matches a fiscal host with opaque vl token', () => {
    const warnings = analyzeOperationReceiptHygiene(
      {
        kind: 'expense',
        item: 'Groceries',
        receipt_url: 'https://suf.purs.gov.rs/v/?vl=OpaqueTokenValue123456',
        fiscal_receipt_id: null,
      },
      [SERBIAN_FISCAL_FORMAT],
    );
    expect(warnings).toEqual([
      expect.objectContaining({
        code: 'FISCAL_URL_WITHOUT_PFR',
        field: 'fiscal_receipt_id',
      }),
    ]);
    expect(warnings[0]?.suggested_patch).toBeUndefined();
  });

  it('emits PFR_IN_FREE_TEXT and URL_IN_FREE_TEXT with clean suggested_patch without mutating fields', () => {
    const input = {
      kind: 'expense',
      item: 'Coffee ПФР ABCDEFGH-12345678-42',
      comment: 'Receipt link: https://suf.purs.gov.rs/v/?vl=Token12345678.',
      receipt_url: null,
      fiscal_receipt_id: null,
    };
    const warnings = analyzeOperationReceiptHygiene(input, [SERBIAN_FISCAL_FORMAT]);
    expect(warnings.map((w) => [w.code, w.field, w.suggested_patch])).toEqual([
      ['PFR_IN_FREE_TEXT', 'item', { fiscal_receipt_id: 'ABCDEFGH-12345678-42' }],
      ['URL_IN_FREE_TEXT', 'comment', { receipt_url: 'https://suf.purs.gov.rs/v/?vl=Token12345678' }],
    ]);
    expect(input.fiscal_receipt_id).toBeNull();
    expect(input.receipt_url).toBeNull();
  });

  it('extractHttpUrlFromText validates protocols and strips trailing punctuation', () => {
    expect(extractHttpUrlFromText('(see https://example.com/r?id=1).')).toBe('https://example.com/r?id=1');
    expect(extractHttpUrlFromText('javascript:alert(1)')).toBeNull();
  });

  it('freeTextReferencesOrderId matches configured order_hints or long provider order IDs', () => {
    expect(
      freeTextReferencesOrderId(
        ['Wolt weight adjustment', 'Wolt order 6b05c7f151a9839487bdede8'],
        '6b05c7f151a9839487bdede8',
        [WOLT_ORDER_HINT],
      ),
    ).toBe(true);
    expect(
      freeTextReferencesOrderId(
        ['Weight diff for order 6b05c7f151a9839487bdede8'],
        '6b05c7f151a9839487bdede8',
        [],
      ),
    ).toBe(true);
    expect(freeTextReferencesOrderId(['Short id 12'], '12', [])).toBe(false);
  });
});
