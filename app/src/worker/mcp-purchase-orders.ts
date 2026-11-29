// MCP purchase-order tools. Grouping only. Writes confirm by default.
// Unlink and delete never accept auto_confirm.

import { COMPONENT_TYPES, isAllowedProviderOrderSlug, OPERATION_LINK_UNSUPPORTED_MESSAGE } from '../shared/purchase-orders';
import { canonicalizePfr } from '../shared/fiscal-receipts';
import {
  canonicalFromPfrKey,
  isReceiptIdentityToken,
  operationMembershipKey,
  pfrMembershipKey,
  tokenFromOperationKey,
} from '../shared/receipt-groups';

export const PURCHASE_READ_TOOLS = ['purchase_orders_list', 'purchase_order_get'] as const;

export const PURCHASE_WRITE_TOOLS = [
  'purchase_order_upsert',
  'purchase_order_update',
  'purchase_order_component_link',
  'purchase_order_component_update',
  'purchase_order_component_reconfirm',
  'purchase_order_component_unlink',
  'purchase_order_delete',
] as const;

export const PURCHASE_NO_AUTO_CONFIRM = [
  'purchase_order_component_unlink',
  'purchase_order_delete',
] as const;

const GROUPING = ' Grouping only; does not change operations, balances, analytics, or duplicate checks.';

const WRITE_OUTPUT = {
  resultType: { type: 'string' },
  requestState: { type: 'string' },
  description: { type: 'string' },
  written: { type: 'boolean' },
  tool: { type: 'string' },
  idempotency_key: { type: 'string' },
  arguments: { type: 'object' },
  error: { type: 'string' },
  operation_count_unchanged: { type: 'boolean' },
  balance_unchanged: { type: 'boolean' },
};

import { buildMcpToolUiMeta } from './mcp-assets';

const WRITE_UI = {
  resourceUri: 'ui://write-confirm',
  visibility: ['model', 'app'],
  csp: { resourceDomains: [] as string[] },
};

export interface PurchaseOrderToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

export function purchaseOrderToolDefinitions(notes: { mrtr: string; noAutoConfirm: string }): PurchaseOrderToolDefinition[] {
  const requestState = { type: 'string', description: 'Optional confirmation token returned by an input_required preview.' };
  return [
    {
      name: 'purchase_orders_list',
      description: 'List and search purchase orders. A shared date does not create a group and does not put receipts into one. Filter text matches provider, provider order id, note, date text, canonical PFR, and component label. Use limit and cursor to page. Omit limit to return every match.' + GROUPING,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          q: { type: 'string', description: 'Optional search text. Matching a date only filters; it does not group receipts.' },
          limit: { type: 'number', description: 'Page size from 1 to 100. Omit to return every match.' },
          cursor: { type: 'number', description: 'Exclusive id of the last order on the previous page. Requires limit.' },
        },
      },
      outputSchema: {
        type: 'object',
        properties: {
          orders: { type: 'array', items: { type: 'object' } },
          next_cursor: { type: ['number', 'null'] },
          limit: { type: ['number', 'null'] },
          error: { type: 'string' },
        },
      },
      _meta: buildMcpToolUiMeta({
        resourceUri: 'ui://money-flow/app',
        visibility: ['model', 'app'],
      }),
    },
    {
      name: 'purchase_order_get',
      description: 'Read one purchase order with its components, linked fiscal receipts, posted spend net of refunds, expected amounts, status, conflict flag, and difference. Grouping only. Does not change operations, balances, or analytics.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          order_id: { type: 'number', description: 'Purchase order id from purchase_orders_list or purchase_order_upsert.' },
        },
        required: ['order_id'],
      },
      outputSchema: {
        type: 'object',
        properties: {
          order: { type: 'object' },
          error: { type: 'string' },
        },
      },
    },
    {
      name: 'purchase_order_upsert',
      description: 'Create a purchase order or return the existing one for the same provider and provider_order_id. The first writer wins; a repeat does not overwrite. Change fields with the app, not by repeating this call. Requires scope "write" and confirmation (MRTR).' + GROUPING + notes.mrtr,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          provider: { type: 'string', description: 'Slug such as wolt, glovo, or other' },
          provider_order_id: { type: 'string' },
          order_date: { type: ['string', 'null'] },
          order_total_minor: { type: ['number', 'null'], description: 'Optional declared spend in minor units, >= 0' },
          order_total_currency: { type: ['string', 'null'] },
          order_total_source: { type: 'string', enum: ['provider_document', 'fiscal_document'] },
          order_total_reference: { type: ['string', 'null'], description: 'Free text, not a URL' },
          display_name: { type: ['string', 'null'], description: 'Optional human-friendly display title (1..120 chars, or null to clear)' },
          note: { type: ['string', 'null'] },
          idempotency_key: { type: 'string' },
          auto_confirm: { type: 'boolean' },
          requestState,
        },
        required: ['provider', 'provider_order_id', 'idempotency_key'],
      },
      outputSchema: { type: 'object', properties: { created: { type: 'boolean' }, order: { type: 'object' }, ...WRITE_OUTPUT } },
    },
    {
      name: 'purchase_order_update',
      description: 'Edit purchase-order metadata and/or declaratively set its linked receipts (receipt_keys) or full component list (components). Provider and provider_order_id stay as first written. Pass expected_revision for optimistic locking (required with receipt_keys or components). Additive declarative edits may use auto_confirm; edits that remove any member or expected row require human confirmation (MRTR).' + GROUPING + notes.mrtr,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          order_id: { type: 'number' },
          order_date: { type: ['string', 'null'] },
          order_total_minor: { type: ['number', 'null'], description: 'Declared spend in minor units, >= 0, or null to clear' },
          order_total_currency: { type: ['string', 'null'] },
          order_total_source: { type: ['string', 'null'], description: 'provider_document or fiscal_document, or null to clear' },
          order_total_reference: { type: ['string', 'null'] },
          display_name: { type: ['string', 'null'], description: 'Optional human-friendly display title (1..120 chars, or null to clear)' },
          note: { type: ['string', 'null'] },
          expected_revision: { type: 'number', description: 'Current purchase order revision (required when passing receipt_keys or components).' },
          receipt_keys: {
            type: 'array',
            items: { type: 'string' },
            description: 'Declarative replacement list of receipt keys (pfr:<canonical> or op:<token>); preserves expected components.',
          },
          components: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                component_type: { type: 'string', enum: [...COMPONENT_TYPES] },
                target_kind: { type: 'string', enum: ['pfr', 'operation', 'expected'] },
                fiscal_receipt_id: { type: ['string', 'null'] },
                operation_id: { type: ['number', 'null'] },
                receipt_key: { type: ['string', 'null'] },
                expected_amount_minor: { type: ['number', 'null'] },
                expected_currency: { type: ['string', 'null'] },
                label: { type: ['string', 'null'] },
              },
              required: ['component_type'],
            },
            description: 'Declarative replacement of all components (PFR, operation, and expected).',
          },
          idempotency_key: { type: 'string' },
          auto_confirm: { type: 'boolean' },
          requestState,
        },
        required: ['order_id', 'idempotency_key'],
      },
      outputSchema: { type: 'object', properties: { order: { type: 'object' }, ...WRITE_OUTPUT } },
    },
    {
      name: 'purchase_order_component_link',
      description: 'Link a fiscal receipt id (PFR), a non-fiscal operation (by operation_id or op:<token> receipt_key), or an expected, not-posted component to an order. Requires scope "write" and confirmation (MRTR).' + GROUPING + notes.mrtr,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          order_id: { type: 'number' },
          component_type: { type: 'string', enum: ['goods', 'service_fee', 'delivery_fee', 'tip', 'discount', 'refund', 'other'] },
          target_kind: { type: 'string', enum: ['pfr', 'expected', 'operation'] },
          fiscal_receipt_id: { type: ['string', 'null'] },
          operation_id: { type: ['number', 'null'], description: 'Operation id to attach (uses canonical PFR if present, or op:<token> otherwise).' },
          receipt_key: { type: ['string', 'null'], description: 'Stable receipt key (pfr:<canonical> or op:<token>).' },
          expected_amount_minor: { type: ['number', 'null'], description: 'Signed spend contribution. Positive charge, negative discount or refund. Never posted.' },
          expected_currency: { type: ['string', 'null'] },
          label: { type: ['string', 'null'] },
          idempotency_key: { type: 'string' },
          auto_confirm: { type: 'boolean' },
          requestState,
        },
        required: ['order_id', 'component_type', 'idempotency_key'],
      },
      outputSchema: {
        type: 'object',
        properties: {
          created: { type: 'boolean' },
          component_id: { type: ['number', 'null'] },
          receipt_key: { type: ['string', 'null'] },
          order: { type: 'object' },
          ...WRITE_OUTPUT,
        },
      },
    },
    {
      name: 'purchase_order_component_update',
      description: 'Edit one component or linked receipt (identify by component_id or receipt_key). component_type is the role (goods, delivery fee, and the other roles). For a PFR component, fiscal_receipt_id relinks that same component to another existing receipt and does not move or delete the operation. For an expected component, edit the expected amount, currency, and label. Requires scope "write" and confirmation (MRTR).' + GROUPING + notes.mrtr,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          order_id: { type: 'number' },
          component_id: { type: 'number' },
          receipt_key: { type: 'string', description: 'Stable receipt key (pfr:<canonical> or op:<token>) when editing without component_id.' },
          component_type: { type: 'string', enum: ['goods', 'service_fee', 'delivery_fee', 'tip', 'discount', 'refund', 'other'] },
          fiscal_receipt_id: { type: 'string', description: 'New PFR for a PFR component. Canonicalized before the unique check.' },
          expected_amount_minor: { type: 'number', description: 'Signed expected spend. Expected components only.' },
          expected_currency: { type: 'string' },
          label: { type: ['string', 'null'] },
          idempotency_key: { type: 'string' },
          auto_confirm: { type: 'boolean' },
          requestState,
        },
        required: ['order_id', 'idempotency_key'],
      },
      outputSchema: {
        type: 'object',
        properties: {
          component_id: { type: ['number', 'null'] },
          receipt_key: { type: ['string', 'null'] },
          order: { type: 'object' },
          ...WRITE_OUTPUT,
        },
      },
    },
    {
      name: 'purchase_order_component_reconfirm',
      description: 'Unsupported. There is no operation fingerprint to reconfirm. ' + OPERATION_LINK_UNSUPPORTED_MESSAGE + notes.mrtr,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          order_id: { type: 'number' },
          component_id: { type: 'number' },
          idempotency_key: { type: 'string' },
          requestState,
        },
        required: ['order_id', 'component_id', 'idempotency_key'],
      },
      outputSchema: { type: 'object', properties: { ...WRITE_OUTPUT } },
    },
    {
      name: 'purchase_order_component_unlink',
      description: 'Unlink one order component or receipt (by component_id or receipt_key). Operations are not deleted. ' + notes.noAutoConfirm + 'Requires scope "write" and confirmation (MRTR).' + GROUPING + notes.mrtr,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          order_id: { type: 'number' },
          component_id: { type: 'number' },
          receipt_key: { type: 'string', description: 'Target receipt key (pfr:<canonical> or op:<token>) when unlinking without component_id.' },
          idempotency_key: { type: 'string' },
          requestState,
        },
        required: ['order_id', 'idempotency_key'],
      },
      outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, order: { type: 'object' }, ...WRITE_OUTPUT } },
    },
    {
      name: 'purchase_order_delete',
      description: 'Delete an order and its links. Operations and balances stay. ' + notes.noAutoConfirm + 'Requires scope "write" and confirmation (MRTR).' + GROUPING + notes.mrtr,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          order_id: { type: 'number' },
          idempotency_key: { type: 'string' },
          requestState,
        },
        required: ['order_id', 'idempotency_key'],
      },
      outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, ...WRITE_OUTPUT } },
    },
  ].map((tool) => (
    tool.name === 'purchase_orders_list' || tool.name === 'purchase_order_get'
      ? tool
      : { ...tool, _meta: { ui: WRITE_UI } }
  )) as PurchaseOrderToolDefinition[];
}

function rejected(args: Record<string, unknown>, allowed: string[], tool: string): string | null {
  const extra = Object.keys(args).filter((key) => !allowed.includes(key));
  if (extra.length === 0) return null;
  return `Fields not allowed for ${tool}: ${extra.join(', ')}. Allowed fields: ${allowed.join(', ')}`;
}

function positiveId(value: unknown, field: string): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) return null;
  return value;
}

export async function validatePurchaseOrderWrite(
  name: string,
  args: Record<string, unknown>,
  idempotencyKey: string,
  db?: D1Database,
): Promise<{ error?: string; description?: string; confirmedArgs?: Record<string, unknown>; forceConfirmation?: boolean }> {
  if (name === 'purchase_order_component_reconfirm') {
    return { error: OPERATION_LINK_UNSUPPORTED_MESSAGE };
  }
  if (name === 'purchase_order_upsert') {
    const allowed = [
      'provider', 'provider_order_id', 'order_date', 'order_total_minor', 'order_total_currency',
      'order_total_source', 'order_total_reference', 'display_name', 'note', 'idempotency_key', 'requestState',
    ];
    const extra = rejected(args, allowed, name);
    if (extra) return { error: extra };
    if (typeof args.provider !== 'string' || typeof args.provider_order_id !== 'string') {
      return { error: 'provider and provider_order_id are required' };
    }
    if (!isAllowedProviderOrderSlug(args.provider)) {
      return { error: 'ORDER_FIELD_INVALID: provider must be 1..40 lowercase slug characters and cannot be reserved "manual"' };
    }
    const confirmed: Record<string, unknown> = {
      provider: args.provider,
      provider_order_id: args.provider_order_id,
      idempotency_key: idempotencyKey,
    };
    for (const field of ['order_date', 'order_total_minor', 'order_total_currency', 'order_total_source', 'order_total_reference', 'display_name', 'note']) {
      if (field in args) confirmed[field] = args[field];
    }
    return {
      description: `Confirm saving purchase order ${args.provider} ${args.provider_order_id}. Grouping only: operations, balances, analytics, and duplicate checks stay unchanged.`,
      confirmedArgs: confirmed,
    };
  }
  if (name === 'purchase_order_update') {
    const allowed = [
      'order_id', 'order_date', 'order_total_minor', 'order_total_currency',
      'order_total_source', 'order_total_reference', 'display_name', 'note',
      'expected_revision', 'receipt_keys', 'components',
      'idempotency_key', 'requestState',
    ];
    const extra = rejected(args, allowed, name);
    if (extra) return { error: extra };
    const orderId = positiveId(args.order_id, 'order_id');
    if (orderId === null) return { error: 'Invalid order_id' };
    if ('receipt_keys' in args && 'components' in args) {
      return { error: 'ORDER_FIELD_INVALID: cannot pass both receipt_keys and components' };
    }
    const editable = [
      'order_date', 'order_total_minor', 'order_total_currency',
      'order_total_source', 'order_total_reference', 'display_name', 'note',
      'receipt_keys', 'components',
    ];
    if (!editable.some((field) => field in args)) return { error: 'At least one metadata, receipt_keys, or components field is required' };
    const hasExpectedRev = args.expected_revision !== undefined && args.expected_revision !== null;
    if (hasExpectedRev && (typeof args.expected_revision !== 'number' || !Number.isInteger(args.expected_revision) || args.expected_revision < 0)) {
      return { error: 'ORDER_FIELD_INVALID: expected_revision must be a non-negative integer' };
    }
    const isDeclarative = 'receipt_keys' in args || 'components' in args;
    if (isDeclarative && !hasExpectedRev) {
      return { error: 'ORDER_FIELD_INVALID: expected_revision is required when setting receipt_keys or components' };
    }
    const confirmed: Record<string, unknown> = { order_id: orderId, idempotency_key: idempotencyKey };
    for (const field of [...editable, 'expected_revision']) {
      if (field in args) confirmed[field] = args[field];
    }
    let forceConfirmation = false;
    let diffSummary = '';
    if (isDeclarative) {
      const desiredKeys = new Set<string>();
      const desiredExpectedSigs = new Set<string>();
      if ('receipt_keys' in args) {
        if (!Array.isArray(args.receipt_keys)) return { error: 'ORDER_FIELD_INVALID: receipt_keys must be an array' };
        for (const raw of args.receipt_keys) {
          if (typeof raw !== 'string') return { error: 'ORDER_FIELD_INVALID: receipt_keys items must be strings' };
          const pfr = canonicalFromPfrKey(raw);
          const token = tokenFromOperationKey(raw);
          const key = pfr ? pfrMembershipKey(pfr) : token ? operationMembershipKey(token) : null;
          if (!key) return { error: `ORDER_FIELD_INVALID: invalid receipt_key ${raw}` };
          desiredKeys.add(key);
        }
      } else if ('components' in args) {
        if (!Array.isArray(args.components)) return { error: 'ORDER_FIELD_INVALID: components must be an array' };
        for (const raw of args.components) {
          if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
            return { error: 'ORDER_FIELD_INVALID: component items must be objects' };
          }
          const comp = raw as Record<string, unknown>;
          if (typeof comp.receipt_key === 'string' && comp.receipt_key.trim()) {
            const pfr = canonicalFromPfrKey(comp.receipt_key);
            const token = tokenFromOperationKey(comp.receipt_key);
            const key = pfr ? pfrMembershipKey(pfr) : token ? operationMembershipKey(token) : null;
            if (!key) return { error: `ORDER_FIELD_INVALID: invalid component receipt_key` };
            desiredKeys.add(key);
          } else if (typeof comp.operation_id === 'number' && Number.isSafeInteger(comp.operation_id) && comp.operation_id > 0) {
            if (db) {
              const opRow = await db.prepare('SELECT fiscal_receipt_id, receipt_identity_token FROM operations WHERE id = ?')
                .bind(comp.operation_id).first<{ fiscal_receipt_id: string | null; receipt_identity_token: string | null }>();
              if (opRow) {
                const parsedPfr = canonicalizePfr(opRow.fiscal_receipt_id);
                if (parsedPfr.ok && parsedPfr.value) desiredKeys.add(pfrMembershipKey(parsedPfr.value));
                else if (isReceiptIdentityToken(opRow.receipt_identity_token)) desiredKeys.add(operationMembershipKey(opRow.receipt_identity_token));
              }
            }
          } else if (typeof comp.fiscal_receipt_id === 'string' && comp.fiscal_receipt_id.trim()) {
            const parsedPfr = canonicalizePfr(comp.fiscal_receipt_id);
            if (!parsedPfr.ok || !parsedPfr.value) return { error: 'INVALID_FISCAL_RECEIPT_ID' };
            desiredKeys.add(pfrMembershipKey(parsedPfr.value));
          } else if (comp.expected_amount_minor !== undefined && comp.expected_currency !== undefined) {
            const label = typeof comp.label === 'string' ? comp.label.trim() : '';
            desiredExpectedSigs.add(
              `${String(comp.component_type)}\0${String(comp.expected_amount_minor)}\0${String(comp.expected_currency).trim().toUpperCase()}\0${label}`,
            );
          }
        }
      }
      if (db) {
        const orderRow = await db.prepare("SELECT revision FROM purchase_orders WHERE id = ? AND kind = 'provider'")
          .bind(orderId).first<{ revision: number }>();
        if (!orderRow) return { error: 'ORDER_NOT_FOUND' };
        if (hasExpectedRev && orderRow.revision !== args.expected_revision) {
          return { error: `ORDER_STALE: expected_revision ${args.expected_revision} does not match current revision ${orderRow.revision}` };
        }
        const [memberRows, pfrCompRows, expectedRows] = await Promise.all([
          db.prepare('SELECT receipt_key FROM receipt_membership WHERE order_id = ?').bind(orderId).all<{ receipt_key: string }>(),
          db.prepare("SELECT pfr_canonical FROM purchase_order_components WHERE order_id = ? AND target_kind = 'pfr' AND pfr_canonical IS NOT NULL")
            .bind(orderId).all<{ pfr_canonical: string }>(),
          db.prepare("SELECT component_type, expected_amount_minor, expected_currency, label FROM purchase_order_components WHERE order_id = ? AND target_kind = 'expected'")
            .bind(orderId).all<{ component_type: string; expected_amount_minor: number; expected_currency: string; label: string | null }>(),
        ]);
        const currentKeys = new Set<string>([
          ...(memberRows.results ?? []).map((r) => r.receipt_key),
          ...(pfrCompRows.results ?? []).map((r) => `pfr:${r.pfr_canonical}`),
        ]);
        const addedKeys = [...desiredKeys].filter((k) => !currentKeys.has(k));
        const removedKeys = [...currentKeys].filter((k) => !desiredKeys.has(k));
        let removedExpectedCount = 0;
        if ('components' in args) {
          for (const row of expectedRows.results ?? []) {
            const sig = `${row.component_type}\0${row.expected_amount_minor}\0${row.expected_currency}\0${row.label ?? ''}`;
            if (!desiredExpectedSigs.has(sig)) removedExpectedCount += 1;
          }
        }
        forceConfirmation = removedKeys.length > 0 || removedExpectedCount > 0;
        const parts: string[] = [];
        if (addedKeys.length > 0) parts.push(`add ${addedKeys.length} (${addedKeys.join(', ')})`);
        if (removedKeys.length > 0) parts.push(`remove ${removedKeys.length} (${removedKeys.join(', ')})`);
        if (removedExpectedCount > 0) parts.push(`drop ${removedExpectedCount} expected component(s)`);
        if (parts.length > 0) diffSummary = ` Membership diff: ${parts.join('; ')}.`;
      } else {
        forceConfirmation = true;
      }
    } else if (db && hasExpectedRev) {
      const orderRow = await db.prepare("SELECT revision FROM purchase_orders WHERE id = ? AND kind = 'provider'")
        .bind(orderId).first<{ revision: number }>();
      if (orderRow && orderRow.revision !== args.expected_revision) {
        return { error: `ORDER_STALE: expected_revision ${args.expected_revision} does not match current revision ${orderRow.revision}` };
      }
    }
    return {
      description: `Confirm editing purchase order ${orderId}.${diffSummary} Provider and provider order id stay unchanged. Operations, balances, analytics, and duplicate checks stay unchanged.`,
      confirmedArgs: confirmed,
      ...(forceConfirmation ? { forceConfirmation: true } : {}),
    };
  }
  if (name === 'purchase_order_component_link') {
    const allowed = [
      'order_id', 'component_type', 'target_kind', 'fiscal_receipt_id', 'operation_id', 'receipt_key',
      'expected_amount_minor', 'expected_currency', 'label', 'idempotency_key', 'requestState',
    ];
    const extra = rejected(args, allowed, name);
    if (extra) return { error: extra };
    const orderId = positiveId(args.order_id, 'order_id');
    if (orderId === null) return { error: 'Invalid order_id' };
    if (typeof args.component_type !== 'string') return { error: 'component_type is required' };
    const confirmed: Record<string, unknown> = {
      order_id: orderId,
      component_type: args.component_type,
      idempotency_key: idempotencyKey,
    };
    for (const field of ['target_kind', 'fiscal_receipt_id', 'operation_id', 'receipt_key', 'expected_amount_minor', 'expected_currency', 'label']) {
      if (field in args) confirmed[field] = args[field];
    }
    const target = typeof args.receipt_key === 'string' && args.receipt_key.trim()
      ? `receipt ${args.receipt_key.trim()}`
      : typeof args.operation_id === 'number'
        ? `operation ${args.operation_id}`
        : typeof args.fiscal_receipt_id === 'string' && args.fiscal_receipt_id.trim()
          ? `PFR ${args.fiscal_receipt_id.trim()}`
          : `expected ${String(args.expected_amount_minor)} ${String(args.expected_currency ?? '')}`;
    return {
      description: `Confirm linking ${target} to purchase order ${orderId} as ${args.component_type}. Grouping only: operations, balances, analytics, and duplicate checks stay unchanged.`,
      confirmedArgs: confirmed,
    };
  }
  if (name === 'purchase_order_component_update') {
    const allowed = [
      'order_id', 'component_id', 'receipt_key', 'component_type', 'fiscal_receipt_id',
      'expected_amount_minor', 'expected_currency', 'label', 'idempotency_key', 'requestState',
    ];
    const extra = rejected(args, allowed, name);
    if (extra) return { error: extra };
    const orderId = positiveId(args.order_id, 'order_id');
    const componentId = args.component_id !== undefined ? positiveId(args.component_id, 'component_id') : null;
    const receiptKey = typeof args.receipt_key === 'string' && args.receipt_key.trim().length > 0 ? args.receipt_key.trim() : null;
    if (orderId === null || (componentId === null && receiptKey === null) || (componentId !== null && receiptKey !== null)) {
      return { error: 'Provide order_id and exactly one of component_id or receipt_key' };
    }
    if (receiptKey !== null) {
      if ('fiscal_receipt_id' in args || 'expected_amount_minor' in args || 'expected_currency' in args) {
        return { error: 'receipt_key updates support component_type and label only' };
      }
      const editableByKey = ['component_type', 'label'];
      if (!editableByKey.some((field) => field in args)) return { error: 'At least one component field is required' };
      const confirmed: Record<string, unknown> = {
        order_id: orderId,
        receipt_key: receiptKey,
        idempotency_key: idempotencyKey,
      };
      for (const field of editableByKey) {
        if (field in args) confirmed[field] = args[field];
      }
      return {
        description: `Confirm editing receipt link ${receiptKey} on purchase order ${orderId}. The fiscal documents and operations stay in the ledger.`,
        confirmedArgs: confirmed,
      };
    }
    const editable = ['component_type', 'fiscal_receipt_id', 'expected_amount_minor', 'expected_currency', 'label'];
    if (!editable.some((field) => field in args)) return { error: 'At least one component field is required' };
    const confirmed: Record<string, unknown> = {
      order_id: orderId,
      component_id: componentId,
      idempotency_key: idempotencyKey,
    };
    for (const field of editable) {
      if (field in args) confirmed[field] = args[field];
    }
    return {
      description: `Confirm editing component ${componentId} on purchase order ${orderId}. The fiscal documents and operations stay in the ledger.`,
      confirmedArgs: confirmed,
    };
  }
  if (name === 'purchase_order_component_unlink') {
    const extra = rejected(args, ['order_id', 'component_id', 'receipt_key', 'idempotency_key', 'requestState'], name);
    if (extra) return { error: extra };
    const orderId = positiveId(args.order_id, 'order_id');
    const componentId = args.component_id !== undefined ? positiveId(args.component_id, 'component_id') : null;
    const receiptKey = typeof args.receipt_key === 'string' && args.receipt_key.trim().length > 0 ? args.receipt_key.trim() : null;
    if (orderId === null || (componentId === null && receiptKey === null) || (componentId !== null && receiptKey !== null)) {
      return { error: 'Provide order_id and exactly one of component_id or receipt_key' };
    }
    const targetLabel = componentId !== null ? `component ${componentId}` : `receipt ${receiptKey}`;
    return {
      description: `Confirm unlinking ${targetLabel} from purchase order ${orderId}. The operation rows stay.`,
      confirmedArgs: componentId !== null
        ? { order_id: orderId, component_id: componentId, idempotency_key: idempotencyKey }
        : { order_id: orderId, receipt_key: receiptKey, idempotency_key: idempotencyKey },
    };
  }
  if (name === 'purchase_order_delete') {
    const extra = rejected(args, ['order_id', 'idempotency_key', 'requestState'], name);
    if (extra) return { error: extra };
    const orderId = positiveId(args.order_id, 'order_id');
    if (orderId === null) return { error: 'Invalid order_id' };
    return {
      description: `Confirm deleting purchase order ${orderId} and its links. Operations and balances stay.`,
      confirmedArgs: { order_id: orderId, idempotency_key: idempotencyKey },
    };
  }
  return { error: `Unknown tool: ${name}` };
}

export function purchaseOrderWriteRequest(
  name: string,
  args: Record<string, unknown>,
  origin: string,
  headers: Headers,
): Request | null {
  if (name === 'purchase_order_upsert') {
    const { idempotency_key: _ignored, ...body } = args;
    return new Request(new URL('/purchase-orders', origin).toString(), {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
  }
  if (name === 'purchase_order_update') {
    const { order_id, idempotency_key: _ignored, ...body } = args;
    return new Request(new URL(`/purchase-orders/${order_id}`, origin).toString(), {
      method: 'PATCH',
      headers,
      body: JSON.stringify(body),
    });
  }
  if (name === 'purchase_order_component_link') {
    const { order_id, idempotency_key: _ignored, ...body } = args;
    return new Request(new URL(`/purchase-orders/${order_id}/components`, origin).toString(), {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
  }
  if (name === 'purchase_order_component_update') {
    if (typeof args.receipt_key === 'string') {
      const { order_id, receipt_key, idempotency_key: _ignored, ...body } = args;
      return new Request(new URL(`/purchase-orders/${order_id}/receipts/${encodeURIComponent(receipt_key)}`, origin).toString(), {
        method: 'PATCH',
        headers,
        body: JSON.stringify(body),
      });
    }
    const { order_id, component_id, idempotency_key: _ignored, ...body } = args;
    return new Request(new URL(`/purchase-orders/${order_id}/components/${component_id}`, origin).toString(), {
      method: 'PATCH',
      headers,
      body: JSON.stringify(body),
    });
  }
  if (name === 'purchase_order_component_unlink') {
    if (typeof args.receipt_key === 'string') {
      return new Request(new URL(`/purchase-orders/${args.order_id}/receipts/${encodeURIComponent(args.receipt_key)}`, origin).toString(), {
        method: 'DELETE',
        headers,
      });
    }
    return new Request(new URL(`/purchase-orders/${args.order_id}/components/${args.component_id}`, origin).toString(), {
      method: 'DELETE',
      headers,
    });
  }
  if (name === 'purchase_order_delete') {
    return new Request(new URL(`/purchase-orders/${args.order_id}`, origin).toString(), {
      method: 'DELETE',
      headers,
    });
  }
  if (name === 'purchase_order_component_reconfirm') {
    return new Request(new URL(`/purchase-orders/${args.order_id}/components/${args.component_id}/reconfirm`, origin).toString(), {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
  }
  return null;
}
