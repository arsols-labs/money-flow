import React from 'react';
import { ExternalLink, Shield, DatabaseZap, DatabaseBackup } from 'lucide-react';
import { handleExternalLinkClick } from '../ui/externalLink';

/**
 * Validates and normalizes an external PWA origin string so only safe
 * http(s) origins without embedded credentials are accepted.
 */
export function normalizeAppOrigin(rawOrigin) {
  if (typeof rawOrigin !== 'string') return null;
  const trimmed = rawOrigin.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (parsed.username || parsed.password) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function buildPwaExternalUrl(hash, appOrigin) {
  const origin = normalizeAppOrigin(appOrigin);
  if (!origin) return null;
  const cleanHash = String(hash || '').startsWith('#') ? hash : `#${hash || '/'}`;
  return `${origin}/${cleanHash}`;
}

export function McpExternalLinkCard({
  kind = 'access',
  title,
  description,
  ctaLabel,
  hash = '#/access',
  appOrigin = null,
  testId = 'mcp-external-card',
}) {
  const cleanHash = String(hash || '').startsWith('#') ? hash : `#${hash || '/'}`;
  const url = buildPwaExternalUrl(cleanHash, appOrigin);
  const Icon = kind === 'data' ? DatabaseZap : kind === 'backup' ? DatabaseBackup : Shield;

  return (
    <section className="mcp-external-card" data-testid={testId}>
      <div className="mcp-external-card-head">
        <div className="mcp-external-card-icon" aria-hidden="true">
          <Icon size={18} strokeWidth={1.9} />
        </div>
        <h2>{title}</h2>
      </div>
      <p>{description}</p>
      <div className="mcp-external-card-url">{url ?? cleanHash}</div>
      {url && (
        <div className="mcp-external-card-actions">
          <a
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            className="btn-primary mcp-external-link-btn"
            data-testid={`${testId}-link`}
            onClick={(e) => handleExternalLinkClick(e, url)}
          >
            <span>{ctaLabel}</span>
            <ExternalLink size={15} strokeWidth={2} aria-hidden="true" />
          </a>
        </div>
      )}
    </section>
  );
}
