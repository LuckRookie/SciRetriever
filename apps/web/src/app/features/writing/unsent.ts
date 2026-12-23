/**
 * Changes the server has not put on disk yet, kept in this browser (ADR 0088
 * section 6): written as they are made and removed once saved. One small
 * IndexedDB store, by account and manuscript. Each change is only of use with
 * those before it, so once one could not be written, or the store was taken
 * away, the whole text is written in their place.
 */
export interface Unsent {
  /** What this account wrote here and could not send, this page's own left out; null when the store cannot be read. */
  load(): Promise<Uint8Array[] | null>;
  /** Whether everything unsent is in the store once this is done. */
  keep(update: Uint8Array, whole: () => Uint8Array): Promise<boolean>;
  /** All that was loaded and kept so far is on the server's disk. */
  clear(): Promise<unknown>;
}
const STORE = "updates";
interface Entry {
  readonly owner: string;
  readonly update: Uint8Array;
}

let opened: Promise<IDBDatabase | null> | null = null,
  open: IDBDatabase | null = null,
  /** Goes up when the store is taken away with all that was in it. */
  age = 0;
function closed() {
  opened = open = null;
  age++;
}
function database(): Promise<IDBDatabase | null> {
  return (opened ??= new Promise<IDBDatabase | null>((resolve) => {
    const request = indexedDB.open("sciretriever-writing", 1);
    request.onupgradeneeded = () =>
      request.result
        .createObjectStore(STORE, { autoIncrement: true })
        .createIndex("owner", "owner");
    request.onsuccess = () => {
      open = request.result;
      // The person cleared this site's data.
      open.onversionchange = () => {
        request.result.close();
        closed();
      };
      open.onclose = closed;
      resolve(open);
    };
    request.onerror = request.onblocked = () => resolve(null);
  })
    .catch(() => null)
    .then((db) => {
      // Asked again next time: it may only have been in the way.
      if (!db) opened = null;
      return db;
    }));
}
/**
 * One transaction, begun at once when the store is open: a page that is
 * closed the next moment has still handed it over. The store runs them in
 * the order they were begun, so a clear never overtakes a write. Null when
 * nothing of it was done.
 */
function within<T>(
  work: (store: IDBObjectStore) => () => T,
): Promise<{ readonly value: T } | null> {
  const begin = (db: IDBDatabase | null) =>
    new Promise<{ readonly value: T } | null>((resolve) => {
      if (!db) return resolve(null);
      try {
        const transaction = db.transaction(STORE, "readwrite");
        const value = work(transaction.objectStore(STORE));
        transaction.oncomplete = () => resolve({ value: value() });
        transaction.onabort = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  return open ? begin(open) : database().then(begin);
}

export function unsentChanges(account: string, manuscript: string): Unsent {
  const owner = `${account}/${manuscript}`;
  // Only its own entries: another tab's unsent changes stay that tab's.
  const mine = new Set<IDBValidKey>();
  let base = age,
    /** The store misses a change, so the next is of no use by itself. */
    gap = false,
    writing: Promise<boolean> | null = null,
    again = false;
  /** What was kept went with a store that was taken away. */
  const notice = () => {
    if (base === age) return;
    base = age;
    mine.clear();
    gap = true;
  };
  const replace = async (whole: () => Uint8Array) => {
    notice();
    const old = [...mine];
    const done = await within((store) => {
      for (const key of old) store.delete(key);
      const added = store.add({ owner, update: whole() } satisfies Entry);
      return () => added.result;
    });
    if (!done || base !== age) return false;
    for (const key of old) mine.delete(key);
    mine.add(done.value);
    return true;
  };
  /** One at a time; what is asked for meanwhile goes with the next. */
  const keepWhole = (whole: () => Uint8Array) => {
    again = true;
    return (writing ??= (async () => {
      let kept = false;
      while (again) {
        again = false;
        kept = await replace(whole);
      }
      writing = null;
      gap = !kept;
      return kept;
    })());
  };
  return {
    async load() {
      notice();
      const read = await within((store) => {
        const keys = store.index("owner").getAllKeys(owner),
          entries = store.index("owner").getAll(owner) as IDBRequest<Entry[]>;
        return () =>
          keys.result.map((key, i) => [key, entries.result[i]!] as const);
      });
      if (!read) return null;
      const others = read.value.filter(([key]) => !mine.has(key));
      for (const [key] of others) mine.add(key);
      return others.map(([, entry]) => entry.update);
    },
    async keep(update, whole) {
      notice();
      if (gap) return keepWhole(whole);
      const at = age;
      const done = await within((store) => {
        const added = store.add({ owner, update } satisfies Entry);
        store.transaction.commit();
        return () => added.result;
      });
      if (done && at === age) mine.add(done.value);
      notice();
      if (done && !gap) return true;
      gap = true;
      return keepWhole(whole);
    },
    clear() {
      notice();
      gap = false;
      return within((store) => {
        // Answered only once every write before it is in, and in `mine`.
        const reached = store.count();
        reached.addEventListener("success", () => {
          for (const key of mine) store.delete(key);
          mine.clear();
        });
        return () => undefined;
      });
    },
  };
}
