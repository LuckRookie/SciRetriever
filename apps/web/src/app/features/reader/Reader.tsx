import { PaperResults } from "./PaperResults.js";
import { markdown } from "../../../reading/markdown.js";
import {
  type DocumentMaterialRef,
  type DocumentReadResultMap,
  type DocumentSliceText,
} from "@sciretriever/contracts";
import {
  keepPreviousData,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from "react";
import { createPortal, flushSync } from "react-dom";
import type {
  DocumentLinkPreview,
  DocumentTextMode,
  PdfControls,
  ReaderFrame,
  ReaderOutlineEntry,
  ReadingContext,
} from "../../../reading/contract.js";
import { readFixedSource } from "../../../reading/source.js";
import {
  readingPosition,
  recallReading,
  rememberReading,
} from "../../../reading/state.js";
import {
  describeVersion,
  openReading,
  readDocument,
  resolveReadingSources,
} from "../../../reading/transport.js";
import {
  AnchoredPopover,
  Button,
  Dialog,
  EmptyState,
  ErrorNotice,
  Icon,
  IconButton,
  Menu,
  SegmentedControl,
  Tabs,
  Skeleton,
  SplitPane,
  RichTitle,
  useToast,
  type MenuOption,
} from "../../components/index.js";
import { archiveQuery, rows } from "../../data/archive.js";
import {
  collectLiteratures,
  paperTitle,
  paperTitleParts,
  readLiterature,
} from "../../data/library.js";
import { preferences } from "../../data/preferences.js";
import { invalidateMaterials, useApi } from "../../data/query.js";
import {
  navigate,
  navigationAllowed,
  sourceParameterKeys,
  useUrlState,
  type ReaderMode,
} from "../../data/url.js";
import { AnimatedPanel, useMotionPreference } from "../../motion/index.js";
import { READER_PAINTED, useShell } from "../../shell/context.js";
import {
  errorMessage,
  fullTextStrings,
  layerStrings,
  layersAbsence,
  shortTime,
  translationUnavailable,
} from "../../strings.js";
import { ProofreadEditor } from "./ProofreadEditor.js";
import { figureLabel, useStructureAnnotation } from "./structure.js";
import { copyText } from "../../../browser-platform.js";
import { useReaderMarks } from "./marks/ReaderMarks.js";
import {
  onReveal,
  pendingReveal,
  sharedViewChanged,
  takeReveal,
  useSharedViewPart,
} from "../../data/shared-view.js";
import type {
  LiteratureId,
  SharedViewReading,
  SharedViewReadingAnchor,
} from "@sciretriever/contracts";
import { download, OperationDialog } from "../library/OperationDialog.js";
import { useLibraryRemoval } from "../library/Uncollect.js";
import { useRestore } from "../library/Trash.js";
import { ReaderInformation, ReaderRelations } from "./ReaderInformation.js";
import { RunOperatorDialog } from "../processing/RunOperator.js";
import {
  languageName,
  translationLanguage,
} from "./input/translation-language.js";
import { useProgressOf } from "../../data/progress.js";
import { TranslateDialog } from "./translation/TranslateDialog.js";
import { useReferenceAdded } from "./ReferenceAdded.js";
import {
  TRANSLATION_LANGUAGES,
  type TranslationLanguage,
} from "@sciretriever/contracts";
import "./layers.css";
import type { ReadingLayer } from "../../../reading/layers/model.js";
import "./reading.css";
import { SummaryView } from "./SummaryView.js";
import { TranslationPanel } from "./translation/TranslationViews.js";
import { useReaderTranslation } from "./translation/use-translation.js";
import { type FullTextLayer } from "./translation/fulltext-layer.js";
import { ReaderBalls, type ReaderBall } from "./ReaderBalls.js";
import type { BallState } from "./input/balls.js";
import {
  hasTranslation,
  shownTextMode,
  textMode as textModeChoice,
} from "./input/text-mode.js";
import { ReaderOutline } from "./ReaderOutline.js";
import { ReaderBibliography } from "./ReaderBibliography.js";
import { ReaderTypePanel, type TypeScale } from "./ReaderTypePanel.js";
import {
  MEASURE_EM,
  LEADING_SCALE,
  readingLayout,
} from "./input/reading-layout.js";
import { ReaderSpine } from "./ReaderSpine.js";
import {
  canBeside,
  downloadAttachment,
  leafKind,
  type LeafKind,
  useAttachments,
  type PaperChild,
} from "../../data/attachments.js";
import { AttachmentsTab } from "./attachments/AttachmentsTab.js";
import { Leaf, type LeafPlacement } from "./attachments/Leaf.js";
import { NoteSheet } from "./attachments/NoteSheet.js";
import { useLeafPdf } from "./attachments/leaf-pdf.js";
import { clearTextFind, findInText } from "./attachments/leaf-find.js";
import { leafParameters, type OpenHow } from "./open-attachment.js";
import "./attachments/attachments.css";
import { DraftDoubt } from "./DraftDoubt.js";
import {
  createReaderEngines,
  duration,
  easing,
  loadProgress,
  viewOf,
  type ReaderIssue,
  type ReaderSources,
  type ReaderUpdate,
  type ViewUi,
} from "./engines.js";
import { createPreparingStore, ReaderPreparing } from "./ReaderPreparing.js";
import { ReaderPageHeader, type HeaderLine } from "./ReaderPageHeader.js";
import { pageColumn, sheetGeometry, topBarLayout } from "./geometry.js";
import { useFullTextTranslation } from "./translation/use-fulltext.js";
import { readingFont } from "./input/reading-font.js";
import { useReadingScale } from "./input/use-reading-scale.js";
import { useReaderInput } from "./input/use-reader-input.js";
import {
  COMMANDS,
  commandItem,
  commandKeys,
  commandLabel,
  commandTable,
  type CommandId,
  type CommandTable,
  type ReaderCommand,
} from "./input/commands.js";
import { TEXT_SCALE, textPercent } from "./input/scale.js";
import { readingArea, readingLine } from "../../../reading/anchor.js";

/** Spec 1.4: the side panel docks from a 1440 px window. */
const DOCKED = "(min-width: 1440px)";
function subscribeDocking(change: () => void) {
  const media = matchMedia(DOCKED);
  media.addEventListener("change", change);
  return () => media.removeEventListener("change", change);
}

/**
 * How wide a doubt's differences may open to the left of its margin mark
 * (reading-experience 2.5), so they keep off the text; undefined when the
 * window leaves less than a readable width there, and they open below.
 */
function doubtRoom(anchor: HTMLElement | undefined): number | undefined {
  if (!anchor) return undefined;
  // The popover's 8 px offset and 8 px from the window's edge.
  const room = anchor.getBoundingClientRect().left - 16;
  return room >= 260 ? Math.min(400, room) : undefined;
}

/** “排版 → 标出重点词”, on unless turned off in this browser (spec 3.3.2). */
const KEY_TERMS = "sciretriever:reader:key-terms:v1";
/** The left page's width while the PDF stands beside the reading copy (ADR 0071). */
const PAIR_LEFT = "sciretriever:reader:pair-left:v1";
/** How wide the text is beside a leaf (reading-experience 3.10), kept in this browser. */
const LEAF_LEFT = "sciretriever:reader:leaf-left:v1";
/** Each reader page made, so an opening of a paper in it is never an earlier one. */
let readerPages = 0;
export default function Reader() {
  const api = useApi(),
    shell = useShell(),
    route = useUrlState();
  const readerActions = useRef(shell);
  readerActions.current = shell;
  const [showSources, setShowSources] = useState(false),
    // “标出关键句”: kept per paper; what it marks comes with block 11.
    [keySentences, setKeySentences] = useState(false);
  const [editorWidth, setEditorWidth] = useState(560);
  /**
   * The paper whose first screen is drawn (or has nothing to wait for) and
   * whose sources are found: reads no first page needs (parts, marks,
   * outline, reading status, attachments, the translated page) wait for it,
   * so they never queue before the page's own reads, nor before the full
   * text's two reads that the PDF's links need first.
   */
  const [paintedPaper, setPaintedPaper] = useState<string | null>(null);
  const painted = !!route.literature && paintedPaper === route.literature;
  const parts = useQuery({
    queryKey: ["document", "parts", route.literature],
    enabled: !!route.literature && painted,
    queryFn: async ({ signal }) =>
      rows(
        await archiveQuery(
          api,
          "document-parts",
          { literature_id: route.literature, offset: 0, limit: 200 },
          signal,
        ),
        "parts",
      ),
  });
  const id = route.literature ?? "",
    // Spec 6.4: an open without a view leaves the choice to the reader.
    chosen = route.readerChosen,
    // The reading layer, the side panel's tab and a leaf on the desk are
    // ways of showing the same material: no part of what the engine is
    // built for, so none of them reads the text again.
    sourceKey = (() => {
      const parameters = new URLSearchParams(route.parameters);
      for (const key of ["layer", "side", "attachment", "leaf"])
        parameters.delete(key);
      return parameters.toString();
    })();
  // The material a reader engine is built for: the paper and its fixed source,
  // everything in the address except the view (`reader`) it is shown in.
  const materialKey = useMemo(() => {
    const parameters = new URLSearchParams(sourceKey);
    parameters.delete("reader");
    // Switching views may rewrite the address in another order.
    parameters.sort();
    return parameters.toString();
  }, [sourceKey]);
  const root = useRef<HTMLElement>(null),
    body = useRef<HTMLDivElement>(null),
    findStatus = useRef<HTMLSpanElement>(null),
    frame = useRef<ReaderFrame | null>(null);
  const [revision, retry] = useState(0),
    [layout, setLayout] = useState(0),
    [findOpen, setFindOpen] = useState(false),
    [search, setSearch] = useState(""),
    [pdf, setPdf] = useState<PdfControls | null>(null),
    [pdfUrl, setPdfUrl] = useState(""),
    [outline, setOutline] = useState<ReaderOutlineEntry[]>([]),
    [outlineNote, setOutlineNote] = useState(""),
    [readingOffset, setReadingOffset] = useState<number | null>(null),
    [readingHead, setReadingHead] = useState<{
      section: string | null;
      page: number | null;
    } | null>(null),
    [mainNextMatch, setNextMatch] = useState<((step?: 1 | -1) => void) | null>(
      null,
    ),
    [issue, setIssue] = useState<ReaderIssue | null>(null),
    [mainFindHits, setFindHits] = useState<readonly number[]>([]),
    [empty, setEmpty] = useState<ViewUi["empty"]>(null),
    [textLevel, setTextLevel] = useState<ViewUi["textLevel"]>(null),
    [ready, setReady] = useState(false),
    [operation, setOperation] = useState<string | null>(null),
    [runner, setRunner] = useState(false),
    [zoomImage, setZoomImage] = useState<{ src: string; alt: string } | null>(
      null,
    );
  const [documentLink, setDocumentLink] = useState<DocumentLinkPreview | null>(
    null,
  );
  /**
   * The last issue of this paper, kept after its notice clears (a retry
   * starts over), for “复制诊断信息”: a report needs the cause that was seen.
   */
  const latestIssue = useRef<{ paper: string; issue: ReaderIssue } | null>(
    null,
  );
  if (issue) latestIssue.current = { paper: id, issue };
  const linkAnchor = useRef<Element | null>(null);
  // Reading-experience 2.5: the draft segment whose differences show.
  const [doubt, setDoubt] = useState<{
    anchor: HTMLElement;
    segmentId: string;
    documentVersionId: string;
  } | null>(null);
  const doubtAnchor = useRef<Element | null>(null);
  const [sideTab, setSideTab] = useState<
    "info" | "attachments" | "marks" | "relations" | "translation"
  >("info");
  // Spec 1.4: the side panel is 352 px wide (the existing handle still
  // resizes it, remembered); from a 1440 px window it docks beside the desk,
  // narrower it floats over it.
  const [informationWidth, setInformationWidth] = useState(() =>
    Math.min(
      520,
      Math.max(
        250,
        Number.parseInt(
          preferences.read("sciretriever:panel:information:v1") ?? "",
          10,
        ) || 352,
      ),
    ),
  );
  const docked = useSyncExternalStore(
    subscribeDocking,
    () => matchMedia(DOCKED).matches,
    () => true,
  );
  const source = useMemo(() => {
    try {
      return {
        value: readFixedSource(new URLSearchParams(materialKey)),
        error: null,
      };
    } catch (error) {
      return { value: null, error: errorMessage(error) };
    }
  }, [materialKey]);
  const detail = useQuery({
    queryKey: ["literature", id],
    queryFn: ({ signal }) => readLiterature(api, id, signal),
    enabled: !!id,
    // Switching papers keeps the previous page until the new one can show (spec 5.1).
    placeholderData: keepPreviousData,
    // Opening a paper reads what it has now: details cached elsewhere (a
    // task row, the Browser page) may predate its PDF or its full text.
    refetchOnMount: "always",
  });
  /**
   * Page specs “删除的文献”: a paper in 最近删除 reads as it is, and every
   * control that would change it is left out, not disabled. One flag, read
   * wherever such a control is drawn; restoring brings them back in place.
   */
  const readOnly = !!detail.data?.deleted_at;
  const restoration = useRestore(() => "已恢复");
  // A reference added from the PDF's preview (spec 3.5): its prompt.
  const referenceAdded = useReferenceAdded(detail.data?.folder_ids ?? []);
  const referenceAddedRef = useRef(referenceAdded.added);
  referenceAddedRef.current = referenceAdded.added;
  // After a link in the PDF jumped: where to, and the way back (spec 3.5 “反馈”).
  const toast = useToast();
  const jumpedRef = useRef((page: number, back: () => void) =>
    toast({
      message: `已跳到第 ${page} 页`,
      replace: "pdf-link-jump",
      action: { label: "返回", onPress: back },
    }),
  );
  // Opening a paper does not add it to the library (ADR 0067 section 4):
  // “更多” says which side it is on and moves it across.
  const queries = useQueryClient();
  const removal = useLibraryRemoval();
  /**
   * Details that can decide the view (spec 6.4): this paper's own, read since
   * it was opened. Cached or placeholder details only hold the page.
   */
  const detailCurrent =
    !!detail.data && !detail.isPlaceholderData && !detail.isFetching;
  const primaryPdf = detail.data?.primary_pdf?.asset ?? null;
  // The PDF view is asked for: its bytes download as soon as the material is
  // known, and the full text's reads wait for its first page (spec 6.3).
  const wantsPdf = useRef(false);
  const sourcesKey = JSON.stringify([
    id,
    materialKey,
    primaryPdf?.asset_id ?? null,
    primaryPdf?.sha256 ?? null,
  ]);
  // The material found for the PDF view while its full text is still sought.
  const [early, setEarly] = useState<{
    key: string;
    sources: ReaderSources;
  } | null>(null);
  // Papers whose first page is drawn; a read waiting for one goes on then,
  // or after `longest` ms: a PDF slow to draw keeps its full text in reach.
  const [firstPage] = useState(() => {
    const drawn = new Set<string>(),
      waiting = new Map<string, Set<() => void>>();
    return {
      open(paper: string) {
        drawn.add(paper);
        for (const go of waiting.get(paper) ?? []) go();
        waiting.delete(paper);
      },
      wait(paper: string, signal: AbortSignal, longest: number) {
        if (drawn.has(paper)) return Promise.resolve();
        return new Promise<void>((resolve, reject) => {
          const list = waiting.get(paper) ?? new Set<() => void>();
          waiting.set(paper, list);
          const end = () => {
            clearTimeout(timer);
            list.delete(go);
            signal.removeEventListener("abort", stop);
          };
          const go = () => {
            end();
            resolve();
          };
          const stop = () => {
            end();
            reject(signal.reason as Error);
          };
          const timer = setTimeout(go, longest);
          list.add(go);
          signal.addEventListener("abort", stop, { once: true });
        });
      },
    };
  });
  const sources = useQuery({
    // Both views of one material share the resolution: the fixed PDF and, when
    // there is one, the full-text version it was published from.
    // The primary PDF is part of the key: a PDF published since an earlier
    // read is another resolution, never the cached one without it.
    queryKey: [
      "document",
      "reader-sources",
      id,
      materialKey,
      primaryPdf?.asset_id ?? null,
      primaryPdf?.sha256 ?? null,
    ],
    // Source mismatches are final integrity failures, never automatic retries.
    // A visible retry remains available for transient read failures.
    retry: false,
    enabled:
      !!detail.data &&
      !detail.isPlaceholderData &&
      (chosen || detailCurrent) &&
      !source.error &&
      (!chosen || (route.reader !== "know" && route.reader !== "results")) &&
      source.value?.kind !== "metadata",
    queryFn: ({ signal }) =>
      resolveReadingSources(
        {
          api,
          signal,
          root: root.current ?? document.body,
          refresh: () => retry((value) => value + 1),
        },
        detail.data!,
        source.value,
        "doc",
        {
          prefetchPdf: wantsPdf.current,
          language: translationLanguage.get(),
          // The PDF opens on its material; the text is sought once its
          // first page is drawn (or another view is asked for), at the
          // latest a second after the material is known.
          ...(wantsPdf.current
            ? {
                beforeText: (material: DocumentMaterialRef) => {
                  if (!wantsPdf.current) return Promise.resolve();
                  setEarly({
                    key: sourcesKey,
                    sources: { material, document: null, pending: true },
                  });
                  return firstPage.wait(id, signal, 1000);
                },
              }
            : {}),
        },
      ),
  });
  /** What the engine opens on: the sources, or the PDF's material before them. */
  const opened: ReaderSources | null =
    sources.data ??
    (early?.key === sourcesKey && !sources.error ? early.sources : null);
  // Reading-experience 9: whether this full text has a translation to read,
  // asked anew on opening (a version's translation is published after it).
  const documentRef = sources.data?.document ?? null;
  // ADR 0072: the language this browser reads translations in.
  const chosenLanguage = useSyncExternalStore(
    translationLanguage.subscribe,
    translationLanguage.get,
    translationLanguage.get,
  );
  // Reading-experience 5.1: one opening of the paper asks `describe` once.
  const [readerPage] = useState(() => ++readerPages);
  const openingName = `${readerPage}|${id}|${materialKey}|${revision}`;
  useLayoutEffect(() => openReading(openingName), [openingName]);
  const summaryRead = useRef("");
  const translationQuery = useQuery({
    queryKey: [
      "document",
      "translation-summary",
      documentRef?.document_version_id ?? null,
      chosenLanguage,
    ],
    enabled: !!documentRef,
    retry: false,
    // Asked anew on every opening, as the engines ask: what is published
    // after the version (translation, layers) may have come meanwhile.
    staleTime: 0,
    refetchOnMount: "always",
    queryFn: async ({ signal }) => {
      const request = {
        document_version_id: documentRef!.document_version_id,
        ...(chosenLanguage ? { target_language: chosenLanguage } : {}),
      };
      // The opening's answer the first time; asked anew after it (while a
      // translation is being made, the state is read again and again).
      const read = `${openingName}|${JSON.stringify(request)}`,
        fresh = summaryRead.current === read;
      summaryRead.current = read;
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
  });
  // Reading-experience 3: a proofread text with layers is an annotated copy,
  // unless its layers could not be read.
  const [layersFailed, setLayersFailed] = useState<string | null>(null);
  const [layersToken, setLayersToken] = useState(0);
  // Stable across renders (TanStack Query), so a memo can depend on it.
  const refetchTranslation = translationQuery.refetch;
  const layersSummary = translationQuery.data?.layers ?? null;
  const annotated =
    layersSummary?.state === "complete" &&
    translationQuery.data?.level !== "draft" &&
    layersFailed !== documentRef?.document_version_id;
  const [keyTerms, setKeyTerms] = useState(
    () => preferences.read(KEY_TERMS) !== "off",
  );
  // What the map was opened from, and what a pair of readings goes back to.
  const beforeMap = useRef<{ mode: ReaderMode; layer: ReadingLayer } | null>(
    null,
  );
  const languageBack = useRef<"first" | "second">("second");
  const versionRef = useRef<string | null>(null);
  versionRef.current = documentRef?.document_version_id ?? null;
  const routeLayer = useRef<ReadingLayer>(route.layer);
  routeLayer.current = route.layer;
  const translationSummary = translationQuery.data?.translation ?? null;
  const translationKnown =
    !documentRef || translationQuery.isSuccess || translationQuery.isError;
  // Why there is nothing to read in translation: by the state, and for none
  // by the text — a proofread text was parsed before translating was a step.
  // The state could not be read (the read is not retried by itself): said
  // so, with “重试” below the header, never taken for “no translation”.
  const translationUnread = translationQuery.isError && !translationQuery.data;
  const translationReason = !translationKnown
    ? null
    : translationUnread
      ? "无法读取译文状态"
      : chosenLanguage &&
          translationSummary?.state === "none" &&
          translationQuery.data?.level === "proofread"
        ? `本文献尚无${languageName(chosenLanguage)}译文，可在“更多 → 译文语言”中翻译。`
        : translationUnavailable(
            translationSummary?.state ?? null,
            translationSummary?.target_language ?? "zh-Hans",
            translationQuery.data?.level ?? null,
          );
  const [translateTo, setTranslateTo] = useState<TranslationLanguage | null>(
    null,
  );
  // A translation asked for here: until it can be read, the paper's
  // translation state is read again now and then.
  const [translating, setTranslating] = useState<string | null>(null);
  // This paper's work in “进行中”: its menu items say “翻译中”, “获取中”.
  const translatingItem = useProgressOf(id, "translate"),
    acquiringItem = useProgressOf(id, "acquire");
  // Another language: the text is read again in it, the PDF's pages too.
  const languageSeen = useRef(chosenLanguage);
  useEffect(() => {
    if (languageSeen.current === chosenLanguage) return;
    languageSeen.current = chosenLanguage;
    retry((value) => value + 1);
  }, [chosenLanguage]);
  // Building the paper publishes its translation and reading layers after
  // the version (technical 04 §9.3): when they come while it is open, the
  // engines read the version again so the notes and layers are there, not
  // only the depth bar.
  const publishedKey = translationQuery.data
    ? [
        documentRef?.document_version_id,
        translationQuery.data.translation?.state,
        translationQuery.data.layers?.state,
        translationQuery.data.layers?.points,
      ].join("|")
    : null;
  const publishedSeen = useRef<string | null>(null);
  // While a new text version is only offered (“有新版本文本。”), the text on
  // screen is the older one: what is published for the new version waits
  // for “切换”, and background refresh never replaces the text shown
  // (reading-experience 5.2).
  const offering = useRef(false);
  useEffect(() => {
    if (publishedKey === null) return;
    const before = publishedSeen.current;
    publishedSeen.current = publishedKey;
    // The same version, something new published: read it again.
    if (
      before !== null &&
      before !== publishedKey &&
      before.split("|")[0] === publishedKey.split("|")[0] &&
      !offering.current
    )
      retry((value) => value + 1);
  }, [publishedKey]);
  useEffect(() => {
    if (!translating) return;
    const timer = setInterval(() => void translationQuery.refetch(), 5000);
    return () => clearInterval(timer);
    // `translationQuery` is a new object each render; its refetch is stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [translating]);
  useEffect(() => {
    if (
      translating &&
      translationQuery.data?.languages.includes(
        translating as TranslationLanguage,
      )
    )
      setTranslating(null);
  }, [translating, translationQuery.data]);
  // What was asked on one paper is not another's: a new paper starts with
  // nothing being translated.
  useEffect(() => setTranslating(null), [id]);
  // The asked translation ends with its item in “进行中” (done, failed or
  // cancelled): the state is read once more, and the header and menu then
  // say what it is — the translation, or none with “翻译本文献” again.
  const translateRunning = !!translatingItem;
  useEffect(() => {
    if (!translating || translateRunning) return;
    let live = true;
    void translationQuery.refetch().finally(() => {
      if (live) setTranslating(null);
    });
    return () => {
      live = false;
    };
    // `translationQuery` is a new object each render; its refetch is stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [translating, translateRunning]);
  // The 翻译 tab and “翻译本段”: a translation service, or the library's translation.
  const storedTranslation = hasTranslation(translationSummary);
  // One choice in this browser; a paper without a translation reads its original.
  const chosenText = useSyncExternalStore(
    textModeChoice.subscribe,
    textModeChoice.get,
    textModeChoice.get,
  );
  const shownText: DocumentTextMode = shownTextMode(
    chosenText,
    translationSummary,
  );
  const catalog = api.workspace.catalog;
  // The PDF and the reading copy side by side (ADR 0071), kept for the paper.
  const [paired, setPairedState] = useState(false);
  const readBack = useRef<"first" | "second">("first");
  useEffect(() => {
    setPairedState(recallReading(catalog, id).pair === true);
  }, [catalog, id]);
  const setPaired = (on: boolean) => {
    setPairedState(on);
    rememberReading(catalog, id, { pair: on });
  };
  /** How wide the left page is, in per cent of the desk, kept in this browser. */
  const [pairLeft, setPairLeftState] = useState(() => {
    const kept = Number(preferences.read(PAIR_LEFT));
    return kept >= 30 && kept <= 70 ? kept : 50;
  });
  const setPairLeft = (value: number) => {
    const next = Math.round(Math.min(70, Math.max(30, value)) * 10) / 10;
    setPairLeftState(next);
    preferences.write(PAIR_LEFT, String(next));
  };
  const companionBody = useRef<HTMLDivElement>(null);
  /**
   * Spec 6.4 (first and third rules): the view this browser remembers for the
   * paper, else what it has: text opens the full text, a PDF alone the PDF,
   * neither the empty full text with the information panel. Decided from the
   * paper's details and the sources the reader resolves anyway; null while
   * those are still on their way.
   */
  const picked = useMemo((): ReaderMode | null => {
    if (chosen || !detailCurrent || !detail.data) return null;
    const remembered = recallReading(catalog, id).view,
      hasPdf = !!detail.data.primary_pdf;
    if (remembered === "pdf" && hasPdf) return "pdf";
    // Plan 25 block 30: with a PDF and no full text the PDF opens, even
    // where the full text was last left (it may have been generated since).
    if (remembered === "doc" && (!hasPdf || sources.data?.document))
      return "doc";
    // ADR 0071: the PDF is what a paper opens on; the reading copy comes
    // when it is asked for.
    // (A paper last left in its reading copy waits for its sources above.)
    if (
      hasPdf &&
      !source.error &&
      source.value?.kind !== "metadata" &&
      (remembered !== "doc" || !!sources.data || sources.isError)
    )
      return "pdf";
    if (!hasPdf || source.value?.kind === "metadata" || source.error)
      return hasPdf ? "pdf" : "doc";
    if (sources.isError) return "pdf";
    if (!sources.data) return null;
    return sources.data.document
      ? "doc"
      : sources.data.material
        ? "pdf"
        : "doc";
  }, [
    chosen,
    detail.data,
    detailCurrent,
    catalog,
    id,
    source.value,
    source.error,
    sources.isError,
    sources.data,
  ]);
  // Until the choice is made the toolbar shows the likely view.
  const mode: ReaderMode = chosen
    ? route.reader
    : (picked ?? (detail.data?.primary_pdf ? "pdf" : "doc"));
  wantsPdf.current = (chosen || !!picked) && viewOf(mode) === "pdf";
  // The layer shown: the address's, for a full text that has layers.
  const layer: ReadingLayer =
    mode === "doc" && annotated ? route.layer : "full";
  useLayoutEffect(() => {
    setDocumentLink(null);
    setDoubt(null);
    setZoomImage(null);
  }, [id, mode, sourceKey]);
  const position = useMemo(
    () =>
      readingPosition(
        shell.reading,
        [
          api.workspace.catalog,
          id,
          mode,
          // The summary's place; PDF and full text keep theirs in the engine.
          mode === "know"
            ? new URLSearchParams(sourceKey).get("result")
            : materialKey,
        ],
        id,
      ),
    [shell.reading, api.workspace.catalog, id, mode, sourceKey, materialKey],
  );
  const layoutPosition = useMemo(() => {
    const key = [api.workspace.catalog, id, "reader-layout"];
    const existed = shell.reading.entries.has(JSON.stringify(key));
    const value = readingPosition(shell.reading, key, id);
    if (!existed) {
      // This paper's own panel, as last left in this browser (spec 4.5).
      const memory = recallReading(api.workspace.catalog, id);
      if (typeof memory.information === "boolean")
        value.information = memory.information;
    }
    return value;
  }, [shell.reading, api.workspace.catalog, id]);
  // Spec 4.5: one reading size in this browser, shared by every paper.
  const fontSize = useSyncExternalStore(
    readingFont.subscribe,
    readingFont.get,
    readingFont.get,
  );
  const fontSizeRef = useRef(fontSize);
  fontSizeRef.current = fontSize;
  // “排版”: line length and spacing, one choice in this browser (block 30).
  const lines = useSyncExternalStore(
    readingLayout.subscribe,
    readingLayout.get,
    readingLayout.get,
  );
  const refresh = () => retry((value) => value + 1);
  const notify = (message: string) => readerActions.current.notify(message);
  const translation = useReaderTranslation(
    id,
    api.kind === "workspace" && (mode === "pdf" || mode === "doc"),
  );
  // ADR 0080: the paper's attachments (a library paper only), and the one
  // on the desk as a leaf, named in the address (`attachment=file:<id>`,
  // `leaf=beside`; reading-experience 3.10, 1.8.3).
  const collected = detail.data?.collected !== false;
  const leafAsked = route.parameters.get("attachment");
  const attachmentList = useAttachments(
    id,
    !!detail.data && collected && (painted || !!leafAsked),
  );
  const leafFile =
    leafAsked?.startsWith("file:") && collected
      ? (attachmentList.data?.files.find(
          (file) =>
            file.attachment_id === leafAsked.slice(5) && !file.removed_at,
        ) ?? null)
      : null;
  // A note on the desk (page specs “笔记”): `note:<id>`, or `note:new` for
  // a blank sheet that becomes a note at its first word.
  const leafNoteId =
    leafAsked?.startsWith("note:") && collected ? leafAsked.slice(5) : null;
  const leafNoteSummary =
    leafNoteId && leafNoteId !== "new"
      ? (attachmentList.data?.notes.find(
          (note) => note.note_id === leafNoteId && !note.removed_at,
        ) ?? null)
      : null;
  /**
   * Notes just made here, not yet in the list read before them, each under
   * its paper (`paper|note`): one paper's note never stands on another's desk.
   */
  const madeNotes = useRef(new Set<string>());
  const leafNote =
    (leafNoteId === "new" && !readOnly) ||
    !!leafNoteSummary ||
    (!!leafNoteId && madeNotes.current.has(`${id}|${leafNoteId}`));
  const leafKindNow: LeafKind | "note" | null = leafFile
    ? leafKind(leafFile)
    : leafNote
      ? "note"
      : null;
  const attachmentPdfs = useMemo(
    () =>
      (attachmentList.data?.files ?? [])
        .filter((file) => leafKind(file) === "pdf")
        .map((file) => ({ asset_id: file.asset_id, sha256: file.sha256 })),
    [attachmentList.data],
  );
  /** The left page's marks surface (set once the marks hook is made). */
  const besideMarks = useRef<
    (
      host: HTMLElement,
      sha256: string,
    ) => import("../../../reading/marks.js").MarkSurface
  >(() => {
    throw new Error("marks are not ready");
  });
  const marks = useReaderMarks({
    detail: detail.data,
    mode,
    enabled: api.kind === "workspace",
    readOnly,
    load: painted,
    notify,
    translation,
    onTranslate: () => setSideTab("translation"),
    // Hidden by the translation reading: 对照 shows the block, then the mark.
    onHiddenMark: async (_markId, block) => {
      await frame.current?.revealInBilingual?.(Number(block.dataset.byteStart));
    },
    attachmentPdfs,
    leafPdf: leafKindNow === "pdf" ? (leafFile?.sha256 ?? null) : null,
  });
  // 共同视野 (product interface 4.6 `reading`): the paper, its material and
  // view, the reading line's anchor (reading-experience 4.1), the first and
  // last blocks on screen, and from the marks the selection, the chosen
  // mark and those on screen. Read when sent; a scroll has it read again.
  const pdfSha =
    sources.data?.material?.asset_sha256 ??
    detail.data?.primary_pdf?.asset.sha256 ??
    null;
  const versionShown = documentRef?.document_version_id ?? null;
  useSharedViewPart(
    "reading",
    () => {
      const material =
        mode === "pdf" ? "pdf" : mode === "doc" ? "document" : null;
      // The engine's anchor (reading-experience 4.1) as 4.6 has it.
      const place = (
        anchor: ReturnType<NonNullable<ReaderFrame["anchor"]>>,
      ): SharedViewReadingAnchor | null =>
        !anchor
          ? null
          : anchor.kind === "doc"
            ? versionShown
              ? {
                  kind: "document",
                  document_version_id: versionShown,
                  start_utf8: anchor.start,
                  ratio: Number(anchor.ratio.toFixed(4)),
                }
              : null
            : {
                kind: "pdf",
                page: anchor.page,
                ratio: Number(anchor.ratio.toFixed(4)),
              };
      return {
        literature_id: id as LiteratureId,
        material,
        pdf_sha256: material === "pdf" ? pdfSha : null,
        document_version_id: material === "document" ? versionShown : null,
        view: mode,
        layer: mode === "doc" ? layer : null,
        language: material ? shownText : null,
        anchor: material ? place(frame.current?.anchor?.() ?? null) : null,
        visible: material
          ? visibleRange(body.current, material, versionShown)
          : null,
        ...marks.shared(),
      };
    },
    [id, mode, layer, shownText, pdfSha, versionShown, ready].join("|"),
  );
  useEffect(() => {
    const scroller = body.current;
    if (!scroller) return;
    scroller.addEventListener("scroll", sharedViewChanged, { passive: true });
    return () => scroller.removeEventListener("scroll", sharedViewChanged);
  }, [id, mode]);
  // “给你看” with a place (共同视野): once this paper's reader is up, the
  // place is shown as a jump is (reading-experience 4.4), once.
  const [revealTick, setRevealTick] = useState(0);
  useEffect(() => onReveal(() => setRevealTick((value) => value + 1)), []);
  useEffect(() => {
    const location = pendingReveal(id);
    if (!location || !ready) return;
    let retry: ReturnType<typeof setTimeout> | null = null;
    const later = () => {
      retry = setTimeout(() => setRevealTick((value) => value + 1), 300);
    };
    if ("mark_id" in location) {
      // The marks are read with the paper; until then it waits.
      if (!marks.list.some((m) => m.mark_id === location.mark_id)) return;
      takeReveal(id);
      frame.current?.beforeJump?.();
      marks.open(location.mark_id);
    } else if ("document" in location) {
      if (mode !== "doc" || !frame.current?.follow) return later();
      takeReveal(id);
      frame.current.beforeJump?.();
      void frame.current.follow(
        {
          kind: "doc",
          start: location.document.start_utf8,
          ratio: 0,
          label: "",
          page: null,
          region: null,
          text: "",
          pdf: null,
        },
        true,
      );
    } else if (
      mode === "pdf" &&
      frame.current?.showPdfRects?.(location.pdf.page, location.pdf.rects)
    )
      takeReveal(id);
    else later();
    return () => {
      if (retry) clearTimeout(retry);
    };
  }, [id, ready, mode, revealTick, marks]);
  const fullText = useFullTextTranslation(
    id,
    chosenLanguage ??
      translationSummary?.target_language ??
      translation.settings.language,
    notify,
    documentRef?.document_version_id ?? null,
  );
  const fullTextLayer = useRef<FullTextLayer | null>(null),
    fullTextMode = useRef(fullText.mode),
    marksOpen = useRef(marks.open),
    /** A mark to show on the original page once the translated pages make way (spec 3.5). */
    markAfterOriginal = useRef<string | null>(null),
    /** A translated block's original region, shown likewise (spec 3.5). */
    regionAfterOriginal = useRef<{
      page: number;
      region: readonly [number, number, number, number];
    } | null>(null);
  marksOpen.current = marks.open;
  // Bumped whenever another view becomes active, so its twin layer catches up.
  const [viewToken, setViewToken] = useState(0);
  const appliedMode = useRef(new WeakMap<FullTextLayer, string>());
  useEffect(() => {
    fullTextLayer.current?.setLayout(fullText.layout);
  }, [fullText.layout, ready, viewToken]);
  useEffect(() => {
    fullTextLayer.current?.setPages(fullText.pages);
  }, [fullText.pages, ready, viewToken]);
  useEffect(() => {
    fullTextLayer.current?.setMarks(marks.list);
  }, [marks.list, ready, viewToken]);
  useEffect(() => {
    fullTextMode.current = fullText.mode;
    const current = frame.current,
      layer = fullTextLayer.current;
    if (!current || !layer || appliedMode.current.get(layer) === fullText.mode)
      return;
    appliedMode.current.set(layer, fullText.mode);
    // Two columns share the width at 适宽; the engine redraws once, keeping the place.
    const restore = current.beforeLayout();
    current.pdfColumns = fullText.mode === "pair" ? 2 : 1;
    layer.setMode(fullText.mode);
    requestAnimationFrame(restore);
    const markId = markAfterOriginal.current;
    if (markId && fullText.mode !== "only") {
      markAfterOriginal.current = null;
      // After the place is kept: two frames, then the mark's own place.
      requestAnimationFrame(() =>
        requestAnimationFrame(() => marksOpen.current(markId)),
      );
    }
    const place = regionAfterOriginal.current;
    if (place && fullText.mode !== "only") {
      regionAfterOriginal.current = null;
      requestAnimationFrame(() =>
        requestAnimationFrame(() =>
          frame.current?.showPdfRegion?.(place.page, place.region),
        ),
      );
    }
  }, [fullText.mode, ready, viewToken]);
  // The page's live engines (spec 5.1): one per material, the current tab's
  // and the previous tab's. Switching views only hides one layer and shows
  // the other; details of the paper reach the information panel through its
  // query, never through an engine.
  const marksAttach = useRef(marks.attach);
  marksAttach.current = marks.attach;
  const marksActive = useRef(marks.active);
  marksActive.current = marks.active;
  const detailRef = useRef(detail.data);
  detailRef.current = detail.data;
  // The latest step of whichever view is being prepared, shown or still off screen.
  const [preparingStore] = useState(createPreparingStore);
  const [shown, setShown] = useState<ViewUi["shown"]>(null),
    [prepared, setPrepared] = useState(false),
    [headerHost, setHeaderHost] = useState<HTMLElement | null>(null),
    // The left page's own header and PDF controls (reading-experience 1.9).
    [besideHeader, setBesideHeader] = useState<HTMLElement | null>(null),
    [besidePdf, setBesidePdf] = useState<PdfControls | null>(null),
    // The top bar is narrower than 640 px: the page header shows the title (spec 1.2).
    [narrowTop, setNarrowTop] = useState(false);
  // The first drawn screen lets the shell warm the other pages (cold open).
  useEffect(() => {
    if (prepared) window.dispatchEvent(new Event(READER_PAINTED));
  }, [prepared]);
  const [update, setUpdate] = useState<ReaderUpdate | null>(null),
    [note, setNote] = useState<string | null>(null),
    [historyBack, setHistoryBack] = useState<{ label: string } | null>(null);
  offering.current = update !== null;
  const changeModeRef = useRef<(value: string) => void>(() => {});
  const coverRef = useRef<() => void>(() => {});
  // ADR 0071: the PDF beside the reading copy is an engine of its own, in a
  // scroll area of its own; it reads the same material and shows its PDF.
  const companionFrame = useRef<ReaderFrame | null>(null),
    companionTwins = useRef<FullTextLayer | null>(null),
    companionApplied = useRef(new WeakMap<FullTextLayer, string>());
  const [companionToken, setCompanionToken] = useState(0);
  const [companion] = useState(() => {
    const none = () => {};
    return createReaderEngines({
      root: () => root.current,
      findHost: () => null,
      set: {
        pdf: setBesidePdf,
        pdfUrl: none,
        outline: none,
        outlineNote: none,
        readingOffset: none,
        readingHead: none,
        nextMatch: none,
        findHits: none,
        issue: none,
        empty: none,
        textLevel: none,
        ready: none,
        shown: none,
        prepared: none,
        header: setBesideHeader,
      },
      frame: companionFrame,
      twins: companionTwins,
      appliedMode: companionApplied.current,
      fullTextMode: () =>
        companionApplied.current.get(companionTwins.current!) ?? "off",
      marksActive: () => marksActive.current,
      attachMarks: (host, material) => {
        if (material.kind !== "pdf")
          throw new Error("the page beside the reading copy is a PDF");
        return besideMarks.current(host, material.sha256);
      },
      openMark: none,
      image: (src, alt) => setZoomImage({ src, alt }),
      documentLink: none,
      doubt: none,
      cover: none,
      progress: none,
      openPaper: (paper, value, parameters) =>
        readerActions.current.openPaper(paper, value, parameters),
      notify: (message) => readerActions.current.notify(message),
      referenceAdded: (added, undone) =>
        referenceAddedRef.current(added, undone),
      lookUp: (text) => readerActions.current.lookUp(text),
      jumped: (page) => jumpedRef.current(page, () => companion.back()),
      retry: none,
      viewChanged: () => setCompanionToken((value) => value + 1),
      offer: none,
      note: none,
      history: none,
      changeView: none,
      fontSize: () => fontSizeRef.current,
      textMode: () => "original",
      textModeChanged: none,
      translationLanguage: () => translationLanguage.get(),
      layer: () => "full",
      layerChanged: none,
      layersReady: none,
    });
  });
  useEffect(() => () => companion.destroy(), [companion]);
  const [engines] = useState(() =>
    createReaderEngines({
      root: () => root.current,
      findHost: () => findStatus.current,
      set: {
        pdf: setPdf,
        pdfUrl: setPdfUrl,
        outline: setOutline,
        outlineNote: setOutlineNote,
        readingOffset: setReadingOffset,
        readingHead: setReadingHead,
        nextMatch: (value) => setNextMatch(() => value),
        findHits: setFindHits,
        issue: setIssue,
        empty: setEmpty,
        textLevel: setTextLevel,
        ready: setReady,
        shown: setShown,
        prepared: setPrepared,
        header: setHeaderHost,
      },
      frame,
      twins: fullTextLayer,
      appliedMode: appliedMode.current,
      fullTextMode: () => fullTextMode.current,
      marksActive: () => marksActive.current,
      attachMarks: (host, material, onJump) =>
        marksAttach.current(host, material, onJump),
      // “在原文里看” on the translated page (spec 3.5): beside the original
      // the place is shown at once; over it, the original comes back first.
      openMark: (markId) => {
        if (fullTextMode.current !== "only") return marksOpen.current(markId);
        markAfterOriginal.current = markId;
        textModeChoice.set("original");
      },
      image: (src, alt) => setZoomImage({ src, alt }),
      documentLink: (preview) => {
        linkAnchor.current = preview.anchor;
        setDocumentLink(preview);
      },
      doubt: (target) => {
        doubtAnchor.current = target.anchor;
        setDoubt(target);
      },
      cover: () => coverRef.current(),
      progress: (paper, kind, progress) =>
        preparingStore.set({ id: paper, kind, progress }),
      openPaper: (paper, value, parameters) =>
        readerActions.current.openPaper(paper, value, parameters),
      notify: (message) => readerActions.current.notify(message),
      referenceAdded: (added, undone) =>
        referenceAddedRef.current(added, undone),
      lookUp: (text) => readerActions.current.lookUp(text),
      jumped: (page) => jumpedRef.current(page, () => engines.back()),
      retry: () => retry((value) => value + 1),
      viewChanged: () => setViewToken((value) => value + 1),
      offer: setUpdate,
      note: setNote,
      history: setHistoryBack,
      changeView: (kind) => changeModeRef.current(kind),
      fontSize: () => fontSizeRef.current,
      textMode: () => textModeChoice.get(),
      textModeChanged: (value) => textModeChoice.set(value),
      translationLanguage: () => translationLanguage.get(),
      layer: () => routeLayer.current,
      layerChanged: (shown) => {
        if (shown !== routeLayer.current)
          navigate(
            { layer: shown === "full" ? null : shown },
            { replace: true },
          );
      },
      layersReady: (ready) => {
        if (!ready) setLayersFailed(versionRef.current);
        setLayersToken((value) => value + 1);
      },
    }),
  );
  const detailReady = !!detail.data && !detail.isPlaceholderData,
    reading = shell.reading;
  // The view is picked: it goes into the address, in place of the open.
  useLayoutEffect(() => {
    if (!picked) return;
    // Only a bibliography: the bibliography page says it all (plan 25
    // block 30); the side panel stays as the person left it.
    navigate({ reader: picked }, { replace: true });
  }, [picked]);
  // No PDF: the paper does not open in the PDF view (spec 6.4), unless a fixed source names one.
  useLayoutEffect(() => {
    if (
      chosen &&
      route.reader === "pdf" &&
      // Details read before a PDF was published never send it away.
      detailCurrent &&
      !detail.data?.primary_pdf &&
      !route.parameters.has("asset") &&
      !route.parameters.has("document")
    )
      navigate({ reader: "doc" }, { replace: true });
  }, [chosen, route.reader, route.parameters, detailCurrent, detail.data]);
  useLayoutEffect(() => {
    // Until the view is picked nothing is built, and what shows stays.
    if (chosen) engines.view(viewOf(mode));
  }, [engines, mode, chosen]);
  useEffect(() => {
    frame.current?.setKeyTerms?.(keyTerms);
  }, [keyTerms, viewToken, layersToken]);
  // ADR 0071: the PDF or the reading copy is remembered for the paper as it
  // shows, however it was reached (a ball, the address, a link), so that
  // opening it again without a view comes back to it.
  useEffect(() => {
    if (!chosen || !id || (mode !== "doc" && mode !== "pdf")) return;
    rememberReading(catalog, id, { view: mode });
  }, [chosen, id, mode, catalog]);
  // The depth a paper's reading copy was left at (reading-experience 1.9).
  useEffect(() => {
    if (mode !== "doc" || !annotated || layer === "map") return;
    rememberReading(catalog, id, {
      layer: layer === "overview" ? 0 : layer === "outline" ? 1 : 2,
    });
  }, [mode, annotated, layer, catalog, id]);
  // The layer the address names is the layer the sheet shows.
  useEffect(() => {
    // Only for a text known to have layers: while that is being read again
    // the sheet keeps the layer it shows.
    if (mode === "doc" && annotated) frame.current?.setLayer?.(layer);
  }, [mode, layer, annotated, viewToken, layersToken]);
  // Spec 1.1: the sheet's geometry follows the desk's width and the reading
  // size; “排版 → 行宽” sets the column (34 em is 适中, plan 25 block 30).
  const columnEm = MEASURE_EM[lines.measure];
  /** Lays the sheet out for a reading size at once, in this frame (spec 1.8.1). */
  const geometry = useRef<(size: number) => void>(() => {});
  useLayoutEffect(() => {
    const scroller = body.current,
      page = root.current;
    if (!scroller || !page) return;
    const apply = (size = fontSizeRef.current) => {
      // Without the shell's top bar, the page's own width decides (spec 1.2).
      setNarrowTop(page.clientWidth > 0 && page.clientWidth < 640);
      const surface = scroller.parentElement ?? scroller;
      // The summary and the results lie on the same desk while the text's
      // scroll area is hidden (plan 25 block 30).
      const desk = scroller.clientWidth || surface.clientWidth;
      if (!desk) return;
      // On the surface: the scroll area and the skeleton over it share it.
      const g = sheetGeometry(
          desk,
          size,
          columnEm,
          annotated && mode === "doc",
        ),
        style = surface.style;
      style.setProperty("--sheet-gutter", `${g.gutter}px`);
      style.setProperty("--sheet-note-width", `${g.noteWidth}px`);
      style.setProperty("--sheet-width", `${g.sheet}px`);
      style.setProperty("--sheet-left", `${g.left}px`);
      style.setProperty("--sheet-margin-left", `${g.marginLeft}px`);
      style.setProperty("--sheet-margin-right", `${g.marginRight}px`);
      style.setProperty("--sheet-column", `${g.column}px`);
      style.setProperty("--sheet-header-indent", `${g.headerIndent}px`);
      scroller.dataset.sheet = g.tier;
      surface.dataset.sheet = g.tier;
      scroller.dataset.notes = g.notes;
    };
    geometry.current = apply;
    apply();
    const observer = new ResizeObserver(() => apply());
    observer.observe(scroller);
    observer.observe(page);
    return () => observer.disconnect();
  }, [fontSize, columnEm, layout, detailReady, mode, annotated]);
  /**
   * Spec 6.1: the side panel slides in from the right (--dur-3, --ease-out)
   * and out (--dur-2, --ease-in), and the sheet moves to its new place on
   * the desk by a translation at the same time. Reduced motion: at once.
   */
  const { reduced } = useMotionPreference();
  const panelShown = layoutPosition.information && !shell.readerFocus;
  const [panelLeaving, setPanelLeaving] = useState(false);
  const shownNow = useRef(panelShown);
  shownNow.current = panelShown;
  // When the person asked: the slide ends its token's time after that
  // (spec 6.1), counting the frame it starts in.
  const panelInput = useRef(0);
  const remaining = (total: number) => {
    const spent = performance.now() - panelInput.current + 16;
    return spent >= 0 && spent < total ? Math.max(60, total - spent) : total;
  };
  const panelBefore = useRef<boolean | null>(null),
    panelInputs = useRef({
      reduced,
      mode,
      informationWidth,
      pdf,
      layoutPosition,
      docked,
    });
  panelInputs.current = {
    reduced,
    mode,
    informationWidth,
    pdf,
    layoutPosition,
    docked,
  };
  useLayoutEffect(() => {
    const { reduced, mode, informationWidth, pdf, docked } =
      panelInputs.current;
    const before = panelBefore.current;
    panelBefore.current = panelShown;
    const scroller = body.current;
    if (before === null || before === panelShown || !scroller) return;
    if (reduced || mode === "edit") return;
    const opening = panelShown,
      ms = remaining(
        duration(opening ? "--dur-3" : "--dur-2", opening ? 240 : 180),
      ),
      ease = opening
        ? easing("--ease-out", "ease-out")
        : easing("--ease-in", "ease-in");
    // Where the sheet (or the PDF's page column) was and is now on the desk.
    const desk = scroller.clientWidth,
      // Floating over the desk, the panel moves nothing (spec 1.4).
      was = !docked
        ? desk
        : opening
          ? desk + informationWidth
          : desk - informationWidth;
    const pages = scroller.querySelector<HTMLElement>(
        ".reader-engine:not([hidden]) .reader-view:not([hidden]) .reading-pdf-pages",
      ),
      zoomed = Number.parseFloat(
        pages?.style.getPropertyValue("--pdf-page-width") ?? "",
      );
    const left = (width: number) =>
      pages && pdf && pdf.zoom !== "fit" && zoomed > 0
        ? pageColumn(width, fontSizeRef.current, zoomed).left
        : sheetGeometry(width, fontSizeRef.current).left;
    const shift = left(was) - left(desk);
    const engine = scroller.querySelector<HTMLElement>(
      ".reader-engine:not([hidden])",
    );
    if (engine && Math.abs(shift) >= 1)
      engine.animate(
        [{ transform: `translateX(${shift}px)` }, { transform: "none" }],
        { duration: ms, easing: ease },
      );
    // Opened again while sliding out: the slide out stops (its cleanup).
    if (opening) setPanelLeaving(false);
    if (opening)
      root.current
        ?.querySelector<HTMLElement>(".reader-information")
        ?.animate([{ transform: "translateX(100%)" }, { transform: "none" }], {
          duration: ms,
          easing: ease,
        });
    else setPanelLeaving(true);
  }, [panelShown]);
  useLayoutEffect(() => {
    if (!panelLeaving) return;
    const aside = root.current?.querySelector<HTMLElement>(
      ".reader-information",
    );
    if (!aside) return setPanelLeaving(false);
    const animation = aside.animate(
      [{ transform: "none" }, { transform: "translateX(100%)" }],
      {
        duration: remaining(duration("--dur-2", 180)),
        easing: easing("--ease-in", "ease-in"),
        fill: "forwards",
      },
    );
    animation.onfinish = () => {
      // Gone in this frame, unless it was opened again meanwhile; the page
      // catches up with its next render.
      if (!shownNow.current) aside.hidden = true;
      setPanelLeaving(false);
    };
    return () => animation.cancel();
  }, [panelLeaving]);
  // One line under the page header, at most (spec 1.2): a note, else the
  // offer of a new text, else the way back to a fixed source.
  const backRef = useRef<() => void>(() => {}),
    fromWhere =
      route.parameters.get("returnReader") === "know"
        ? "返回总结"
        : route.parameters.has("from")
          ? route.parameters.get("from") === "ext"
            ? "返回结果"
            : "返回检索"
          : null;
  // A fixed text passage: its paragraphs are marked, and it has no PDF page.
  const evidenceNote =
    source.value?.kind === "document" && mode === "doc"
      ? "高亮为证据所在段落；无可靠 PDF 页码"
      : "";
  // Plan 25 block 30: the PDF of a paper without full text says so, with
  // the way to make it where this deployment can.
  const withoutText =
    mode === "pdf" && !!sources.data?.material && !sources.data.document;
  const canArchive = !!api.workspace.capabilities.maintenance && !readOnly;
  // ADR 0072: the reader asked for a translation this paper lacks, in a
  // language it can be translated into.
  const missingLanguage =
    chosenLanguage &&
    chosenText !== "original" &&
    translationSummary?.state === "none" &&
    translationQuery.data?.level === "proofread" &&
    (mode === "doc" || mode === "pdf")
      ? chosenLanguage
      : null;
  const deletedAt = detail.data?.deleted_at ?? null;
  const restoreRef = useRef(() => {});
  restoreRef.current = () => {
    if (!restoration.isPending) restoration.request([id]);
  };
  const headerLine = useMemo(
    (): HeaderLine | null =>
      // Page specs “删除的文献”: what most needs saying while it holds.
      deletedAt
        ? {
            transient: false,
            text: `这篇在最近删除里 · 删除于 ${shortTime(deletedAt)}`,
            action: { label: "恢复", run: () => restoreRef.current() },
          }
        : note
          ? { transient: true, text: note }
          : update
            ? {
                transient: false,
                text: "有新版本文本。",
                action: { label: "切换", run: update.apply },
              }
            : fromWhere
              ? {
                  transient: false,
                  text: `正在查看固定来源，阅读不会修改材料。${evidenceNote ? `${evidenceNote}。` : ""}`,
                  action: { label: fromWhere, run: () => backRef.current() },
                }
              : translationUnread
                ? {
                    transient: false,
                    text: "无法读取本文献的译文与阅读层状态。",
                    action: {
                      label: "重试",
                      run: () => void refetchTranslation(),
                    },
                  }
                : missingLanguage
                  ? {
                      transient: false,
                      text:
                        translating === missingLanguage
                          ? `正在翻译为${languageName(missingLanguage)}`
                          : `本文献尚无${languageName(missingLanguage)}译文。`,
                      ...(canArchive &&
                      translating !== missingLanguage &&
                      !translateRunning
                        ? {
                            action: {
                              label: "翻译本文献",
                              run: () => setTranslateTo(missingLanguage),
                            },
                          }
                        : {}),
                    }
                  : withoutText
                    ? {
                        transient: false,
                        text: "尚未生成读本",
                        ...(canArchive
                          ? {
                              action: {
                                label: "解析全文",
                                run: () => setOperation("archive"),
                              },
                            }
                          : {}),
                      }
                    : null,
    [
      deletedAt,
      note,
      update,
      fromWhere,
      evidenceNote,
      withoutText,
      canArchive,
      missingLanguage,
      translating,
      translateRunning,
      translationUnread,
      refetchTranslation,
    ],
  );
  useLayoutEffect(() => {
    const material = opened;
    if (!chosen || !detailReady || !body.current || !material || source.error)
      return;
    // The material alone opens the PDF view only (spec 6.3).
    if (material.pending && viewOf(mode) !== "pdf") return;
    engines.open(
      {
        key: materialKey,
        id,
        api,
        material,
        source: source.value,
        reading,
        catalog,
        title: detailRef.current?.literature.metadata.title || "未命名文献",
        revision,
      },
      body.current,
    );
  }, [
    engines,
    chosen,
    detailReady,
    materialKey,
    id,
    api,
    opened,
    mode,
    source.value,
    source.error,
    reading,
    catalog,
    revision,
  ]);
  // A closed tab releases its engine; leaving the reader releases them all.
  useEffect(() => {
    const close = (literatureId: string) => engines.close(literatureId);
    reading.closed.add(close);
    return () => {
      reading.closed.delete(close);
    };
  }, [engines, reading]);
  useEffect(() => () => engines.destroy(), [engines]);
  // Reading-experience 1.8: the reading scale, the keys and the context menu.
  const [desk, setDesk] = useState<HTMLElement | null>(null);
  /** A reading size at once, in this frame: the text and the sheet (spec 1.8.1). */
  const applyFont = (size: number) => {
    fontSizeRef.current = size;
    for (const element of [
      body.current,
      root.current?.querySelector<HTMLElement>(".reader-summary-scroll"),
    ])
      element?.style.setProperty("--reading-font-size", `${size}px`);
    geometry.current(size);
  };
  // Reading-experience 3.3.1: the wheel with Alt held moves the change of
  // layer by hand; up is nearer (toward 全文), down is farther.
  useEffect(() => {
    if (!desk) return;
    const wheel = (event: WheelEvent) => {
      if (!event.altKey || event.ctrlKey || event.metaKey) return;
      const px =
        event.deltaY *
        (event.deltaMode === 1 ? 33 : event.deltaMode === 2 ? 600 : 1);
      if (px && frame.current?.layerWheel?.(px)) event.preventDefault();
    };
    desk.addEventListener("wheel", wheel, { passive: false });
    return () => desk.removeEventListener("wheel", wheel);
  }, [desk]);
  /**
   * The page the keys and the scale act on when it is a leaf (F3 review of
   * F2): a leaf alone on the desk, or beside the text when it was the page
   * last pressed or focused. Set later in this render, read at the time of use.
   */
  const keyLeafTarget = useRef<{
    pdf: boolean;
    frame: ReaderFrame | null;
    controls: PdfControls | null;
    scroller: HTMLElement | null;
    header: HTMLElement | null;
  } | null>(null);
  const textScaleView =
    mode === "doc" ? "doc" : mode === "pdf" || mode === "edit" ? "pdf" : null;
  const textFrame = frame.current,
    textPdf = pdf,
    textHeader = headerHost;
  const scale = useReadingScale({
    get view() {
      const leaf = keyLeafTarget.current;
      return leaf ? (leaf.pdf ? "pdf" : null) : textScaleView;
    },
    desk,
    get frame() {
      const leaf = keyLeafTarget.current;
      return leaf ? leaf.frame : textFrame;
    },
    get pdf() {
      const leaf = keyLeafTarget.current;
      return leaf ? leaf.controls : textPdf;
    },
    applyFont,
    readingLine: () => {
      const leaf = keyLeafTarget.current;
      const area = leaf ? leaf.scroller : body.current;
      return area
        ? readingLine(
            readingArea(area, (leaf ? leaf.header : textHeader) ?? undefined),
          )
        : null;
    },
  });
  const input = useReaderInput();
  const table = useRef<CommandTable>(new Map());
  const [pageEdit, setPageEdit] = useState(0);
  // “排版” (block 30): a panel from its button, or from “更多” when folded.
  const [typeOpen, setTypeOpen] = useState(false);
  const typeTrigger = useRef<HTMLSpanElement>(null),
    moreTrigger = useRef<HTMLSpanElement>(null),
    findTrigger = useRef<HTMLSpanElement>(null);
  /**
   * Where the find layer stands (spec 1.8.5), measured while it is open:
   * under the 查找 icon, its right edge at the icon's; where the bar keeps
   * 查找 in “更多”, under the bar, 16 px from each side.
   */
  const [findPlace, setFindPlace] = useState<CSSProperties | null>(null);
  useLayoutEffect(() => {
    if (!findOpen) return;
    let frameId = 0;
    const measure = () => {
      frameId = 0;
      const icon = findTrigger.current,
        bar = moreTrigger.current;
      const box = (icon ?? bar)?.getBoundingClientRect();
      if (!box) return setFindPlace(null);
      // Below the page header's rules where the page has one: nothing it
      // holds (the page number, the way back) is covered; else under the bar.
      const header = [
        ...(root.current?.querySelectorAll<HTMLElement>(
          ".reader-engine:not([hidden]) .reader-page-header",
        ) ?? []),
      ]
        .map((h) => h.getBoundingClientRect())
        .find((r) => r.height > 0 && r.bottom > box.bottom);
      const top = Math.round((header?.bottom ?? box.bottom) + 6);
      setFindPlace((was) => {
        const next: CSSProperties = icon
          ? { top, right: Math.max(8, window.innerWidth - box.right) }
          : { top, left: 16, right: 16 };
        return JSON.stringify(was) === JSON.stringify(next) ? was : next;
      });
    };
    const later = () => {
      if (!frameId) frameId = requestAnimationFrame(measure);
    };
    measure();
    addEventListener("resize", later);
    // The header moves with the page until it sticks at the top.
    addEventListener("scroll", later, true);
    return () => {
      cancelAnimationFrame(frameId);
      removeEventListener("resize", later);
      removeEventListener("scroll", later, true);
    };
  }, [findOpen, shell.readerBarWidth, mode]);
  // The term last looked for: Enter again goes on to the next match (spec 1.8.5).
  const findAsked = useRef("");
  // A tab or view switch closes the context menu without acting (spec 1.8.2).
  const closeMenu = input.closeMenu;
  useEffect(() => closeMenu(), [id, mode]); // eslint-disable-line react-hooks/exhaustive-deps
  // Reading-experience 9: the full text shows the reading chosen (or its
  // original), keeping its place; a search in the find bar looks again in the
  // text now shown, without moving.
  const findAgain = useRef<string | null>(null);
  findAgain.current = findOpen && search ? search : null;
  // The translation reading's signs beside paragraphs with marks.
  const blockCounts = marks.blockCounts;
  // Asked from the library (page specs “右栏”, “展开”; open-attachment.ts):
  // the side panel opens on the attachments tab, once. The address keeps
  // `attachment` for the tab; `side` leaves it, so coming back to this tab
  // does not open the panel again.
  const sideAsked = route.parameters.get("side");
  const openSide = useRef<() => void>(() => undefined);
  // Only once the paper is read: before that the panel is not drawn.
  const sideReady = !!detail.data;
  useEffect(() => {
    if (sideAsked !== "attachments" || !sideReady) return;
    setSideTab("attachments");
    rememberReading(catalog, id, { sideTab: "attachments" });
    openSide.current();
    navigate({ side: null }, { replace: true });
  }, [sideAsked, sideReady, id, catalog]);
  // Page specs “打开”: `attachment` names a file on the desk. Anything else
  // there (a note before it has its sheet, a link, the primary PDF), or a
  // file no longer on the paper, leaves the address once the list is read.
  const listRead = attachmentList.isSuccess || !collected;
  useEffect(() => {
    if (!leafAsked || !listRead || leafFile || leafNote) return;
    navigate(
      {
        attachment: null,
        leaf: null,
        ...(leafAsked.startsWith("primary:") ? { reader: "pdf" } : {}),
      },
      { replace: true },
    );
  }, [leafAsked, listRead, leafFile, leafNote]);
  // The side panel tab and the evidence switch are kept per paper (spec 4.5).
  useLayoutEffect(() => {
    const memory = recallReading(catalog, id);
    if (
      memory.sideTab === "info" ||
      memory.sideTab === "attachments" ||
      memory.sideTab === "marks" ||
      memory.sideTab === "relations" ||
      memory.sideTab === "translation"
    )
      setSideTab(memory.sideTab);
    setShowSources(memory.sources === true);
    setKeySentences(memory.keySentences === true);
  }, [catalog, id]);
  const changeLayout = (action: () => void) => {
    const restore = mode === "doc" ? frame.current?.beforeLayout() : undefined;
    action();
    setLayout((value) => value + 1);
    if (restore) requestAnimationFrame(restore);
    rememberReading(api.workspace.catalog, id, {
      information: layoutPosition.information,
    });
  };
  // Read from the address as it is now: a leaf closed in the same press
  // (a ball pressed with a leaf alone, 1.9) is gone from it already.
  const sourceParameters = () => {
    const now = new URL(location.href).searchParams;
    return Object.fromEntries(
      sourceParameterKeys.flatMap((key) =>
        now.has(key) ? [[key, now.get(key)!]] : [],
      ),
    );
  };
  changeModeRef.current = (value: string) => changeMode(value);
  // Page specs “删除的文献”: a paper in 最近删除 is not edited; an address
  // asking for its editor shows the full text.
  useEffect(() => {
    if (readOnly && mode === "edit") changeModeRef.current("doc");
  }, [readOnly, mode]);
  const changeMode = (value: string) => {
    // A reading layer is the full text's: the address keeps the paper and its source.
    if (value === "map" || value === "overview" || value === "outline") {
      navigate({ reader: "doc", layer: value }, { replace: mode === "doc" });
      return;
    }
    if (value === "doc" && mode === "doc") {
      navigate({ layer: null }, { replace: true });
      return;
    }
    const material = sources.data?.material;
    shell.openPaper(
      id,
      value as ReaderMode,
      value === "results"
        ? {}
        : value === "edit"
          ? material
            ? { asset: material.asset_id, assetHash: material.asset_sha256 }
            : {}
          : sourceParameters(),
    );
  };
  const fromSummary = route.parameters.get("returnReader") === "know";
  backRef.current = () => back();
  const back = () => {
    const result = route.parameters.get("result");
    if (fromSummary) {
      shell.openPaper(id, "know", {
        ...(result ? { result } : {}),
        ...(route.parameters.get("resultHash")
          ? { resultHash: route.parameters.get("resultHash")! }
          : {}),
        ...(route.parameters.get("from")
          ? { from: route.parameters.get("from")! }
          : {}),
      });
    } else if (result) {
      navigate(
        {
          view: "ext",
          literature: null,
          result,
          resultHash: route.parameters.get("resultHash"),
        },
        { clearSource: true },
      );
    } else
      navigate(
        {
          view: route.parameters.get("from") === "ext" ? "ext" : "ask",
          literature: null,
        },
        { clearSource: false },
      );
  };
  const downloadMarkdown = async (text: DocumentSliceText = "original") => {
    const documentRef = sources.data?.document;
    if (!documentRef) throw new Error("请先打开全文，以固定要下载的文档版本。");
    const controller = new AbortController(),
      ctx: ReadingContext = {
        api,
        signal: controller.signal,
        root: root.current!,
        refresh,
      };
    let end = 0,
      cursor: string | null = null;
    do {
      const page: DocumentReadResultMap["segments"] = await readDocument(
        ctx,
        "segments",
        {
          document_version_id: documentRef.document_version_id,
          section_id: null,
          limit: 200,
          cursor,
        },
      );
      if (JSON.stringify(page.document) !== JSON.stringify(documentRef))
        throw new Error("文档版本发生变化");
      for (const segment of page.segments)
        end = Math.max(end, segment.end_utf8);
      cursor = page.next_cursor;
    } while (cursor);
    let continuation: string | null = null,
      offset = 0,
      markdownText = "";
    if (!end) throw new Error("无可下载的正文");
    do {
      const part: DocumentReadResultMap["slice"] = await readDocument(
        ctx,
        "slice",
        {
          document_version_id: documentRef.document_version_id,
          selector: { kind: "range", start_utf8: 0, end_utf8: end },
          max_bytes: 65536,
          continuation,
          // Spec 9: the stored translation, or both, in the original's range.
          ...(text === "original" ? {} : { text }),
        },
      );
      if (
        JSON.stringify(part.document) !== JSON.stringify(documentRef) ||
        part.actual_range?.start_utf8 !== offset
      )
        throw new Error("全文续读无法核验");
      offset = part.actual_range.end_utf8;
      markdownText += part.text;
      continuation = part.continuation;
    } while (continuation);
    if (offset !== end) throw new Error("正文尚未完整");
    const language = translationSummary?.target_language ?? "translation";
    download(
      new Blob([markdownText], { type: "text/markdown;charset=utf-8" }),
      text === "original"
        ? `${id}.md`
        : text === "translation"
          ? `${id}.${language}.md`
          : `${id}.${language}.bilingual.md`,
    );
  };
  // Spec 3.9: what the paper lacks, said on the page where its text would be.
  const lacking =
    (mode === "doc" || mode === "pdf") &&
    sources.isSuccess &&
    source.value?.kind !== "metadata"
      ? !sources.data.material
        ? ("bibliography" as const)
        : mode === "doc" && !sources.data.document
          ? ("text" as const)
          : // The engine found nothing to read in what it was given.
            shown?.id === id && shown.kind === viewOf(mode) && empty
            ? empty === "text"
              ? ("text" as const)
              : ("bibliography" as const)
            : null
      : null;
  /**
   * Plan 25 block 30: a paper without a PDF opens as its bibliography page;
   * known from its details at once, or from what the reader resolved.
   */
  const bibliographyPage =
    (mode === "doc" || mode === "pdf") &&
    source.value?.kind !== "metadata" &&
    (lacking === "bibliography" ||
      (detailReady &&
        !detail.data?.primary_pdf &&
        !sources.data?.material &&
        !route.parameters.has("asset") &&
        !route.parameters.has("document")));
  // Spec 6.2 and 6.3: the view asked for is not on screen, or not drawn yet.
  const wanted =
    source.value?.kind === "metadata" || !detail.data ? null : viewOf(mode);
  const preparing =
    !!wanted &&
    !issue &&
    !sources.error &&
    !lacking &&
    !bibliographyPage &&
    !(shown?.id === id && shown.kind === wanted && prepared);
  const firstScreen =
    detailReady &&
    !preparing &&
    (wanted === null ||
      shown?.id === id ||
      !!sources.error ||
      !!lacking ||
      bibliographyPage);
  // The full text behind a PDF is sought once its first page is drawn, or
  // at once when another view is asked for.
  useEffect(() => {
    if (id && (firstScreen || viewOf(mode) !== "pdf")) firstPage.open(id);
  }, [firstPage, id, firstScreen, mode]);
  // The other reads follow once it is found: the PDF's links need it first.
  const sourcesFetching = sources.fetchStatus === "fetching";
  useEffect(() => {
    if (firstScreen && !sourcesFetching) setPaintedPaper(id);
  }, [firstScreen, sourcesFetching, id]);
  // Shown only past 300 ms: what is ready sooner replaces the old picture directly.
  const preparingKey = preparing ? `${id}|${wanted}|${revision}` : null;
  const [late, setLate] = useState<string | null>(null);
  useEffect(() => {
    if (!preparingKey) return;
    const timer = setTimeout(() => setLate(preparingKey), 300);
    return () => clearTimeout(timer);
  }, [preparingKey]);
  // The engines swap in a view that is not ready yet only past 300 ms; the
  // skeleton is committed first, in the same task, so no empty frame paints.
  coverRef.current = () => {
    if (preparingKey && late !== preparingKey)
      flushSync(() => setLate(preparingKey));
  };
  const skeleton =
    preparing && late === preparingKey && wanted ? (
      <ReaderPreparing
        kind={wanted}
        paper={detail.data && !detail.isPlaceholderData ? detail.data : null}
        id={id}
        store={preparingStore}
        initial={loadProgress(wanted, wanted === "pdf" ? "download" : "read")}
        narrow={
          shell.readerBarWidth > 0
            ? topBarLayout(shell.readerBarWidth).views === "menu"
            : narrowTop
        }
        fontSize={fontSize}
      />
    ) : null;
  // ── The PDF beside the reading copy (reading-experience 1.9, ADR 0071) ──
  const [deskWidth, setDeskWidth] = useState(0);
  useEffect(() => {
    if (!desk) return;
    const observer = new ResizeObserver(() => setDeskWidth(desk.clientWidth));
    observer.observe(desk);
    setDeskWidth(desk.clientWidth);
    return () => observer.disconnect();
  }, [desk]);
  /** Two pages fit: 1100 px of desk at least. */
  const pairFits = deskWidth === 0 || deskWidth >= 1100;
  // Reading-experience 3.10: beside the text on the right where two pages
  // fit and the kind can stand there; otherwise in the text's place.
  const leafPlacement: LeafPlacement | null =
    (leafFile || leafNote) && leafKindNow
      ? route.parameters.get("leaf") === "beside" &&
        pairFits &&
        (leafKindNow === "note" || canBeside(leafKindNow))
        ? "beside"
        : "alone"
      : null;
  const leafAlone = leafPlacement === "alone",
    leafBeside = leafPlacement === "beside";
  const showPair =
    paired &&
    pairFits &&
    mode === "doc" &&
    layer !== "map" &&
    !!detail.data?.primary_pdf &&
    !!sources.data?.document &&
    !!sources.data?.material &&
    source.value?.kind !== "metadata";
  // The left page's engine follows the paper; it is released once the pair ends.
  useLayoutEffect(() => {
    const scroller = companionBody.current;
    const material = sources.data;
    if (!showPair || !scroller || !material || !detailReady) {
      companion.view(null);
      return;
    }
    companion.open(
      {
        key: `${materialKey}|beside`,
        id,
        api,
        material,
        source: source.value,
        reading,
        catalog,
        title: detailRef.current?.literature.metadata.title || "未命名文献",
        revision,
      },
      scroller,
    );
    companion.view("pdf");
  }, [
    showPair,
    companion,
    sources.data,
    detailReady,
    materialKey,
    id,
    api,
    source.value,
    reading,
    catalog,
    revision,
  ]);
  useEffect(() => {
    if (!showPair) companion.destroy();
  }, [showPair, companion]);
  // The PDF leaf (page specs “PDF 夹页”): an engine of its own, in the
  // leaf's scroll area; its marks are made and drawn as on the main PDF.
  const [leafScroller, setLeafScroller] = useState<HTMLDivElement | null>(null);
  const leafAloneNow = useRef(false);
  leafAloneNow.current = leafAlone;
  const leafPdf = useLeafPdf({
    scroller: leafScroller,
    file: leafKindNow === "pdf" ? leafFile : null,
    literatureId: id,
    api,
    catalog,
    reading,
    title: leafFile?.label ?? "",
    bindings: {
      // The find bar looks in the leaf while it is alone (spec 3.10).
      findHost: () => (leafAloneNow.current ? findStatus.current : null),
      marksActive: () => marksActive.current,
      attachMarks: (host, material, onJump) =>
        marksAttach.current(host, material, onJump),
      image: (src, alt) => setZoomImage({ src, alt }),
      openPaper: (paper, value, parameters) =>
        readerActions.current.openPaper(paper, value, parameters),
      notify: (message) => readerActions.current.notify(message),
      lookUp: (text) => readerActions.current.lookUp(text),
      fontSize: () => fontSizeRef.current,
    },
  });
  // The sheet leaves' scroll area, for the keys and the find bar.
  const [sheetScroller, setSheetScroller] = useState<HTMLElement | null>(null);
  /** Beside the text, the page last pressed or focused takes the keys. */
  const [keyPage, setKeyPage] = useState<"text" | "leaf">("text");
  const keyLeaf = leafAlone || (leafBeside && keyPage === "leaf");
  const keyLeafPdf = keyLeaf && leafKindNow === "pdf";
  keyLeafTarget.current = keyLeaf
    ? {
        pdf: keyLeafPdf,
        frame: keyLeafPdf ? leafPdf.frame.current : null,
        controls: keyLeafPdf ? leafPdf.pdf : null,
        scroller: keyLeafPdf ? leafScroller : sheetScroller,
        header: keyLeafPdf ? leafPdf.header : null,
      }
    : null;
  /** The find bar's target: the PDF leaf alone on the desk, else the text. */
  const leafFinds = leafAlone && leafKindNow === "pdf";
  // A text leaf (`.md`, `.txt`, `.json`, a table) is looked in as text.
  const leafTextFinds =
    leafAlone && (leafKindNow === "text" || leafKindNow === "note");
  const [textNext, setTextNext] = useState<((step?: 1 | -1) => void) | null>(
    null,
  );
  const nextMatch = leafFinds
      ? leafPdf.nextMatch
      : leafTextFinds
        ? textNext
        : mainNextMatch,
    findHits = leafFinds ? leafPdf.findHits : leafTextFinds ? [] : mainFindHits;
  useEffect(() => {
    if (findOpen && leafTextFinds) return;
    clearTextFind();
    setTextNext(null);
  }, [findOpen, leafTextFinds]);
  // Another thing on the desk ends the search: what was found is elsewhere.
  const leafKey = leafFile
    ? `${leafFile.attachment_id}|${leafPlacement}`
    : leafNote
      ? `${leafNoteId}|${leafPlacement}`
      : "";
  const leafBefore = useRef(leafKey);
  useEffect(() => {
    if (leafBefore.current === leafKey) return;
    leafBefore.current = leafKey;
    setFindOpen(false);
    setSearch("");
    // A leaf just put on the desk is the page the keys go to.
    setKeyPage(leafKey ? "leaf" : "text");
  }, [leafKey]);
  /**
   * The “打开” table in the paper's own tab (page specs “附件”): a file goes
   * on the desk (a new step in the history, so 后退 takes it off), a link
   * opens in a new browser tab, the primary PDF is the PDF view; a note
   * stays on the attachments tab until it has its sheet (F3).
   */
  const openOnDesk = (child: PaperChild, how: OpenHow) => {
    if (child.kind === "link") {
      window.open(child.link.url, "_blank", "noopener,noreferrer");
      return;
    }
    if (child.kind === "primary") {
      navigate({ attachment: null, leaf: null, reader: "pdf", layer: null });
      return;
    }
    navigate(leafParameters(child, how));
  };
  /** “回到正文”, and the close button of a leaf beside the text. */
  const closeLeaf = () => navigate({ attachment: null, leaf: null });
  /**
   * J and Shift+J (reading-experience 1.9; page specs “笔记”): the note last
   * on the desk for this paper, else the one changed last, else a blank
   * sheet; alone, or beside the text. Read only, there is no blank sheet.
   */
  const live = (list: typeof attachmentList.data) =>
    (list?.notes ?? []).filter((note) => !note.removed_at);
  const liveNotes = live(attachmentList.data);
  const openNote = async (beside: boolean) => {
    // J at once after opening: the notes are read first, so a paper that
    // has some never gets a blank sheet for want of the list.
    const notes = attachmentList.data
      ? liveNotes
      : live((await attachmentList.refetch()).data);
    if (new URL(location.href).searchParams.get("literature") !== id) return;
    const kept = recallReading(catalog, id).note?.id;
    const chosen =
      notes.find((note) => note.note_id === kept) ??
      [...notes].sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0];
    if (!chosen && readOnly) return;
    navigate({
      attachment: `note:${chosen?.note_id ?? "new"}`,
      leaf: beside ? "beside" : null,
    });
  };
  // Reading-experience 4.5: the note on the desk is kept for the paper.
  const noteOnDesk = leafKindNow === "note";
  useEffect(() => {
    if (!noteOnDesk || !leafNoteId || leafNoteId === "new") return;
    rememberReading(catalog, id, {
      note: { id: leafNoteId, beside: leafBeside },
    });
  }, [noteOnDesk, leafNoteId, leafBeside, catalog, id]);
  const noteWasOn = useRef(false);
  useEffect(() => {
    if (noteWasOn.current && !noteOnDesk) {
      const kept = recallReading(catalog, id).note;
      if (kept)
        rememberReading(catalog, id, { note: { ...kept, beside: false } });
    }
    noteWasOn.current = noteOnDesk;
  }, [noteOnDesk, catalog, id]);
  // Opening the paper again: a note that stood beside the text is there.
  const noteRestored = useRef<string | null>(null);
  useEffect(() => {
    if (!listRead || !collected || noteRestored.current === id) return;
    noteRestored.current = id;
    if (leafAsked) return;
    const kept = recallReading(catalog, id).note;
    if (
      kept?.beside &&
      kept.id &&
      attachmentList.data?.notes.some(
        (note) => note.note_id === kept.id && !note.removed_at,
      )
    )
      navigate(
        { attachment: `note:${kept.id}`, leaf: "beside" },
        { replace: true },
      );
    // Once per paper, when its list is read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listRead, id]);
  /**
   * The sheet on the desk, under its paper and note (`paper|note`): another
   * paper is always another sheet. A blank sheet keeps its sheet when its
   * first save names the note it became.
   */
  const noteSessions = useRef(new Map<string, string>()),
    noteCount = useRef(0);
  if (leafNoteId === "new" && !noteSessions.current.has(`${id}|new`))
    noteSessions.current.set(`${id}|new`, `${id}|new-${++noteCount.current}`);
  const noteSession = leafNoteId
    ? (noteSessions.current.get(`${id}|${leafNoteId}`) ?? `${id}|${leafNoteId}`)
    : "";
  /**
   * A blank sheet of `paper` became a note while on the desk: the address
   * names it, only while it still names that paper's blank sheet.
   */
  const noteCreated = (paper: string, note: { note_id: string }) => {
    madeNotes.current.add(`${paper}|${note.note_id}`);
    const session = noteSessions.current.get(`${paper}|new`);
    if (session) noteSessions.current.set(`${paper}|${note.note_id}`, session);
    noteSessions.current.delete(`${paper}|new`);
    const now = new URL(location.href).searchParams;
    if (now.get("literature") !== paper || now.get("attachment") !== "note:new")
      return;
    // The same sheet, named: not a navigation, so no guard is asked.
    navigate(
      { attachment: `note:${note.note_id}` },
      { replace: true, force: true },
    );
  };
  /**
   * Left, and the note's writing could not be saved (page specs “离开时”):
   * said, with the way back to the draft, which the page keeps.
   */
  const noteLost = (paper: string, noteId: string | null) =>
    toast({
      message: "笔记的修改未能保存",
      action: {
        label: "回到笔记",
        onPress: () =>
          readerActions.current.openPaper(paper, undefined, {
            attachment: `note:${noteId ?? "new"}`,
          }),
      },
    });
  const [noteOutline, setNoteOutline] = useState<ReaderOutlineEntry[]>([]);
  /** How wide the text is beside a leaf, in per cent of the desk. */
  const [leafLeft, setLeafLeftState] = useState(() => {
    const kept = Number(preferences.read(LEAF_LEFT));
    return kept >= 30 && kept <= 70 ? kept : 50;
  });
  const setLeafLeft = (value: number) => {
    const next = Math.round(Math.min(70, Math.max(30, value)) * 10) / 10;
    setLeafLeftState(next);
    preferences.write(LEAF_LEFT, String(next));
  };
  // Reading-experience 1.9: pairing slides the new page in from the right
  // while the page that was there moves over to its place (--dur-3,
  // --ease-out); reduced motion puts them there at once.
  const pairedBefore = useRef(false),
    modeBeforePair = useRef(mode);
  useLayoutEffect(() => {
    const was = pairedBefore.current,
      from = modeBeforePair.current;
    pairedBefore.current = showPair;
    if (!showPair) modeBeforePair.current = mode;
    const left = companionBody.current,
      right = body.current;
    if (!showPair || was || reduced || !left || !right) return;
    // The page shown before stood across the desk; the other one is new.
    const old = from === "pdf" ? left : right,
      added = old === left ? right : left;
    const desk = old.parentElement?.getBoundingClientRect();
    const box = old.getBoundingClientRect();
    const shift = desk
      ? desk.left + desk.width / 2 - (box.left + box.width / 2)
      : 0;
    const timing = {
      duration: duration("--dur-3", 280),
      easing: easing("--ease-out", "ease-out"),
    };
    old.animate(
      [{ transform: `translateX(${shift}px)` }, { transform: "none" }],
      timing,
    );
    added.animate(
      [
        { transform: "translateX(40%)", opacity: 0 },
        { transform: "none", opacity: 1 },
      ],
      timing,
    );
  }, [showPair, mode, reduced]);
  // Each page follows the other: the one the reader works in leads.
  useEffect(() => {
    const main = body.current,
      left = companionBody.current;
    if (!showPair || !main || !left) return;
    let leader: "doc" | "pdf" = "doc",
      frameId = 0,
      last = "";
    const lead = (side: "doc" | "pdf") => () => {
      leader = side;
    };
    const follow = () => {
      frameId = 0;
      const text = frame.current,
        pdf = companionFrame.current;
      if (!text || !pdf) return;
      if (leader === "doc") {
        const start = text.layerStart?.() ?? null;
        const anchor =
          start !== null ? (text.anchorAt?.(start) ?? null) : text.anchor?.();
        const place = anchor?.kind === "doc" ? anchor.pdf : null;
        if (!place) return;
        const key = `${place.page}:${place.ratio.toFixed(2)}`;
        if (key === last) return;
        last = key;
        void pdf.follow?.({
          kind: "pdf",
          page: place.page,
          ratio: place.ratio,
          label: "",
        });
      } else {
        // On 概览 and 脉络 the note nearest the page's reading line comes to it.
        const anchor = pdf.anchor?.();
        if (!anchor || anchor.kind !== "pdf") return;
        const key = `${anchor.page}:${anchor.ratio.toFixed(2)}`;
        if (key === last) return;
        last = key;
        void text.follow?.(anchor);
      }
    };
    const scrolled = (side: "doc" | "pdf") => () => {
      if (side === leader && !frameId) frameId = requestAnimationFrame(follow);
    };
    const events = ["wheel", "pointerdown", "keydown", "touchstart"] as const;
    const onMain = lead("doc"),
      onLeft = lead("pdf"),
      mainScroll = scrolled("doc"),
      leftScroll = scrolled("pdf");
    for (const name of events) {
      main.addEventListener(name, onMain, { passive: true });
      left.addEventListener(name, onLeft, { passive: true });
    }
    main.addEventListener("scroll", mainScroll, { passive: true });
    left.addEventListener("scroll", leftScroll, { passive: true });
    // A press on a page: the reading copy goes to that paragraph.
    const pressed = (event: MouseEvent) => {
      if (getSelection()?.toString()) return;
      const page = (event.target as Element).closest<HTMLElement>(
        ".reading-pdf-page",
      );
      const number = Number(page?.dataset.pdfPage);
      if (!page || !number) return;
      const box = page.getBoundingClientRect();
      void frame.current?.follow?.(
        {
          kind: "pdf",
          page: number,
          ratio: Math.min(
            1,
            Math.max(0, (event.clientY - box.top) / box.height),
          ),
          label: "",
        },
        true,
      );
    };
    left.addEventListener("click", pressed);
    // A note or a sentence pressed in the reading copy: the PDF shows its place.
    const text = frame.current;
    if (text)
      text.onPick = (start) => {
        const anchor = text.anchorAt?.(start) ?? null;
        const pdf = companionFrame.current;
        if (!anchor || !pdf?.follow) return false;
        leader = "doc";
        last = "";
        void pdf.follow(anchor);
        return true;
      };
    return () => {
      cancelAnimationFrame(frameId);
      for (const name of events) {
        main.removeEventListener(name, onMain);
        left.removeEventListener(name, onLeft);
      }
      main.removeEventListener("scroll", mainScroll);
      left.removeEventListener("scroll", leftScroll);
      left.removeEventListener("click", pressed);
      if (text) delete text.onPick;
    };
  }, [showPair, viewToken, layersToken, companion]);
  // ADR 0072: beside the PDF, 原/译 is the original on the left and the
  // translation on the right, so the reading copy reads the translation.
  const readingText: DocumentTextMode =
    showPair && shownText === "bilingual" ? "translation" : shownText;
  // The full text's reading (reading-experience 9, ADR 0071): the copy shows
  useEffect(() => {
    if (mode !== "doc" || !translationKnown) return;
    const current = frame.current;
    if (!current?.setTextMode) return;
    void current.setTextMode(readingText).then((changed) => {
      const query = findAgain.current;
      if (changed && query && frame.current === current)
        void Promise.resolve(current.onFind(query, true)).catch(() => {});
    });
  }, [mode, readingText, translationKnown, ready, viewToken]);
  // ADR 0071: one choice of language for the reading copy and for the PDF.
  // On the PDF it is the stored translation's pages: beside each page, or
  // in its place. Asked once per choice, so a read that failed is not
  // asked again by itself.
  const pdfAsked = useRef(""),
    pdfLanguage = useRef(chosenLanguage);
  useEffect(() => {
    if (api.kind !== "workspace" || !translationKnown || !painted) return;
    // Beside the reading copy (ADR 0072) the left PDF shows the translated
    // pages only when the reading is 译; 原/译 keeps the original there.
    if (mode !== "pdf" && !showPair) return;
    const asked = showPair
      ? shownText === "translation"
        ? "only"
        : "off"
      : shownText === "original"
        ? "off"
        : shownText === "translation"
          ? "only"
          : "pair";
    // Page specs “打开”: a leaf beside 原/译 folds it to its left page,
    // the original; closing the leaf brings the pair back.
    const want = leafBeside && asked === "pair" ? "off" : asked;
    const key = `${id}|${want}|${chosenLanguage ?? ""}`;
    if (pdfAsked.current === key) return;
    pdfAsked.current = key;
    if (want === "off") {
      if (fullText.mode !== "off") fullText.close();
      return;
    }
    // Another language reads its own pages from the start.
    if (fullText.mode !== "off" && pdfLanguage.current !== chosenLanguage)
      fullText.close();
    pdfLanguage.current = chosenLanguage;
    if (fullText.mode === "off" || pdfLanguage.current !== chosenLanguage)
      void fullText.open();
    fullText.setMode(want);
    // `fullText` is a new object each render; its mode is what matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    mode,
    showPair,
    shownText,
    translationKnown,
    painted,
    id,
    api.kind,
    fullText.mode,
    leafBeside,
  ]);
  // Spec 9.10 “按页生成”: a paper with a complete translation, read in its
  // PDF, has the translated page it is on read while the page is idle, so
  // opening the translation does not wait on the server for it.
  const pdfPageNow = useRef(1);
  pdfPageNow.current = pdf?.page ?? 1;
  const prefetchTranslatedPage = fullText.prefetch,
    documentVersion = documentRef?.document_version_id ?? null;
  useEffect(() => {
    if (
      api.kind !== "workspace" ||
      mode !== "pdf" ||
      !painted ||
      translationSummary?.state !== "complete" ||
      !documentVersion
    )
      return;
    const run = () => prefetchTranslatedPage(pdfPageNow.current);
    if (typeof requestIdleCallback === "function") {
      const handle = requestIdleCallback(run, { timeout: 2000 });
      return () => cancelIdleCallback(handle);
    }
    const handle = window.setTimeout(run, 500);
    return () => clearTimeout(handle);
  }, [
    api.kind,
    mode,
    painted,
    translationSummary?.state,
    documentVersion,
    chosenLanguage,
    prefetchTranslatedPage,
  ]);
  useEffect(() => {
    if (mode !== "doc") return;
    frame.current?.markBlocks?.(
      readingText === "translation" ? blockCounts() : new Map(),
    );
  }, [mode, readingText, blockCounts, ready, viewToken]);
  // 概览 and 脉络 (reading-experience 3.3.6): the marks whose words they do
  // not show are counted in the margin.
  besideMarks.current = marks.attachBeside;
  const marksOnText = marks.onText;
  useEffect(() => {
    if (mode !== "doc") return;
    frame.current?.layerMarks?.(marksOnText());
  }, [mode, marksOnText, ready, viewToken]);
  // The left page's translated pages, from the same read as the PDF view's.
  useEffect(() => {
    if (!showPair) return;
    const twins = companionTwins.current,
      left = companionFrame.current;
    if (!twins || !left) return;
    twins.setLayout(fullText.layout);
    twins.setPages(fullText.pages);
    twins.setMarks([]);
    const want = fullText.mode === "only" ? "only" : "off";
    if (companionApplied.current.get(twins) === want) return;
    companionApplied.current.set(twins, want);
    const restore = left.beforeLayout();
    left.pdfColumns = 1;
    twins.setMode(want);
    requestAnimationFrame(restore);
  }, [
    showPair,
    fullText.pages,
    fullText.layout,
    fullText.mode,
    companionToken,
  ]);
  const invalidMetadata =
    source.value?.kind === "metadata" &&
    detail.data &&
    !detail.isPlaceholderData &&
    (source.value.literature_id !== id ||
      source.value.metadata_sha256 !== detail.data.metadata_sha256 ||
      source.value.metadata_revision !== detail.data.metadata_revision);
  // Spec 1.6: a proofread text's figures, listed after the headings of the
  // outline; read once the outline is open.
  const proofreadDocument =
    textLevel === "draft" ||
    (textLevel === null && detail.data?.text_level === "draft")
      ? null
      : (sources.data?.document?.document_version_id ?? null);
  const structure = useStructureAnnotation(
    proofreadDocument,
    painted && layoutPosition.outline,
  );
  // “复制诊断信息” (spec 1.3, design core rule 8): the identifiers and
  // fingerprints, and the raw causes of what failed, for a problem report.
  const copyDiagnostics = () => {
    const document = sources.data?.document ?? null;
    // The raw causes, not their wording for people (errorMessage hides an
    // internal fault's own words); the latest issue, read when copying.
    const raw = (error: unknown) =>
      error instanceof Error ? error.message : String(error);
    const current =
      latestIssue.current?.paper === id ? latestIssue.current.issue : null;
    const errors = [
      detail.error ? raw(detail.error) : null,
      sources.error ? raw(sources.error) : null,
      current
        ? [current.message, current.detail].filter(Boolean).join("\n")
        : null,
    ].filter((value): value is string => !!value);
    const text = JSON.stringify(
      {
        literature_id: id,
        metadata_revision: detail.data?.metadata_revision ?? null,
        metadata_sha256: detail.data?.metadata_sha256 ?? null,
        document_version_id: document?.document_version_id ?? null,
        representation_sha256: document?.representation_sha256 ?? null,
        ...(errors.length ? { errors } : {}),
      },
      null,
      2,
    );
    void copyText(text)
      .then(() => shell.notify("已复制诊断信息"))
      .catch(() => shell.notify("浏览器未允许复制，请稍后重试。"));
  };
  // Each figure shows its page in the PDF: followed in place when the PDF
  // is the view, else the PDF view opens on that page.
  const figures = structure.data?.figures ?? [];
  const outlineFigures = figures.map((figure) => {
    const page = figure.page + 1;
    return {
      label: `${figureLabel(figure, figures)} · 第 ${page} 页`,
      activate: () => {
        const current = frame.current;
        if (mode === "pdf" && current?.follow) {
          current.beforeJump?.();
          void current.follow({ kind: "pdf", page, ratio: 0, label: "" }, true);
        } else navigate({ reader: "pdf", page: String(page) });
      },
    };
  });
  if (source.error || invalidMetadata)
    return (
      <ErrorNotice
        message={
          source.error ?? "书目版本已变化，无法以当前内容替代原检索来源。"
        }
      />
    );
  if (detail.error)
    return (
      <section className="page">
        <ErrorNotice
          message="暂时无法读取本文献，请重试或返回文献库。"
          onRetry={() => {
            void detail.refetch();
          }}
        />
        {/* Without the paper there is no “更多”: its item stands here. */}
        <Button variant="text" size="compact" onPress={copyDiagnostics}>
          {COMMANDS.diagnostics.labels[0]}
        </Button>
      </section>
    );
  if (!detail.data) return <Skeleton label="正在读取文献" rows={6} />;
  // The text read is a draft: no editing and no structure annotation (technical 04 §8.10).
  const draftText =
    textLevel === "draft" ||
    (textLevel === null && detail.data.text_level === "draft");
  // The empty full text offers “建立文献档案”: one primary button per screen.
  const archiveInText = lacking === "text" && canArchive;
  const information = (
    <>
      <ReaderInformation
        detail={detail.data}
        pdfPages={
          shown?.id === id && shown.kind === "pdf" ? (pdf?.total ?? null) : null
        }
        layers={
          // Spec 1.4, 3.9: once the text's description has answered.
          detail.data.text_level === "proofread" && !translationQuery.data
            ? null
            : {
                reason: layersAbsence(
                  translationQuery.data?.layers ?? null,
                  detail.data.text_level ?? null,
                  !!detail.data.long_document,
                ),
              }
        }
        archivePrimaryElsewhere={archiveInText}
        load={painted}
      />
      {detail.data.collected === false &&
      api.kind === "workspace" &&
      !readOnly ? (
        <p className="reader-information-note">加入文献库后可添加附件与笔记</p>
      ) : null}
    </>
  );
  // Spec 1.3: the top bar. The shell holds the navigation button and the
  // paper tabs; the view, find, type, side panel and “更多” come from here.
  const barWidth = shell.readerBarWidth,
    barLayout = topBarLayout(barWidth);
  const compactBar = barLayout.tools === "more",
    narrowBar = barLayout.views === "menu";
  const hasPdf = !!detail.data.primary_pdf || !!sources.data?.material;
  // The summary and the results are a cell of the views while open (block 30).
  const views: { id: string; label: string; gap?: boolean }[] = [
    ...(annotated
      ? [
          { id: "map", label: "导图" },
          { id: "overview", label: layerStrings.names[0], gap: true },
          { id: "outline", label: layerStrings.names[1] },
        ]
      : []),
    { id: "doc", label: fullTextStrings.view },
    ...(hasPdf ? [{ id: "pdf", label: "PDF", gap: annotated }] : []),
    ...(mode === "know" ? [{ id: "know", label: "总结" }] : []),
    ...(mode === "results" ? [{ id: "results", label: "结果" }] : []),
  ];
  // Editing the proofread text is not one of the views: leaving it is choosing one.
  const viewValue =
    mode === "edit" ? "" : mode === "doc" && layer !== "full" ? layer : mode;
  // Reading-experience 1.9 (ADR 0071): the map behind one button; the depth
  // bar under the reading copy; two balls for the translation and the copy.
  const onPaper = mode === "doc" || mode === "pdf";
  const mapOffered = annotated && onPaper && !bibliographyPage && !leafAlone;
  const mapOn = mode === "doc" && layer === "map";
  const toggleMap = () => {
    if (!mapOn) {
      beforeMap.current = { mode, layer };
      navigate({ reader: "doc", layer: "map" }, { replace: mode === "doc" });
      return;
    }
    const back = beforeMap.current;
    beforeMap.current = null;
    if (back?.mode === "pdf") changeMode("pdf");
    else
      navigate(
        { layer: !back || back.layer === "full" ? null : back.layer },
        { replace: true },
      );
  };
  const depthBar =
    mode === "doc" && annotated && layer !== "map" && !bibliographyPage;
  const hasText = !!sources.data?.document;
  const languageState: BallState =
    shownText === "bilingual"
      ? { side: languageBack.current, paired: true }
      : {
          side: shownText === "translation" ? "second" : "first",
          paired: false,
        };
  const pdfStatus =
    mode === "pdf" && fullText.mode !== "off" && fullText.progress
      ? fullText.progress.running
        ? {
            text: fullTextStrings.pdfReading(
              fullText.progress.done,
              fullText.progress.total,
            ),
          }
        : fullText.progress.failed.length
          ? {
              text: fullTextStrings.pdfFailed(fullText.progress.failed.length),
              action: {
                label: fullTextStrings.pdfRetry,
                run: () => fullText.retry(fullText.progress!.failed),
              },
            }
          : null
      : null;
  // A two-page text folded to its left page beside a leaf (3.10): the balls
  // say what that page shows; a third page cannot join.
  const readFolded = showPair && leafBeside,
    languageFolded = leafBeside && mode === "pdf" && shownText === "bilingual";
  const FOLDED = "案头上同时最多两页";
  const noteAlone = leafAlone && noteOnDesk;
  // A leaf alone on the desk: 读 and 译 still act on the text, which comes
  // back first (1.9). Leaving is asked once (a note's unsaved writing); the
  // swap follows only once the leaf has gone, or it would bring it back.
  const textFirst =
    (change: (next: BallState) => void) => (next: BallState) => {
      if (!leafAlone) return change(next);
      void navigationAllowed().then((allowed) => {
        if (!allowed) return;
        navigate({ attachment: null, leaf: null }, { force: true });
        change(next);
      });
    };
  // J and Shift+J: notes belong to papers in the library; read only, to
  // those that have one (page specs “删除的文献”).
  const notesOffered =
    collected &&
    (!readOnly || liveNotes.length > 0) &&
    api.kind === "workspace" &&
    mode !== "know" &&
    mode !== "results" &&
    mode !== "edit";
  const balls: ReaderBall[] = [
    ...(!onPaper || bibliographyPage || lacking
      ? []
      : [
          ...(hasPdf && hasText && !mapOn
            ? [
                {
                  id: "read" as const,
                  names: ["看", "读"] as const,
                  what: "PDF 与全文",
                  state: readFolded
                    ? { side: "first" as const, paired: false }
                    : showPair
                      ? { side: readBack.current, paired: true }
                      : {
                          side:
                            mode === "doc"
                              ? ("second" as const)
                              : ("first" as const),
                          paired: false,
                        },
                  pair: {
                    reason: readFolded
                      ? FOLDED
                      : pairFits
                        ? null
                        : "窗口过窄，无法并排显示两页",
                  },
                  onChange: textFirst((next: BallState) => {
                    // Folded: the left page goes to the reading copy, the
                    // leaf stays beside it.
                    if (readFolded) {
                      if (!next.paired) setPaired(false);
                      return;
                    }
                    if (next.paired) {
                      readBack.current = next.side;
                      setPaired(true);
                      if (mode === "doc") return;
                    } else if (showPair) {
                      setPaired(false);
                      if (next.side === "second") return;
                    }
                    if (next.side === "first" && !next.paired)
                      return changeMode("pdf");
                    // The depth this paper was last read at; the full text the first time.
                    const kept = annotated
                      ? recallReading(catalog, id).layer
                      : null;
                    shell.openPaper(id, "doc", sourceParameters());
                    if (kept === 0 || kept === 1)
                      navigate(
                        { layer: kept === 0 ? "overview" : "outline" },
                        { replace: true },
                      );
                  }),
                },
              ]
            : []),
          ...(hasText
            ? [
                {
                  id: "translate" as const,
                  names: ["原", "译"] as const,
                  what: "原文与译文",
                  state: languageFolded
                    ? { side: "first" as const, paired: false }
                    : languageState,
                  disabled: translationKnown ? translationReason : "正在读取…",
                  pair: mapOn
                    ? undefined
                    : { reason: languageFolded ? FOLDED : null },
                  status: pdfStatus,
                  onChange: textFirst((next: BallState) => {
                    languageBack.current = next.side;
                    textModeChoice.set(
                      next.paired
                        ? "bilingual"
                        : next.side === "second"
                          ? "translation"
                          : "original",
                    );
                  }),
                },
              ]
            : []),
        ]),
  ];
  // Reading-experience 3.10: alone on the desk, a PDF leaf is looked in;
  // other leaves are not (yet) — the button says so.
  const findDisabled = leafAlone
    ? !((leafFinds && leafPdf.ready) || leafTextFinds)
    : mode === "results" || (mode !== "know" && !ready);
  const toggleFind = () => setFindOpen((value) => !value);
  /** Closes the find layer; the keys go back to the reading area (spec 1.8.4, 1.8.5). */
  const closeFind = () => {
    setFindOpen(false);
    (document.activeElement as HTMLElement | null)?.blur();
  };
  const toggleOutline = () =>
    changeLayout(() => {
      layoutPosition.outline = !layoutPosition.outline;
    });
  // Spec 1.7: focus mode closes the side panel without changing what is kept
  // for the paper; leaving it brings the panel back as it was.
  const focus = shell.readerFocus,
    informationShown = layoutPosition.information && !focus;
  const toggleInformation = () => {
    panelInput.current = performance.now();
    if (focus) {
      shell.setReaderFocus(false);
      if (layoutPosition.information) return;
    }
    changeLayout(() => {
      layoutPosition.information = !layoutPosition.information;
    });
  };
  const toggleFocus = () => {
    panelInput.current = performance.now();
    shell.setReaderFocus(!focus);
  };
  // The attachments tab asked from the library (the effect above).
  openSide.current = () => {
    if (!informationShown) toggleInformation();
  };
  // The keys' page (keyLeafTarget above): a leaf, or the text's view.
  const pdfZoom = keyLeaf ? keyLeafPdf : mode === "pdf" || mode === "edit";
  const keyPdf = keyLeaf ? leafPdf.pdf : pdf;
  const scalable = keyLeaf
    ? keyLeafPdf && !!keyPdf
    : mode === "doc" || (pdfZoom && !!pdf);
  const tabs = shell.tabs;
  const views3 = views.some((v) => v.id === "doc"),
    views4 = views.some((v) => v.id === "pdf");
  const viewKind: "doc" | "pdf" | null = keyLeaf
    ? keyLeafPdf
      ? "pdf"
      : null
    : mode === "doc"
      ? "doc"
      : pdfZoom
        ? "pdf"
        : null;
  const scrollable = keyLeaf || mode === "doc" || pdfZoom;
  // A fixed source is read, never marked (spec 1.8.2 “资料可以批注时”).
  const canMark =
    marks.active && !readOnly && !fromSummary && !route.parameters.has("from");
  // Reading-experience 9: the translation reading takes no marks; the
  // marking tools stay where they are, disabled (spec 1.8).
  const translationReading = mode === "doc" && readingText === "translation";
  /** Opens the find bar, with a short selection in one block as the term (spec 1.8.5). */
  const openFind = () => {
    if (findDisabled) return;
    const selection = getSelection(),
      text = selection && !selection.isCollapsed ? selection.toString() : "";
    const node = selection?.rangeCount
      ? selection.getRangeAt(0).commonAncestorContainer
      : null;
    const inReader = !!(
      node instanceof Element ? node : node?.parentElement
    )?.closest(".reader-surface");
    setFindOpen(true);
    if (
      inReader &&
      text.trim() &&
      [...text].length <= 80 &&
      !/\n/u.test(text.trim())
    )
      findText(text.trim());
    requestAnimationFrame(() =>
      root.current
        ?.querySelector<HTMLInputElement>(".reader-find input")
        ?.focus(),
    );
  };
  /** Looks for `text` at once, as typed in the find bar and submitted. */
  const findText = (text: string) => {
    setFindOpen(true);
    setSearch(text);
    position.query = text;
    findAsked.current = text;
    if (leafTextFinds) {
      setTextNext(() =>
        findInText(
          sheetScroller?.querySelector<HTMLElement>(".reader-leaf-body") ??
            null,
          sheetScroller,
          text,
          findStatus.current,
        ),
      );
      return;
    }
    const target = leafFinds ? leafPdf.frame.current : frame.current;
    if (leafFinds || (mode !== "know" && mode !== "results"))
      void Promise.resolve(target?.onFind(text)).catch((error) =>
        shell.notify(errorMessage(error)),
      );
  };
  /**
   * Reading-experience 1.8: the reader's operations, each once. The menus,
   * the context menus, the keys and the shortcut list all read this table;
   * what this paper or deployment lacks is not in it.
   */
  const commandList: (ReaderCommand | null | false)[] = [
    annotated && {
      id: "view-overview",
      run: () => void (viewValue !== "overview" && changeMode("overview")),
    },
    annotated && {
      id: "view-outline",
      run: () => void (viewValue !== "outline" && changeMode("outline")),
    },
    views3 && {
      id: "view-doc",
      run: () => void (viewValue !== "doc" && changeMode("doc")),
    },
    views4 && {
      id: "view-pdf",
      run: () => void (viewValue !== "pdf" && changeMode("pdf")),
    },
    // ADR 0071: what the balls do, without a double click.
    views3 &&
      views4 &&
      !mapOn && {
        id: "view-pair",
        label: showPair ? "取消并排" : "PDF 与全文并排",
        checked: showPair,
        enabled: pairFits,
        run: () => {
          if (showPair) {
            setPaired(false);
            if (readBack.current === "first") changeMode("pdf");
            return;
          }
          readBack.current = mode === "pdf" ? "first" : "second";
          setPaired(true);
          if (mode !== "doc") changeMode("doc");
        },
      },
    notesOffered && {
      id: "note-swap",
      label: noteAlone ? "回到正文" : "打开笔记",
      checked: noteAlone,
      run: () => (noteAlone ? closeLeaf() : void openNote(false)),
    },
    notesOffered && {
      id: "note-pair",
      label: noteOnDesk && leafBeside ? "取消并排" : "正文与笔记并排",
      checked: noteOnDesk && leafBeside,
      enabled: pairFits,
      run: () =>
        noteOnDesk && leafBeside
          ? closeLeaf()
          : noteOnDesk
            ? navigate({ leaf: "beside" }, { replace: true })
            : void openNote(true),
    },
    mapOffered && {
      id: "view-map",
      label: mapOn ? "关闭导图" : "打开导图",
      checked: mapOn,
      run: toggleMap,
    },
    hasText &&
      !translationReason &&
      translationKnown && {
        id: "text-translate",
        label: shownText === "translation" ? "显示原文" : "显示译文",
        checked: shownText === "translation",
        run: () =>
          textModeChoice.set(
            shownText === "translation" ? "original" : "translation",
          ),
      },
    hasText &&
      !translationReason &&
      translationKnown &&
      !mapOn && {
        id: "text-pair",
        label: shownText === "bilingual" ? "取消对照" : "原文与译文对照",
        checked: shownText === "bilingual",
        run: () => {
          if (shownText === "bilingual")
            return textModeChoice.set(
              languageBack.current === "second" ? "translation" : "original",
            );
          languageBack.current =
            shownText === "translation" ? "second" : "first";
          textModeChoice.set("bilingual");
        },
      },
    scalable && {
      id: "zoom-in",
      enabled: scale.can(1),
      keepOpen: true,
      run: () => void scale.step(1),
    },
    scalable && {
      id: "zoom-out",
      enabled: scale.can(-1),
      keepOpen: true,
      run: () => void scale.step(-1),
    },
    scalable && {
      id: "zoom-reset",
      label: pdfZoom ? "适合宽度" : "恢复默认",
      ...(pdfZoom ? { checked: keyPdf?.zoom === "fit" } : {}),
      run: () => void scale.reset(),
    },
    pdfZoom &&
      !!keyPdf && { id: "zoom-actual", run: () => void scale.actual() },
    mode !== "results" &&
      mode !== "edit" && {
        id: "outline",
        label: layoutPosition.outline ? "收起目录" : "显示目录",
        run: toggleOutline,
      },
    {
      id: "focus",
      label: focus ? "退出专注模式" : "进入专注模式",
      run: toggleFocus,
    },
    ...(scrollable
      ? ([
          { id: "page-down", run: (e) => input.scroll.page(1, !!e?.repeat) },
          { id: "page-up", run: (e) => input.scroll.page(-1, !!e?.repeat) },
          { id: "line-down", run: (e) => input.scroll.line(1, !!e?.repeat) },
          { id: "line-up", run: (e) => input.scroll.line(-1, !!e?.repeat) },
          ...(pdfZoom
            ? ([
                {
                  id: "line-right",
                  run: (e) => input.scroll.side(1, !!e?.repeat),
                },
                {
                  id: "line-left",
                  run: (e) => input.scroll.side(-1, !!e?.repeat),
                },
              ] as ReaderCommand[])
            : []),
          { id: "start", run: () => input.scroll.edge(false) },
          { id: "end", run: () => input.scroll.edge(true) },
          {
            id: "next-part",
            label: pdfZoom ? "下一页" : "下一节",
            run: () => input.scroll.part(1),
          },
          {
            id: "previous-part",
            label: pdfZoom ? "上一页" : "上一节",
            run: () => input.scroll.part(-1),
          },
        ] as ReaderCommand[])
      : []),
    pdfZoom &&
      !!keyPdf && {
        id: "go-page",
        run: () => setPageEdit((value) => value + 1),
      },
    // Alt+← asks the engine each time: its history changes without a render.
    { id: "back", run: () => engines.back() },
    { id: "forward", run: () => engines.forward() },
    { id: "find", enabled: !findDisabled, run: openFind },
    // F3 and Ctrl+G are the reader's only while the find bar has a term (spec 1.8.5).
    findOpen &&
      !!search &&
      !!nextMatch && { id: "find-next", run: () => nextMatch(1) },
    findOpen &&
      !!search &&
      !!nextMatch && { id: "find-previous", run: () => nextMatch(-1) },
    ...marks.commands
      .filter(
        (command) =>
          canMark ||
          !["tool-pen", "tool-region", "mark-color", "note"].includes(
            command.id,
          ),
      )
      .map((command) =>
        translationReading &&
        ["tool-pen", "tool-region", "mark-color", "note"].includes(command.id)
          ? { ...command, enabled: false }
          : command,
      ),
    tabs.list.length > 0 && { id: "tab-close", run: () => tabs.close("one") },
    {
      id: "tab-reopen",
      enabled: tabs.canReopen,
      run: () => tabs.reopen(),
    },
    tabs.list.length > 0 && { id: "tab-next", run: () => tabs.cycle(1) },
    tabs.list.length > 0 && { id: "tab-previous", run: () => tabs.cycle(-1) },
    tabs.list.length > 0 && {
      id: "tab-close-others",
      enabled: tabs.list.length > 1,
      run: () => tabs.close("others"),
    },
    tabs.list.length > 0 && {
      id: "tab-close-all",
      run: () => tabs.close("all"),
    },
    { id: "context-menu", run: () => input.openByKeyboard(tabs) },
    { id: "diagnostics", run: copyDiagnostics },
    { id: "shortcuts", run: () => input.openShortcuts() },
  ];
  const commands = commandTable(commandList);
  table.current = commands;
  const item = (id: CommandId, more: Partial<MenuOption> = {}) => {
    const command = commands.get(id);
    return command ? [commandItem(command, more)] : [];
  };
  /** A change of the text's lines keeps the reading position (spec 4.2). */
  const relayout = (action: () => void) => {
    const restore = mode === "doc" ? frame.current?.beforeLayout() : undefined;
    action();
    if (restore) requestAnimationFrame(restore);
  };
  // “排版” (plan 25 block 30): the reading size or the PDF's zoom, the full
  // text's line length and spacing, the theme, and the two switches. The
  // scale's steps are the operations of the table, with their keys.
  const scaleCommand = (commandId: CommandId) => {
    const command = commands.get(commandId);
    return {
      enabled: !!command && command.enabled !== false,
      keys: commandKeys(commandId),
      run: () => void command?.run(),
    };
  };
  const typeScale: TypeScale | null = scalable
    ? {
        label: pdfZoom ? "比例" : "字号",
        value: pdfZoom ? scale.percent() : textPercent(fontSize),
        zoomIn: scaleCommand("zoom-in"),
        zoomOut: scaleCommand("zoom-out"),
        resets: [
          ...(commands.get("zoom-reset")
            ? [
                {
                  label: commandLabel(commands.get("zoom-reset")!),
                  keys: commandKeys("zoom-reset"),
                  ...(pdfZoom ? { current: keyPdf?.zoom === "fit" } : {}),
                  run: () => void commands.get("zoom-reset")!.run(),
                },
              ]
            : []),
          ...(commands.get("zoom-actual")
            ? [
                {
                  label: "实际大小",
                  run: () => void commands.get("zoom-actual")!.run(),
                },
              ]
            : []),
        ],
      }
    : null;
  const typePanel = (
    <ReaderTypePanel
      triggerRef={compactBar ? moreTrigger : typeTrigger}
      toggleRef={compactBar ? null : typeTrigger}
      // Closed, the keys go back to the button it was opened from: “排版”,
      // or “更多” where the bar folds it in (spec 1.8.2's rule).
      focusBack={() =>
        (compactBar ? moreTrigger : typeTrigger).current
          ?.querySelector("button")
          ?.focus()
      }
      isOpen={typeOpen}
      onOpenChange={setTypeOpen}
      scale={typeScale}
      measure={mode === "doc" ? lines.measure : null}
      leading={mode === "doc" ? lines.leading : null}
      onMeasure={(measure) => relayout(() => readingLayout.set({ measure }))}
      onLeading={(leading) => relayout(() => readingLayout.set({ leading }))}
      theme={shell.themes.theme}
      onTheme={shell.setTheme}
      keyTerms={annotated}
      keySentences={annotated ? keyTerms : keySentences}
      onKeySentences={(value) => {
        // A paper with layers: the switch marks their stressed words, one
        // choice in this browser (spec 3.3.2).
        if (annotated) {
          setKeyTerms(value);
          preferences.write(KEY_TERMS, value ? "on" : "off");
          frame.current?.setKeyTerms?.(value);
          return;
        }
        setKeySentences(value);
        rememberReading(catalog, id, { keySentences: value });
      }}
      sources={mode === "doc" ? showSources : null}
      onSources={(value) => {
        setShowSources(value);
        rememberReading(catalog, id, { sources: value });
      }}
    />
  );
  const partItems =
    mode !== "results" && (parts.data?.length ?? 0) > 1
      ? parts.data!.map((p, index) => ({
          id: `part-${p.asset_id}`,
          label:
            p.role === "primary-pdf" || p.part === "main"
              ? "正文"
              : `补充材料 ${index}`,
          checked: sources.data?.material?.asset_id === p.asset_id,
          onAction: () =>
            navigate(
              {
                view: "lib",
                literature: id,
                reader: mode,
                asset: String(p.asset_id),
                assetHash: String(p.asset_sha256),
              },
              { clearSource: true },
            ),
        }))
      : [];
  /** A titled group of “更多”, left out when it has nothing (design core “菜单”). */
  const group = (
    groupId: string,
    label: string,
    items: MenuOption[],
  ): MenuOption[] =>
    items.length
      ? [{ id: groupId, label, heading: true, onAction: () => {} }, ...items]
      : [];
  const maintenance = canArchive;
  // Reading-experience 3.4: a draft takes no edits; there is no proofread
  // text to edit until it is archived.
  const editable = !!sources.data?.material && !draftText && !readOnly;
  // The marking tools (spec 1.3): the pen, the region (PDF) and its colour;
  // the keys V, H, R and 1–5 still choose them.
  const markingItems: MenuOption[] = [
    ...item("tool-pen"),
    ...item("tool-region"),
    ...item("mark-color"),
  ];
  const marking = canMark && !bibliographyPage && markingItems.length > 0;
  /**
   * “更多” (plan 25 block 30): what is seldom used, in three groups — this
   * paper, export, processing — then the keyboard shortcuts. What a paper
   * can never use is not there (“获取 PDF” once it has a PDF).
   */
  const moreItems: MenuOption[] = [
    // Below 760 px the top bar's tools fold in here (spec 1.3).
    ...(compactBar
      ? [
          ...(bibliographyPage ? [] : item("outline")),
          ...(bibliographyPage ? [] : item("find")),
          ...(marking ? markingItems : []),
          {
            id: "type",
            label: "排版",
            onAction: () => setTypeOpen(true),
          },
          ...item("focus"),
          {
            id: "information",
            label: informationShown ? "收起信息" : "显示信息",
            onAction: toggleInformation,
          },
        ]
      : []),
    // ADR 0071: every way of reading the paper, as the balls give them, in
    // one item of its own so that the menu stays short on a narrow screen.
    ...(() => {
      const ways = [
        ...item("view-pdf"),
        ...item("view-doc"),
        ...item("view-pair"),
        ...item("view-map"),
        ...item("text-translate"),
        ...item("text-pair"),
        ...item("note-swap"),
        ...item("note-pair"),
      ];
      return ways.length
        ? [
            {
              id: "reading-ways",
              label: "阅读方式",
              onAction: () => {},
              submenu: ways,
            },
          ]
        : [];
    })(),
    // ADR 0072: the language translations are read in, with what this paper has.
    ...(onPaper && hasText && !bibliographyPage
      ? [
          {
            id: "translation-language",
            label: "译文语言",
            onAction: () => {},
            submenu: [
              ...TRANSLATION_LANGUAGES.map((l) => {
                const current =
                  (chosenLanguage ?? translationSummary?.target_language) ===
                  l.code;
                const has = translationQuery.data?.languages.includes(l.code);
                return {
                  id: `language-${l.code}`,
                  label: l.label,
                  checked: current,
                  description: has
                    ? "已有译文"
                    : translationUnread
                      ? "无法读取"
                      : translating === l.code
                        ? "正在翻译"
                        : canArchive
                          ? "尚无译文，可翻译"
                          : "尚无译文",
                  onAction: () => translationLanguage.set(l.code),
                };
              }),
              ...(missingLanguage && canArchive
                ? [
                    // While it runs the item says so (page specs “进行中”).
                    translating === missingLanguage || translatingItem
                      ? {
                          id: "translate-paper",
                          label: "正在翻译",
                          description: translatingItem?.stage ?? "",
                          disabled: true,
                          onAction: () => undefined,
                        }
                      : {
                          id: "translate-paper",
                          label: `翻译为${languageName(missingLanguage)}…`,
                          onAction: () => setTranslateTo(missingLanguage),
                        },
                  ]
                : []),
            ],
          },
        ]
      : []),
    ...group("paper", "本文献", [
      ...(maintenance && api.kind === "workspace"
        ? detail.data.collected === false
          ? [
              {
                id: "collect",
                label: "加入文献库",
                onAction: () =>
                  void collectLiteratures(api, [id])
                    .then(() => {
                      invalidateMaterials(queries);
                      shell.notify("已加入文献库");
                    })
                    .catch((error: unknown) =>
                      shell.notify(errorMessage(error)),
                    ),
              },
            ]
          : [
              {
                id: "uncollect",
                label: "移出文献库…",
                onAction: () =>
                  removal.request({
                    ids: [id],
                    label: `《${paperTitle(detail.data)}》`,
                  }),
              },
            ]
        : []),
      ...(maintenance && !hasPdf
        ? [
            acquiringItem
              ? {
                  id: "acquire",
                  label: "正在获取",
                  description: acquiringItem.stage,
                  disabled: true,
                  onAction: () => undefined,
                }
              : {
                  id: "acquire",
                  label: "获取 PDF",
                  onAction: () => setOperation("acquire"),
                },
          ]
        : []),
      ...(maintenance
        ? [
            {
              id: "upload",
              label: "上传 PDF",
              onAction: () => setOperation("upload"),
            },
          ]
        : []),
      ...(editable
        ? [
            {
              id: "edit",
              label: "编辑全文",
              checked: mode === "edit",
              onAction: () => changeMode(mode === "edit" ? "doc" : "edit"),
            },
          ]
        : []),
      ...(maintenance && hasPdf
        ? [
            {
              id: "identity",
              label: "核对 PDF 是否为本文献…",
              onAction: () => setOperation("identity"),
            },
          ]
        : []),
      ...(partItems.length
        ? [
            {
              id: "parts",
              label: "阅读部分",
              onAction: () => {},
              submenu: partItems,
            },
          ]
        : []),
    ]),
    ...group("export", "导出", [
      // Reading-experience 1.3: while a leaf is on the desk.
      ...(leafFile
        ? [
            {
              id: "leaf-download",
              label: "下载此附件",
              onAction: () => {
                void downloadAttachment(api, leafFile).catch((error) =>
                  shell.notify(`下载失败：${errorMessage(error)}`),
                );
              },
            },
          ]
        : []),
      ...(api.kind === "workspace"
        ? [
            {
              id: "bibliography",
              label: "导出书目",
              onAction: () => setOperation("export"),
            },
          ]
        : []),
      ...(hasPdf
        ? [
            {
              id: "pdf",
              label: "下载 PDF",
              disabled: !pdfUrl,
              // The checked file only (ADR 0065 section 6 rule 6): while the
              // whole check runs in the background, the item says so.
              ...(shown?.id === id && shown.kind === "pdf" && !pdfUrl && !issue
                ? { description: "正在核对文件与记录，完成后可下载" }
                : {}),
              onAction: () => {
                const a = document.createElement("a");
                a.href = pdfUrl;
                a.download = `${id}.pdf`;
                a.click();
              },
            },
          ]
        : []),
      // Spec 9: the original, its translation and both, once there is one.
      ...(sources.data?.document
        ? [
            hasTranslation(translationSummary)
              ? {
                  id: "markdown",
                  label: fullTextStrings.download,
                  onAction: () => {},
                  submenu: (
                    ["original", "translation", "bilingual"] as const
                  ).map((text) => ({
                    id: `markdown-${text}`,
                    label: fullTextStrings.downloadAs[text],
                    onAction: () => {
                      void downloadMarkdown(text).catch((error) =>
                        shell.notify(errorMessage(error)),
                      );
                    },
                  })),
                }
              : {
                  id: "markdown",
                  label: fullTextStrings.download,
                  onAction: () => {
                    void downloadMarkdown().catch((error) =>
                      shell.notify(errorMessage(error)),
                    );
                  },
                },
          ]
        : []),
    ]),
    // “加工”, the last group of actions (page specs “整体信息架构”).
    ...group("processing", "加工", [
      ...(api.kind === "workspace" && !readOnly
        ? [
            {
              id: "run",
              label: "运行算子…",
              onAction: () => setRunner(true),
            },
          ]
        : []),
      {
        id: "results",
        label: "加工结果",
        onAction: () => changeMode("results"),
      },
    ]),
    ...item("diagnostics", { divider: true }),
    ...item("shortcuts"),
  ];
  input.bind({
    table,
    body: keyLeaf ? (keyLeafPdf ? leafScroller : sheetScroller) : body.current,
    desk,
    header: keyLeafPdf ? leafPdf.header : headerHost,
    view: viewKind,
    frame: keyLeafPdf ? leafPdf.frame : frame,
    pdf: keyPdf,
    marks: canMark || marks.active ? marks.menu : null,
    abilities: {
      canMark,
      // Only where translation is set up (plan 25 block 30).
      canTranslate: api.kind === "workspace" && translation.available === true,
      canTranslateBlock:
        api.kind === "workspace" &&
        (translation.available === true || storedTranslation),
      otherView:
        viewKind === "doc" ? views4 : views3 && !!sources.data?.document,
    },
    canGoBack: () => engines.canBack(),
    back: () => engines.back(),
    forward: () => engines.forward(),
    // Spec 1.8.6, after the marks' layers: the picture, the outline, focus mode.
    escape: () => {
      if (documentLink) return (void setDocumentLink(null), true);
      if (doubt) return (void setDoubt(null), true);
      if (zoomImage) return (void setZoomImage(null), true);
      // What clicks opened in 概览 or 脉络 (reading-experience 3.2, 3.3).
      if (mode === "doc" && frame.current?.foldLayers?.()) return true;
      // 导图 closes back to where it was opened from (3.3.4, 1.8.6).
      if (mapOn) {
        toggleMap();
        return true;
      }
      if (layoutPosition.outline && mode !== "results" && mode !== "edit") {
        toggleOutline();
        return true;
      }
      if (focus) {
        panelInput.current = performance.now();
        shell.setReaderFocus(false);
        return true;
      }
      return false;
    },
    notify,
    cite: (quote, page) => marks.menu.cite(quote, page),
    translate: (text, page) => {
      void translation.translate(text, page);
      setSideTab("translation");
      if (!informationShown) toggleInformation();
    },
    // Spec 9: a paragraph the library translated shows that translation.
    translateBlock: (text, page, block) => {
      const show = () => {
        setSideTab("translation");
        if (!informationShown) toggleInformation();
      };
      const summary = translationSummary;
      const stored =
        hasTranslation(summary) && frame.current?.translationOf
          ? frame.current.translationOf(block)
          : Promise.resolve(null);
      void stored.then((value) => {
        if (value && summary)
          translation.showStored(text, value, summary.target_language);
        else if (translation.available === true)
          void translation.translate(text, page);
        else return notify(fullTextStrings.noStored);
        show();
      });
    },
    find: findText,
    zoomImage: (src, alt) => setZoomImage({ src, alt }),
    otherView: () => changeMode(viewKind === "doc" ? "pdf" : "doc"),
    // Spec 3.5: beside the original the place is shown at once; over it,
    // the original comes back first, as for a mark.
    showOriginal: (page, region) => {
      frame.current?.beforeJump?.();
      if (fullTextMode.current !== "only")
        return frame.current?.showPdfRegion?.(page, region);
      regionAfterOriginal.current = { page, region };
      textModeChoice.set("original");
    },
    animate: () => !reduced,
  });
  /** A tool of the top bar: its operation's name, and its keys in the hint. */
  const tool = (
    commandId: CommandId,
    icon: Parameters<typeof Icon>[0]["name"],
    more: { pressed?: boolean; tip?: string } = {},
  ) => {
    const command = commands.get(commandId);
    if (!command) return null;
    return (
      <IconButton
        aria-label={commandLabel(command)}
        tip={more.tip}
        shortcut={commandKeys(commandId)}
        isDisabled={command.enabled === false}
        {...(more.pressed !== undefined
          ? { "aria-pressed": more.pressed }
          : {})}
        onPress={() => void command.run()}
      >
        <Icon name={icon} />
      </IconButton>
    );
  };
  const penOn =
    commands.get("tool-pen")?.checked === true ||
    commands.get("tool-region")?.checked === true;
  /**
   * Spec 1.3 as plan 25 block 30 sets it: the views, then 目录, 查找, 高亮,
   * 排版, 专注, the side panel and “更多”, in the secondary ink, each hint
   * with its keys. A bibliography page has no views and nothing to look in.
   */
  const topBarTools = (
    <>
      {/* Reading-experience 1.3, ADR 0071: one button for the map, where
          the views used to be; a summary, the results or the editor shows
          as a tag that closes back to the paper. */}
      {mapOffered ? (
        <Button
          variant="text"
          size="compact"
          className="reader-map-button"
          aria-pressed={mapOn}
          onPress={toggleMap}
        >
          导图
        </Button>
      ) : null}
      {mode === "know" || mode === "results" || mode === "edit" ? (
        <Button
          variant="text"
          className="reader-aside-tag"
          icon={<Icon name="close" />}
          onPress={() => changeMode(mode === "edit" || !hasPdf ? "doc" : "pdf")}
        >
          {mode === "know" ? "总结" : mode === "results" ? "结果" : "编辑全文"}
        </Button>
      ) : null}
      {compactBar ? null : (
        <>
          {bibliographyPage ? null : leafAlone &&
            leafKindNow !== "pdf" &&
            leafKindNow !== "note" ? (
            <IconButton aria-label="目录" tip="此附件不能使用目录" isDisabled>
              <Icon name="outline" />
            </IconButton>
          ) : (
            tool("outline", "outline", { tip: "目录" })
          )}
          {bibliographyPage ? null : (
            <span ref={findTrigger} className="reader-find-trigger">
              <IconButton
                aria-label="查找…"
                tip={
                  leafAlone && !leafFinds && !leafTextFinds
                    ? "此附件不能查找"
                    : "查找"
                }
                shortcut={commandKeys("find")}
                isDisabled={findDisabled}
                aria-expanded={findOpen}
                className="reader-find-toggle"
                onPress={toggleFind}
              >
                <Icon name="search" />
              </IconButton>
            </span>
          )}
          {marking && leafAlone && leafKindNow !== "pdf" ? (
            <IconButton aria-label="高亮" tip="此附件不能高亮" isDisabled>
              <Icon name="highlighter" />
            </IconButton>
          ) : marking ? (
            <Menu
              label="高亮"
              iconOnly
              className={penOn ? "reader-pen-on" : "reader-pen"}
              icon={<Icon name="highlighter" />}
              items={markingItems}
            />
          ) : null}
          <span ref={typeTrigger} className="reader-type-trigger">
            <IconButton
              aria-label="排版"
              aria-expanded={typeOpen}
              onPress={() => setTypeOpen((open) => !open)}
            >
              <span className="reader-type-icon">Aa</span>
            </IconButton>
          </span>
          {tool("focus", "focus", { tip: "专注" })}
          <IconButton
            aria-label={informationShown ? "收起信息" : "显示信息"}
            tip="右侧面板"
            aria-pressed={informationShown}
            onPress={toggleInformation}
          >
            <Icon name="panel" />
          </IconButton>
        </>
      )}
      <span ref={moreTrigger} className="reader-more-trigger">
        <Menu label="更多" iconOnly items={moreItems} />
      </span>
    </>
  );
  // Spec 1.2: opened from a fixed source, the line under the page header says
  // so and offers the way back; without a page header it stays a row.
  const returnLabel = fromSummary
    ? "返回总结"
    : route.parameters.get("from") === "ext"
      ? "返回结果"
      : "返回检索";
  const fixedSource = fromSummary || route.parameters.has("from");
  // Spec 1.4: four tabs; 批注 and 翻译 where the reader can mark and
  // translate, 关联 always (citations need no processing).
  const attachmentTotal = attachmentList.data
    ? attachmentList.data.notes.length +
      attachmentList.data.files.length +
      attachmentList.data.links.length
    : 0;
  const sideTabs = [
    { id: "info", label: "信息" },
    // Page specs “附件”: a library paper always has it; a candidate none.
    ...(collected && api.kind === "workspace"
      ? [
          {
            id: "attachments",
            label: attachmentTotal
              ? `附件 ${attachmentTotal.toLocaleString()}`
              : "附件",
          },
        ]
      : []),
    ...(marks.active
      ? [{ id: "marks", label: marks.count ? `批注 ${marks.count}` : "批注" }]
      : []),
    { id: "relations", label: "关联" },
    // Where translation is set up (plan 25 block 30), or the paper has the
    // library's translation (plan 28 block 08).
    ...(marks.active && (translation.available === true || storedTranslation)
      ? [{ id: "translation", label: "翻译" }]
      : []),
  ];
  const tabShown = sideTabs.some((tab) => tab.id === sideTab)
    ? sideTab
    : "info";
  const sidePanel = (
    <aside
      className={`reader-information${docked ? "" : " reader-information-floating"}`}
      aria-label="右侧面板"
      hidden={!informationShown && !panelLeaving}
      data-leaving={panelLeaving || undefined}
      style={panelLeaving && docked ? { width: informationWidth } : undefined}
    >
      <Tabs
        label="右侧面板"
        value={tabShown}
        onChange={(value) => {
          setSideTab(value as typeof sideTab);
          rememberReading(catalog, id, { sideTab: value });
        }}
        items={sideTabs}
      />
      {tabShown === "marks" ? (
        marks.panel
      ) : tabShown === "attachments" ? (
        <AttachmentsTab
          paper={{ id, title: paperTitle(detail.data) }}
          onDesk={leafFile ? leafAsked : null}
          open={openOnDesk}
          besideReason={pairFits ? null : "窗口过窄，无法并排显示两页"}
          {...(readOnly
            ? { readOnly }
            : {
                onNewNote: () =>
                  navigate(leafParameters({ kind: "new" }, "click")),
              })}
        />
      ) : tabShown === "relations" ? (
        <AnimatedPanel preset="panelContent">
          <ReaderRelations
            detail={detail.data}
            document={
              draftText ? null : (documentRef?.document_version_id ?? null)
            }
          />
        </AnimatedPanel>
      ) : tabShown === "translation" ? (
        <>
          <TranslationPanel
            translation={translation}
            notify={notify}
            service={translation.available === true}
          />
        </>
      ) : (
        <AnimatedPanel preset="panelContent">{information}</AnimatedPanel>
      )}
    </aside>
  );
  return (
    <section
      ref={root}
      className={`react-reader reader-workspace ${mode === "edit" ? "reader-editing" : `${!informationShown && !panelLeaving ? "reader-without-information" : ""}${docked ? "" : " reader-panel-floating"}`}`}
      data-layout={layout}
      style={{ "--panel-width": `${informationWidth}px` } as CSSProperties}
      data-panel-leaving={panelLeaving || undefined}
      aria-label="文献阅读器"
    >
      {shell.readerBar ? createPortal(topBarTools, shell.readerBar) : null}
      {fixedSource && !headerHost ? (
        <div className="reader-return">
          <Button variant="text" icon={<Icon name="arrow" />} onPress={back}>
            {returnLabel}
          </Button>
          <span>正在查看固定来源，阅读不会修改材料。</span>
        </div>
      ) : null}
      {/* Spec 1.8.5: a floating layer under the 查找 icon, the 排版 panel's
          kind; it covers the desk and moves neither the paper nor the
          reading place. One row: the term, the count, back and on, close;
          a second muted line only when there is more to say. */}
      <div
        className="reader-find"
        role="dialog"
        aria-label="查找"
        hidden={!findOpen || mode === "results"}
        data-compact={findPlace && "left" in findPlace ? true : undefined}
        style={findPlace ?? undefined}
        // Enter goes on, Shift+Enter back; Esc closes the layer and leaves
        // the place at the current match.
        onKeyDownCapture={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            closeFind();
            return;
          }
          if (event.key !== "Enter") return;
          const field = event.target as HTMLElement;
          if (!(field instanceof HTMLInputElement)) return;
          event.preventDefault();
          if (event.shiftKey) nextMatch?.(-1);
          else if (field.value === findAsked.current && nextMatch) nextMatch(1);
          else findText(field.value);
        }}
      >
        <Icon name="search" className="reader-find-glass" />
        <input
          className="reader-find-field"
          type="search"
          aria-label="查找…"
          placeholder="查找"
          autoComplete="off"
          spellCheck={false}
          value={search}
          onChange={(event) => {
            setSearch(event.target.value);
            position.query = event.target.value;
          }}
        />
        <span ref={findStatus} role="status" className="reader-find-status" />
        <IconButton
          aria-label="上一处"
          shortcut="Shift+Enter"
          variant="text"
          size="compact"
          className="reader-find-previous"
          isDisabled={!nextMatch}
          onPress={() => nextMatch?.(-1)}
        >
          <Icon name="chevron" />
        </IconButton>
        <IconButton
          aria-label="下一处"
          shortcut="Enter"
          variant="text"
          size="compact"
          isDisabled={!nextMatch}
          onPress={() => nextMatch?.(1)}
        >
          <Icon name="chevron" />
        </IconButton>
        <span className="reader-find-rule" aria-hidden="true" />
        <IconButton
          aria-label="关闭查找"
          shortcut="Esc"
          variant="text"
          size="compact"
          onPress={closeFind}
        >
          <Icon name="close" />
        </IconButton>
      </div>
      <span className="ui-visually-hidden" role="status">
        {scale.spoken}
      </span>
      {input.contextMenu}
      {input.shortcutsDialog}
      {typePanel}
      <SplitPane
        label={mode === "edit" ? "全文编辑区宽度" : "文献信息栏宽度"}
        edge="left"
        width={
          mode === "edit"
            ? editorWidth
            : docked && informationShown
              ? informationWidth
              : 0
        }
        onWidthChange={(value) => {
          if (mode === "edit") {
            setEditorWidth(value);
            return;
          }
          setInformationWidth(value);
          preferences.write("sciretriever:panel:information:v1", `${value}px`);
        }}
        min={mode === "edit" ? 320 : 250}
        max={mode === "edit" ? 900 : 520}
        defaultWidth={mode === "edit" ? 560 : 352}
        side={
          mode === "edit" ? (
            sources.data?.material ? (
              <ProofreadEditor
                key={`${id}:${sources.data.material.asset_id}`}
                id={id}
                asset={sources.data.material.asset_id}
                page={pdf?.page ?? 1}
                onPage={(page) => pdf?.go(page)}
              />
            ) : (
              <p>此文献尚无 PDF 材料。</p>
            )
          ) : (
            sidePanel
          )
        }
      >
        <div className="reader-center">
          <div
            className="reader-surface"
            ref={setDesk}
            onContextMenu={input.onContextMenu}
            onPointerDownCapture={(event) => {
              if (!leafBeside) return;
              setKeyPage(
                (event.target as Element).closest(".reader-leaf")
                  ? "leaf"
                  : "text",
              );
            }}
            onFocusCapture={(event) => {
              if (!leafBeside) return;
              setKeyPage(
                (event.target as Element).closest(".reader-leaf")
                  ? "leaf"
                  : "text",
              );
            }}
            data-depth-bar={depthBar ? "true" : undefined}
            data-paired={showPair ? "true" : undefined}
            data-leaf={leafPlacement ?? undefined}
            style={
              showPair || leafBeside
                ? ({
                    "--pair-left": `${pairLeft}%`,
                    "--pair-at": pairLeft,
                    "--leaf-left": `${leafLeft}%`,
                  } as CSSProperties)
                : undefined
            }
          >
            <ReaderBalls balls={balls} />
            {depthBar ? (
              <div
                className="reader-depth"
                onWheel={(event) => {
                  if (frame.current?.layerWheel?.(event.deltaY))
                    event.stopPropagation();
                }}
                // The layer already shown, pressed again: what clicks opened
                // in it closes (reading-experience 3.2, 3.3). Captured: the
                // tab's own press handling keeps the click to itself.
                onClickCapture={(event) => {
                  if (
                    (event.target as Element).closest(".ui-tab[data-selected]")
                  )
                    frame.current?.foldLayers?.();
                }}
              >
                <SegmentedControl
                  label="阅读详略"
                  value={layer === "full" ? "doc" : layer}
                  onChange={changeMode}
                  items={[
                    { id: "overview", label: layerStrings.names[0] },
                    { id: "outline", label: layerStrings.names[1] },
                    { id: "doc", label: layerStrings.names[2] },
                  ]}
                />
              </div>
            ) : null}
            {sources.error && mode !== "know" && mode !== "results" ? (
              <ErrorNotice
                message={errorMessage(sources.error)}
                onRetry={() => {
                  void sources.refetch();
                }}
              />
            ) : null}
            {issue && mode !== "know" && mode !== "results" && (
              <ErrorNotice
                message={issue.message}
                retained={issue.retained ?? "已加载的内容仍然保留。"}
                {...(issue.retry ? { onRetry: issue.retry } : {})}
              />
            )}
            {showPair ? (
              <>
                <div
                  ref={companionBody}
                  data-mode="pdf"
                  className="reading-scroll reader-engine-body reader-beside"
                  aria-label="PDF"
                />
                <div
                  className="reader-pair-handle"
                  role="separator"
                  aria-orientation="vertical"
                  aria-label="左右两页的分界"
                  aria-valuemin={30}
                  aria-valuemax={70}
                  aria-valuenow={pairLeft}
                  tabIndex={0}
                  onDoubleClick={() => setPairLeft(50)}
                  onKeyDown={(event) => {
                    if (event.key === "ArrowLeft") setPairLeft(pairLeft - 2);
                    else if (event.key === "ArrowRight")
                      setPairLeft(pairLeft + 2);
                    else return;
                    event.preventDefault();
                  }}
                  onPointerDown={(event) => {
                    const surface = event.currentTarget.parentElement;
                    if (!surface || event.button !== 0) return;
                    event.currentTarget.setPointerCapture(event.pointerId);
                    const box = surface.getBoundingClientRect();
                    const move = (e: PointerEvent) =>
                      setPairLeft(((e.clientX - box.left) / box.width) * 100);
                    const up = () => {
                      removeEventListener("pointermove", move);
                      removeEventListener("pointerup", up);
                    };
                    addEventListener("pointermove", move);
                    addEventListener("pointerup", up);
                  }}
                />
              </>
            ) : null}
            <div
              ref={body}
              data-mode={mode}
              className={`reading-scroll reader-engine-body ${showSources ? "reading-show-sources" : ""}`}
              hidden={
                mode === "know" ||
                mode === "results" ||
                source.value?.kind === "metadata"
              }
              style={
                {
                  "--reading-font-size": `${fontSize}px`,
                  "--reading-leading": LEADING_SCALE[lines.leading],
                } as CSSProperties
              }
            />
            {leafBeside ? (
              <div
                className="reader-pair-handle reader-leaf-handle"
                role="separator"
                aria-orientation="vertical"
                aria-label="正文与附件的分界"
                aria-valuemin={30}
                aria-valuemax={70}
                aria-valuenow={leafLeft}
                tabIndex={0}
                onDoubleClick={() => setLeafLeft(50)}
                onKeyDown={(event) => {
                  if (event.key === "ArrowLeft") setLeafLeft(leafLeft - 2);
                  else if (event.key === "ArrowRight")
                    setLeafLeft(leafLeft + 2);
                  else return;
                  event.preventDefault();
                }}
                onPointerDown={(event) => {
                  const surface = event.currentTarget.parentElement;
                  if (!surface || event.button !== 0) return;
                  event.currentTarget.setPointerCapture(event.pointerId);
                  const box = surface.getBoundingClientRect();
                  const move = (e: PointerEvent) =>
                    setLeafLeft(((e.clientX - box.left) / box.width) * 100);
                  const up = () => {
                    removeEventListener("pointermove", move);
                    removeEventListener("pointerup", up);
                  };
                  addEventListener("pointermove", move);
                  addEventListener("pointerup", up);
                }}
              />
            ) : null}
            {leafNote && leafPlacement ? (
              <NoteSheet
                key={noteSession}
                literatureId={id}
                readOnly={readOnly}
                noteId={leafNoteId === "new" ? null : leafNoteId}
                notes={attachmentList.data?.notes ?? []}
                revision={leafNoteSummary?.revision ?? null}
                placement={leafPlacement}
                onClose={closeLeaf}
                onSwitch={(note) => {
                  if (note) madeNotes.current.add(`${id}|${note}`);
                  navigate({ attachment: `note:${note ?? "new"}` });
                }}
                onCreated={(note) => noteCreated(id, note)}
                onLost={(note) => noteLost(id, note)}
                notify={notify}
                fontSize={fontSize}
                columnEm={columnEm}
                leading={LEADING_SCALE[lines.leading]}
                onScroller={setSheetScroller}
                onOutline={setNoteOutline}
              />
            ) : null}
            {leafFile && leafPlacement ? (
              <Leaf
                key={leafFile.attachment_id}
                file={leafFile}
                placement={leafPlacement}
                pdf={leafPdf}
                pdfScroller={setLeafScroller}
                sheetScroller={setSheetScroller}
                pageEdit={keyLeafPdf ? pageEdit : 0}
                onClose={closeLeaf}
                fontSize={fontSize}
                columnEm={columnEm}
              />
            ) : null}
            {/* Spec 1.5, 1.6: the spine beside the sheet; the outline opens by
                it. A bibliography page has none (plan 25 block 30). */}
            <ReaderSpine
              body={
                leafAlone
                  ? // Reading-experience 3.10: a PDF leaf has its own spine.
                    leafFinds
                    ? leafScroller
                    : null
                  : // 导图 is a fold-out leaf as wide as the desk: no spine
                    // beside it; a pair folded beside a leaf shows none.
                    (mode === "doc" || mode === "pdf") &&
                      !bibliographyPage &&
                      layer !== "map" &&
                      !(leafBeside && showPair)
                    ? body.current
                    : null
              }
              header={leafFinds ? leafPdf.header : headerHost}
              view={
                leafFinds
                  ? "pdf"
                  : bibliographyPage
                    ? null
                    : mode === "doc"
                      ? "doc"
                      : mode === "pdf"
                        ? "pdf"
                        : null
              }
              outline={leafFinds ? leafPdf.outline : outline}
              pdf={leafFinds ? leafPdf.pdf : pdf}
              load={painted}
              marks={marks.active ? marks.list : []}
              version={
                leafFinds
                  ? null
                  : (sources.data?.document?.document_version_id ?? null)
              }
              sha256={
                leafFinds
                  ? (leafFile?.sha256 ?? null)
                  : (sources.data?.material?.asset_sha256 ?? null)
              }
              finds={findOpen ? findHits : []}
              onHover={marks.hover}
              onOpenMark={marks.open}
              beforeJump={() => frame.current?.beforeJump?.()}
              outlinePanel={
                mode !== "edit" &&
                mode !== "results" &&
                layoutPosition.outline ? (
                  <ReaderOutline
                    entries={
                      leafFinds
                        ? leafPdf.outline
                        : noteAlone
                          ? noteOutline
                          : outline
                    }
                    figures={
                      leafFinds ||
                      noteAlone ||
                      (mode !== "doc" && mode !== "pdf")
                        ? []
                        : outlineFigures
                    }
                    position={readingOffset}
                    onDismiss={() =>
                      changeLayout(() => {
                        layoutPosition.outline = false;
                      })
                    }
                    empty={
                      <p className="reader-outline-note">
                        {mode === "know"
                          ? "总结按条目呈现，点击短证据编号核对原文。"
                          : outlineNote || "尚无可靠的章节目录。"}
                      </p>
                    }
                  />
                ) : null
              }
            />
            {headerHost &&
            shown?.id === id &&
            detail.data &&
            !detail.isPlaceholderData
              ? createPortal(
                  <ReaderPageHeader
                    kind={shown.kind}
                    paper={detail.data}
                    narrow={barWidth > 0 ? narrowBar : narrowTop}
                    pdf={pdf}
                    level={textLevel}
                    reading={shown.kind === "doc" ? readingText : "original"}
                    back={
                      historyBack
                        ? { label: historyBack.label, go: () => engines.back() }
                        : null
                    }
                    line={headerLine}
                    scroller={body.current}
                    scaleText={
                      shown.kind === "doc" &&
                      (fontSize !== TEXT_SCALE.base || scale.recent)
                        ? textPercent(fontSize)
                        : null
                    }
                    pageEdit={pageEdit}
                    head={shown.kind === "doc" ? readingHead : null}
                    layer={
                      shown.kind === "doc" && annotated && layer !== "map"
                        ? {
                            index:
                              layer === "overview"
                                ? 0
                                : layer === "outline"
                                  ? 1
                                  : 2,
                            points: layersSummary?.points ?? 0,
                          }
                        : null
                    }
                  />,
                  headerHost,
                )
              : null}
            {/* The left page beside the reading copy has its own header (1.9). */}
            {showPair && besideHeader && detail.data
              ? createPortal(
                  <ReaderPageHeader
                    kind="pdf"
                    paper={detail.data}
                    narrow={false}
                    pdf={besidePdf}
                    level={null}
                    back={null}
                    line={null}
                    scroller={companionBody.current}
                  />,
                  besideHeader,
                )
              : null}
            {skeleton}
            {source.value?.kind === "metadata" &&
              mode !== "know" &&
              mode !== "results" && (
                <div className="reading-scroll">
                  <article className="reading-article">
                    <p className="reader-eyebrow">固定书目来源</p>
                    <h1>
                      <RichTitle parts={paperTitleParts(detail.data)} />
                    </h1>
                    <p>
                      {detail.data.literature.metadata.abstract ||
                        "此版本书目无摘要。"}
                    </p>
                    <p className="ui-description">
                      此处核对的是原检索引用的书目版本，而非解析全文。
                    </p>
                    <Button
                      onPress={() =>
                        shell.openPaper(id, "pdf", {
                          from: route.parameters.get("from") ?? "ask",
                        })
                      }
                    >
                      打开现有 PDF
                    </Button>
                  </article>
                </div>
              )}
            {lacking === "text" ? (
              <div className="reading-scroll reader-lacking">
                <EmptyState
                  title="本文献尚无可读的文本。"
                  {...(canArchive
                    ? {
                        action: (
                          <Button onPress={() => setOperation("archive")}>
                            解析全文
                          </Button>
                        ),
                      }
                    : {})}
                />
              </div>
            ) : null}
            {bibliographyPage && lacking !== "text" ? (
              <div className="reader-lacking">
                <ReaderBibliography
                  item={detail.data}
                  canAct={canArchive}
                  // Only the deleted paper's line: the others are the text's.
                  line={readOnly ? headerLine : null}
                  onAcquire={() => setOperation("acquire")}
                  onUpload={() => setOperation("upload")}
                />
              </div>
            ) : null}
            {/* Plan 25 block 30: the results and the summary on the desk's
                sheet, as the full text is. */}
            {mode === "results" ? (
              <div
                className="reading-scroll reader-desk-scroll"
                data-mode="results"
              >
                <div className="reader-plain-sheet">
                  <PaperResults id={id} />
                </div>
              </div>
            ) : null}
            {mode === "know" && (
              <div
                className="reading-scroll reader-summary-scroll reader-desk-scroll"
                style={
                  {
                    "--reading-font-size": `${fontSize}px`,
                  } as CSSProperties
                }
              >
                <div className="reader-plain-sheet">
                  <SummaryView
                    id={id}
                    paper={detail.data}
                    search={search}
                    position={position}
                  />
                </div>
              </div>
            )}
          </div>
        </div>
      </SplitPane>
      {runner ? (
        <RunOperatorDialog
          fixed={{
            scope: { kind: "literatures", ids: [id] },
            label: `本文献：${paperTitle(detail.data)}`,
          }}
          onClose={() => setRunner(false)}
        />
      ) : null}
      {removal.dialog}
      {translateTo ? (
        <TranslateDialog
          literatureId={id}
          language={translateTo}
          onClose={() => setTranslateTo(null)}
          onStarted={(outcome) => {
            const language = translateTo;
            setTranslateTo(null);
            if (outcome === "skipped") {
              void translationQuery.refetch();
              return;
            }
            // “进行中” follows it; the menu says “翻译中” until it ends.
            setTranslating(language);
          }}
        />
      ) : null}
      {referenceAdded.dialogs}
      {operation && (
        <OperationDialog
          kind={operation}
          ids={[id]}
          {...(detail.data ? { label: `《${paperTitle(detail.data)}》` } : {})}
          onClose={() => setOperation(null)}
        />
      )}
      <AnchoredPopover
        label="疑点"
        triggerRef={doubtAnchor}
        // Beside the margin's “疑点”, off the text, when the window leaves
        // room on the left; below it otherwise.
        beside={doubtRoom(doubt?.anchor)}
        isOpen={!!doubt}
        onOpenChange={(open) => {
          if (!open) setDoubt(null);
        }}
      >
        {doubt ? <DraftDoubt {...doubt} /> : null}
      </AnchoredPopover>
      <AnchoredPopover
        label="文内引用预览"
        triggerRef={linkAnchor}
        isOpen={!!documentLink}
        onOpenChange={(open) => {
          if (!open) setDocumentLink(null);
        }}
      >
        {documentLink && (
          <div className="reader-evidence-preview">
            <strong>{documentLink.title}</strong>
            <div
              className="reader-prose"
              dangerouslySetInnerHTML={{
                __html: markdown.parse(documentLink.text),
              }}
            />
            <Button
              onPress={() => {
                documentLink.activate();
                setDocumentLink(null);
              }}
            >
              前往文内位置
            </Button>
          </div>
        )}
      </AnchoredPopover>
      {zoomImage && (
        <Dialog
          title="查看原图"
          isOpen
          onOpenChange={(open) => {
            if (!open) setZoomImage(null);
          }}
        >
          <img
            className="reader-image-enlarged"
            src={zoomImage.src}
            alt={zoomImage.alt}
          />
        </Dialog>
      )}
      {marks.overlays}
    </section>
  );
}

/**
 * The first and last blocks on screen (共同视野 `visible`): the full text's
 * blocks by their UTF-8 start, the PDF's pages.
 */
function visibleRange(
  host: HTMLElement | null,
  material: "pdf" | "document",
  version: string | null,
): SharedViewReading["visible"] {
  if (!host) return null;
  const area = host.getBoundingClientRect();
  const onScreen = (el: HTMLElement) => {
    // Not a reading layer's text kept out of sight while another shows.
    if (!el.checkVisibility()) return false;
    const box = el.getBoundingClientRect();
    return box.height > 0 && box.bottom > area.top && box.top < area.bottom;
  };
  if (material === "pdf") {
    const pages = [
      ...host.querySelectorAll<HTMLElement>(".reading-pdf-page[data-pdf-page]"),
    ].filter(onScreen);
    const page = (el: HTMLElement): SharedViewReadingAnchor => ({
      kind: "pdf",
      page: Number(el.dataset.pdfPage),
      ratio: 0,
    });
    return pages.length
      ? { from: page(pages[0]!), to: page(pages.at(-1)!) }
      : null;
  }
  const blocks = [
    ...host.querySelectorAll<HTMLElement>(
      ".reader-view:not([hidden]) article > section[data-byte-start]",
    ),
  ].filter(onScreen);
  if (!version) return null;
  const block = (el: HTMLElement): SharedViewReadingAnchor => ({
    kind: "document",
    document_version_id: version,
    start_utf8: Number(el.dataset.byteStart),
    ratio: 0,
  });
  return blocks.length
    ? { from: block(blocks[0]!), to: block(blocks.at(-1)!) }
    : null;
}
