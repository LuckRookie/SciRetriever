import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type {
  DocumentReadingRef,
  DocumentTranslationSummary,
  TranslationLanguage,
} from "@sciretriever/contracts";
import type { ApiClient } from "../../../data/api.js";
import { pacedInterval } from "../../../data/polling.js";
import { translationRunning } from "../../../../reading/translation-state.js";
import { describeVersion } from "../../../../reading/transport.js";

/**
 * What the paper's full text has besides its words, read from `describe`:
 * its translation in the reader's language, its level and its reading
 * layers. Read anew while the translation is being made (ADR 0089).
 */
export function usePaperTranslation({
  api,
  document: documentRef,
  language,
  opening,
  working,
  offered,
  onPublished,
}: {
  api: ApiClient;
  document: DocumentReadingRef | null;
  /** The language chosen here (ADR 0072); null reads the library's own. */
  language: TranslationLanguage | null;
  /** The opening's name: its first ask is the engines' own (spec 5.1). */
  opening: string;
  /** The paper is being parsed or translated, whoever asked for it. */
  working: boolean;
  /** A new text version is only offered: the one on screen is older. */
  offered: boolean;
  /** Something the engines draw was published for the version they show. */
  onPublished: () => void;
}) {
  const version = documentRef?.document_version_id ?? null;
  const asked = useRef("");
  const query = useQuery({
    queryKey: ["document", "translation-summary", version, language],
    enabled: !!documentRef,
    retry: false,
    // Asked anew on every opening, as the engines ask: what is published
    // after the version (translation, layers) may have come meanwhile.
    staleTime: 0,
    refetchOnMount: "always",
    queryFn: async ({ signal }) => {
      const request = {
        document_version_id: documentRef!.document_version_id,
        ...(language ? { target_language: language } : {}),
      };
      // The opening's answer the first time; asked anew after it (while a
      // translation is being made, the state is read again and again).
      const read = `${opening}|${JSON.stringify(request)}`,
        fresh = asked.current === read;
      asked.current = read;
      const described = await describeVersion(
        { api, signal },
        request,
        "asked",
        fresh,
      );
      return {
        translation: described.translation ?? null,
        level: described.text_level ?? ("proofread" as const),
        layers: described.layers ?? null,
        languages: described.translation_languages ?? [],
      };
    },
    // While it is being made its paragraphs come in turn (ADR 0089).
    refetchInterval: (query) =>
      pacedInterval(
        query,
        working || translationRunning(query.state.data?.translation ?? null)
          ? 3000
          : false,
      ),
  });
  // The work on it ended since the last read: how it ended is read once more.
  const { refetch } = query,
    worked = useRef(working);
  useEffect(() => {
    if (worked.current && !working && version) void refetch();
    worked.current = working;
  }, [working, version, refetch]);
  // While a new text is only offered, the one on screen keeps the
  // translation it had: what is read of the new version is not its own.
  const [held, setHeld] = useState<{
    version: string | null;
    summary: DocumentTranslationSummary | null;
  }>({ version: null, summary: null });
  const read = query.data?.translation ?? null;
  if (
    !offered &&
    query.isSuccess &&
    (held.summary !== read || held.version !== version)
  )
    setHeld({ version, summary: read });

  // Building the paper publishes its reading layers after the version
  // (technical 04 §9.3): when they come while it is open, the engines read
  // the version again so the notes and layers are there, not only the depth
  // bar. The layers say the translation too, so a finished one is read again
  // with them; a text without layers takes its translation in place
  // (`refreshTranslation`).
  const layers = query.data
      ? [query.data.layers?.state, query.data.layers?.points].join("|")
      : null,
    translation =
      query.data?.layers?.state === "complete" ? (read?.state ?? null) : null,
    running = translationRunning(read);
  const seen = useRef<{
    version: string | null;
    layers: string;
    translation: string | null;
  } | null>(null);
  // While a new version is offered (“有新版本文本。”), what is published for
  // it waits for “切换”: background refresh never replaces the text shown
  // (reading-experience 5.2).
  const latest = useRef({ version, offered, onPublished });
  latest.current = { version, offered, onPublished };
  useEffect(() => {
    if (layers === null) return;
    const before = seen.current,
      now = {
        version: latest.current.version,
        layers,
        translation: running && before ? before.translation : translation,
      };
    seen.current = now;
    // The same version, something new published: read it again.
    if (
      before &&
      before.version === now.version &&
      (before.layers !== now.layers ||
        before.translation !== now.translation) &&
      !latest.current.offered
    )
      latest.current.onPublished();
  }, [layers, translation, running]);
  return {
    query,
    /** The translation of the text on screen. */
    summary: offered ? held.summary : read,
    /** The version whose text and translation are on screen. */
    shownVersion: offered ? held.version : version,
  };
}
