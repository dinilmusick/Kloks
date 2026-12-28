import type {
  KlevAdapter,
  KlevCandidatePoint,
  KlevCleaveOperation,
  KlevCleavePointRule,
} from '../schemas.js';

export interface KlevListCandidateMetadata {
  boundaryKind: 'item_boundary' | 'group_boundary';
  previousGroupKey?: string | number;
  nextGroupKey?: string | number;
}

export interface KlevListAdapterOptions<TItem, TFragment = TItem[]> {
  /**
   * Optional per-item weight function used by the `totalWeight` measurer
   * (e.g. item byte size, token estimate, processing cost, or media duration).
   * Defaults to `1` per item.
   */
  itemWeight?: (item: TItem, index: number) => number;
  /**
   * Optional grouping key extractor. Adjacent items with the same key belong to one logical
   * group, allowing `listGroupBoundaryRule` to prevent splitting a group across fragments.
   */
  getGroupKey?: (item: TItem, index: number) => string | number;
  /**
   * Optional entity-specific cleave operation override (defaults to `items.slice(start, end)`).
   */
  cleave?: KlevCleaveOperation<readonly TItem[], TFragment>;
  /**
   * Override the default cleave point selector rules for this adapter.
   */
  defaultRules?: readonly KlevCleavePointRule<
    readonly TItem[],
    KlevListCandidateMetadata
  >[];
}

/**
 * Cleave point rule factory: prevents cleaving between two adjacent items that share
 * the same group key (e.g. order ID, conversation thread ID, tenant ID, or scene ID).
 */
export function listGroupBoundaryRule<TItem>(
  getGroupKey?: (item: TItem, index: number) => string | number,
  priority = 100,
): KlevCleavePointRule<readonly TItem[], KlevListCandidateMetadata> {
  return {
    id: 'list:group_boundary',
    description: 'Cleave only between distinct logical groups so grouped items stay together.',
    priority,
    test: ({ entity, candidate }) => {
      if (getGroupKey) {
        const pos = candidate.position;
        if (pos <= 0 || pos >= entity.length) {
          return false;
        }
        return (
          getGroupKey(entity[pos - 1]!, pos - 1) !== getGroupKey(entity[pos]!, pos)
        );
      }
      return candidate.tags.includes('group_boundary');
    },
  };
}

/**
 * Cleave point rule factory: cleaves only when a custom predicate over the adjacent pair
 * `(previousItem, nextItem, position)` returns true.
 */
export function listPredicateBoundaryRule<TItem>(
  id: string,
  predicate: (previousItem: TItem, nextItem: TItem, position: number) => boolean,
  priority = 90,
): KlevCleavePointRule<readonly TItem[], KlevListCandidateMetadata> {
  return {
    id,
    description: `Cleave only where custom list predicate "${id}" holds.`,
    priority,
    test: ({ entity, candidate }) => {
      const pos = candidate.position;
      if (pos <= 0 || pos >= entity.length) {
        return false;
      }
      return predicate(entity[pos - 1]!, entity[pos]!, pos);
    },
  };
}

/**
 * Cleave point rule factory: ensures every non-trailing cleaved partition contains an exact
 * multiple of `multiple` items (useful for fixed-size ML/GPU batches or paginated chunks).
 */
export function listBatchMultipleRule<TItem>(
  multiple: number,
  priority = 60,
): KlevCleavePointRule<readonly TItem[], KlevListCandidateMetadata> {
  if (!Number.isInteger(multiple) || multiple <= 0) {
    throw new Error('listBatchMultipleRule: multiple must be a positive integer.');
  }
  return {
    id: `list:batch_multiple:${multiple}`,
    description: `Cleave only when fragment item count is a multiple of ${multiple}.`,
    priority,
    test: ({ fragmentStart, candidate }) =>
      (candidate.position - fragmentStart) % multiple === 0,
  };
}

/**
 * Creates a List / Collection Klev Adapter for partitioning large arrays, datasets,
 * event logs, records, or batch queues with optional weighted metrics and group-preserving rules.
 *
 * Built-in selector parameter metrics:
 * - `itemCount`
 * - `totalWeight` (uses `options.itemWeight`, computed in O(1) via prefix sums)
 * - `groupCount` (number of contiguous groups in `[start, end)` when `getGroupKey` is supplied)
 */
export function createListKlevAdapter<TItem, TFragment = TItem[]>(
  options: KlevListAdapterOptions<TItem, TFragment> = {},
): KlevAdapter<readonly TItem[], TFragment, KlevListCandidateMetadata> {
  const { itemWeight, getGroupKey } = options;

  const weightPrefixCache = new WeakMap<readonly TItem[], Float64Array>();

  const getWeightPrefix = (items: readonly TItem[]): Float64Array => {
    const cached = weightPrefixCache.get(items);
    if (cached && cached.length === items.length + 1) {
      return cached;
    }
    const prefix = new Float64Array(items.length + 1);
    for (let i = 0; i < items.length; i++) {
      const w = itemWeight ? itemWeight(items[i]!, i) : 1;
      prefix[i + 1] = prefix[i]! + (Number.isFinite(w) ? w : 0);
    }
    weightPrefixCache.set(items, prefix);
    return prefix;
  };

  const defaultCleave: KlevCleaveOperation<readonly TItem[], TItem[]> = (
    items,
    start,
    end,
  ) => items.slice(start, end);

  const defaultRules: readonly KlevCleavePointRule<
    readonly TItem[],
    KlevListCandidateMetadata
  >[] =
    options.defaultRules ??
    (getGroupKey ? [listGroupBoundaryRule<TItem>(getGroupKey)] : []);

  return {
    id: 'klev:list',
    getLength: (items) => items.length,
    cleave:
      options.cleave ??
      (defaultCleave as unknown as KlevCleaveOperation<readonly TItem[], TFragment>),
    getCandidatePoints: (items) => {
      const len = items.length;
      if (len <= 1) {
        return [];
      }
      const points: KlevCandidatePoint<KlevListCandidateMetadata>[] = [];
      for (let pos = 1; pos < len; pos++) {
        if (getGroupKey) {
          const prevKey = getGroupKey(items[pos - 1]!, pos - 1);
          const nextKey = getGroupKey(items[pos]!, pos);
          const isGroupBoundary = prevKey !== nextKey;
          points.push({
            position: pos,
            tags: isGroupBoundary
              ? ['item_boundary', 'group_boundary']
              : ['item_boundary'],
            label: isGroupBoundary ? 'group_boundary' : 'item_boundary',
            metadata: {
              boundaryKind: isGroupBoundary ? 'group_boundary' : 'item_boundary',
              previousGroupKey: prevKey,
              nextGroupKey: nextKey,
            },
          });
        } else {
          points.push({
            position: pos,
            tags: ['item_boundary'],
            label: 'item_boundary',
            metadata: { boundaryKind: 'item_boundary' },
          });
        }
      }
      return points;
    },
    measurers: {
      itemCount: (_items, start, end) => Math.max(0, end - start),
      totalWeight: (items, start, end) => {
        if (end <= start) {
          return 0;
        }
        const prefix = getWeightPrefix(items);
        return prefix[end]! - prefix[start]!;
      },
      groupCount: (items, start, end) => {
        if (end <= start) {
          return 0;
        }
        if (!getGroupKey) {
          return end - start;
        }
        let groups = 1;
        let prevKey = getGroupKey(items[start]!, start);
        for (let i = start + 1; i < end; i++) {
          const nextKey = getGroupKey(items[i]!, i);
          if (nextKey !== prevKey) {
            groups++;
            prevKey = nextKey;
          }
        }
        return groups;
      },
    },
    defaultRules,
  };
}
