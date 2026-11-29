import i18n from './i18n';
import { parseApiError } from '../shared/api-errors';
import { IMPORT_UNDO_PHRASE } from '../shared/statement-import/types';

export function localizeApiError(body, status) {
  const parsed = parseApiError(body);
  if (parsed) {
    if (parsed.code === 'MISSING_CONFIGURATION') {
      const domain = parsed.params?.domain;
      if (domain === 'currency_standards') {
        if (parsed.params?.currency) {
          return i18n.t('missingConfigAction.currencyCode', { currency: parsed.params.currency });
        }
        return i18n.t('missingConfigAction.currencyStandards');
      }
      if (domain === 'pdf_layouts') {
        return i18n.t('missingConfigAction.pdfLayouts');
      }
      if (domain === 'statement_templates') {
        return i18n.t('missingConfigAction.statementTemplates');
      }
      if (domain === 'fiscal_formats') {
        return i18n.t('missingConfigAction.fiscalFormats');
      }
    }
    const key = `errors.${parsed.code}`;
    if (i18n.exists(key)) return i18n.t(key, parsed.params || {});
    return parsed.message;
  }
  return `HTTP ${status}`;
}

async function request(path, options = {}) {
  const resp = await fetch(path, {
    headers: { 'Content-Type': 'application/json', 'X-Money-Flow': '1' },
    credentials: 'same-origin',
    ...options,
  });
  let body = null;
  try {
    body = await resp.json();
  } catch {
    /* not json */
  }
  if (!resp.ok) {
    const parsed = parseApiError(body);
    const err = new Error(localizeApiError(body, resp.status));
    err.status = resp.status;
    err.code = parsed?.code;
    err.params = parsed?.params;
    throw err;
  }
  return body;
}

export const httpApiTransport = {
  publicConfig: () => request('/api/config'),
  me: () => request('/api/auth/me'),
  logout: () => request('/api/auth/logout', { method: 'POST' }),
  loginOptions: () => request('/api/auth/login/options', { method: 'POST' }),
  loginVerify: (response) =>
    request('/api/auth/login/verify', { method: 'POST', body: JSON.stringify({ response }) }),
  registerOptions: (token) =>
    request('/api/auth/register/options', { method: 'POST', body: JSON.stringify({ token }) }),
  registerVerify: (token, response, label) =>
    request('/api/auth/register/verify', {
      method: 'POST',
      body: JSON.stringify({ token, response, label }),
    }),

  listAccounts: () => request('/api/v2/accounts'),
  createAccount: (payload) =>
    request('/api/v2/accounts', { method: 'POST', body: JSON.stringify(payload) }),
  updateAccount: (id, patch) =>
    request(`/api/v2/accounts/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  deleteAccount: (id) => request(`/api/v2/accounts/${id}`, { method: 'DELETE' }),
  // "Checked with the bank, same amount": moves balance_updated_at without
  // touching the amount. The request has no body: there is nothing to confirm
  // except the fact of the check.
  confirmAccountBalance: (id) =>
    request(`/api/v2/accounts/${id}/confirm-balance`, { method: 'POST' }),
  // Account aliases: binding virtual cards to a real account.
  // The alias list arrives inside GET /accounts (the `aliases` field), so
  // there is no separate list call here; add/remove are separate endpoints.
  addAccountAlias: (id, aliasText) =>
    request(`/api/v2/accounts/${id}/aliases`, {
      method: 'POST',
      body: JSON.stringify({ alias_text: aliasText }),
    }),
  deleteAccountAlias: (id, aliasId) =>
    request(`/api/v2/accounts/${id}/aliases/${aliasId}`, { method: 'DELETE' }),

  listFxRates: () => request('/api/v2/fx-rates'),
  refreshFxRates: () => request('/api/v2/fx-rates/refresh', { method: 'POST' }),
  putFxRate: (code, rate) =>
    request(`/api/v2/fx-rates/${code}`, { method: 'PUT', body: JSON.stringify({ rate }) }),
  deleteFxRate: (code) => request(`/api/v2/fx-rates/${code}`, { method: 'DELETE' }),

  listPlannedItems: () => request('/api/v2/planned-items'),
  createPlannedItem: (payload) =>
    request('/api/v2/planned-items', { method: 'POST', body: JSON.stringify(payload) }),
  updatePlannedItem: (id, patch) =>
    request(`/api/v2/planned-items/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  deletePlannedItem: (id) => request(`/api/v2/planned-items/${id}`, { method: 'DELETE' }),

  listRecurringItems: () => request('/api/v2/recurring-items'),
  createRecurringItem: (payload) =>
    request('/api/v2/recurring-items', { method: 'POST', body: JSON.stringify(payload) }),
  updateRecurringItem: (id, patch) =>
    request(`/api/v2/recurring-items/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  deleteRecurringItem: (id) => request(`/api/v2/recurring-items/${id}`, { method: 'DELETE' }),
  closeRecurringItemPeriod: (id, payload = {}) =>
    request(`/api/v2/recurring-items/${id}/close-period`, { method: 'POST', body: JSON.stringify(payload) }),
  skipRecurringItemPeriod: (id) =>
    request(`/api/v2/recurring-items/${id}/skip-period`, { method: 'POST' }),

  // Operations: expenses, income and refunds. The account is required, the currency
  // is not sent at all (it belongs to the account), and the amount updates the account
  // balance on the server: re-read accounts after any of these calls.
  listOperations: (query = {}) => {
    const params = new URLSearchParams();
    if (query.limit !== undefined && query.limit !== null) params.set('limit', String(query.limit));
    if (query.offset !== undefined && query.offset !== null) params.set('offset', String(query.offset));
    if (query.q !== undefined && query.q !== null && String(query.q).trim() !== '') {
      params.set('q', String(query.q).trim());
    }
    if (query.has_receipt) params.set('has_receipt', '1');
    const suffix = params.toString();
    return request(`/api/v2/operations${suffix ? `?${suffix}` : ''}`);
  },
  createOperation: (payload) =>
    request('/api/v2/operations', { method: 'POST', body: JSON.stringify(payload) }),
  updateOperation: (id, patch) =>
    request(`/api/v2/operations/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  deleteOperation: (id) => request(`/api/v2/operations/${id}`, { method: 'DELETE' }),

  createTransfer: (payload) =>
    request('/api/v2/transfers', { method: 'POST', body: JSON.stringify(payload) }),
  updateTransfer: (id, payload) =>
    request(`/api/v2/transfers/${id}`, { method: 'PUT', body: JSON.stringify(payload) }),
  deleteTransfer: (id) => request(`/api/v2/transfers/${id}`, { method: 'DELETE' }),

  // days is optional: the server applies the default horizon (365).
  getForecast: (days) =>
    request(`/api/v2/forecast${days ? `?days=${days}` : ''}`),
  getAnalytics: (payload = {}) =>
    request('/api/v2/analytics', { method: 'POST', body: JSON.stringify(payload) }),
  getSettings: () => request('/api/v2/settings'),
  putSetting: (key, value) =>
    request(`/api/v2/settings/${key}`, { method: 'PUT', body: JSON.stringify({ value }) }),
  getCronSchedule: () => request('/api/v2/cron-schedule'),
  updateCronSchedule: (payload) =>
    request('/api/v2/cron-schedule', { method: 'PUT', body: JSON.stringify(payload) }),

  exportBackup: () => request('/api/v2/backup/export'),
  exportBackupCompat: () => request('/api/v2/backup/export?compat=v2.35'),
  importBackup: (backup, extra = {}) =>
    request('/api/v2/backup/import', {
      method: 'POST',
      body: JSON.stringify({ ...backup, confirm: true, ...extra }),
    }),
  listPurchaseOrders: () => request('/api/v2/purchase-orders'),
  createPurchaseOrder: (body) =>
    request('/api/v2/purchase-orders', { method: 'POST', body: JSON.stringify(body) }),
  updatePurchaseOrder: (id, body) =>
    request(`/api/v2/purchase-orders/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deletePurchaseOrder: (id) =>
    request(`/api/v2/purchase-orders/${id}`, { method: 'DELETE' }),
  linkPurchaseOrderDocument: (id, body) =>
    request(`/api/v2/purchase-orders/${id}/components`, {
      method: 'POST',
      body: JSON.stringify({ target_kind: 'pfr', ...body }),
    }),
  linkPurchaseOrderExpected: (id, body) =>
    request(`/api/v2/purchase-orders/${id}/components`, {
      method: 'POST',
      body: JSON.stringify({ target_kind: 'expected', ...body }),
    }),
  unlinkPurchaseOrderComponent: (id, componentId) =>
    request(`/api/v2/purchase-orders/${id}/components/${componentId}`, { method: 'DELETE' }),
  unlinkPurchaseOrderReceipt: (id, receiptKey) =>
    request(`/api/v2/purchase-orders/${id}/receipts/${encodeURIComponent(receiptKey)}`, { method: 'DELETE' }),
  listReceiptGroups: (query = {}) => {
    const params = new URLSearchParams();
    if (query.q) params.set('q', query.q);
    if (query.limit) params.set('limit', String(query.limit));
    if (query.cursor) params.set('cursor', String(query.cursor));
    const suffix = params.toString();
    return request(`/api/v2/receipt-groups${suffix ? `?${suffix}` : ''}`);
  },
  getReceiptGroup: (id) => request(`/api/v2/receipt-groups/${id}`),
  createReceiptGroup: (body) =>
    request('/api/v2/receipt-groups', { method: 'POST', body: JSON.stringify(body) }),
  unlinkReceiptGroupReceipt: (id, receiptKey, idempotencyKey) =>
    request(`/api/v2/receipt-groups/${id}/receipts/${encodeURIComponent(receiptKey)}?idempotency_key=${encodeURIComponent(idempotencyKey)}`, {
      method: 'DELETE',
    }),
  deleteReceiptGroup: (id, idempotencyKey) =>
    request(`/api/v2/receipt-groups/${id}?idempotency_key=${encodeURIComponent(idempotencyKey)}`, {
      method: 'DELETE',
    }),
  renameReceiptGroup: (id, body) =>
    request(`/api/v2/receipt-groups/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  resetData: () =>
    request('/api/v2/data/reset', {
      method: 'POST',
      body: JSON.stringify({ confirm: true, phrase: 'RESET' }),
    }),

  statementImportPresets: () => request('/api/v2/statement-imports/presets'),
  previewStatementImport: (payload) =>
    request('/api/v2/statement-imports/preview', { method: 'POST', body: JSON.stringify(payload) }),
  commitStatementImport: (payload) =>
    request('/api/v2/statement-imports', { method: 'POST', body: JSON.stringify(payload) }),
  listStatementImports: () => request('/api/v2/statement-imports'),
  getStatementImport: (id) => request(`/api/v2/statement-imports/${id}`),
  undoStatementImport: (id) =>
    request(`/api/v2/statement-imports/${id}/undo`, {
      method: 'POST',
      body: JSON.stringify({ confirm: true, phrase: IMPORT_UNDO_PHRASE }),
    }),
  listCategoryRules: () => request('/api/v2/category-rules'),
  createCategoryRule: (payload) =>
    request('/api/v2/category-rules', { method: 'POST', body: JSON.stringify(payload) }),
  updateCategoryRule: (id, payload) =>
    request(`/api/v2/category-rules/${id}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  deleteCategoryRule: (id) => request(`/api/v2/category-rules/${id}`, { method: 'DELETE' }),
  listStatementTemplates: () => request('/api/v2/statement-templates'),
  createStatementTemplate: (document) =>
    request('/api/v2/statement-templates', { method: 'POST', body: JSON.stringify(document) }),
  updateStatementTemplate: (id, patch) =>
    request(`/api/v2/statement-templates/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteStatementTemplate: (id) =>
    request(`/api/v2/statement-templates/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // MCP Access & Audit
  getMcpAccess: () => request('/api/v2/mcp/access'),
  createMcpClient: (payload) =>
    request('/api/v2/mcp/access/clients', { method: 'POST', body: JSON.stringify(payload) }),
  revokeMcpToken: (tokenId) =>
    request(`/api/v2/mcp/access/tokens/${encodeURIComponent(tokenId)}`, { method: 'DELETE' }),
  revokeMcpClient: (clientId) =>
    request(`/api/v2/mcp/access/clients/${encodeURIComponent(clientId)}`, { method: 'DELETE' }),
  getMcpAudit: () => request('/api/v2/mcp/audit'),

  // Passkeys Management
  listPasskeys: () => request('/api/v2/passkeys'),
  registerPasskeyOptions: () =>
    request('/api/v2/passkeys/register-options', { method: 'POST' }),
  registerPasskeyVerify: (response, label) =>
    request('/api/v2/passkeys/register-verify', {
      method: 'POST',
      body: JSON.stringify({ response, label }),
    }),
  updatePasskey: (id, patch) =>
    request(`/api/v2/passkeys/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deletePasskey: (id, options = {}) =>
    request(
      `/api/v2/passkeys/${encodeURIComponent(id)}${options.confirm_last ? '?confirm_last=true' : ''}`,
      {
        method: 'DELETE',
        ...(options.confirm_last ? { body: JSON.stringify({ confirm_last: true }) } : {}),
      },
    ),

  // Runtime configuration & versioned D1 rules
  getRuntimeConfig: (query = {}) => {
    const params = new URLSearchParams();
    if (query.locale) params.set('locale', query.locale);
    if (query.country) params.set('country', query.country);
    if (query.as_of_date) params.set('as_of_date', query.as_of_date);
    const suffix = params.toString();
    return request(`/api/v2/config/runtime${suffix ? `?${suffix}` : ''}`);
  },
  listRuleSets: (query = {}) => {
    const params = new URLSearchParams();
    if (query.domain) params.set('domain', query.domain);
    if (query.state) params.set('state', query.state);
    if (query.scope_country) params.set('scope_country', query.scope_country);
    if (query.scope_locale !== undefined && query.scope_locale !== null && query.scope_locale !== '') {
      params.set('scope_locale', query.scope_locale);
    }
    if (query.set_key) params.set('set_key', query.set_key);
    const suffix = params.toString();
    return request(`/api/v2/rules/sets${suffix ? `?${suffix}` : ''}`);
  },
  createRuleSet: (body) =>
    request('/api/v2/rules/sets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Money-Flow': '1', 'X-Money-Flow-Source': 'ui' },
      body: JSON.stringify(body),
    }),
  getRuleSet: (id) => request(`/api/v2/rules/sets/${id}`),
  updateRuleSet: (id, body) =>
    request(`/api/v2/rules/sets/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-Money-Flow': '1', 'X-Money-Flow-Source': 'ui' },
      body: JSON.stringify(body),
    }),
  deleteRuleSet: (id, revision) =>
    request(`/api/v2/rules/sets/${id}${revision ? `?revision=${revision}` : ''}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', 'X-Money-Flow': '1', 'X-Money-Flow-Source': 'ui' },
    }),
  activateRuleSet: (id, revision) =>
    request(`/api/v2/rules/sets/${id}/activate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Money-Flow': '1', 'X-Money-Flow-Source': 'ui' },
      body: JSON.stringify(revision ? { revision } : {}),
    }),
  retireRuleSet: (id, revision) =>
    request(`/api/v2/rules/sets/${id}/retire`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Money-Flow': '1', 'X-Money-Flow-Source': 'ui' },
      body: JSON.stringify(revision ? { revision } : {}),
    }),
  cloneRuleSet: (id, body = {}) =>
    request(`/api/v2/rules/sets/${id}/clone`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Money-Flow': '1', 'X-Money-Flow-Source': 'ui' },
      body: JSON.stringify(body),
    }),
  upsertRuleEntry: (setId, body, entryId = null) =>
    request(
      entryId ? `/api/v2/rules/sets/${setId}/entries/${entryId}` : `/api/v2/rules/sets/${setId}/entries`,
      {
        method: entryId ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Money-Flow': '1', 'X-Money-Flow-Source': 'ui' },
        body: JSON.stringify(body),
      },
    ),
  deleteRuleEntry: (setId, entryId, revision) =>
    request(`/api/v2/rules/sets/${setId}/entries/${entryId}${revision ? `?set_revision=${revision}` : ''}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', 'X-Money-Flow': '1', 'X-Money-Flow-Source': 'ui' },
    }),
  previewRuleMatch: (body) =>
    request('/api/v2/rules/preview', { method: 'POST', body: JSON.stringify(body) }),
  exportRulesBundle: (query = {}) => {
    const params = new URLSearchParams();
    if (query.domain) params.set('domain', query.domain);
    const suffix = params.toString();
    return request(`/api/v2/rules/export${suffix ? `?${suffix}` : ''}`);
  },
  importRulesBundle: (body) =>
    request('/api/v2/rules/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Money-Flow': '1', 'X-Money-Flow-Source': 'ui' },
      body: JSON.stringify(body),
    }),
  listRecurringPolicies: () => request('/api/v2/rules/recurring-policies'),
  createRecurringPolicy: (body) =>
    request('/api/v2/rules/recurring-policies', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Money-Flow': '1', 'X-Money-Flow-Source': 'ui' },
      body: JSON.stringify(body),
    }),
  updateRecurringPolicyState: (id, body) =>
    request(`/api/v2/rules/recurring-policies/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-Money-Flow': '1', 'X-Money-Flow-Source': 'ui' },
      body: JSON.stringify(body),
    }),
};

let activeTransport = httpApiTransport;

/**
 * Replaces the active API transport (e.g. with an MCP Apps `callServerTool` adapter).
 * Partial transport objects inherit remaining methods from `httpApiTransport`.
 *
 * @param {Partial<typeof httpApiTransport>} transport
 */
export function setApiTransport(transport) {
  if (!transport || typeof transport !== 'object') {
    throw new TypeError('API transport must be an object');
  }
  activeTransport = { ...httpApiTransport, ...transport };
}

/**
 * Restores the default HTTP API transport.
 */
export function resetApiTransport() {
  activeTransport = httpApiTransport;
}

/**
 * Returns the currently active API transport.
 */
export function getApiTransport() {
  return activeTransport;
}

/** @type {typeof httpApiTransport} */
export const api = /** @type {typeof httpApiTransport} */ (
  Object.fromEntries(
    Object.keys(httpApiTransport).map((method) => [
      method,
      (...args) => activeTransport[method](...args),
    ]),
  )
);

