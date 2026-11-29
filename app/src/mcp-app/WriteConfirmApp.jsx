import React, { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Moon, ShieldAlert, Sun, XCircle } from 'lucide-react';
import { useMcpHost } from './McpHostProvider';
import {
  resolveConfirmButtonLabel,
  resolveWriteConfirmHint,
  tWriteConfirm,
} from './write-confirm-locales.js';

const HIDDEN_PARAM_KEYS = new Set(['requestState', 'idempotency_key', 'auto_confirm']);
const MAX_PARAM_VALUE_LEN = 160;

function formatParamValue(value) {
  if (value === null) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  let text;
  if (typeof value === 'string') {
    text = value;
  } else {
    try {
      text = JSON.stringify(value);
    } catch {
      text = String(value);
    }
  }
  if (text.length > MAX_PARAM_VALUE_LEN) {
    return `${text.slice(0, MAX_PARAM_VALUE_LEN - 1)}…`;
  }
  return text;
}

/**
 * Extracts sanitized `[key, formattedValue]` pairs for MRTR preview cards,
 * redacting internal confirmation/idempotency tokens.
 *
 * @param {unknown} args
 * @returns {Array<[string, string]>}
 */
export function extractPreviewParams(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return [];
  const entries = [];
  for (const [key, value] of Object.entries(args)) {
    if (HIDDEN_PARAM_KEYS.has(key) || value === undefined) continue;
    entries.push([key, formatParamValue(value)]);
  }
  return entries;
}

export function WriteConfirmApp() {
  const {
    isConnected,
    error: hostError,
    hostCapabilities,
    theme,
    setThemeOverride,
    locale,
    toolInput,
    toolResult,
    toolCancelled,
    callServerTool,
    updateModelContext,
  } = useMcpHost();

  const [pending, setPending] = useState(null);
  const [displayMeta, setDisplayMeta] = useState(null);
  const [status, setStatus] = useState('idle');
  const [statusMessage, setStatusMessage] = useState('');

  useEffect(() => {
    const sc = toolResult?.structuredContent;
    if (!sc || typeof sc !== 'object') return;
    if (sc.requestState && sc.written === false) {
      setPending(sc);
      setDisplayMeta({
        tool: sc.tool || '',
        description: sc.description || '',
        arguments: sc.arguments ?? toolInput ?? {},
      });
      setStatus('pending');
      setStatusMessage('');
      return;
    }
    if (sc.written === true) {
      setPending(null);
      setDisplayMeta((prev) => ({
        tool: sc.tool || prev?.tool || '',
        description: sc.description || prev?.description || '',
        arguments: sc.arguments ?? prev?.arguments ?? toolInput ?? {},
      }));
      setStatus('confirmed');
      setStatusMessage('');
    }
  }, [toolResult, toolInput]);

  useEffect(() => {
    if (toolCancelled === undefined) return;
    setPending(null);
    setStatus('cancelled');
    setStatusMessage('');
  }, [toolCancelled]);

  const lang = locale || 'en';
  const activeTool = pending?.tool || displayMeta?.tool || '';
  const description = displayMeta?.description || '';
  const previewParams = extractPreviewParams(pending?.arguments ?? displayMeta?.arguments ?? toolInput);

  const canSubmit = Boolean(isConnected && pending?.requestState && (status === 'pending' || status === 'error'));
  const canCancel = Boolean(pending?.requestState && (status === 'pending' || status === 'error'));

  const handleConfirm = async () => {
    if (!canSubmit || !pending) return;
    setStatus('submitting');
    setStatusMessage(tWriteConfirm(lang, 'confirm.sending'));
    try {
      const res = await callServerTool(pending.tool, {
        ...(pending.arguments || {}),
        requestState: pending.requestState,
        idempotency_key: pending.idempotency_key,
      });
      if (res?.isError || res?.structuredContent?.written !== true) {
        const msg =
          res?.structuredContent?.error ||
          res?.content?.[0]?.text ||
          tWriteConfirm(lang, 'confirm.notConfirmed');
        throw new Error(msg);
      }
      setPending(null);
      setStatus('confirmed');
      setStatusMessage(tWriteConfirm(lang, 'confirm.done'));
    } catch (err) {
      setStatus('error');
      setStatusMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCancel = async () => {
    if (!canCancel) return;
    const cancelledTool = pending?.tool || '';
    setPending(null);
    setStatus('cancelled');
    setStatusMessage(tWriteConfirm(lang, 'confirm.cancelled'));
    if (hostCapabilities?.updateModelContext) {
      try {
        await updateModelContext({
          content: [
            {
              type: 'text',
              text: `User cancelled pending write confirmation for ${cancelledTool || 'write tool'}.`,
            },
          ],
        });
      } catch {
        // Optional host context update failure must never re-enable or block cancellation.
      }
    }
  };

  let badgeKey = 'confirm.notWritten';
  let badgeClass = 'wc-badge';
  let BadgeIcon = ShieldAlert;
  if (status === 'confirmed') {
    badgeKey = 'confirm.written';
    badgeClass = 'wc-badge wc-badge--confirmed';
    BadgeIcon = CheckCircle2;
  } else if (status === 'cancelled') {
    badgeKey = 'confirm.cancelledBadge';
    badgeClass = 'wc-badge wc-badge--cancelled';
    BadgeIcon = XCircle;
  } else if (status === 'error' || hostError) {
    badgeKey = 'confirm.errorBadge';
    badgeClass = 'wc-badge wc-badge--error';
    BadgeIcon = AlertTriangle;
  } else if (status === 'idle') {
    badgeClass = 'wc-badge wc-badge--idle';
  }

  const effectiveStatusText = hostError
    ? hostError.message
    : statusMessage ||
      (status === 'confirmed'
        ? tWriteConfirm(lang, 'confirm.done')
        : status === 'cancelled'
          ? tWriteConfirm(lang, 'confirm.cancelled')
          : '');

  const statusTone =
    status === 'confirmed'
      ? 'wc-status wc-status--ok'
      : status === 'error' || hostError
        ? 'wc-status wc-status--err'
        : 'wc-status wc-status--muted';

  return (
    <div className="wc-shell" data-app="write-confirm" data-testid="write-confirm-root" data-status={status}>
      <section className="wc-card" aria-label={tWriteConfirm(lang, 'confirm.title')}>
        <header className="wc-head">
          <div className="wc-head-left">
            <span className={badgeClass} data-testid="wc-badge">
              <BadgeIcon size={13} strokeWidth={2} aria-hidden="true" />
              <span>{tWriteConfirm(lang, badgeKey)}</span>
            </span>
            {activeTool && (
              <span className="wc-tool-chip" data-testid="wc-tool" title={tWriteConfirm(lang, 'confirm.actionLabel')}>
                {activeTool}
              </span>
            )}
          </div>
          <button
            type="button"
            className="wc-theme-btn"
            data-testid="wc-theme-toggle"
            aria-label={tWriteConfirm(lang, 'confirm.themeToggle')}
            title={tWriteConfirm(lang, 'confirm.themeToggle')}
            onClick={() => setThemeOverride(theme === 'dark' ? 'light' : 'dark')}
          >
            {theme === 'dark' ? <Sun size={15} strokeWidth={1.9} /> : <Moon size={15} strokeWidth={1.9} />}
          </button>
        </header>

        <p className="wc-desc" data-testid="wc-desc">
          {description || (status === 'idle' ? tWriteConfirm(lang, 'confirm.noRequest') : tWriteConfirm(lang, 'confirm.prompt'))}
        </p>

        {previewParams.length > 0 && (
          <div className="wc-params" data-testid="wc-params" aria-label={tWriteConfirm(lang, 'confirm.detailsLabel')}>
            {previewParams.map(([key, val]) => (
              <React.Fragment key={key}>
                <span className="wc-param-key">{key}</span>
                <span className="wc-param-val">{val}</span>
              </React.Fragment>
            ))}
          </div>
        )}

        <p className="wc-hint" data-testid="wc-hint">
          {resolveWriteConfirmHint(lang, activeTool)}
        </p>

        <div className="wc-actions">
          <button
            type="button"
            className="wc-btn wc-btn-primary"
            data-testid="wc-confirm-btn"
            disabled={!canSubmit}
            onClick={handleConfirm}
          >
            {resolveConfirmButtonLabel(lang, activeTool)}
          </button>
          <button
            type="button"
            className="wc-btn wc-btn-secondary"
            data-testid="wc-cancel-btn"
            disabled={!canCancel}
            onClick={handleCancel}
          >
            {tWriteConfirm(lang, 'confirm.cancel')}
          </button>
        </div>

        <p
          className={statusTone}
          data-testid="wc-status"
          role="status"
          aria-live="polite"
          data-connected={isConnected ? 'true' : 'false'}
        >
          {effectiveStatusText || (isConnected ? '' : 'connecting')}
        </p>
      </section>
    </div>
  );
}
