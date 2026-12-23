/**
 * Changes the server has not put on disk yet, kept in this browser (ADR 0088
 * section 6): written as they are made and removed once saved. One small
 * IndexedDB store, by account and manuscript; without it (a private window)
 * writing goes on, and what was not saved is lost with the page.
 */
export interface Unsent {
  /** What this account wrote here before and could not send. */
  load(): Promise<Uint8Array[]>;
  keep(update: Uint8Array): void;
  /** All that was loaded and kept so far is on the server's disk. */
  clear(): Promise<unknown>;
}
const STORE = "updates";
interface Entry {
  readonly owner: string;
  readonly update: Uint8Array;
}

let opened: Promise<IDBDatabase | null> | null = null,
  open: IDBDatabase | null = null;
function database(): Promise<IDBDatabase | null> {
  return (opened ??= new Promise((resolve) => {
    try {
      const request = indexedDB.open("sciretriever-writing", 1);
      request.onupgradeneeded = () =>
        request.result
          .createObjectStore(STORE, { autoIncrement: true })
          .createIndex("owner", "owner");
      request.onsuccess = () => resolve((open = request.result));
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  }));
}
/**
 * One transaction, begun at once when the store is open: a page that is
 * closed the next moment has still handed it over. The store runs them in
 * the order they were begun, so a clear never overtakes a write.
 */
function within<T>(
  work: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T | null> {
  const begin = (db: IDBDatabase | null) =>
    new Promise<T | null>((resolve) => {
      if (!db) return resolve(null);
      try {
        const transaction = db.transaction(STORE, "readwrite");
        transaction.onabort = () => resolve(null);
        const request = work(transaction.objectStore(STORE));
        request.addEventListener("success", () => resolve(request.result));
      } catch {
        resolve(null);
      }
    });
  return open ? begin(open) : database().then(begin);
}

export function unsentChanges(account: string, manuscript: string): Unsent {
  const owner = `${account}/${manuscript}`;
  // Only its own entries: another tab's unsent changes stay that tab's.
  const mine: IDBValidKey[] = [];
  return {
    async load() {
      const [keys, entries] = await Promise.all([
        within((store) => store.index("owner").getAllKeys(owner)),
        within(
          (store) => store.index("owner").getAll(owner) as IDBRequest<Entry[]>,
        ),
      ]);
      mine.push(...(keys ?? []));
      return (entries ?? []).map((entry) => entry.update);
    },
    keep(update) {
      void within((store) => {
        const added = store.add({ owner, update } satisfies Entry);
        added.addEventListener("success", () => mine.push(added.result));
        store.transaction.commit();
        return added;
      });
    },
    clear() {
      return within((store) => {
        // Answered only once every write before it is in, and in `mine`.
        const reached = store.count();
        reached.addEventListener("success", () => {
          for (const key of mine.splice(0)) store.delete(key);
        });
        return reached;
      });
    },
  };
}
