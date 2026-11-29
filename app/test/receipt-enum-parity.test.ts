import { describe, expect, it } from 'vitest';
import {
  COMPONENT_TYPES,
  ORDER_TOTAL_SOURCES,
  type ComponentReason,
} from '../src/shared/purchase-orders';
import { EXCLUDED_FROM_BACKUP, USER_TABLES } from '../src/worker/backup';
import { purchaseOrderToolDefinitions } from '../src/worker/mcp-purchase-orders';
import de from '../src/ui/locales/de.json';
import en from '../src/ui/locales/en.json';
import es from '../src/ui/locales/es.json';
import fr from '../src/ui/locales/fr.json';
import pt from '../src/ui/locales/pt.json';
import ru from '../src/ui/locales/ru.json';
import sr from '../src/ui/locales/sr.json';

type LocaleDict = typeof en;

const LOCALES: Array<[string, LocaleDict]> = [
  ['en', en],
  ['ru', ru],
  ['de', de],
  ['es', es],
  ['fr', fr],
  ['pt', pt],
  ['sr', sr],
];

const EXPECTED_COMPONENT_REASONS: readonly ComponentReason[] = [
  'epoch_changed',
  'pfr_missing',
  'op_missing',
  'conflict',
];

function toolByName(name: string) {
  const tool = purchaseOrderToolDefinitions({ mrtr: '', noAutoConfirm: '' }).find(
    (entry) => entry.name === name,
  );
  if (!tool) {
    throw new Error(`Missing MCP tool definition: ${name}`);
  }
  return tool;
}

describe('receipt and purchase-order enum parity', () => {
  it('matches MCP tool schema enums to shared purchase-order constants', () => {
    const upsertProps = toolByName('purchase_order_upsert').inputSchema.properties as Record<
      string,
      { enum?: readonly string[] }
    >;
    expect(upsertProps.order_total_source.enum).toEqual([...ORDER_TOTAL_SOURCES]);

    const updateProps = toolByName('purchase_order_update').inputSchema.properties as Record<
      string,
      {
        enum?: readonly string[];
        items?: { properties?: Record<string, { enum?: readonly string[] }> };
      }
    >;
    expect(updateProps.components.items?.properties?.component_type.enum).toEqual([
      ...COMPONENT_TYPES,
    ]);

    const linkProps = toolByName('purchase_order_component_link').inputSchema
      .properties as Record<string, { enum?: readonly string[] }>;
    expect(linkProps.component_type.enum).toEqual([...COMPONENT_TYPES]);

    const compUpdateProps = toolByName('purchase_order_component_update').inputSchema
      .properties as Record<string, { enum?: readonly string[] }>;
    expect(compUpdateProps.component_type.enum).toEqual([...COMPONENT_TYPES]);
  });

  it('keeps backup USER_TABLES and EXCLUDED_FROM_BACKUP disjoint and complete for receipt tables', () => {
    const userSet = new Set<string>(USER_TABLES);
    const excludedSet = new Set<string>(EXCLUDED_FROM_BACKUP);
    for (const table of excludedSet) {
      expect(userSet.has(table)).toBe(false);
    }
    expect(userSet.has('purchase_orders')).toBe(true);
    expect(userSet.has('purchase_order_components')).toBe(true);
    expect(userSet.has('receipt_membership')).toBe(true);
    expect(userSet.has('receipt_group_requests')).toBe(true);
    expect(excludedSet.has('integrity_guard')).toBe(true);
    expect(excludedSet.has('oauth_consent_nonces')).toBe(true);
  });

  it('defines purchase-order reason, unified card title, and error keys across all locales', () => {
    for (const [code, dict] of LOCALES) {
      const orders = (dict as {
        data?: { orders?: Record<string, unknown> & { reason?: Record<string, string> } };
      }).data?.orders;
      for (const key of ['titleWithPlace', 'titleFallback', 'detailsId'] as const) {
        expect(typeof orders?.[key], `${code} missing data.orders.${key}`).toBe('string');
        expect(String(orders?.[key] ?? '').length, `${code} empty data.orders.${key}`).toBeGreaterThan(0);
      }
      const reasons = orders?.reason;
      expect(reasons, `${code} missing data.orders.reason`).toBeTruthy();
      for (const reason of EXPECTED_COMPONENT_REASONS) {
        expect(typeof reasons?.[reason], `${code} missing reason.${reason}`).toBe('string');
        expect((reasons?.[reason] ?? '').length, `${code} empty reason.${reason}`).toBeGreaterThan(
          0,
        );
      }

      const errors = (dict as { errors?: Record<string, string> }).errors;
      expect(typeof errors?.ORDER_STALE, `${code} missing errors.ORDER_STALE`).toBe('string');
      expect(typeof errors?.RECEIPT_IN_GROUP, `${code} missing errors.RECEIPT_IN_GROUP`).toBe(
        'string',
      );
    }
  });
});
