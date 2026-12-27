// MCP Apps RPC transport with <= 4 concurrency queue, 429 retry/backoff,
// in-memory SWR read cache invalidated on write tool execution, and
// 2-step MRTR confirmation support without auto_confirm bypasses.

import { generateUuid } from '../shared/uuid';
import {
  DESTRUCTIVE_ANNOTATION_TOOLS,
  NO_AUTO_CONFIRM_WRITE_TOOLS,
} from '../shared/mcp-write-policy';

export { NO_AUTO_CONFIRM_WRITE_TOOLS };

const PWA_ONLY_METHODS = [
  'exportBackup',
  'exportBackupCompat',
  'importBackup',
  'getMcpAccess',
  'createMcpClient',
  'revokeMcpToken',
  'revokeMcpClient',
  'getMcpAudit',
  'listPasskeys',
  'registerPasskeyOptions',
  'registerPasskeyVerify',
  'updatePasskey',
  'deletePasskey',
  'me',
  'logout',
  'loginOptions',
  'loginVerify',
  'registerOptions',
  'registerVerify',
];

function canonicalizeArgs(value) {
  if (Array.isArray(value)) return value.map(canonicalizeArgs);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      const v = value[key];
      if (v !== undefined) out[key] = canonicalizeArgs(v);
    }
    return out;
  }
  return value;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRateLimitError(err) {
  if (!err) return false;
  if (err.status === 429 || err.code === 'RATE_LIMITED' || err.code === 429) return true;
  const msg = String(err.message || err).toLowerCase();
  return msg.includes('429') || msg.includes('rate_limited') || msg.includes('rate limit');
}

function parseEmbeddedErrorDetails(sc, rawMsg) {
  let code = sc && typeof sc.code === 'string' ? sc.code : undefined;
  let params = sc && sc.params && typeof sc.params === 'object' ? sc.params : undefined;
  let cleanMessage = rawMsg;

  const jsonStart = rawMsg.indexOf('{');
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(rawMsg.slice(jsonStart));
      if (parsed?.error && typeof parsed.error === 'object') {
        if (!code && typeof parsed.error.code === 'string') code = parsed.error.code;
        if (!params && parsed.error.params && typeof parsed.error.params === 'object') {
          params = parsed.error.params;
        }
        if (typeof parsed.error.message === 'string' && parsed.error.message.trim()) {
          cleanMessage = parsed.error.message;
        }
      }
    } catch {
      // Not embedded JSON.
    }
  }

  if (!code) {
    const codeMatch = rawMsg.match(/(?:Error executing tool:\s*)?([A-Z][A-Z0-9_]{2,})\s*:/);
    if (codeMatch) code = codeMatch[1];
  }

  return { code, params, message: cleanMessage };
}

export function unwrapToolResult(result) {
  if (!result || typeof result !== 'object') {
    throw new Error('Unexpected empty MCP tool response');
  }
  if (result.isError) {
    const sc = result.structuredContent && typeof result.structuredContent === 'object'
      ? result.structuredContent
      : null;
    const scErr = sc && typeof sc.error === 'string' ? sc.error : null;
    const textErr = Array.isArray(result.content) && typeof result.content[0]?.text === 'string'
      ? result.content[0].text
      : null;
    const rawMsg = scErr || textErr || 'MCP tool call failed';
    const details = parseEmbeddedErrorDetails(sc, rawMsg);
    const err = new Error(details.message || rawMsg);
    if (details.code) err.code = details.code;
    if (details.params) err.params = details.params;
    if (rawMsg.includes('RATE_LIMITED') || rawMsg.includes('429') || err.code === 'RATE_LIMITED') {
      err.code = 'RATE_LIMITED';
      err.status = 429;
    } else {
      err.status = 400;
    }
    throw err;
  }
  if (result.structuredContent !== undefined) {
    return result.structuredContent;
  }
  const text = Array.isArray(result.content) ? result.content[0]?.text : null;
  if (typeof text === 'string' && text.trim().length > 0) {
    try {
      return JSON.parse(text);
    } catch {
      return { text };
    }
  }
  return {};
}

/**
 * Creates a rate-limit-aware, concurrency-bounded MCP tool client.
 */
export function createMcpRpcClient({
  callServerTool,
  maxConcurrent = 4,
  maxRetries = 3,
  baseDelayMs = 250,
  cacheTtlMs = 15_000,
  sleep = defaultSleep,
  now = () => Date.now(),
}) {
  if (typeof callServerTool !== 'function') {
    throw new TypeError('callServerTool function is required');
  }

  let activeCount = 0;
  const queue = [];
  const cache = new Map();
  const inflightReads = new Map();

  function runNext() {
    while (activeCount < maxConcurrent && queue.length > 0) {
      const task = queue.shift();
      activeCount += 1;
      Promise.resolve()
        .then(task.fn)
        .then(task.resolve, task.reject)
        .finally(() => {
          activeCount -= 1;
          runNext();
        });
    }
  }

  function enqueue(fn) {
    return new Promise((resolve, reject) => {
      queue.push({ fn, resolve, reject });
      runNext();
    });
  }

  async function executeRawWithBackoff(name, args) {
    let attempt = 0;
    while (true) {
      try {
        const raw = await enqueue(() => callServerTool(name, args));
        if (raw && typeof raw === 'object' && raw.isError) {
          const scErr = raw.structuredContent && typeof raw.structuredContent.error === 'string'
            ? raw.structuredContent.error
            : '';
          const textErr = Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string'
            ? raw.content[0].text
            : '';
          const combined = `${scErr} ${textErr}`.toLowerCase();
          if ((combined.includes('429') || combined.includes('rate_limited') || combined.includes('rate limit')) && attempt < maxRetries) {
            const delayMs = baseDelayMs * (2 ** attempt);
            attempt += 1;
            await sleep(delayMs);
            continue;
          }
        }
        return raw;
      } catch (err) {
        if (!isRateLimitError(err) || attempt >= maxRetries) {
          throw err;
        }
        const delayMs = baseDelayMs * (2 ** attempt);
        attempt += 1;
        await sleep(delayMs);
      }
    }
  }

  async function callRaw(name, args = {}) {
    return executeRawWithBackoff(name, args);
  }

  function clearCache() {
    cache.clear();
  }

  function seedCache(name, args = {}, data) {
    if (cacheTtlMs <= 0 || data === undefined) return;
    const key = `${name}:${JSON.stringify(canonicalizeArgs(args))}`;
    cache.set(key, { data, ts: now() });
  }

  async function callRead(name, args = {}, options = {}) {
    const key = `${name}:${JSON.stringify(canonicalizeArgs(args))}`;
    const force = Boolean(options.force);
    if (!force && cacheTtlMs > 0) {
      const cached = cache.get(key);
      if (cached && now() - cached.ts <= cacheTtlMs) {
        return cached.data;
      }
    }
    if (!force && inflightReads.has(key)) {
      return inflightReads.get(key);
    }
    const promise = executeRawWithBackoff(name, args)
      .then((raw) => unwrapToolResult(raw))
      .then((data) => {
        if (cacheTtlMs > 0) {
          cache.set(key, { data, ts: now() });
        }
        return data;
      })
      .finally(() => {
        inflightReads.delete(key);
      });
    inflightReads.set(key, promise);
    return promise;
  }

  async function callWrite(name, args = {}) {
    try {
      const raw = await executeRawWithBackoff(name, args);
      return unwrapToolResult(raw);
    } finally {
      clearCache();
    }
  }

  return {
    callRaw,
    callRead,
    callWrite,
    clearCache,
    seedCache,
  };
}

function sanitizeAnalyticsArgs(payload) {
  if (!payload || typeof payload !== 'object') return {};
  const out = {};
  for (const key of ['start_date', 'end_date', 'q']) {
    if (typeof payload[key] === 'string' && payload[key].trim().length > 0) {
      out[key] = payload[key];
    }
  }
  for (const key of ['cats', 'merchants', 'accounts', 'currencies']) {
    if (Array.isArray(payload[key]) && payload[key].length > 0) {
      out[key] = payload[key];
    }
  }
  return out;
}

function sanitizeOperationsQuery(query) {
  if (!query || typeof query !== 'object') return {};
  const out = {};
  if (typeof query.limit === 'number' && Number.isFinite(query.limit)) out.limit = query.limit;
  if (typeof query.offset === 'number' && Number.isFinite(query.offset)) out.offset = query.offset;
  if (typeof query.q === 'string' && query.q.trim().length > 0) out.q = query.q.trim();
  if (query.has_receipt === true || query.has_receipt === 1 || query.has_receipt === '1') {
    out.has_receipt = true;
  }
  return out;
}

function sanitizeDefinedFields(obj, keys) {
  if (!obj || typeof obj !== 'object') return {};
  const out = {};
  for (const key of keys) {
    const val = obj[key];
    if (val !== undefined && val !== null && val !== '') {
      out[key] = val;
    }
  }
  return out;
}

function sanitizeNullablePatchFields(obj, keys) {
  if (!obj || typeof obj !== 'object') return {};
  const out = {};
  for (const key of keys) {
    if (key in obj && obj[key] !== undefined) {
      out[key] = obj[key];
    }
  }
  return out;
}

function stripWriteControls(args) {
  if (!args || typeof args !== 'object') return {};
  const { auto_confirm: _ignoredAuto, requestState: _ignoredReqState, ...rest } = args;
  return rest;
}

function adaptStatementCommitResult(res) {
  if (!res || typeof res !== 'object') return res;
  const added = typeof res.added === 'number' ? res.added : 0;
  const skipped = typeof res.skipped_duplicates === 'number' ? res.skipped_duplicates : 0;
  return {
    ...res,
    batch: res.batch ?? (res.batch_id != null ? { id: res.batch_id } : null),
    inserted: Array.isArray(res.inserted) ? res.inserted : new Array(added).fill({}),
    skipped: Array.isArray(res.skipped) ? res.skipped : new Array(skipped).fill({}),
  };
}

/**
 * Builds an `api.js`-compatible transport backed by `createMcpRpcClient`.
 */
export function createMcpAppTransport(rpcClient, options = {}) {
  const { requestWriteConfirmation } = options || {};

  async function requestModalConfirmation(tool, step1, baseArgs, idempotencyKey) {
    if (typeof requestWriteConfirmation !== 'function') {
      throw new Error(`Confirmation required for ${tool}, but no confirmation UI handler is configured`);
    }
    const confirmedKey = step1.idempotency_key || idempotencyKey;
    const outcome = await requestWriteConfirmation({
      tool,
      description: step1.description || `Confirm ${tool}`,
      args: step1.arguments || baseArgs,
      destructive: DESTRUCTIVE_ANNOTATION_TOOLS.has(tool) || tool === 'data_reset',
      onConfirm: async () => {
        const step2 = await rpcClient.callWrite(tool, {
          ...baseArgs,
          idempotency_key: confirmedKey,
          requestState: step1.requestState,
        });
        if (step2?.written !== true && step2?.resultType !== 'complete') {
          throw new Error(step2?.error || `Write confirmation failed for ${tool}`);
        }
        return step2;
      },
    });
    if (!outcome || outcome.cancelled) {
      const cancelErr = new Error('Operation cancelled');
      cancelErr.cancelled = true;
      cancelErr.status = 499;
      throw cancelErr;
    }
    return outcome.result;
  }

  async function executeWrite(tool, rawArgs = {}, opts = {}) {
    const cleanArgs = stripWriteControls(rawArgs);
    const idempotencyKey = typeof cleanArgs.idempotency_key === 'string' && cleanArgs.idempotency_key.trim()
      ? cleanArgs.idempotency_key.trim()
      : generateUuid();
    const argsWithoutKey = { ...cleanArgs };
    delete argsWithoutKey.idempotency_key;

    const requiresConfirmation = opts.requiresConfirmation ?? NO_AUTO_CONFIRM_WRITE_TOOLS.has(tool);

    async function runTwoStep() {
      const step1 = await rpcClient.callWrite(tool, {
        ...argsWithoutKey,
        idempotency_key: idempotencyKey,
      });
      if (step1?.written === true && step1?.resultType !== 'input_required') {
        return step1;
      }
      if (!step1?.requestState) {
        throw new Error(step1?.error || `Confirmation request failed for ${tool}`);
      }
      return requestModalConfirmation(tool, step1, argsWithoutKey, idempotencyKey);
    }

    if (requiresConfirmation) {
      return runTwoStep();
    }

    try {
      const res = await rpcClient.callWrite(tool, {
        ...argsWithoutKey,
        idempotency_key: idempotencyKey,
        auto_confirm: true,
      });
      if (res?.resultType === 'input_required' && res?.requestState && res?.written === false) {
        return requestModalConfirmation(tool, res, argsWithoutKey, idempotencyKey);
      }
      return res;
    } catch (err) {
      if (opts.allowAutoConfirmFallback && String(err?.message || '').includes('auto_confirm is not accepted')) {
        return runTwoStep();
      }
      throw err;
    }
  }

const OPERATIONS_PAGE_SIZE = 500;
const OPERATIONS_MAX_PAGES = 20;

async function listAllBoundedOperations(rpcClient, clean) {
  const seenIds = new Set();
  const operations = [];
  let offset = clean.offset ?? 0;
  for (let pageIndex = 0; pageIndex < OPERATIONS_MAX_PAGES; pageIndex += 1) {
    const page = await rpcClient.callRead('operations_list', {
      ...clean,
      limit: OPERATIONS_PAGE_SIZE,
      offset,
    });
    const rows = Array.isArray(page?.operations) ? page.operations : [];
    for (const op of rows) {
      if (op && typeof op.id === 'number') {
        if (seenIds.has(op.id)) continue;
        seenIds.add(op.id);
      }
      operations.push(op);
    }
    if (!page?.has_more || rows.length === 0) break;
    offset += OPERATIONS_PAGE_SIZE;
  }
  return { operations };
}

  const pwaBlocked = Object.fromEntries(
    PWA_ONLY_METHODS.map((method) => [
      method,
      () => Promise.reject(new Error(`${method} is restricted to the Money Flow web application`)),
    ]),
  );

  return {
    ...pwaBlocked,

    // Read parity
    listAccounts: () => rpcClient.callRead('accounts_list', {}),
    listFxRates: () => rpcClient.callRead('fx_rates_list', {}),
    listPlannedItems: () => rpcClient.callRead('planned_items_list', {}),
    listRecurringItems: () => rpcClient.callRead('recurring_items_list', {}),
    listRecurringFulfillments: (query = {}) =>
      rpcClient.callRead('recurring_fulfillments_list', sanitizeDefinedFields(query, ['recurring_item_id'])),
    listOperations: (query = {}) => {
      const clean = sanitizeOperationsQuery(query);
      if (clean.limit !== undefined) {
        return rpcClient.callRead('operations_list', clean);
      }
      return listAllBoundedOperations(rpcClient, clean);
    },
    getForecast: (days) => rpcClient.callRead('forecast_get', days !== undefined ? { days } : {}),
    getAnalytics: (payload = {}) => rpcClient.callRead('analytics_get', sanitizeAnalyticsArgs(payload)),
    getSettings: () => rpcClient.callRead('settings_get', {}),
    getCronSchedule: () => rpcClient.callRead('cron_schedule_get', {}),
    getRuntimeConfig: (query = {}) =>
      rpcClient.callRead('config_runtime_get', sanitizeDefinedFields(query, ['country', 'as_of_date', 'locale'])),
    listPurchaseOrders: (query = {}) =>
      rpcClient.callRead('purchase_orders_list', sanitizeDefinedFields(query, ['q', 'limit', 'cursor'])),
    getPurchaseOrder: (id) => rpcClient.callRead('purchase_order_get', { order_id: id }),
    listReceiptGroups: (query = {}) =>
      rpcClient.callRead('receipt_groups_list', sanitizeDefinedFields(query, ['q', 'limit', 'cursor'])),
    getReceiptGroup: (id) => rpcClient.callRead('receipt_group_get', { group_id: id }),
    listRuleSets: (query = {}) =>
      rpcClient.callRead('rule_sets_list', sanitizeDefinedFields(query, ['domain', 'state', 'scope_country', 'scope_locale', 'set_key'])),
    getRuleSet: (id) => rpcClient.callRead('rule_set_get', { rule_set_id: id }),
    listRecurringPolicies: () => rpcClient.callRead('recurring_policies_list', {}),
    previewRuleMatch: (body = {}) => rpcClient.callRead('rule_preview_match', body),
    exportRulesBundle: () => rpcClient.callRead('rules_bundle_export', {}),
    statementImportPresets: () => rpcClient.callRead('statement_import_presets', {}),
    listStatementImports: () => rpcClient.callRead('statement_imports_list', {}),
    getStatementImport: (id) => rpcClient.callRead('statement_import_get', { batch_id: id }),
    listStatementTemplates: () => rpcClient.callRead('template_list', {}),
    getStatementTemplate: (id) => rpcClient.callRead('template_get', { template_id: id }),
    listCategoryRules: () => rpcClient.callRead('category_rules_list', {}),
    getBootstrap: (opts = {}) => rpcClient.callRead('app_bootstrap', opts),
    getLocaleBundle: (locale) => rpcClient.callRead('app_locale_get', { locale }),

    // Accounts write parity
    createAccount: (payload) =>
      executeWrite('account_add', sanitizeDefinedFields(payload, [
        'name', 'currency', 'owner', 'country', 'bank', 'type', 'account_number', 'balance_minor', 'sort',
      ])),
    updateAccount: (id, patch) =>
      executeWrite('account_update', {
        account_id: id,
        ...sanitizeNullablePatchFields(patch, [
          'name', 'bank', 'type', 'account_number', 'owner', 'country', 'currency', 'balance_minor', 'sort', 'archived',
        ]),
      }),
    deleteAccount: (id) => executeWrite('account_delete', { account_id: id }),
    confirmAccountBalance: (id) => executeWrite('account_balance_confirm', { account_id: id }),
    addAccountAlias: (id, aliasText) =>
      executeWrite('account_alias_add', { account_id: id, alias_text: aliasText }),
    deleteAccountAlias: (id, aliasId) =>
      executeWrite('account_alias_delete', { account_id: id, alias_id: aliasId }),

    // FX rates write parity
    refreshFxRates: () => executeWrite('fx_rates_refresh', {}),
    putFxRate: (code, rate) => {
      const numericRate = typeof rate === 'number'
        ? rate
        : Number(String(rate ?? '').trim().replace(',', '.'));
      return executeWrite('fx_rate_set', { code, rate: numericRate });
    },
    deleteFxRate: (code) => executeWrite('fx_rate_delete', { code }),

    // Settings & cron write parity
    putSetting: (key, value, opts = {}) =>
      executeWrite(
        'setting_set',
        {
          key,
          value,
          ...(opts?.idempotency_key ? { idempotency_key: opts.idempotency_key } : {}),
        },
        { requiresConfirmation: key === 'base_currency' },
      ),
    updateCronSchedule: (payload) =>
      executeWrite('cron_schedule_set', sanitizeDefinedFields(payload, [
        'timezone', 'fx_auto_update_hour', 'recurring_auto_skip_hour',
      ])),

    // Operations & transfers write parity
    createOperation: (payload) =>
      executeWrite('operation_add', {
        date: payload?.date,
        account_id: payload?.account_id,
        kind: payload?.kind,
        item: payload?.item,
        amount_minor: payload?.amount_minor,
        ...sanitizeDefinedFields(payload, [
          'category', 'subcategory', 'store', 'comment', 'receipt_url', 'fiscal_receipt_id',
        ]),
      }),
    updateOperation: (id, patch) =>
      executeWrite('operation_update', {
        operation_id: id,
        ...sanitizeNullablePatchFields(patch, [
          'date', 'account_id', 'kind', 'store', 'item', 'category', 'subcategory',
          'amount_minor', 'comment', 'receipt_url', 'fiscal_receipt_id',
        ]),
      }),
    deleteOperation: (id) => executeWrite('operation_delete', { operation_id: id }),
    createTransfer: (payload) =>
      executeWrite('transfer_add', {
        date: payload?.date,
        from_account_id: payload?.from_account_id,
        to_account_id: payload?.to_account_id,
        from_amount_minor: payload?.from_amount_minor,
        to_amount_minor: payload?.to_amount_minor,
        item: typeof payload?.item === 'string' && payload.item.trim() ? payload.item.trim() : 'Transfer',
        ...sanitizeDefinedFields(payload, [
          'category', 'subcategory', 'comment', 'receipt_url', 'fiscal_receipt_id',
        ]),
      }),
    updateTransfer: (id, payload) =>
      executeWrite('transfer_update', {
        transfer_id: id,
        ...sanitizeNullablePatchFields(payload, [
          'date', 'from_account_id', 'to_account_id', 'from_amount_minor', 'to_amount_minor',
          'item', 'store', 'category', 'subcategory', 'comment', 'receipt_url', 'fiscal_receipt_id',
        ]),
      }),
    deleteTransfer: (id) => executeWrite('transfer_delete', { transfer_id: id }),

    // Planned items write parity
    createPlannedItem: (payload) =>
      executeWrite('planned_item_add', sanitizeDefinedFields(payload, [
        'date', 'title', 'amount_minor', 'account_id', 'currency', 'category', 'done', 'active',
      ])),
    updatePlannedItem: (id, patch) =>
      executeWrite('planned_item_update', {
        planned_item_id: id,
        ...sanitizeNullablePatchFields(patch, [
          'date', 'title', 'amount_minor', 'currency', 'account_id', 'category', 'done', 'active',
        ]),
      }),
    deletePlannedItem: (id) => executeWrite('planned_item_delete', { planned_item_id: id }),

    // Recurring items write parity
    createRecurringItem: (payload) =>
      executeWrite('recurring_item_add', sanitizeDefinedFields(payload, [
        'title', 'amount_minor', 'account_id', 'frequency', 'next_due_date',
        'currency', 'category', 'interval_count', 'day_of_month', 'month_of_year',
        'end_date', 'active', 'auto_skip_overdue', 'auto_skip_after_days',
      ])),
    updateRecurringItem: (id, patch) =>
      executeWrite('recurring_item_update', {
        recurring_item_id: id,
        ...sanitizeNullablePatchFields(patch, [
          'title', 'amount_minor', 'currency', 'account_id', 'category', 'frequency',
          'interval_count', 'day_of_month', 'month_of_year', 'next_due_date', 'end_date',
          'active', 'auto_skip_overdue', 'auto_skip_after_days',
        ]),
      }),
    deleteRecurringItem: (id) => executeWrite('recurring_item_delete', { recurring_item_id: id }),
    closeRecurringItemPeriod: (id, payload = {}) =>
      executeWrite('recurring_item_close_period', {
        recurring_item_id: id,
        ...sanitizeNullablePatchFields(payload, ['date', 'amount_minor', 'account_id', 'item', 'category', 'subcategory']),
      }),
    skipRecurringItemPeriod: (id) =>
      executeWrite('recurring_item_skip_period', { recurring_item_id: id }),

    // Purchase orders & receipt groups write parity
    createPurchaseOrder: (body) => executeWrite('purchase_order_upsert', body),
    updatePurchaseOrder: (id, body) => executeWrite('purchase_order_update', { order_id: id, ...(body || {}) }),
    deletePurchaseOrder: (id) => executeWrite('purchase_order_delete', { order_id: id }),
    linkPurchaseOrderDocument: (id, body) =>
      executeWrite('purchase_order_component_link', { order_id: id, target_kind: 'pfr', ...(body || {}) }),
    linkPurchaseOrderExpected: (id, body) =>
      executeWrite('purchase_order_component_link', { order_id: id, target_kind: 'expected', ...(body || {}) }),
    unlinkPurchaseOrderComponent: (id, componentId) =>
      executeWrite('purchase_order_component_unlink', { order_id: id, component_id: componentId }),
    unlinkPurchaseOrderReceipt: (id, receiptKey) =>
      executeWrite('purchase_order_component_unlink', { order_id: id, receipt_key: receiptKey }),
    createReceiptGroup: (body) =>
      executeWrite('receipt_group_create', {
        receipt_keys: body?.receipt_keys,
        ...(body && 'name' in body ? { name: body.name } : {}),
        ...(body?.idempotency_key ? { idempotency_key: body.idempotency_key } : {}),
      }),
    unlinkReceiptGroupReceipt: (id, receiptKey, idempotencyKey) =>
      executeWrite('receipt_group_receipt_unlink', {
        group_id: id,
        receipt_key: receiptKey,
        ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
      }),
    deleteReceiptGroup: (id, idempotencyKey) =>
      executeWrite('receipt_group_delete', {
        group_id: id,
        ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
      }),
    renameReceiptGroup: (id, body) =>
      executeWrite('receipt_group_rename', {
        group_id: id,
        name: body?.name ?? null,
        ...(body?.idempotency_key ? { idempotency_key: body.idempotency_key } : {}),
      }),

    // Statement import, templates & category rules write parity
    previewStatementImport: async (payload) => {
      const inputFiles = Array.isArray(payload?.files) ? payload.files : [];
      const mergedFiles = [];
      let limits = null;
      for (const file of inputFiles) {
        const fileArgs = {
          filename: file.filename,
          content_base64: file.content_base64,
          ...(payload?.category_mode ? { category_mode: payload.category_mode } : {}),
          ...(file.format ? { format: file.format } : {}),
          ...(file.preset_id ? { template_id: file.preset_id } : {}),
          ...(file.account_id ? { account_id: file.account_id } : {}),
          ...(file.mapping ? { mapping: file.mapping } : {}),
          ...(file.options ? { options: file.options } : {}),
        };
        const raw = await rpcClient.callRaw('statement_import_preview', fileArgs);
        if (raw && typeof raw === 'object' && raw.isError) {
          const sc = raw.structuredContent && typeof raw.structuredContent === 'object' ? raw.structuredContent : null;
          if (
            sc &&
            Array.isArray(sc.files) &&
            (sc.code === 'IMPORT_ACCOUNT_REQUIRED' || sc.code === 'IMPORT_CURRENCY_MISMATCH')
          ) {
            mergedFiles.push(...sc.files);
            if (sc.limits) limits = sc.limits;
            continue;
          }
        }
        const data = unwrapToolResult(raw);
        if (Array.isArray(data?.files)) mergedFiles.push(...data.files);
        if (data?.limits) limits = data.limits;
      }
      return {
        category_mode: payload?.category_mode || 'manual',
        files: mergedFiles,
        ...(limits ? { limits } : {}),
      };
    },
    commitStatementImport: async (payload) => {
      const res = await executeWrite('statement_import_commit', payload);
      return adaptStatementCommitResult(res);
    },
    undoStatementImport: (id) =>
      executeWrite('statement_import_undo', { batch_id: id, phrase: 'UNDO IMPORT' }),
    createStatementTemplate: (document) =>
      executeWrite('template_create', { document }),
    updateStatementTemplate: (id, patch) =>
      executeWrite(
        'template_update',
        { template_id: id, ...(patch || {}) },
        { allowAutoConfirmFallback: true },
      ),
    deleteStatementTemplate: (id) =>
      executeWrite('template_delete', { template_id: id }),
    createCategoryRule: (payload) =>
      executeWrite('category_rule_create', sanitizeDefinedFields(payload, [
        'pattern', 'match_field', 'category', 'subcategory', 'priority',
      ])),
    updateCategoryRule: (id, payload) =>
      executeWrite('category_rule_update', {
        rule_id: id,
        ...sanitizeNullablePatchFields(payload, ['pattern', 'match_field', 'category', 'subcategory', 'priority']),
      }),
    deleteCategoryRule: (id) =>
      executeWrite('category_rule_delete', { rule_id: id }),

    // D1 Rules & recurring policies write parity
    createRuleSet: (body) =>
      executeWrite('rule_set_create', sanitizeNullablePatchFields(body, [
        'domain', 'scope_country', 'scope_locale', 'set_key', 'state',
        'effective_from', 'effective_to', 'priority', 'allow_shared_fallback',
        'label', 'description', 'entries',
      ])),
    updateRuleSet: (id, body) =>
      executeWrite('rule_set_update', {
        rule_set_id: id,
        ...(body?.revision !== undefined ? { expected_revision: body.revision } : {}),
        ...sanitizeNullablePatchFields(body, [
          'expected_revision', 'scope_country', 'scope_locale', 'set_key',
          'effective_from', 'effective_to', 'priority', 'allow_shared_fallback',
          'label', 'description',
        ]),
      }),
    deleteRuleSet: (id, revision) =>
      executeWrite('rule_set_delete', {
        rule_set_id: id,
        ...(revision !== undefined ? { expected_revision: revision } : {}),
      }),
    activateRuleSet: (id, revision) =>
      executeWrite('rule_set_activate', {
        rule_set_id: id,
        ...(revision !== undefined ? { expected_revision: revision } : {}),
      }),
    retireRuleSet: (id, revision) =>
      executeWrite('rule_set_retire', {
        rule_set_id: id,
        ...(revision !== undefined ? { expected_revision: revision } : {}),
      }),
    cloneRuleSet: (id, body = {}) =>
      executeWrite('rule_set_clone', {
        rule_set_id: id,
        ...sanitizeDefinedFields(body, ['activate', 'label']),
      }),
    upsertRuleEntry: (setId, body, entryId = null) =>
      executeWrite('rule_entry_upsert', {
        rule_set_id: setId,
        ...(entryId !== null && entryId !== undefined ? { entry_id: entryId } : {}),
        ...(body?.set_revision !== undefined ? { expected_set_revision: body.set_revision } : {}),
        ...(body?.expected_set_revision !== undefined ? { expected_set_revision: body.expected_set_revision } : {}),
        ...sanitizeNullablePatchFields(body, [
          'entry_key', 'match_type', 'match_field', 'pattern', 'priority', 'enabled', 'payload', 'meta',
        ]),
      }),
    deleteRuleEntry: (setId, entryId, revision) =>
      executeWrite('rule_entry_delete', {
        rule_set_id: setId,
        entry_id: entryId,
        ...(revision !== undefined ? { expected_set_revision: revision } : {}),
      }),
    importRulesBundle: (body) => {
      const raw = body && typeof body === 'object' ? body : {};
      const { replace_existing, mode, bundle, ...rest } = raw;
      const resolvedBundle = bundle && typeof bundle === 'object' ? bundle : rest;
      const resolvedMode = mode || (replace_existing ? 'replace' : 'merge');
      return executeWrite('rules_bundle_import', { bundle: resolvedBundle, mode: resolvedMode });
    },
    createRecurringPolicy: (body) =>
      executeWrite('recurring_policy_create', sanitizeNullablePatchFields(body, [
        'recurring_item_id', 'policy_type', 'scope_country', 'state',
        'effective_from', 'effective_to', 'priority', 'notes',
      ])),
    updateRecurringPolicyState: (id, body) =>
      executeWrite('recurring_policy_state_update', {
        policy_id: id,
        state: body?.state,
        ...(body?.expected_revision !== undefined ? { expected_revision: body.expected_revision } : {}),
      }),

    // Reset Data
    resetData: () => executeWrite('data_reset', { confirm_phrase: 'RESET' }),
  };
}
