import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import i18n from '../ui/i18n';
import '../ui/styles.css';
import './mcp-app.css';
import { McpHostProvider, useMcpHost } from './McpHostProvider';
import { createMcpAppTransport, createMcpRpcClient } from './McpAppTransport';
import { resetApiTransport, setApiTransport } from '../ui/api';
import { resetConfirmHandler, setConfirmHandler } from '../ui/confirmDialog';
import { applyRuntimeConfigPayload } from '../ui/runtimeConfig';
import { RefreshProvider, useRefresh } from '../ui/RefreshContext';
import { RouterProvider, createMemoryRouter, useRouter } from '../ui/router';
import { SectionSkeleton } from '../ui/components';
import { periodToDateRange } from '../ui/Analytics';
import { loadAnalyticsFilters, saveAnalyticsFilters } from '../ui/analyticsLayout';
import { mapLocaleTag } from '../ui/language.js';
import {
  AiContextProvider,
  canUseAiContext,
  canUseAiMessage,
} from '../ui/aiContext';
import { McpShell } from './McpShell';

function sanitizeToolAnalyticsInput(input) {
  if (!input || typeof input !== 'object') return {};
  const out = {};
  for (const key of ['start_date', 'end_date', 'q']) {
    if (typeof input[key] === 'string' && input[key].trim().length > 0) {
      out[key] = input[key];
    }
  }
  for (const key of ['cats', 'merchants', 'accounts', 'currencies']) {
    if (Array.isArray(input[key]) && input[key].length > 0) {
      out[key] = input[key];
    }
  }
  return out;
}

function seedBootstrapCache(rpcClient, sc, onAppOrigin) {
  if (!sc || typeof sc !== 'object') return;
  if (typeof sc.app_origin === 'string' && sc.app_origin.trim()) {
    onAppOrigin?.(sc.app_origin);
  }
  if (sc.runtime_config) {
    applyRuntimeConfigPayload(sc.runtime_config);
    rpcClient.seedCache('config_runtime_get', {}, sc.runtime_config);
  }
  if (sc.settings) rpcClient.seedCache('settings_get', {}, sc.settings);
  if (sc.accounts) rpcClient.seedCache('accounts_list', {}, sc.accounts);
  if (sc.fx_rates) rpcClient.seedCache('fx_rates_list', {}, sc.fx_rates);
  if (sc.cron_schedule) rpcClient.seedCache('cron_schedule_get', {}, sc.cron_schedule);
}

function hydrateDomainListToolResult(rpcClient, sc, toolInput) {
  if (!sc || typeof sc !== 'object') return null;
  if (Array.isArray(sc.operations)) {
    rpcClient.seedCache('operations_list', {}, sc);
    if (toolInput && typeof toolInput === 'object') {
      const clean = {};
      if (typeof toolInput.limit === 'number') clean.limit = toolInput.limit;
      if (typeof toolInput.offset === 'number') clean.offset = toolInput.offset;
      if (typeof toolInput.q === 'string' && toolInput.q.trim()) clean.q = toolInput.q.trim();
      if (toolInput.has_receipt) clean.has_receipt = true;
      rpcClient.seedCache('operations_list', clean, sc);
    }
    return '#/data/operations';
  }
  if (Array.isArray(sc.accounts) && !Array.isArray(sc.series) && !sc.runtime_config) {
    rpcClient.seedCache('accounts_list', {}, sc);
    return '#/data/accounts';
  }
  if (Array.isArray(sc.planned_items)) {
    rpcClient.seedCache('planned_items_list', {}, sc);
    return '#/data/planned';
  }
  if (Array.isArray(sc.recurring_items)) {
    rpcClient.seedCache('recurring_items_list', {}, sc);
    return '#/data/recurring';
  }
  if (Array.isArray(sc.rates) && !sc.runtime_config) {
    rpcClient.seedCache('fx_rates_list', {}, sc);
    return '#/data/rates';
  }
  if (Array.isArray(sc.orders)) {
    rpcClient.seedCache('purchase_orders_list', {}, sc);
    return '#/data/receipts';
  }
  if (Array.isArray(sc.groups)) {
    rpcClient.seedCache('receipt_groups_list', {}, sc);
    return '#/data/receipts';
  }
  if (Array.isArray(sc.rule_sets)) {
    rpcClient.seedCache('rule_sets_list', {}, sc);
    return '#/data/rules';
  }
  if (Array.isArray(sc.templates)) {
    rpcClient.seedCache('template_list', {}, sc);
    return '#/data/import';
  }
  return null;
}

function McpAppRoot() {
  const {
    isConnected,
    error,
    locale,
    hostContext,
    hostCapabilities,
    callServerTool,
    updateModelContext,
    sendMessage,
    toolInput,
    toolResult,
  } = useMcpHost();
  const { navigate } = useRouter();
  const refresh = useRefresh();

  const [hydrated, setHydrated] = useState(false);
  const [appOrigin, setAppOrigin] = useState(null);
  const [pendingWriteConfirm, setPendingWriteConfirm] = useState(null);
  const pendingWriteResolverRef = useRef(null);
  const hydratedKeyRef = useRef(null);
  const loadedLocalesRef = useRef(new Set(['en']));
  const inflightLocalesRef = useRef(new Map());

  const requestWriteConfirmation = useCallback((req) => new Promise((resolve) => {
    pendingWriteResolverRef.current = resolve;
    setPendingWriteConfirm({
      tool: req.tool,
      description: req.description,
      args: req.args,
      destructive: Boolean(req.destructive),
      onConfirm: req.onConfirm,
      busy: false,
      error: null,
    });
  }), []);

  const handleConfirmWrite = useCallback(async () => {
    if (!pendingWriteConfirm || pendingWriteConfirm.busy) return;
    setPendingWriteConfirm((prev) => (prev ? { ...prev, busy: true, error: null } : null));
    try {
      const result = await pendingWriteConfirm.onConfirm();
      const resolve = pendingWriteResolverRef.current;
      pendingWriteResolverRef.current = null;
      setPendingWriteConfirm(null);
      if (resolve) resolve({ confirmed: true, result });
    } catch (err) {
      setPendingWriteConfirm((prev) => (prev
        ? {
            ...prev,
            busy: false,
            error: err instanceof Error ? err.message : String(err),
          }
        : null));
    }
  }, [pendingWriteConfirm]);

  const handleCancelWrite = useCallback(() => {
    if (pendingWriteConfirm?.busy) return;
    const resolve = pendingWriteResolverRef.current;
    pendingWriteResolverRef.current = null;
    setPendingWriteConfirm(null);
    if (resolve) resolve({ cancelled: true });
  }, [pendingWriteConfirm]);

  const rpcClient = useMemo(
    () =>
      createMcpRpcClient({
        callServerTool,
      }),
    [callServerTool],
  );
  const transport = useMemo(
    () => createMcpAppTransport(rpcClient, { requestWriteConfirmation }),
    [requestWriteConfirmation, rpcClient],
  );

  // Install the MCP RPC transport and sandboxed confirm handler synchronously before child effects run.
  setApiTransport(transport);
  useEffect(() => {
    setApiTransport(transport);
    setConfirmHandler(() => true);
    return () => {
      resetApiTransport();
      resetConfirmHandler();
    };
  }, [transport]);

  const ensureLocaleLoaded = useCallback(
    async (rawTag) => {
      const target = mapLocaleTag(rawTag) ?? 'en';
      if (target === 'en' || loadedLocalesRef.current.has(target)) {
        if (i18n.language !== target) {
          await i18n.changeLanguage(target);
        }
        return target;
      }
      if (!isConnected) return 'en';

      let pending = inflightLocalesRef.current.get(target);
      if (!pending) {
        pending = rpcClient
          .callRead('app_locale_get', { locale: target })
          .then((res) => {
            const resolved = mapLocaleTag(res?.locale) ?? target;
            if (res?.messages && typeof res.messages === 'object') {
              i18n.addResourceBundle(resolved, 'translation', res.messages, true, true);
              loadedLocalesRef.current.add(resolved);
            }
            return resolved;
          })
          .finally(() => {
            inflightLocalesRef.current.delete(target);
          });
        inflightLocalesRef.current.set(target, pending);
      }

      const resolved = await pending;
      await i18n.changeLanguage(resolved);
      i18n.emit('languageChanged', resolved);
      return resolved;
    },
    [isConnected, rpcClient],
  );

  // Sync manual LanguageDropdown changes to lazy worker loader.
  useEffect(() => {
    const onLangChanged = (lng) => {
      const norm = mapLocaleTag(lng) ?? 'en';
      if (norm !== 'en' && !loadedLocalesRef.current.has(norm) && isConnected) {
        void ensureLocaleLoaded(norm);
      }
    };
    i18n.on('languageChanged', onLangChanged);
    return () => {
      i18n.off('languageChanged', onLangChanged);
    };
  }, [ensureLocaleLoaded, isConnected]);

  // Sync hostContext.locale whenever connected host locale changes.
  useEffect(() => {
    if (!isConnected) return;
    void ensureLocaleLoaded(locale);
  }, [ensureLocaleLoaded, isConnected, locale]);

  // Hydrate initial state from ontoolresult or fallback to app_bootstrap.
  useEffect(() => {
    if (!isConnected) return;
    let cancelled = false;

    const sc = toolResult?.structuredContent;
    if (sc && typeof sc === 'object' && !sc.error) {
      const listRoute = hydrateDomainListToolResult(rpcClient, sc, toolInput);
      const resultSignature = JSON.stringify([
        sc.tab ?? null,
        listRoute,
        sc.runtime_config ? 1 : 0,
        sc.forecast ? 1 : 0,
        sc.analytics ? 1 : 0,
        sc.series ? 1 : 0,
        sc.stats ? 1 : 0,
      ]);
      if (hydratedKeyRef.current === resultSignature) return;
      hydratedKeyRef.current = resultSignature;

      (async () => {
        try {
          await ensureLocaleLoaded(locale);

          if (sc.runtime_config) {
            seedBootstrapCache(rpcClient, sc, setAppOrigin);
            if (sc.forecast) {
              rpcClient.seedCache('forecast_get', {}, sc.forecast);
              if (toolInput?.days !== undefined) {
                rpcClient.seedCache('forecast_get', { days: toolInput.days }, sc.forecast);
              }
            }
            if (sc.analytics) {
              rpcClient.seedCache('analytics_get', {}, sc.analytics);
              const d30 = periodToDateRange('d30');
              if (d30.start_date && d30.end_date) {
                rpcClient.seedCache(
                  'analytics_get',
                  { start_date: d30.start_date, end_date: d30.end_date },
                  sc.analytics,
                );
              }
            }
            navigate(`#/${sc.tab || 'pulse'}`);
          } else if (Array.isArray(sc.series) && Array.isArray(sc.accounts)) {
            rpcClient.seedCache('forecast_get', {}, sc);
            if (toolInput?.days !== undefined) {
              rpcClient.seedCache('forecast_get', { days: toolInput.days }, sc);
            }
            navigate('#/pulse');
            const boot = await rpcClient.callRead('app_bootstrap', {});
            seedBootstrapCache(rpcClient, boot, setAppOrigin);
          } else if (sc.stats && Array.isArray(sc.categories)) {
            const sanitizedInput = sanitizeToolAnalyticsInput(toolInput);
            rpcClient.seedCache('analytics_get', sanitizedInput, sc);
            rpcClient.seedCache('analytics_get', {}, sc);
            if (!sanitizedInput.start_date && !sanitizedInput.end_date) {
              saveAnalyticsFilters({ ...loadAnalyticsFilters(), period: 'all' });
            }
            navigate('#/analytics');
            const boot = await rpcClient.callRead('app_bootstrap', {});
            seedBootstrapCache(rpcClient, boot, setAppOrigin);
          } else if (listRoute) {
            navigate(listRoute);
            const boot = await rpcClient.callRead('app_bootstrap', {});
            seedBootstrapCache(rpcClient, boot, setAppOrigin);
          }
        } catch {
          // Shell renders retryable error states inside screens on failure.
        } finally {
          if (!cancelled) setHydrated(true);
        }
      })();

      return () => {
        cancelled = true;
      };
    }

    // Standalone sidebar / "+" launch with no ontoolresult: wait briefly for host tool-result,
    // then run app_bootstrap({ include_forecast: true }).
    if (hydratedKeyRef.current !== null) return;
    const timer = setTimeout(() => {
      if (cancelled || hydratedKeyRef.current !== null) return;
      hydratedKeyRef.current = 'standalone-bootstrap';
      (async () => {
        try {
          await ensureLocaleLoaded(locale);
          const boot = await rpcClient.callRead('app_bootstrap', { include_forecast: true });
          seedBootstrapCache(rpcClient, boot, setAppOrigin);
          if (boot?.forecast) {
            rpcClient.seedCache('forecast_get', {}, boot.forecast);
          }
        } catch {
          // Fall through so Shell/Pulse render cleanly.
        } finally {
          if (!cancelled) setHydrated(true);
        }
      })();
    }, 60);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [ensureLocaleLoaded, isConnected, locale, navigate, rpcClient, toolInput, toolResult]);

  const handleManualRefresh = useCallback(() => {
    rpcClient.clearCache();
    refresh();
  }, [refresh, rpcClient]);

  const aiValue = useMemo(() => ({
    canSendContext: canUseAiContext(hostCapabilities, hostContext),
    canSendMessage: canUseAiMessage(hostCapabilities, hostContext),
    sendContext: async (text) => updateModelContext({ content: [{ type: 'text', text }] }),
    askAssistant: async (text) => sendMessage({ role: 'user', content: [{ type: 'text', text }] }),
  }), [hostCapabilities, hostContext, sendMessage, updateModelContext]);

  if (error) {
    return (
      <div className="app mcp-app-root">
        <div className="container">
          <div className="card" data-testid="mcp-connect-error">
            <p className="error-text">{error.message}</p>
          </div>
        </div>
      </div>
    );
  }

  if (!isConnected || !hydrated) {
    return (
      <div className="app mcp-app-root" data-testid="mcp-app-loading">
        <div className="container" style={{ paddingTop: 24 }}>
          <SectionSkeleton cards={4} />
        </div>
      </div>
    );
  }

  return (
    <AiContextProvider value={aiValue}>
      <McpShell
        appOrigin={appOrigin}
        onManualRefresh={handleManualRefresh}
        pendingWriteConfirm={pendingWriteConfirm}
        onConfirmWrite={handleConfirmWrite}
        onCancelWrite={handleCancelWrite}
      />
    </AiContextProvider>
  );
}

const memoryRouter = createMemoryRouter('#/pulse');

createRoot(document.getElementById('root')).render(
  <McpHostProvider appInfo={{ name: 'money-flow', version: '1.0.0' }}>
    <RouterProvider router={memoryRouter}>
      <RefreshProvider>
        <McpAppRoot />
      </RefreshProvider>
    </RouterProvider>
  </McpHostProvider>,
);
