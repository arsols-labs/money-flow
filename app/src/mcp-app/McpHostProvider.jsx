// React context connecting Money Flow MCP Apps to any SEP-1865 host
// via @modelcontextprotocol/ext-apps.
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { applyDocumentTheme, useApp } from '@modelcontextprotocol/ext-apps/react-with-deps';
import { setExternalLinkHandler, resetExternalLinkHandler } from '../ui/externalLink';
import { applyDocumentLanguage, mapLocaleTag } from '../ui/language.js';

const McpHostContext = createContext(null);

function applySafeAreaVars(insets) {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const top = Number.isFinite(insets?.top) ? insets.top : 0;
  const right = Number.isFinite(insets?.right) ? insets.right : 0;
  const bottom = Number.isFinite(insets?.bottom) ? insets.bottom : 0;
  const left = Number.isFinite(insets?.left) ? insets.left : 0;
  root.style.setProperty('--mcp-safe-top', `${top}px`);
  root.style.setProperty('--mcp-safe-right', `${right}px`);
  root.style.setProperty('--mcp-safe-bottom', `${bottom}px`);
  root.style.setProperty('--mcp-safe-left', `${left}px`);
}

function applyHostBackgroundOnly(styles) {
  if (typeof document === 'undefined' || !styles?.variables) return;
  const bg = styles.variables['--color-background-primary'];
  if (typeof bg === 'string' && bg.trim()) {
    document.documentElement.style.setProperty('--mcp-host-bg', bg.trim());
  }
}

export function McpHostProvider({
  appInfo = { name: 'money-flow', version: '1.0.0' },
  capabilities = { availableDisplayModes: ['inline', 'fullscreen'] },
  autoResize = true,
  onLocaleChange,
  children,
}) {
  const [hostContext, setHostContext] = useState(undefined);
  const [hostCapabilities, setHostCapabilities] = useState(undefined);
  const [toolInput, setToolInput] = useState(undefined);
  const [toolResult, setToolResult] = useState(undefined);
  const [toolCancelled, setToolCancelled] = useState(undefined);
  const [themeOverride, setThemeOverride] = useState(null);
  const [localeOverride, setLocaleOverride] = useState(null);
  const onLocaleChangeRef = useRef(onLocaleChange);
  onLocaleChangeRef.current = onLocaleChange;

  const { app, isConnected, error } = useApp({
    appInfo,
    capabilities,
    autoResize,
    onAppCreated: (instance) => {
      instance.ontoolinput = (params) => {
        setToolInput(params?.arguments ?? {});
        setToolCancelled(undefined);
      };
      instance.ontoolresult = (result) => {
        setToolResult(result);
        setToolCancelled(undefined);
      };
      instance.ontoolcancelled = (params) => {
        setToolCancelled(params ?? { reason: 'cancelled' });
      };
      instance.onhostcontextchanged = (partialCtx) => {
        setHostContext((prev) => ({ ...(prev || {}), ...(partialCtx || {}) }));
        if (partialCtx?.theme === 'light' || partialCtx?.theme === 'dark') {
          setThemeOverride(null);
        }
        if (partialCtx?.locale) {
          setLocaleOverride(null);
        }
      };
    },
  });

  useEffect(() => {
    if (!app || !isConnected) return;
    setHostCapabilities(app.getHostCapabilities());
    const initialCtx = app.getHostContext();
    if (initialCtx) {
      setHostContext((prev) => ({ ...(initialCtx || {}), ...(prev || {}) }));
    }
  }, [app, isConnected]);

  const resolvedTheme = themeOverride ?? (hostContext?.theme === 'light' ? 'light' : 'dark');
  const resolvedLocale = useMemo(() => {
    if (localeOverride) return localeOverride;
    return mapLocaleTag(hostContext?.locale) ?? 'en';
  }, [localeOverride, hostContext?.locale]);

  useEffect(() => {
    applyDocumentTheme(resolvedTheme);
  }, [resolvedTheme]);

  useEffect(() => {
    applyDocumentLanguage(resolvedLocale);
    onLocaleChangeRef.current?.(resolvedLocale);
  }, [resolvedLocale]);

  useEffect(() => {
    applySafeAreaVars(hostContext?.safeAreaInsets);
    applyHostBackgroundOnly(hostContext?.styles);
  }, [hostContext?.safeAreaInsets, hostContext?.styles]);

  useEffect(() => {
    if (!app) return undefined;
    setExternalLinkHandler((url) => app.openLink({ url }));
    return () => {
      resetExternalLinkHandler();
    };
  }, [app]);

  const callServerTool = useCallback(
    async (name, args = {}) => {
      if (!app) {
        throw new Error('MCP App is not connected to a host yet');
      }
      return app.callServerTool({ name, arguments: args });
    },
    [app],
  );

  const openLink = useCallback(
    async (url) => {
      if (!app) {
        throw new Error('MCP App is not connected to a host yet');
      }
      return app.openLink({ url });
    },
    [app],
  );

  const requestDisplayMode = useCallback(
    async (mode) => {
      if (!app) {
        throw new Error('MCP App is not connected to a host yet');
      }
      const res = await app.requestDisplayMode({ mode });
      if (res?.mode) {
        setHostContext((prev) => ({ ...(prev || {}), displayMode: res.mode }));
      }
      return res;
    },
    [app],
  );

  const updateModelContext = useCallback(
    async (params) => {
      if (!app) {
        throw new Error('MCP App is not connected to a host yet');
      }
      return app.updateModelContext(params);
    },
    [app],
  );

  const sendMessage = useCallback(
    async (params) => {
      if (!app) {
        throw new Error('MCP App is not connected to a host yet');
      }
      return app.sendMessage(params);
    },
    [app],
  );

  const availableDisplayModes = useMemo(
    () => (Array.isArray(hostContext?.availableDisplayModes) ? hostContext.availableDisplayModes : ['inline']),
    [hostContext?.availableDisplayModes],
  );

  const value = useMemo(
    () => ({
      app,
      isConnected,
      error,
      hostContext,
      hostCapabilities,
      theme: resolvedTheme,
      setThemeOverride,
      locale: resolvedLocale,
      setLocaleOverride,
      displayMode: hostContext?.displayMode ?? 'inline',
      availableDisplayModes,
      toolInput,
      toolResult,
      toolCancelled,
      callServerTool,
      openLink,
      requestDisplayMode,
      updateModelContext,
      sendMessage,
    }),
    [
      app,
      isConnected,
      error,
      hostContext,
      hostCapabilities,
      resolvedTheme,
      resolvedLocale,
      availableDisplayModes,
      toolInput,
      toolResult,
      toolCancelled,
      callServerTool,
      openLink,
      requestDisplayMode,
      updateModelContext,
      sendMessage,
    ],
  );

  return <McpHostContext.Provider value={value}>{children}</McpHostContext.Provider>;
}

export function useMcpHost() {
  const ctx = useContext(McpHostContext);
  if (!ctx) {
    throw new Error('useMcpHost must be used inside <McpHostProvider>');
  }
  return ctx;
}
