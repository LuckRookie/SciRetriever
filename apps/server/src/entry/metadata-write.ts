import type { SqliteWorker } from "../storage/sqlite/worker.js";

interface SegmentOptions {
  readonly least?: number;
  readonly settle?: () => Promise<void>;
}
/** Provider I/O has already completed before this iterator is constructed. */
export async function writeMetadataItems<T>(
  database: SqliteWorker,
  items: Iterable<T>,
  write: (item: T) => Promise<void>,
  signal?: AbortSignal,
  /** For small items: how many go before another writer's turn, and what is saved with them. */
  { least = 1, settle }: SegmentOptions = {},
): Promise<void> {
  const iterator = items[Symbol.iterator]();
  let next = iterator.next();
  while (!next.done)
    await database.writeMetadataSegment(async (expired) => {
      let written = 0;
      do {
        signal?.throwIfAborted();
        await write(next.value as T);
        next = iterator.next();
        written++;
      } while (!next.done && (written < least || !expired()));
      await settle?.();
    }, signal);
}
