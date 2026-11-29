// Pure receipt-feed layout shared by Data → Receipts and MCP App views.
// Keeps provider orders, manual receipt groups, and standalone receipts in one
// date-sorted list with zero lost cards and collision-free entry keys.

import { fiscalReceiptMatchesQuery, type FiscalReceiptGroup } from './fiscal-receipts';
import { orderSearchState, partitionReceiptCards, type ProjectedOrder } from './purchase-orders';
import {
  compareReceiptFeedItems,
  receiptCalendarDate,
  receiptGroupSearchState,
  resolveReceiptGroupDate,
  resolveReceiptGroupPlace,
  type DatedReceiptCard,
  type DatedReceiptLine,
  type ReceiptGroup,
} from './receipt-groups';

export interface ReceiptFeedCard extends FiscalReceiptGroup {
  membershipKey: string | null;
}

export type ReceiptFeedGroup = ReceiptGroup & { order_date?: string | null };

export interface ReceiptFeedOrderItem {
  order: ProjectedOrder;
  cards: ReceiptFeedCard[];
  visible: boolean;
  expand: boolean;
}

export interface ReceiptFeedGroupItem {
  group: ReceiptFeedGroup;
  nested: ReceiptFeedCard[];
  visible: boolean;
  expand: boolean;
}

export type ReceiptFeedEntry =
  | { kind: 'order'; date: string; id: string; value: ReceiptFeedOrderItem }
  | { kind: 'group'; date: string; id: string; value: ReceiptFeedGroupItem }
  | { kind: 'receipt'; date: string; id: string; value: ReceiptFeedCard };

export interface ReceiptFeedLayout {
  visibleOrders: ReceiptFeedOrderItem[];
  manual: ReceiptFeedGroupItem[];
  visibleUngrouped: ReceiptFeedCard[];
  claimed: Set<string>;
  feed: ReceiptFeedEntry[];
}

export function layoutReceiptFeed(params: {
  cards: ReadonlyArray<ReceiptFeedCard>;
  orders: ReadonlyArray<ProjectedOrder>;
  groups: ReadonlyArray<ReceiptFeedGroup>;
  search?: string;
}): ReceiptFeedLayout {
  const search = params.search ?? '';
  const partitioned = partitionReceiptCards([...params.cards], [...params.orders]);
  const cardsByMembershipKey = new Map<string, ReceiptFeedCard>();
  for (const card of params.cards) {
    if (card.membershipKey) cardsByMembershipKey.set(card.membershipKey, card);
  }
  const hiddenByOrder = new Set<string>();
  for (const item of partitioned.nested) {
    for (const card of item.cards) {
      const feedCard = card as ReceiptFeedCard;
      if (feedCard.membershipKey) hiddenByOrder.add(feedCard.membershipKey);
    }
  }

  const visibleOrders: ReceiptFeedOrderItem[] = partitioned.nested
    .map((item) => ({
      order: item.order,
      cards: item.cards as ReceiptFeedCard[],
      ...orderSearchState(item.order, item.cards, search),
    }))
    .filter((item) => item.visible);

  const manual: ReceiptFeedGroupItem[] = params.groups
    .map((group) => {
      const nested: ReceiptFeedCard[] = [];
      for (const receipt of group.receipts) {
        if (receipt.resolution !== 'resolved') continue;
        if (hiddenByOrder.has(receipt.receipt_key)) continue;
        const card = cardsByMembershipKey.get(receipt.receipt_key);
        if (card) nested.push(card);
      }
      const date = group.date || resolveReceiptGroupDate(nested, group.order_date ?? null);
      const place = resolveReceiptGroupPlace(nested, group.place ?? group.name ?? null);
      const hydrated: ReceiptFeedGroup = {
        ...group,
        date,
        place,
        name: place ?? group.name ?? null,
      };
      return {
        group: hydrated,
        nested,
        ...receiptGroupSearchState(hydrated, nested, search),
      };
    })
    .filter((item) => item.visible);

  const hiddenManual = new Set(
    params.groups.flatMap((group) =>
      group.receipts
        .filter((receipt) => receipt.resolution === 'resolved')
        .map((receipt) => receipt.receipt_key),
    ),
  );

  const claimed = new Set<string>([
    ...params.groups.flatMap((group) => group.receipts.map((receipt) => receipt.receipt_key)),
    ...params.orders.flatMap((order) =>
      order.components
        .map((component) => component.receipt_key ?? (component.pfr_canonical ? `pfr:${component.pfr_canonical}` : null))
        .filter((key): key is string => Boolean(key)),
    ),
  ]);

  const visibleUngrouped = (partitioned.ungrouped as ReceiptFeedCard[])
    .filter((card) => !card.membershipKey || !hiddenManual.has(card.membershipKey))
    .filter((card) => fiscalReceiptMatchesQuery(card, search));

  const items: Array<
    | { kind: 'order'; sortKind: 'group'; date: string; id: string; value: ReceiptFeedOrderItem }
    | { kind: 'group'; sortKind: 'group'; date: string; id: string; value: ReceiptFeedGroupItem }
    | { kind: 'receipt'; sortKind: 'receipt'; date: string; id: string; value: ReceiptFeedCard }
  > = [
    ...visibleOrders.map((item) => ({
      kind: 'order' as const,
      sortKind: 'group' as const,
      date: receiptCalendarDate(item.order.order_date)
        || resolveReceiptGroupDate(item.cards, item.order.order_date ?? null)
        || '',
      id: `order-${item.order.id}`,
      value: item,
    })),
    ...manual.map((item) => ({
      kind: 'group' as const,
      sortKind: 'group' as const,
      date: item.group.date || resolveReceiptGroupDate(item.nested, item.group.order_date ?? null) || '',
      id: `manual-${item.group.id}`,
      value: item,
    })),
    ...visibleUngrouped.map((receipt) => ({
      kind: 'receipt' as const,
      sortKind: 'receipt' as const,
      date: receiptCalendarDate(receipt.date) ?? receipt.date ?? '',
      id: receipt.id,
      value: receipt,
    })),
  ];

  items.sort((a, b) => compareReceiptFeedItems(
    { kind: a.sortKind, date: a.date, id: a.id },
    { kind: b.sortKind, date: b.date, id: b.id },
  ));

  const feed: ReceiptFeedEntry[] = items.map(({ kind, date, id, value }) => {
    if (kind === 'order') return { kind, date, id, value };
    if (kind === 'group') return { kind, date, id, value };
    return { kind, date, id, value };
  });

  return {
    visibleOrders,
    manual,
    visibleUngrouped,
    claimed,
    feed,
  };
}

export interface NestedAnalyticsOrder<TReceipt> {
  order: ProjectedOrder;
  nested: TReceipt[];
}

export interface NestedAnalyticsGroup<TReceipt> {
  group: ReceiptFeedGroup;
  nested: TReceipt[];
}

export type DatedAnalyticsFeedEntry<TReceipt> =
  | { kind: 'order'; date: string; id: string; value: NestedAnalyticsOrder<TReceipt> }
  | { kind: 'group'; date: string; id: string; value: NestedAnalyticsGroup<TReceipt> }
  | { kind: 'receipt'; date: string; id: string; value: TReceipt };

function splitAnalyticsReceipt<T extends DatedReceiptCard>(
  receipt: T,
  lines: readonly DatedReceiptLine[],
  id: string,
): T {
  let minor = 0;
  let base = 0;
  for (const line of lines) {
    minor += Math.abs(line.amount_minor);
    if (typeof line.converted_minor === 'number') base += line.converted_minor;
  }
  return {
    ...receipt,
    id,
    lines,
    receipt_total_minor: minor,
    receipt_total_base_minor: base,
    positions_count: lines.length,
  };
}

/**
 * Places BOTH provider purchase orders AND manual receipt groups into the Analytics
 * date-sorted receipt feed. A line belonging to a provider order or manual group is
 * shown only inside that group; partially grouped receipts split cleanly for display.
 * Orders and groups with no matching visible operations in the current analytics filter
 * are omitted. Sorting matches Data -> Receipts without changing analytics totals.
 */
export function nestReceiptGroupsAndOrdersInReceiptList<T extends DatedReceiptCard>(
  receipts: readonly T[],
  groups: readonly ReceiptGroup[],
  orders: readonly ProjectedOrder[] = [],
): Array<DatedAnalyticsFeedEntry<T>> {
  const owner = new Map<number, { kind: 'order' | 'group'; id: number; key: string }>();
  for (const order of [...orders].sort((a, b) => a.id - b.id)) {
    for (const component of order.components) {
      if (!component.resolved || component.conflict) continue;
      for (const opId of component.operation_ids) {
        if (!owner.has(opId)) {
          owner.set(opId, { kind: 'order', id: order.id, key: `order-${order.id}` });
        }
      }
    }
  }
  for (const group of [...groups].sort((a, b) => a.id - b.id)) {
    for (const member of group.receipts) {
      if (member.resolution !== 'resolved') continue;
      for (const opId of member.operation_ids) {
        if (!owner.has(opId)) {
          owner.set(opId, { kind: 'group', id: group.id, key: `group-${group.id}` });
        }
      }
    }
  }

  const nestedByOwner = new Map<string, T[]>();
  const loose: T[] = [];
  for (const receipt of receipts) {
    if (receipt.lines.length === 0) {
      loose.push(receipt);
      continue;
    }
    const buckets = new Map<string, DatedReceiptLine[]>();
    const free: DatedReceiptLine[] = [];
    for (const line of receipt.lines) {
      const assigned = owner.get(line.id);
      if (!assigned) free.push(line);
      else {
        const list = buckets.get(assigned.key) ?? [];
        list.push(line);
        buckets.set(assigned.key, list);
      }
    }
    const pieces = buckets.size + (free.length > 0 ? 1 : 0);
    if (free.length > 0) {
      loose.push(pieces > 1 ? splitAnalyticsReceipt(receipt, free, `${receipt.id}::loose`) : receipt);
    }
    for (const [ownerKey, lines] of buckets) {
      const whole = pieces === 1 && lines.length === receipt.lines.length;
      const piece = whole ? receipt : splitAnalyticsReceipt(receipt, lines, `${receipt.id}::${ownerKey}`);
      const list = nestedByOwner.get(ownerKey) ?? [];
      list.push(piece);
      nestedByOwner.set(ownerKey, list);
    }
  }

  const items: Array<{
    sortKind: 'group' | 'receipt';
    date: string;
    id: string;
    entry: DatedAnalyticsFeedEntry<T>;
  }> = [];

  for (const order of orders) {
    const nested = nestedByOwner.get(`order-${order.id}`) ?? [];
    if (nested.length === 0) continue;
    const date = receiptCalendarDate(order.order_date)
      || resolveReceiptGroupDate(nested, order.order_date ?? null)
      || '';
    items.push({
      sortKind: 'group',
      date,
      id: `order-${order.id}`,
      entry: { kind: 'order', date, id: `order-${order.id}`, value: { order, nested } },
    });
  }

  for (const group of groups) {
    const nested = nestedByOwner.get(`group-${group.id}`) ?? [];
    if (nested.length === 0) continue;
    const hydrated: ReceiptFeedGroup = {
      ...group,
      date: group.date || resolveReceiptGroupDate(nested, (group as ReceiptFeedGroup).order_date ?? null),
    };
    const date = hydrated.date || '';
    items.push({
      sortKind: 'group',
      date,
      id: `manual-${group.id}`,
      entry: { kind: 'group', date, id: `manual-${group.id}`, value: { group: hydrated, nested } },
    });
  }

  for (const receipt of loose) {
    const date = receiptCalendarDate(receipt.date) ?? receipt.date ?? '';
    items.push({
      sortKind: 'receipt',
      date,
      id: receipt.id,
      entry: { kind: 'receipt', date, id: receipt.id, value: receipt },
    });
  }

  items.sort((a, b) => compareReceiptFeedItems(
    { kind: a.sortKind, date: a.date, id: a.id },
    { kind: b.sortKind, date: b.date, id: b.id },
  ));

  return items.map((item) => item.entry);
}
