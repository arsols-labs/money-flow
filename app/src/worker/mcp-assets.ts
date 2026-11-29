import type { Env } from './types';

/** SEP-1865 / Antigravity maximum size for a `ui://` HTML resource (10 MiB). */
export const MCP_APP_MAX_BYTES = 10 * 1024 * 1024;

export interface AntigravityEntrypoint {
  type: 'aux_pane' | 'global';
  title: string;
}

export interface McpAppResourceMetaOptions {
  prefersBorder?: boolean;
  resourceDomains?: string[];
}

export interface McpToolUiMetaOptions {
  resourceUri: string;
  visibility?: Array<'model' | 'app'>;
  entrypoints?: AntigravityEntrypoint[];
}

/**
 * Reads a compiled single-file MCP App HTML bundle from Cloudflare `ASSETS`.
 * Rejects missing, empty, or oversized (> 10 MiB) payloads.
 */
export async function readMcpAppAsset(
  env: Pick<Env, 'ASSETS'> | undefined,
  requestUrl: string,
  filename: string,
): Promise<string> {
  if (!env?.ASSETS) {
    throw new Error(`ASSETS binding is unavailable for MCP App asset "${filename}"`);
  }
  const cleanName = filename.replace(/^\/+/, '');
  let currentUrl = new URL(`/mcp-apps/${cleanName}`, requestUrl);
  const initialOrigin = currentUrl.origin;
  let response = await env.ASSETS.fetch(new Request(currentUrl.toString(), { method: 'GET' }));

  for (let hop = 0; hop < 3 && response.status >= 300 && response.status < 400; hop += 1) {
    const location = response.headers.get('location');
    if (!location) break;
    const nextUrl = new URL(location, currentUrl);
    if (nextUrl.origin !== initialOrigin) {
      throw new Error(`Cross-origin redirect blocked for MCP App asset "${cleanName}"`);
    }
    currentUrl = nextUrl;
    response = await env.ASSETS.fetch(new Request(currentUrl.toString(), { method: 'GET' }));
  }

  if (!response.ok) {
    throw new Error(`Failed to load MCP App asset "${cleanName}": HTTP ${response.status}`);
  }
  const html = await response.text();
  const byteLength = new TextEncoder().encode(html).byteLength;
  if (byteLength === 0) {
    throw new Error(`MCP App asset "${cleanName}" is empty`);
  }
  if (byteLength > MCP_APP_MAX_BYTES) {
    throw new Error(`MCP App asset "${cleanName}" exceeds ${MCP_APP_MAX_BYTES} bytes`);
  }
  return html;
}

/**
 * Builds `_meta` for `resources/list` and `resources/read` entries.
 * Always keeps `connectDomains` empty so all I/O routes through `callServerTool`.
 */
export function buildMcpAppResourceMeta(options: McpAppResourceMetaOptions = {}) {
  const prefersBorder = options.prefersBorder ?? false;
  const resourceDomains = [...(options.resourceDomains ?? [])];
  return {
    ui: {
      prefersBorder,
      csp: {
        resourceDomains,
        connectDomains: [] as string[],
      },
    },
    'openai/widgetPrefersBorder': prefersBorder,
    'openai/widgetCSP': {
      connect_domains: [] as string[],
      resource_domains: [...resourceDomains],
    },
  };
}

/**
 * Builds `_meta` for tools bound to a `ui://` resource.
 * Emits SEP-1865 (`_meta.ui.resourceUri`), legacy (`_meta["ui/resourceUri"]`),
 * ChatGPT (`_meta["openai/outputTemplate"]`, `_meta["openai/widgetAccessible"]`),
 * and optional `com.google.antigravity/ui` entrypoints.
 */
export function buildMcpToolUiMeta(options: McpToolUiMetaOptions) {
  const ui: { resourceUri: string; visibility?: Array<'model' | 'app'> } = {
    resourceUri: options.resourceUri,
    ...(options.visibility ? { visibility: [...options.visibility] } : {}),
  };
  const meta: {
    ui: { resourceUri: string; visibility?: Array<'model' | 'app'> };
    'ui/resourceUri': string;
    'openai/outputTemplate': string;
    'openai/widgetAccessible': boolean;
    'com.google.antigravity/ui'?: { entrypoints: AntigravityEntrypoint[] };
  } = {
    ui,
    'ui/resourceUri': options.resourceUri,
    'openai/outputTemplate': options.resourceUri,
    'openai/widgetAccessible': true,
  };
  if (options.entrypoints && options.entrypoints.length > 0) {
    meta['com.google.antigravity/ui'] = {
      entrypoints: options.entrypoints.map((entry) => ({ ...entry })),
    };
  }
  return meta;
}
