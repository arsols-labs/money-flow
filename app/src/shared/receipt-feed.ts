// Pure receipt-feed layout shared by Data → Receipts and MCP App views.
// Keeps provider orders, manual receipt groups, and standalone receipts in one
// date-sorted list with zero lost cards and collision-free entry keys.

import { fiscalReceiptMatchesQuery, type FiscalReceiptGroup } from './fiscal-receipts';
import { orderSearchState, partitionReceiptCards, type ProjectedOrder } from './purchase-orders';
import {
  assignManualGroupMembers,
  compareReceiptFeedItems,
  partitionReceiptsByMemberOwner,
  receiptCalendarDate,
  receiptGroupSearchState,
  resolveReceiptGroupDate,
  resolveReceiptGroupPlace,
  type DatedReceiptCard,
  type ReceiptGroup,
  type ReceiptMemberAssignment,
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

/**
 * Places BOTH provider purchase orders AND manual receipt groups into the Analytics
 * date-sorted receipt feed. Each member receipt stays a separate nested card even when
 * lines shared an Analytics visit card; partially grouped receipts split cleanly for display.
 * Orders and groups with no matching visible operations in the current analytics filter
 * are omitted. Sorting matches Data -> Receipts without changing analytics totals.
 */
export function nestReceiptGroupsAndOrdersInReceiptList<T extends DatedReceiptCard>(
  receipts: readonly T[],
  groups: readonly ReceiptGroup[],
  orders: readonly ProjectedOrder[] = [],
): Array<DatedAnalyticsFeedEntry<T>> {
  const owner = new Map<number, ReceiptMemberAssignment>();
  for (const order of [...orders].sort((a, b) => a.id - b.id)) {
    const ownerKey = `order-${order.id}`;
    for (let memberOrder = 0; memberOrder < order.components.length; memberOrder += 1) {
      const component = order.components[memberOrder]!;
      if (!component.resolved || component.conflict) continue;
      const memberKey = component.receipt_key
        ?? (component.pfr_canonical ? `pfr:${component.pfr_canonical}` : `component:${component.id ?? memberOrder}`);
      const fiscalReceiptId = component.pfr_canonical ?? null;
      for (const opId of component.operation_ids) {
        if (!owner.has(opId)) {
          owner.set(opId, { ownerKey, memberKey, fiscalReceiptId, memberOrder });
        }
      }
    }
  }
  assignManualGroupMembers(owner, groups);

  const { nestedByOwner, loose } = partitionReceiptsByMemberOwner(receipts, owner);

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
