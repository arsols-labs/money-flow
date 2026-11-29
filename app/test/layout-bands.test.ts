import { describe, expect, it } from 'vitest';
import { buildAnalyticsBands } from '../src/ui/layoutBands';
import { ANALYTICS_BLOCK_DEFS, DEFAULT_ANALYTICS_CONFIG } from '../src/ui/analyticsLayout';

describe('buildAnalyticsBands', () => {
  it('groups default Analytics blocks into full bands and balanced 2-column rows in DOM order', () => {
    const bands = buildAnalyticsBands(DEFAULT_ANALYTICS_CONFIG, ANALYTICS_BLOCK_DEFS);
    expect(bands.map((b) => (b.type === 'full' ? `full:${b.block.id}` : `row:${b.left?.id}|${b.right?.id}`))).toEqual([
      'full:metrics',
      'full:trend',
      'row:top_items|categories',
      'row:subcategories|merchants',
      'row:recurring|receipts',
      'full:fx_rates',
    ]);
  });

  it('auto-stretches a lone unpaired auto block to full width without leaving holes', () => {
    const withoutMerchants = DEFAULT_ANALYTICS_CONFIG.filter((b) => b.id !== 'merchants');
    const bands = buildAnalyticsBands(withoutMerchants, ANALYTICS_BLOCK_DEFS);

    expect(bands).toHaveLength(6);
    expect(bands[2]).toMatchObject({ type: 'row', left: { id: 'top_items' }, right: { id: 'categories' } });
    expect(bands[3]).toMatchObject({ type: 'row', left: { id: 'subcategories' }, right: { id: 'recurring' } });
    expect(bands[4]).toEqual({
      type: 'full',
      block: { id: 'receipts', visible: true, column: 'auto' },
      stretched: true,
    });
  });

  it('preserves explicit left/right/full column pins from DashboardSettingsModal even when solo', () => {
    const custom = [
      { id: 'metrics', visible: true, column: 'full' },
      { id: 'top_items', visible: true, column: 'right' },
      { id: 'categories', visible: true, column: 'auto' },
      { id: 'receipts', visible: true, column: 'left' },
    ];
    const bands = buildAnalyticsBands(custom, ANALYTICS_BLOCK_DEFS);
    expect(bands).toEqual([
      { type: 'full', block: custom[0], stretched: false },
      { type: 'row', left: custom[2], right: custom[1] },
      { type: 'row', left: custom[3], right: null },
    ]);
  });

  it('respects user reordering and explicit full bands as visual band separators', () => {
    const custom = [
      { id: 'top_items', visible: true, column: 'auto' },
      { id: 'trend', visible: true, column: 'full' },
      { id: 'categories', visible: true, column: 'auto' },
      { id: 'merchants', visible: true, column: 'auto' },
    ];
    const bands = buildAnalyticsBands(custom, ANALYTICS_BLOCK_DEFS);
    expect(bands).toEqual([
      { type: 'full', block: custom[0], stretched: true },
      { type: 'full', block: custom[1], stretched: false },
      { type: 'row', left: custom[2], right: custom[3] },
    ]);
  });

  it('allows setting a normally full block like metrics to left/right', () => {
    const custom = [
      { id: 'metrics', visible: true, column: 'left' },
      { id: 'categories', visible: true, column: 'right' },
    ];
    const bands = buildAnalyticsBands(custom, ANALYTICS_BLOCK_DEFS);
    expect(bands).toEqual([{ type: 'row', left: custom[0], right: custom[1] }]);
  });
});
