import type {
  DocumentRef,
  DocumentTranslationFile,
  DocumentTranslationState,
  DocumentTranslationUnit,
  TranslationLanguage,
  TranslationOrigin,
} from "@sciretriever/contracts";

/** How a translation read is marked: still being made, and from which text level (spec 9.11). */
export const translationOrigin = (
  document: DocumentRef,
  found: {
    readonly state: DocumentTranslationState;
    readonly live: LiveTranslation | null;
  },
): TranslationOrigin => ({
  ...(found.live ? { in_progress: true } : {}),
  ...(["none", "stale"].includes(found.state)
    ? {}
    : {
        source_level: document.schema_version === 3 ? "draft" : "proofread",
      }),
});
type Head = Omit<DocumentTranslationFile, "status" | "units">;
const keyOf = (
  document_version_id: string,
  content_version: string,
  language: string,
) => `${document_version_id}\0${content_version}\0${language}`;

/** One translation being made: what is done so far, readable at once. */
export class LiveTranslation {
  private readonly units: Map<string, DocumentTranslationUnit>;
  private readonly done = new Set<string>();
  /** Changes with every unit done, for what is made from this translation. */
  revision = 0;
  constructor(
    readonly head: Head,
    /** Every unit in order; those a reader has already keep their translation until redone. */
    units: readonly DocumentTranslationUnit[],
    done: Iterable<string>,
  ) {
    this.units = new Map(units.map((u) => [u.unit_id, u]));
    for (const id of done) this.done.add(id);
  }
  put(unit: DocumentTranslationUnit): void {
    this.units.set(unit.unit_id, unit);
    this.done.add(unit.unit_id);
    this.revision++;
  }
  get counts(): { readonly units: number; readonly translated: number } {
    return { units: this.units.size, translated: this.done.size };
  }
  /** As a stored file would read now. */
  file(): DocumentTranslationFile {
    return {
      ...this.head,
      status: "partial",
      units: [...this.units.values()],
    };
  }
}

/**
 * The translations being made in this process (spec 9.11). A translation is
 * stored once, when it ends; until then the readers of the same process take
 * what is done from here.
 */
export class TranslationProgress {
  private readonly live = new Map<string, LiveTranslation>();
  private readonly locks = new Map<string, Promise<void>>();
  find(
    document_version_id: string,
    content_version: string,
    language: TranslationLanguage,
  ): LiveTranslation | null {
    return (
      this.live.get(keyOf(document_version_id, content_version, language)) ??
      null
    );
  }
  /** What a paper's running translation has done, for the task that runs it. */
  ofPaper(literature_id: string, language: TranslationLanguage) {
    for (const { head, counts } of this.live.values())
      if (
        head.literature_id === literature_id &&
        head.target_language === language
      )
        return counts;
    return null;
  }
  begin(translation: LiveTranslation): () => void {
    const { document_version_id, content_version, target_language } =
      translation.head;
    const key = keyOf(document_version_id, content_version, target_language);
    this.live.set(key, translation);
    return () => {
      if (this.live.get(key) === translation) this.live.delete(key);
    };
  }
  /** One translation of the same text into a language at a time; the next finds it done. */
  async exclusive<T>(
    document_version_id: string,
    language: TranslationLanguage,
    signal: AbortSignal | undefined,
    work: () => Promise<T>,
  ): Promise<T> {
    const key = keyOf(document_version_id, "", language),
      before = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
        release = resolve;
      }),
      queued = before.then(() => held);
    this.locks.set(key, queued);
    try {
      await new Promise<void>((resolve, reject) => {
        signal?.throwIfAborted();
        const stop = () => reject(signal!.reason as Error);
        signal?.addEventListener("abort", stop, { once: true });
        void before.then(() => {
          signal?.removeEventListener("abort", stop);
          resolve();
        });
      });
      return await work();
    } finally {
      release();
      // One that gave up waiting leaves those before it at work.
      void queued.then(() => {
        if (this.locks.get(key) === queued) this.locks.delete(key);
      });
    }
  }
}
