// Groups Analytics dashboard blocks into DOM-ordered full-width and 2-column bands.
// Preserves visual-to-Tab order while keeping DashboardSettingsModal overrides intact.
import { ANALYTICS_BLOCK_DEFS } from './analyticsLayout.js';

function isFullBlock(block, blockDefs) {
  if (!block) return false;
  if (block.column === 'full') return true;
  if (block.column === 'left' || block.column === 'right') return false;
  return blockDefs?.[block.id]?.autoColumn === 'full';
}

function flushHalfGroup(group, bands) {
  if (group.length === 0) return;

  /** @type {Array<{ left: any, right: any }>} */
  const rows = [];

  const placeInSlot = (block, side) => {
    let row = rows.find((r) => r[side] === null);
    if (!row) {
      row = { left: null, right: null };
      rows.push(row);
    }
    row[side] = block;
  };

  const placeAuto = (block) => {
    for (const row of rows) {
      if (row.left === null) {
        row.left = block;
        return;
      }
      if (row.right === null) {
        row.right = block;
        return;
      }
    }
    rows.push({ left: block, right: null });
  };

  for (const block of group) {
    if (block.column === 'left') {
      placeInSlot(block, 'left');
    } else if (block.column === 'right') {
      placeInSlot(block, 'right');
    } else {
      placeAuto(block);
    }
  }

  for (const row of rows) {
    const solo = row.left && !row.right ? row.left : !row.left && row.right ? row.right : null;
    if (solo && (!solo.column || solo.column === 'auto')) {
      bands.push({ type: 'full', block: solo, stretched: true });
    } else {
      bands.push({ type: 'row', left: row.left, right: row.right });
    }
  }
}

/**
 * Builds an ordered list of full-width bands and equal-height 2-column row bands
 * from visible blocks without CSS order shuffling or grid-auto-flow dense holes.
 *
 * @param {Array<{ id: string, visible?: boolean, column?: string }>} visibleBlocks
 * @param {Record<string, any>} [blockDefs]
 * @returns {Array<{ type: 'full', block: any, stretched: boolean } | { type: 'row', left: any, right: any }>}
 */
export function buildAnalyticsBands(visibleBlocks, blockDefs = ANALYTICS_BLOCK_DEFS) {
  if (!Array.isArray(visibleBlocks) || visibleBlocks.length === 0) return [];

  /** @type {Array<any>} */
  const bands = [];
  /** @type {Array<any>} */
  let halfGroup = [];

  for (const block of visibleBlocks) {
    if (block && block.visible === false) continue;
    if (isFullBlock(block, blockDefs)) {
      flushHalfGroup(halfGroup, bands);
      halfGroup = [];
      bands.push({ type: 'full', block, stretched: false });
    } else if (block) {
      halfGroup.push(block);
    }
  }

  flushHalfGroup(halfGroup, bands);
  return bands;
}
