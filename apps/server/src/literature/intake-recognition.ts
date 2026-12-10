import { createHash } from "node:crypto";
import {
  EMPTY_METADATA,
  parseLiteratureId,
  type Identifier,
  type IntakeRecognition,
  type LiteratureMetadata,
  type MetadataObservation,
} from "@sciretriever/contracts";
import type { MetadataRegistry } from "../metadata/registry.js";
import type { FileClues } from "./file-clues.js";
import {
  isPlaceholderTitle,
  normalizeRecognitionTitle as normalized,
  PLACEHOLDER_TITLE_PREFIXES,
  PLACEHOLDER_TITLES,
} from "./import-clues.js";
export { isPlaceholderTitle, PLACEHOLDER_TITLES, PLACEHOLDER_TITLE_PREFIXES };

export interface RecognitionClues {
  readonly identifiers: readonly Identifier[];
  readonly titles: readonly string[];
  readonly text: string;
  readonly corroboration: string;
  readonly fallback: string;
}
export interface RecognitionSources {
  lookup(
    ids: readonly Identifier[],
    signal: AbortSignal,
  ): Promise<readonly MetadataObservation[]>;
  /**
   * Optional ordered per-provider stream for step 2. Yields each provider's
   * observations in configured order so recognition stops as soon as one
   * observation is verified instead of querying remaining providers.
   */
  lookupBatches?(
    ids: readonly Identifier[],
    signal: AbortSignal,
  ): AsyncIterable<readonly MetadataObservation[]>;
  search(
    title: string,
    signal: AbortSignal,
  ): Promise<readonly MetadataObservation[]>;
  /** Which kinds of source are configured; absent means both may answer. */
  configured?(): { readonly lookup: boolean; readonly search: boolean };
}
/** A paper of this library that carries the identifier, or null (6.4.6 step 2). */
export type RecognitionLibrary = (identifier: Identifier) => Promise<{
  readonly literature_id: string;
  readonly metadata: LiteratureMetadata;
} | null>;
export interface RecognizedCandidate {
  readonly candidate_id: string;
  readonly observation: MetadataObservation;
  readonly similarity: number;
}
export interface RecognitionResult {
  readonly recognition: IntakeRecognition;
  readonly metadata: LiteratureMetadata;
  readonly observation: MetadataObservation | null;
  readonly candidates: readonly RecognizedCandidate[];
}
/**
 * Rejects obvious non-title strings from PDF XMP / Info metadata before using
 * them as a temporary title or search clue (literature materials 6.4.6 step 4).
 */
export function isJunkTemporaryTitle(
  raw: string,
  options: {
    readonly fileName?: string | null;
    readonly firstPageText?: string | null;
    readonly checkReplacement?: boolean;
    readonly rejectFileNameMatch?: boolean;
  } = {},
): boolean {
  const trimmed = raw.trim().replace(/\s+/gu, " ");
  if (!trimmed) return true;
  if (isPlaceholderTitle(trimmed)) return true;
  // PII strings (e.g. "PII: S0025-5408(80)90012-4" or bare Elsevier PII).
  if (
    /^PII\s*:/iu.test(trimmed) ||
    /^S\d{4}-?\d{3}[\dX]\(\d{2}\)\d{5}-[\dX]$/iu.test(trimmed)
  )
    return true;
  // File name extensions (.pdf, .doc, .docx, .wps).
  if (/\.(?:pdf|docx?|wps)$/iu.test(trimmed)) return true;
  if (
    options.rejectFileNameMatch &&
    options.fileName &&
    trimmed.toLowerCase() === options.fileName.trim().toLowerCase()
  )
    return true;
  // Publisher article numbers (single token without whitespace, e.g. s41560-019-0405-3).
  if (!/\s/u.test(trimmed) && /\d/u.test(trimmed)) {
    if (
      /^[a-z]{1,4}\d{4,}(?:[-._][A-Za-z0-9]+)*$/iu.test(trimmed) ||
      /^1-s2\.0-[A-Za-z0-9-]+$/iu.test(trimmed) ||
      /^(?:[A-Za-z0-9]+\.){2,}[A-Za-z0-9-]+$/u.test(trimmed) ||
      (/^[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+){2,}$/u.test(trimmed) &&
        trimmed.split(/[-_]/u).filter((part) => /^\d+$/u.test(part)).length >=
          2)
    )
      return true;
  }
  // Replacement characters U+FFFD or `?` where page 1 has another character.
  if (options.checkReplacement !== false) {
    if (trimmed.includes("\uFFFD")) {
      if (!options.firstPageText || !options.firstPageText.includes("\uFFFD"))
        return true;
    }
    if (trimmed.includes("?")) {
      const page = (options.firstPageText ?? "").replace(/\s+/gu, " ");
      if (page && !page.includes(trimmed)) {
        const escape = (s: string) =>
          s.replace(/[.*+^${}()|[\]\\]/gu, "\\$&").replace(/ /gu, "\\s+");
        const strictPattern = escape(trimmed).replace(/\?/gu, "[^?\\s]");
        const loosePattern = escape(trimmed).replace(
          /\?/gu,
          "\\s*[^?\\r\\n]{1,3}\\s*",
        );
        try {
          if (
            new RegExp(strictPattern, "iu").test(page) ||
            new RegExp(loosePattern, "iu").test(page)
          )
            return true;
        } catch {
          // Ignore malformed regex from unusual input.
        }
      }
    }
  }
  return false;
}
function dedupeTitles(titles: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const title of titles) {
    const key = normalized(title);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push(title);
  }
  return unique;
}
/**
 * Selects usable titles from PDF clues in 6.4.6 step 4 order (XMP title, Info
 * title, first-page prominent lines), skipping junk temporary titles and
 * duplicate normalized titles.
 */
export function usableFileTitles(clues: FileClues): readonly string[] {
  const firstPageText = clues.pages[0]?.text ?? "";
  const prominent = clues.prominent_titles.filter(
    (title) =>
      !isJunkTemporaryTitle(title, {
        fileName: clues.file_name,
        firstPageText,
        checkReplacement: false,
      }),
  );
  const metadataTitles = [clues.xmp.title, clues.info.title].filter(
    (title): title is string =>
      !!title &&
      !isJunkTemporaryTitle(title, {
        fileName: clues.file_name,
        firstPageText,
        checkReplacement: true,
        rejectFileNameMatch: prominent.length > 0,
      }),
  );
  return dedupeTitles([...metadataTitles, ...prominent]);
}
export function fileRecognitionClues(clues: FileClues): RecognitionClues {
  const titles = usableFileTitles(clues);
  const fallbackFileName =
    clues.file_name && !isPlaceholderTitle(clues.file_name)
      ? clues.file_name
      : "";
  return {
    identifiers: clues.identifiers,
    titles,
    text: clues.pages.map((p) => p.text).join(" "),
    corroboration: [
      ...clues.pages.map((p) => p.text),
      ...Object.values(clues.info),
    ].join(" "),
    fallback: titles[0] ?? fallbackFileName,
  };
}
/** Unicode-codepoint Levenshtein; memory is bounded by the shorter title. */
export function recognitionSimilarity(left: string, right: string): number {
  let a = [...normalized(left)],
    b = [...normalized(right)];
  if (!a.length && !b.length) return 0;
  if (a.length > b.length) [a, b] = [b, a];
  let row = a.map((_, i) => i + 1);
  row.unshift(0);
  for (let j = 1; j <= b.length; j++) {
    const next = [j];
    for (let i = 1; i <= a.length; i++)
      next[i] = Math.min(
        next[i - 1]! + 1,
        row[i]! + 1,
        row[i - 1]! + Number(a[i - 1] !== b[j - 1]),
      );
    row = next;
  }
  return 1 - row[a.length]! / Math.max(a.length, b.length);
}
function sameTitle(a: string, b: string) {
  return (
    (!!normalized(a) && normalized(a) === normalized(b)) ||
    recognitionSimilarity(a, b) >= 0.95
  );
}
/** 6.4.6 step 2: the title can be found in the file's clues. */
function titleInClues(title: string | null, clues: RecognitionClues): boolean {
  return (
    !!title &&
    !!normalized(title) &&
    (normalized(clues.text).includes(normalized(title)) ||
      clues.titles.some((t) => sameTitle(t, title)))
  );
}
/** Crossref `component` records (supplements) are not works and never participate. */
function isNonWorkObservation(observation: MetadataObservation): boolean {
  return (
    observation.provenance.source_name === "crossref" &&
    observation.source_type?.trim().toLowerCase() === "component"
  );
}
/** Step 2 identifier match: wanted identifier is on the record itself or one of its version links. */
function observationHasIdentifier(
  observation: MetadataObservation,
  wanted: Identifier,
): boolean {
  const matches = (found: Identifier) =>
    found.namespace === wanted.namespace && found.value === wanted.value;
  return (
    observation.metadata.identifiers.some(matches) ||
    observation.version_links.some((link) => link.identifiers.some(matches))
  );
}
function identity(metadata: LiteratureMetadata) {
  const id =
    metadata.identifiers.find((i) => i.namespace === "doi") ??
    metadata.identifiers.find((i) => i.namespace === "arxiv");
  return id
    ? `${id.namespace}:${id.value}`
    : JSON.stringify(
        [...metadata.identifiers]
          .map((i) => `${i.namespace}:${i.value}`)
          .sort(),
      );
}
function workCandidateKey(
  observation: MetadataObservation,
  candidateIdValue: string,
): string {
  return observation.metadata.identifiers.length
    ? identity(observation.metadata)
    : candidateIdValue;
}
function candidateId(observation: MetadataObservation) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        observation.provenance.source_name,
        observation.metadata,
      ]),
    )
    .digest("hex");
}
/** At most three, merged by work, by similarity, then Crossref first, then candidate ID. */
function withCandidates(
  fallback: RecognitionResult,
  candidates: RecognizedCandidate[],
): RecognitionResult {
  const sorted = [...candidates].sort(
    (a, b) =>
      b.similarity - a.similarity ||
      Number(b.observation.provenance.source_name === "crossref") -
        Number(a.observation.provenance.source_name === "crossref") ||
      a.candidate_id.localeCompare(b.candidate_id),
  );
  const seenWork = new Set<string>();
  const ordered: RecognizedCandidate[] = [];
  for (const candidate of sorted) {
    const key = workCandidateKey(candidate.observation, candidate.candidate_id);
    if (seenWork.has(key)) continue;
    seenWork.add(key);
    ordered.push(candidate);
    if (ordered.length === 3) break;
  }
  return !ordered.length
    ? fallback
    : {
        ...fallback,
        candidates: ordered,
        recognition: {
          ...fallback.recognition,
          state: "candidates",
          step: 3,
          candidates: ordered.map((c) => ({
            candidate_id: c.candidate_id,
            title: c.observation.metadata.title,
            authors: c.observation.metadata.authors,
            publication_year: c.observation.metadata.publication_year,
            identifiers: c.observation.metadata.identifiers,
            source_name: c.observation.provenance.source_name,
            similarity: c.similarity,
          })),
        },
      };
}
async function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void work.catch(() => undefined);
    signal.throwIfAborted();
  }
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      }),
    ]);
  } catch (error) {
    if (signal.aborted) {
      void work.catch(() => undefined);
      signal.throwIfAborted();
    }
    throw error;
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}
export class IntakeRecognitionService {
  constructor(private readonly sources: RecognitionSources) {}
  /** False when no bibliographic source at all is configured. */
  sourcesConfigured(): boolean {
    const configured = this.sources.configured?.();
    return !configured || configured.lookup || configured.search;
  }
  /** Step 4 because there was nobody to ask: said, not left blank. */
  private noSource(result: RecognitionResult): RecognitionResult {
    return {
      ...result,
      recognition: { ...result.recognition, reason: "no-metadata-source" },
    };
  }
  fallback(
    clues: RecognitionClues,
    state: "unrecognized" | "cancelled" = "unrecognized",
  ): RecognitionResult {
    return this.unrecognized(
      { ...EMPTY_METADATA, title: clues.fallback || "document" },
      state,
    );
  }
  /** Step 4 with the given bibliography (the clue title or the named line). */
  unrecognized(
    metadata: LiteratureMetadata,
    state: "unrecognized" | "cancelled" = "unrecognized",
  ): RecognitionResult {
    return {
      recognition: { state, step: 4, literature_id: null, candidates: [] },
      metadata,
      observation: null,
      candidates: [],
    };
  }
  private async *lookupBatches(
    ids: readonly Identifier[],
    signal: AbortSignal,
  ): AsyncGenerator<readonly MetadataObservation[]> {
    if (this.sources.lookupBatches) {
      const iterable = this.sources.lookupBatches(ids, signal);
      const iterator = iterable[Symbol.asyncIterator]();
      try {
        for (;;) {
          const next = await raceAbort(iterator.next(), signal);
          if (next.done) break;
          yield next.value;
        }
      } finally {
        if (signal.aborted) void iterator.return?.().catch(() => undefined);
      }
      return;
    }
    yield await raceAbort(this.sources.lookup(ids, signal), signal);
  }
  /**
   * A paper the user named by one identifier or one title (literature
   * materials 6.4.12). Same sources and order as recognize(); an identifier is
   * not checked against a title, and a title is adopted only when exactly one
   * work matches it. `fallback` is the bibliography kept when nothing is
   * adopted.
   */
  async recognizeNamed(
    named: { readonly identifier: Identifier } | { readonly title: string },
    fallback: LiteratureMetadata,
    signal: AbortSignal,
  ): Promise<RecognitionResult> {
    const check = () => signal.throwIfAborted();
    check();
    if (!this.sourcesConfigured())
      return this.noSource(this.unrecognized(fallback));
    if ("identifier" in named) {
      const wanted = named.identifier;
      try {
        for await (const observations of this.lookupBatches([wanted], signal)) {
          check();
          const found = observations.find(
            (o) =>
              !isNonWorkObservation(o) &&
              !!o.metadata.title &&
              observationHasIdentifier(o, wanted),
          );
          if (found) return this.accept(found, 2);
        }
      } catch {
        check();
      }
      check();
      return this.unrecognized(fallback);
    }
    let found: readonly MetadataObservation[] = [];
    try {
      found = await raceAbort(this.sources.search(named.title, signal), signal);
    } catch {
      check();
    }
    check();
    const candidates: RecognizedCandidate[] = [],
      matching: RecognizedCandidate[] = [];
    for (const observation of found) {
      if (isNonWorkObservation(observation)) continue;
      const m = observation.metadata;
      if (!m.title) continue;
      const similarity = recognitionSimilarity(named.title, m.title);
      if (similarity < 0.85) continue;
      const candidate = {
        candidate_id: candidateId(observation),
        observation,
        similarity,
      };
      if (candidates.some((c) => c.candidate_id === candidate.candidate_id))
        continue;
      candidates.push(candidate);
      if (sameTitle(named.title, m.title) && m.identifiers.length)
        matching.push(candidate);
    }
    if (
      matching.length &&
      new Set(matching.map((c) => identity(c.observation.metadata))).size === 1
    )
      return this.accept(matching[0]!.observation, 3);
    return withCandidates(this.unrecognized(fallback), candidates);
  }
  /**
   * 6.4.6 step 2 only: looks up a verified identifier (e.g. DOI read from
   * original text) and accepts only when the returned title matches the text.
   */
  async recognizeByIdentifier(
    identifier: Identifier,
    verificationText: string,
    signal: AbortSignal,
    titles: readonly string[] = [],
  ): Promise<RecognitionResult> {
    const check = () => signal.throwIfAborted();
    check();
    const clues: RecognitionClues = {
      identifiers: [identifier],
      titles,
      text: verificationText,
      corroboration: verificationText,
      fallback: titles[0] ?? identifier.value,
    };
    if (!this.sourcesConfigured()) return this.noSource(this.fallback(clues));
    try {
      for await (const observations of this.lookupBatches(
        [identifier],
        signal,
      )) {
        check();
        for (const observation of observations) {
          if (isNonWorkObservation(observation)) continue;
          const title = observation.metadata.title;
          if (
            observationHasIdentifier(observation, identifier) &&
            titleInClues(title, clues)
          )
            return this.accept(observation, 2);
        }
      }
    } catch {
      check();
    }
    check();
    return this.fallback(clues);
  }
  async recognize(
    clues: RecognitionClues,
    signal: AbortSignal,
    titleOnly = false,
    /** File intake: a paper already here is checked first, sources or not. */
    library?: RecognitionLibrary,
    onStep?: (step: 2 | 3) => void,
  ): Promise<RecognitionResult> {
    const check = () => signal.throwIfAborted();
    check();
    if (
      !titleOnly &&
      clues.identifiers.length &&
      (library || this.sourcesConfigured())
    )
      onStep?.(2);
    if (library && !titleOnly)
      for (const identifier of clues.identifiers) {
        const known = await library(identifier);
        check();
        // A DOI from a cited reference names another paper: its title is
        // not in this file, so it counts as not in the library.
        if (known && titleInClues(known.metadata.title, clues))
          return {
            recognition: {
              state: "recognized",
              step: 2,
              literature_id: parseLiteratureId(known.literature_id),
              candidates: [],
            },
            metadata: known.metadata,
            observation: null,
            candidates: [],
          };
      }
    if (!this.sourcesConfigured()) return this.noSource(this.fallback(clues));
    if (!titleOnly && clues.identifiers.length) {
      try {
        for await (const observations of this.lookupBatches(
          clues.identifiers,
          signal,
        )) {
          check();
          for (const observation of observations) {
            if (isNonWorkObservation(observation)) continue;
            const title = observation.metadata.title;
            if (
              clues.identifiers.some((wanted) =>
                observationHasIdentifier(observation, wanted),
              ) &&
              titleInClues(title, clues)
            )
              return this.accept(observation, 2);
          }
        }
      } catch {
        check();
      }
      check();
    }
    const candidates: RecognizedCandidate[] = [],
      accepted: RecognizedCandidate[] = [];
    const searchTitles = dedupeTitles(clues.titles);
    if (searchTitles.length) onStep?.(3);
    for (const title of searchTitles) {
      check();
      let found: readonly MetadataObservation[] = [];
      try {
        found = await raceAbort(this.sources.search(title, signal), signal);
      } catch {
        check();
      }
      for (const observation of found) {
        check();
        if (isNonWorkObservation(observation)) continue;
        const m = observation.metadata;
        if (!m.title) continue;
        const similarity = Math.max(
          ...clues.titles.map((t) => recognitionSimilarity(t, m.title!)),
        );
        if (similarity < 0.85) continue;
        const candidate_id = candidateId(observation);
        const candidate = { candidate_id, observation, similarity };
        if (!candidates.some((c) => c.candidate_id === candidate_id))
          candidates.push(candidate);
        const evidence = normalized(clues.corroboration);
        const author = m.authors.some((a) => {
          const family =
            a.family_name ??
            a.display_name
              .split(/[,\s]+/u)
              .filter(Boolean)
              .at(-1);
          return family && ` ${evidence} `.includes(` ${normalized(family)} `);
        });
        const year =
          m.publication_year !== null &&
          new RegExp(`(?:^|\\D)${m.publication_year}(?:\\D|$)`, "u").test(
            clues.corroboration,
          );
        if (
          similarity >= 0.95 &&
          (author || year) &&
          m.identifiers.length &&
          !accepted.some((c) => c.candidate_id === candidate_id)
        )
          accepted.push(candidate);
      }
      if (
        accepted.length &&
        new Set(accepted.map((c) => identity(c.observation.metadata))).size ===
          1
      )
        return this.accept(accepted[0]!.observation, 3);
    }
    check();
    if (
      accepted.length &&
      new Set(accepted.map((c) => identity(c.observation.metadata))).size === 1
    )
      return this.accept(accepted[0]!.observation, 3);
    return withCandidates(this.fallback(clues), candidates);
  }
  private accept(
    observation: MetadataObservation,
    step: 2 | 3,
  ): RecognitionResult {
    return {
      recognition: {
        state: "recognized",
        step,
        literature_id: null,
        candidates: [],
      },
      metadata: observation.metadata,
      observation,
      candidates: [],
    };
  }
}
/** Reuses configured metadata adapters and Network policy; never creates another HTTP client. */
export function metadataRecognitionSources(
  registry: MetadataRegistry,
): RecognitionSources {
  async function* lookupBatches(
    ids: readonly Identifier[],
    signal: AbortSignal,
  ): AsyncGenerator<readonly MetadataObservation[]> {
    for (const provider_name of registry.lookup_selection) {
      signal.throwIfAborted();
      try {
        const result = await registry.service.lookup(
          {
            provider_name,
            key: { record_id: null, identifiers: ids },
            scan_limit: 1,
          },
          signal,
        );
        signal.throwIfAborted();
        if (result.observations.length) yield result.observations;
      } catch {
        signal.throwIfAborted();
      }
    }
  }
  return {
    lookupBatches,
    async lookup(ids, signal) {
      const observations: MetadataObservation[] = [];
      for await (const batch of lookupBatches(ids, signal))
        observations.push(...batch);
      return observations;
    },
    configured() {
      return {
        lookup: registry.lookup_selection.length > 0,
        search: ["crossref", "openalex"].some((p) =>
          registry.topic_selection.includes(p),
        ),
      };
    },
    async search(title, signal) {
      signal.throwIfAborted();
      const providers = ["crossref", "openalex"].filter((p) =>
        registry.topic_selection.includes(p),
      );
      if (!providers.length) return [];
      const results = await raceAbort(
        Promise.allSettled(
          providers.map((provider) =>
            registry.service.searchTopicProvider(
              provider,
              { query: title, year_from: null, year_to: null },
              5,
              signal,
            ),
          ),
        ),
        signal,
      );
      signal.throwIfAborted();
      const observations: MetadataObservation[] = [];
      for (const settled of results)
        if (settled.status === "fulfilled")
          observations.push(...settled.value.observations);
      return observations;
    },
  };
}
