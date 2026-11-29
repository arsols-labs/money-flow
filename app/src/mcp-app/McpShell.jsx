import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Activity,
  ChartPie,
  DatabaseZap,
  Shield,
  ShieldAlert,
  AlertTriangle,
  RefreshCw,
  SlidersHorizontal,
  Maximize2,
  Minimize2,
} from 'lucide-react';
import {
  ThemeDropdown,
  LanguageDropdown,
  BaseCurrencyDropdown,
  buildCurrencyOptions,
} from '../ui/components';
import { api } from '../ui/api';
import { useRouter } from '../ui/router';
import { useRefresh, useRefreshNonce } from '../ui/RefreshContext';
import { hasRequiredCurrencyConfig, loadRuntimeConfig, useRuntimeConfig } from '../ui/runtimeConfig';
import Analytics from '../ui/Analytics';
import Data from '../ui/Data';
import Pulse from '../ui/Pulse';
import { useMcpHost } from './McpHostProvider';
import { McpExternalLinkCard } from './McpExternalLinkCard';

export const MCP_TABS = [
  { key: 'pulse', hash: '#/pulse', titleKey: 'shell.tabs.pulse', icon: Activity },
  { key: 'analytics', hash: '#/analytics', titleKey: 'shell.tabs.analytics', icon: ChartPie },
  { key: 'data', hash: '#/data', titleKey: 'shell.tabs.data', icon: DatabaseZap },
  { key: 'access', hash: '#/access', titleKey: 'shell.tabs.access', icon: Shield },
];

export function mcpTabFromHash(hash) {
  const h = String(hash || '');
  if (h.startsWith('#/analytics')) return 'analytics';
  if (h.startsWith('#/data') || h.startsWith('#/settings')) return 'data';
  if (h.startsWith('#/access')) return 'access';
  return 'pulse';
}

function McpBrandMark() {
  return (
    <svg className="mcp-brand-svg" viewBox="0 0 32 32" fill="none" aria-hidden="true">
      <rect x="2" y="2" width="28" height="28" rx="8" stroke="currentColor" strokeWidth="2" />
      <path
        d="M7 20C10.5 14 13.5 14 16 17C18.5 20 21.5 19 25 11"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function McpWriteConfirmModal({ pending, onConfirm, onCancel }) {
  const { t } = useTranslation();

  useEffect(() => {
    if (!pending || pending.busy) return undefined;
    const onKey = (e) => {
      if (e.key === 'Escape') onCancel();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [pending, onCancel]);

  if (!pending) return null;

  return (
    <div
      className="mcp-confirm-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="mcp-write-confirm-title"
      data-testid="mcp-write-confirm-modal"
      onClick={pending.busy ? undefined : onCancel}
    >
      <div className="mcp-confirm-dialog" onClick={(e) => e.stopPropagation()}>
        <h3 id="mcp-write-confirm-title" style={{ display: 'flex', alignItems: 'center', gap: 8, color: pending.destructive ? 'var(--danger)' : 'var(--text)' }}>
          {pending.destructive && <AlertTriangle size={16} />}
          <span>{pending.tool || t('common.confirm', { defaultValue: 'Confirm' })}</span>
        </h3>
        <p>{pending.description}</p>
        {pending.error && (
          <p className="form-error" role="alert" style={{ color: 'var(--danger)' }}>{pending.error}</p>
        )}
        <div className="mcp-confirm-actions">
          <button
            type="button"
            className="btn-secondary"
            data-testid="mcp-write-confirm-cancel"
            disabled={pending.busy}
            onClick={onCancel}
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className={pending.destructive ? 'btn-danger' : 'btn-primary'}
            data-testid="mcp-write-confirm-submit"
            disabled={pending.busy}
            onClick={onConfirm}
          >
            {pending.busy
              ? t('common.saving')
              : (pending.destructive
                ? t('common.delete', { defaultValue: 'Confirm' })
                : t('common.save'))}
          </button>
        </div>
      </div>
    </div>
  );
}

export function McpShell({
  appOrigin = null,
  onManualRefresh,
  pendingWriteConfirm = null,
  onConfirmWrite,
  onCancelWrite,
}) {
  const { t, i18n } = useTranslation();
  const refresh = useRefresh();
  const refreshNonce = useRefreshNonce();
  const runtimeConfig = useRuntimeConfig();
  const needsCurrencySetup =
    runtimeConfig.loaded && !runtimeConfig.error && !hasRequiredCurrencyConfig(runtimeConfig);
  const { hash, navigate } = useRouter();
  const tab = mcpTabFromHash(hash);

  const {
    theme,
    setThemeOverride,
    displayMode,
    availableDisplayModes,
    requestDisplayMode,
  } = useMcpHost();

  const [themeChoice, setThemeChoice] = useState('system');
  const [baseCurrency, setBaseCurrency] = useState(null);
  const [currencyOptions, setCurrencyOptions] = useState([]);
  const [pulseCustomizing, setPulseCustomizing] = useState(false);
  const [analyticsCustomizing, setAnalyticsCustomizing] = useState(false);
  const [dataCustomizing, setDataCustomizing] = useState(false);

  useEffect(() => {
    let cancelled = false;
    loadRuntimeConfig({ locale: i18n.resolvedLanguage || i18n.language || 'en' });
    Promise.all([api.getSettings(), api.listAccounts()])
      .then(([settings, accRes]) => {
        if (cancelled) return;
        const current = settings?.base_currency ?? null;
        const options = buildCurrencyOptions(accRes?.accounts, current);
        setBaseCurrency(current);
        setCurrencyOptions(options);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [refreshNonce, i18n.resolvedLanguage, i18n.language]);

  const handleThemeChange = (next) => {
    setThemeChoice(next);
    if (next === 'light' || next === 'dark') {
      setThemeOverride(next);
    } else {
      setThemeOverride(null);
    }
  };

  const handleBaseCurrencySelect = async (code) => {
    if (!code || code === baseCurrency) return;
    try {
      const res = await api.putSetting('base_currency', code);
      if (res?.written === true || res?.settings) {
        setBaseCurrency(code);
        if (onManualRefresh) onManualRefresh();
        else refresh();
      }
    } catch {
      // Cancelled or rejected inside the confirmation modal.
    }
  };

  const activeTab = MCP_TABS.find((item) => item.key === tab) ?? MCP_TABS[0];
  const goTo = (item) => {
    navigate(item.hash);
  };

  const appbarRef = useRef(null);
  const syncAppbarHeight = useCallback(() => {
    const el = appbarRef.current;
    if (!el || typeof document === 'undefined') return;
    document.documentElement.style.setProperty('--appbar-h', `${Math.round(el.offsetHeight)}px`);
  }, []);

  useEffect(() => {
    syncAppbarHeight();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', syncAppbarHeight);
      return () => window.removeEventListener('resize', syncAppbarHeight);
    }
    const ro = new ResizeObserver(syncAppbarHeight);
    if (appbarRef.current) ro.observe(appbarRef.current);
    return () => ro.disconnect();
  }, [syncAppbarHeight, tab]);

  const canFullscreen = availableDisplayModes.includes('fullscreen');
  const handleRefresh = () => {
    if (onManualRefresh) onManualRefresh();
    else refresh();
  };

  return (
    <div className="app mcp-app-root" data-testid="mcp-app-shell" data-theme-resolved={theme}>
      <div className="app-shell">
        <aside className="nav-rail" aria-label={t('shell.nav.main')}>
          <a
            href="#/pulse"
            className="nav-rail-brand"
            title="Money Flow"
            onClick={(e) => {
              e.preventDefault();
              goTo(MCP_TABS[0]);
            }}
          >
            <div className="nav-rail-logo" aria-hidden="true">
              <McpBrandMark />
            </div>
          </a>

          <nav className="nav-rail-items">
            {MCP_TABS.map((navTab) => {
              const Icon = navTab.icon;
              const isActive = tab === navTab.key;
              const title = t(navTab.titleKey);
              return (
                <button
                  key={navTab.key}
                  type="button"
                  className={`nav-rail-item ${isActive ? 'nav-rail-item--active' : ''}`}
                  data-testid={`mcp-nav-${navTab.key}`}
                  onClick={() => goTo(navTab)}
                  aria-current={isActive ? 'page' : undefined}
                  title={title}
                >
                  <div className="nav-rail-icon-wrapper">
                    <Icon size={20} />
                  </div>
                  <span className="nav-rail-label">{title}</span>
                </button>
              );
            })}
          </nav>
        </aside>

        <div className="app-main">
          <div className="container">
            <div className="appbar" ref={appbarRef}>
              <header className="topbar">
                <h1 data-testid="mcp-shell-heading">{t(activeTab.titleKey)}</h1>
                <div className="topbar-actions">
                  {currencyOptions.length > 0 && (
                    <BaseCurrencyDropdown
                      currencies={currencyOptions}
                      value={baseCurrency}
                      onChange={handleBaseCurrencySelect}
                    />
                  )}
                  <button
                    type="button"
                    className="topbar-btn topbar-btn--icon"
                    data-testid="mcp-refresh-btn"
                    onClick={handleRefresh}
                    title={t('shell.refresh')}
                    aria-label={t('shell.refreshAll')}
                  >
                    <RefreshCw size={15} />
                  </button>
                  {activeTab.key === 'pulse' && (
                    <button
                      type="button"
                      className="topbar-btn topbar-btn--icon"
                      onClick={() => setPulseCustomizing(true)}
                      title={t('shell.settings.pulse')}
                      aria-label={t('shell.settings.pulse')}
                    >
                      <SlidersHorizontal size={15} />
                    </button>
                  )}
                  {activeTab.key === 'analytics' && (
                    <button
                      type="button"
                      className="topbar-btn topbar-btn--icon"
                      onClick={() => setAnalyticsCustomizing(true)}
                      title={t('shell.settings.analytics')}
                      aria-label={t('shell.settings.analytics')}
                    >
                      <SlidersHorizontal size={15} />
                    </button>
                  )}
                  {activeTab.key === 'data' && (
                    <button
                      type="button"
                      className="topbar-btn topbar-btn--icon"
                      onClick={() => setDataCustomizing(true)}
                      title={t('shell.settings.data')}
                      aria-label={t('shell.settings.data')}
                    >
                      <SlidersHorizontal size={15} />
                    </button>
                  )}
                  {canFullscreen && (
                    <button
                      type="button"
                      className="topbar-btn topbar-btn--icon"
                      data-testid="mcp-fullscreen-btn"
                      onClick={() => requestDisplayMode(displayMode === 'fullscreen' ? 'inline' : 'fullscreen')}
                      title={displayMode === 'fullscreen'
                        ? t('mcp.exitFullscreen', { defaultValue: 'Exit fullscreen' })
                        : t('mcp.fullscreen', { defaultValue: 'Fullscreen' })}
                      aria-label={displayMode === 'fullscreen'
                        ? t('mcp.exitFullscreen', { defaultValue: 'Exit fullscreen' })
                        : t('mcp.fullscreen', { defaultValue: 'Fullscreen' })}
                    >
                      {displayMode === 'fullscreen' ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
                    </button>
                  )}
                  <LanguageDropdown />
                  <ThemeDropdown theme={themeChoice} onChange={handleThemeChange} />
                </div>
              </header>
            </div>

            {needsCurrencySetup && (
              <div className="banner banner--warning" role="status">
                <ShieldAlert size={16} />
                <div className="banner-body">
                  <strong>{t('onboarding.bannerTitle')}</strong>{' '}
                  <span>{t('onboarding.bannerBody')}</span>
                </div>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => navigate('#/data')}
                >
                  {t('onboarding.openSettings')}
                </button>
              </div>
            )}

            {activeTab.key === 'pulse' && (
              <Pulse
                isCustomizing={pulseCustomizing}
                onCustomizingChange={setPulseCustomizing}
              />
            )}
            {activeTab.key === 'analytics' && (
              <Analytics
                isCustomizing={analyticsCustomizing}
                onCustomizingChange={setAnalyticsCustomizing}
              />
            )}
            {activeTab.key === 'data' && (
              <Data
                isCustomizing={dataCustomizing}
                onCustomizingChange={setDataCustomizing}
                backupSection={
                  <section className="backup-section" id="data-backup">
                    <McpExternalLinkCard
                      kind="backup"
                      title={t('data.backup.title', { defaultValue: 'Backup' })}
                      description={t('mcp.backupBridgeDescription', {
                        defaultValue:
                          'Full-ledger backup export and restore stay strictly in the Money Flow web application for security.',
                      })}
                      ctaLabel={t('mcp.openWebAppBackup', { defaultValue: 'Open Backup in Money Flow' })}
                      hash="#/data/backup"
                      appOrigin={appOrigin}
                      testId="mcp-backup-external"
                    />
                  </section>
                }
              />
            )}
            {activeTab.key === 'access' && (
              <McpExternalLinkCard
                kind="access"
                title={t('shell.tabs.access')}
                description={t('mcp.accessBridgeDescription', {
                  defaultValue:
                    'Passkeys, OAuth clients, tokens, and audit logs are restricted to the authenticated web application for security.',
                })}
                ctaLabel={t('mcp.openWebAppAccess', { defaultValue: 'Open Access in Money Flow' })}
                hash="#/access"
                appOrigin={appOrigin}
                testId="mcp-access-external"
              />
            )}
          </div>
        </div>

        <nav className="bottom-nav" aria-label={t('shell.nav.mobile')}>
          {MCP_TABS.map((navTab) => {
            const Icon = navTab.icon;
            const isActive = tab === navTab.key;
            return (
              <button
                key={navTab.key}
                type="button"
                className={`bottom-nav-item ${isActive ? 'bottom-nav-item--active' : ''}`}
                data-testid={`mcp-bottom-nav-${navTab.key}`}
                onClick={() => goTo(navTab)}
                aria-current={isActive ? 'page' : undefined}
              >
                <div className="bottom-nav-icon-wrapper">
                  <Icon size={20} />
                </div>
                <span className="bottom-nav-label">{t(navTab.titleKey)}</span>
              </button>
            );
          })}
        </nav>
      </div>

      <McpWriteConfirmModal
        pending={pendingWriteConfirm}
        onConfirm={onConfirmWrite}
        onCancel={onCancelWrite}
      />
    </div>
  );
}
