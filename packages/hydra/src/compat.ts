import {
  HydraStore,
  type AddHeadInput,
  type CreateFolderInput,
  type HydraFolder,
  type HydraHead,
  type HydraShard,
} from './domain.js';

/**
 * DEPRECATED TEMPORARY COMPATIBILITY ADAPTER
 *
 * Removal boundary: `@ultrst-armada/kloks` 4.0.0 (`HYDRIVE_COMPAT_REMOVAL_VERSION = '4.0.0'`).
 *
 * Legacy drive/mirror concepts (Hydrive, Primary/Mirror Drive, Third Mirror, equal-capacity
 * mirror matching, mirror capacity parity, fixed mirror counts, mandatory two-drive
 * provider-family blocking) have been removed. This adapter delegates directly to
 * `HydraStore` (Folder -> Head -> Shard) without reproducing obsolete invariants.
 */
export const HYDRIVE_COMPAT_REMOVAL_VERSION = '4.0.0';

export class HydriveCompatAdapter {
  readonly store: HydraStore;

  constructor(store?: HydraStore) {
    this.store = store ?? new HydraStore();
  }

  registerShard(shard: HydraShard): HydraShard {
    return this.store.registerShard(shard);
  }

  createFolder(input: CreateFolderInput): HydraFolder {
    return this.store.createFolder(input);
  }

  attachHead(input: AddHeadInput): HydraHead {
    return this.store.addHead(input);
  }
}
