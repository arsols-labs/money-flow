import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { compactComment, ReceiptUrlLink } from '../src/ui/ReceiptUrlLink.jsx';
import { normalizeReceiptUrl, parseHttpUrl } from '../src/shared/http-url';
import i18n from '../src/ui/i18n.js';

describe('parseHttpUrl / normalizeReceiptUrl / ReceiptUrlLink', () => {
  it('accepts http(s) and rejects javascript:', () => {
    expect(parseHttpUrl(' https://suf.purs.gov.rs/v/?vl=abc ')).toBe('https://suf.purs.gov.rs/v/?vl=abc');
    expect(parseHttpUrl('http://example.com/fiscal')).toBe('http://example.com/fiscal');
    expect(parseHttpUrl('javascript:alert(1)')).toBeNull();
    expect(parseHttpUrl('data:text/html,hi')).toBeNull();
    expect(parseHttpUrl('')).toBeNull();
  });

  it('expands PII-free gmail: and gdrive:/drive: receipt shorthands into clickable https URLs', () => {
    expect(normalizeReceiptUrl('gmail:thread-f:1882927809449213418')).toBe(
      'https://mail.google.com/mail/#all/thread-f:1882927809449213418',
    );
    expect(normalizeReceiptUrl('  GMAIL:1a2180ddd3ecbdea  ')).toBe(
      'https://mail.google.com/mail/#all/1a2180ddd3ecbdea',
    );
    expect(normalizeReceiptUrl('gdrive:1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms')).toBe(
      'https://drive.google.com/file/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/view',
    );
    expect(normalizeReceiptUrl('drive:1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms')).toBe(
      'https://drive.google.com/file/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/view',
    );
    expect(normalizeReceiptUrl('https://mail.google.com/mail/#all/thread-f:1882927809449213418')).toBe(
      'https://mail.google.com/mail/#all/thread-f:1882927809449213418',
    );
    // Reject malformed, short, traversal, query, or email-bearing shorthands
    expect(normalizeReceiptUrl('gmail:abc')).toBeNull();
    expect(normalizeReceiptUrl('gmail:../etc/passwd')).toBeNull();
    expect(normalizeReceiptUrl('gmail:user@example.com')).toBeNull();
    expect(normalizeReceiptUrl('gmail:1a2180ddd3ecbdea?authuser=a@b.c')).toBeNull();
    expect(normalizeReceiptUrl('gdrive:short')).toBeNull();
    expect(normalizeReceiptUrl('gdrive:1BxiMVs0XRA5nFMd/edit')).toBeNull();
    expect(normalizeReceiptUrl('javascript:alert(1)')).toBeNull();
  });

  it('draws a short i18n label, not the URL itself', () => {
    const url = 'https://suf.purs.gov.rs/v/?vl=' + 'A'.repeat(120);
    const html = renderToStaticMarkup(React.createElement(ReceiptUrlLink, { url }));
    expect(html).toContain(`>${i18n.t('common.link')}</a>`);
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain(`href="${url}"`);
    expect(html).not.toMatch(new RegExp(`>[^<]*${url.slice(0, 40)}`));
  });

  it('renders nothing for a dangerous or empty URL', () => {
    expect(renderToStaticMarkup(React.createElement(ReceiptUrlLink, { url: 'javascript:alert(1)' }))).toBe('');
    expect(renderToStaticMarkup(React.createElement(ReceiptUrlLink, { url: '' }))).toBe('');
  });

  it('truncates a long comment in the meta line', () => {
    expect(compactComment('  коротко  ')).toBe('коротко');
    expect(compactComment('x'.repeat(90)).endsWith('…')).toBe(true);
    expect(compactComment('x'.repeat(90)).length).toBe(80);
  });
});
