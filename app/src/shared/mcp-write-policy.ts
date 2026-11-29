/**
 * Single canonical source of truth for MCP write confirmation & annotation policy.
 * Imported by both the Worker MCP server/catalog and the MCP App client transport.
 */

export const NO_AUTO_CONFIRM_WRITE_TOOL_NAMES = [
  'account_delete',
  'account_alias_delete',
  'transfer_delete',
  'backup_import',
  'operation_delete',
  'planned_item_delete',
  'recurring_item_delete',
  'fx_rate_delete',
  'data_reset',
  'category_rule_delete',
  'template_delete',
  'statement_import_undo',
  'purchase_order_component_unlink',
  'purchase_order_delete',
  'receipt_group_receipt_unlink',
  'receipt_group_delete',
  'rule_set_delete',
  'rule_entry_delete',
  'rules_bundle_import',
] as const;

/**
 * High-risk tools whose effect can irreversibly remove ledger, configuration, or order metadata
 * that the remaining ledger cannot reconstruct. Used for danger styling in MCP App modals and
 * refusal messages. Note: in MCP `tools/list`, all state-changing write tools advertise
 * `annotations.destructiveHint: true` so MCP hosts trigger native user confirmation prompts.
 */
export const DESTRUCTIVE_ANNOTATION_TOOL_NAMES = [
  'account_delete',
  'account_alias_delete',
  'transfer_delete',
  'backup_import',
  'operation_delete',
  'planned_item_delete',
  'recurring_item_delete',
  'recurring_item_cancel_period_fulfillment',
  'fx_rate_delete',
  'data_reset',
  'category_rule_delete',
  'template_delete',
  'statement_import_undo',
  'purchase_order_delete',
  'receipt_group_delete',
  'rule_set_delete',
  'rule_entry_delete',
  'rules_bundle_import',
] as const;

export const NO_AUTO_CONFIRM_WRITE_TOOLS = new Set<string>(NO_AUTO_CONFIRM_WRITE_TOOL_NAMES);

export const DESTRUCTIVE_ANNOTATION_TOOLS = new Set<string>(DESTRUCTIVE_ANNOTATION_TOOL_NAMES);

/** auto_confirm is refused for these setting keys: a change recalculates every conversion and report. */
export const NO_AUTO_CONFIRM_SETTING_KEYS = new Set<string>(['base_currency']);

/** Concise per-tool note used in tool descriptions without repeating unrelated destructive tool names. */
export const NO_AUTO_CONFIRM_TOOL_NOTE =
  'Two-step confirmation via requestState is always required for this tool (auto_confirm is not accepted). ';

export function noAutoConfirmRefusalMessage(toolName: string): string {
  if (DESTRUCTIVE_ANNOTATION_TOOLS.has(toolName)) {
    return `Error executing tool: auto_confirm is not accepted for ${toolName}; a destructive change always needs a human confirmation through requestState`;
  }
  return `Error executing tool: auto_confirm is not accepted for ${toolName}; this change always needs a human confirmation through requestState`;
}
