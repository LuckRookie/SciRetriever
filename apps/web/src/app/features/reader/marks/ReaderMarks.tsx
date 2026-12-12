import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  MARK_COLORS,
  MARK_COLOR_LABELS,
  type LiteratureDetail,
  type MarkColor,
  type ReadingMark,
  type TextLevel,
} from "@sciretriever/contracts";
import { Button, Dialog, useToast } from "../../../components/index.js";
import { copyText } from "../../../../browser-platform.js";
import {
  createDocumentMarkSurface,
  createPdfMarkSurface,
  cleanQuote,
  visibleText,
  withoutUiWords,
  type MarkAlternate,
  type MarkSurface,
  type MarkSurfaceEvents,
  type MarkTool,
  type SelectionDraft,
} from "../../../../reading/marks.js";
import { preferences } from "../../../data/preferences.js";
import { MarkBar, MarkBarButton, NotePopover } from "./MarkOverlays.js";
import { MarksPanel } from "./MarksPanel.js";
import { MarginNotes } from "./MarginNotes.js";
import { useMarks } from "./use-marks.js";
import { useQueries } from "@tanstack/react-query";
import {
  describeVersion,
  readDocument,
} from "../../../../reading/transport.js";
import { useApi } from "../../../data/query.js";
import { TranslationPopover } from "../translation/TranslationViews.js";
import type { ReaderTranslation } from "../translation/use-translation.js";
import "./marks.css";
import type { ReaderCommand } from "../input/commands.js";
import { samePart, versionParts } from "../../../../reading/mark-relocate.js";
import {
  SHARED_QUOTE_LIMIT,
  SHARED_VISIBLE_MARKS_LIMIT,
  sharedViewChanged,
} from "../../../data/shared-view.js";

const PEN_KEY = "sciretriever:marks:pen:v1";
/** The operations that change a mark: left out while the paper is read only. */
const MARK_WRITES: ReadonlySet<string> = new Set([
  "tool-pen",
  "tool-region",
  "mark-color",
  "note",
  "mark-delete",
]);
type Bar = { kind: "selection" } | { kind: "mark"; id: string } | null;
/** “原文”（Chen 等，2025，第 5 页，doi:…）: a quote ready to paste with its source. */
function citation(
  detail: LiteratureDetail,
  quote: string,
  page: number | null,
) {
  const m = detail.literature.metadata;
  const first = m.authors[0];
  const who = first
    ? `${first.family_name || first.display_name}${m.authors.length > 1 ? " 等" : ""}`
    : null;
  const doi = m.identifiers.find((i) => i.namespace === "doi")?.value;
  const source = [
    who,
    m.publication_year,
    page ? `第 ${page} 页` : null,
    doi ? `doi:${doi}` : null,
  ]
    .filter(Boolean)
    .join("，");
  return `“${quote}”${source ? `（${source}）` : ""}`;
}

/**
 * Reading marks in the reader (ADR 0046). Reader mounts a surface on its
 * engine through `attach`; this hook owns the marks, the tools and the
 * floating bars, and hands back the pieces Reader places in its layout.
 */
const NO_ATTACHMENT_PDFS: readonly { asset_id: string; sha256: string }[] = [];
export function useReaderMarks({
  detail,
  mode,
  enabled,
  notify,
  translation,
  onTranslate,
  onHiddenMark,
  attachmentPdfs = NO_ATTACHMENT_PDFS,
  leafPdf = null,
  load = true,
  readOnly = false,
}: {
  detail: LiteratureDetail | undefined;
  mode: string;
  enabled: boolean;
  /**
   * The paper is in 最近删除 (page specs “删除的文献”): its marks show and
   * open, and nothing makes, changes or removes one.
   */
  readOnly?: boolean;
  /** False until the reader's first screen is drawn: the marks are read after it. */
  load?: boolean;
  notify: (message: string) => void;
  /** Reader translation (ADR 0049): selections translate while the select tool is on. */
  translation?: ReaderTranslation;
  /** The 翻译 button on the selection bar, when the popup is off: the panel shows it. */
  onTranslate?: () => void;
  /**
   * A mark to show lies in text the full text's reading hides (its
   * translation reading, spec 9): the reader shows that block, then the mark.
   */
  onHiddenMark?: (markId: string, block: HTMLElement) => Promise<void>;
  /**
   * The paper's PDF attachments (ADR 0080): each is a part of its own, so
   * marks are not looked for across them and the main PDF.
   */
  attachmentPdfs?: readonly { asset_id: string; sha256: string }[];
  /** The PDF leaf on the desk: the 批注 tab lists that file's marks (page specs “附件”). */
  leafPdf?: string | null;
}) {
  const id = detail?.literature.literature_id ?? "";
  const view: "pdf" | "doc" | null =
    mode === "pdf" ? "pdf" : mode === "doc" ? "doc" : null;
  const active = enabled && !!view;
  const store = useMarks(id, enabled, notify, load);
  // Plan 21 block 10: each mark says on which level of text it was made —
  // the level of the document version its anchor names.
  const api = useApi();
  const versions = useMemo(
    () => [
      ...new Set(
        store.marks.flatMap((m) =>
          m.document ? [m.document.document_version_id] : [],
        ),
      ),
    ],
    [store.marks],
  );
  const described = useQueries({
    queries: versions.map((version) => ({
      queryKey: ["document", "describe", version],
      // The text level is the version's own: the reader's describe of
      // this opening serves, in whatever language it asked.
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        describeVersion(
          { api, signal },
          { document_version_id: version },
          "any",
        ),
      staleTime: Infinity,
      retry: false,
    })),
  });
  const levels = new Map<string, TextLevel>();
  versions.forEach((version, index) => {
    const value = described[index]?.data;
    if (value) levels.set(version, value.text_level ?? "proofread");
  });
  // Marks made on the full text and not yet placed on the PDF: the clean
  // words of their place (a formula once, as drawn; none of the page's own
  // controls), which they are also looked for by. Kept marks stay as saved.
  const fullTextOnly = useMemo(
    () =>
      store.marks.filter(
        (m) => m.kind === "highlight" && !!m.document && !m.pdf,
      ),
    [store.marks],
  );
  const cleanTexts = useQueries({
    queries: fullTextOnly.map((m) => ({
      queryKey: [
        "document",
        "clean-text",
        m.document!.document_version_id,
        m.document!.start_utf8,
        m.document!.end_utf8,
      ],
      queryFn: async ({ signal }: { signal: AbortSignal }) =>
        visibleText(
          (
            await readDocument(
              { api, signal, root: document.body, refresh: () => {} },
              "slice",
              {
                document_version_id: m.document!.document_version_id,
                selector: {
                  kind: "range",
                  start_utf8: m.document!.start_utf8,
                  end_utf8: m.document!.end_utf8,
                },
                max_bytes: 65536,
                continuation: null,
              },
            )
          ).text,
        ),
      staleTime: Infinity,
      retry: false,
    })),
  });
  const cleanKey = cleanTexts.map((r) => r.dataUpdatedAt).join(" ");
  const alternates = useMemo(() => {
    const out = new Map<string, MarkAlternate>();
    fullTextOnly.forEach((m, i) => {
      const text = cleanTexts[i]?.data;
      const quote = text ? cleanQuote(m.quote, text) : null;
      if (quote)
        out.set(m.mark_id, {
          quote,
          prefix: withoutUiWords(m.quote_prefix),
          suffix: withoutUiWords(m.quote_suffix),
        });
    });
    return out;
    // `cleanTexts` is a new array each render; what it read is the key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fullTextOnly, cleanKey]);
  const alternatesNow = useRef(alternates);
  alternatesNow.current = alternates;
  const toast = useToast();
  const surface = useRef<MarkSurface | null>(null),
    body = useRef<HTMLElement | null>(null);
  /** Every surface mounted now (the text and, beside it, a PDF leaf). */
  const live = useRef(
    new Set<{
      surface: MarkSurface;
      host: HTMLElement;
      part: string;
      jump: (() => void) | null;
    }>(),
  );
  const others = () =>
    [...live.current]
      .map((entry) => entry.surface)
      .filter((one) => one !== surface.current);
  const [tool, setTool] = useState<MarkTool>("select"),
    [pen, setPenState] = useState<MarkColor>(() => {
      const saved = preferences.read(PEN_KEY);
      return (MARK_COLORS as readonly string[]).includes(saved ?? "")
        ? (saved as MarkColor)
        : "blue"; // Spec 2.5: the default pen is blue.
    }),
    [hot, setHot] = useState<string | null>(null),
    [current, setCurrent] = useState<string | null>(null),
    [bar, setBar] = useState<Bar>(null),
    [note, setNote] = useState<string | null>(null),
    [placed, setPlaced] = useState<{
      all: ReadonlySet<string>;
      near: ReadonlySet<string>;
    }>({ all: new Set(), near: new Set() }),
    [exported, setExported] = useState<string | null>(null),
    [menuOpen, setMenuOpen] = useState(false),
    // A PDF note dot hovered: its note shown read-only (spec 3.5).
    [peek, setPeek] = useState<{ id: string; anchor: DOMRect } | null>(null);
  const draft = useRef<SelectionDraft | null>(null);
  const latest = useRef({
    marks: store.marks,
    tool,
    pen,
    store,
    translation,
    readOnly,
  });
  latest.current = {
    marks: store.marks,
    tool,
    pen,
    store,
    translation,
    readOnly,
  };
  // Read only, the selecting tool is the only one.
  useEffect(() => {
    if (readOnly) setTool("select");
  }, [readOnly]);
  const setPen = (color: MarkColor) => {
    setPenState(color);
    preferences.write(PEN_KEY, color);
  };

  const find = (markId: string) =>
    latest.current.marks.find((m) => m.mark_id === markId);

  /**
   * The paper's parts (9.4 “只在同一部分里找”): each PDF and default text
   * version by the asset it belongs to; anything else counts as the main one.
   */
  const parts = useRef({
    pdf: new Map<string, string>(),
    version: new Map<string, string>(),
  });
  parts.current = {
    pdf: new Map([
      ...(detail?.primary_pdf
        ? [[detail.primary_pdf.asset.sha256, "main"] as [string, string]]
        : []),
      ...(detail?.additional_assets ?? []).map(
        (a) => [a.asset.sha256, `part-${a.asset.asset_id}`] as [string, string],
      ),
      ...attachmentPdfs.map(
        (a) => [a.sha256, `attachment-${a.asset_id}`] as [string, string],
      ),
    ]),
    version: new Map([
      // Older versions (a draft before its proofread text, a replaced text):
      // their part from what describe said of each (9.4, 5.4).
      ...versionParts(
        versions.flatMap((version, index) => {
          const ref = described[index]?.data?.document.source_material_ref;
          return ref ? [{ version, assetId: ref.asset_id }] : [];
        }),
        {
          primary: detail?.primary_pdf?.asset.asset_id ?? null,
          additional: (detail?.additional_assets ?? []).map(
            (a) => a.asset.asset_id,
          ),
        },
      ),
      ...(detail?.primary_pdf?.default_text
        ? [
            [detail.primary_pdf.default_text.document_version_id, "main"] as [
              string,
              string,
            ],
          ]
        : []),
      ...(detail?.additional_assets ?? []).flatMap((a) =>
        a.default_text
          ? [
              [
                a.default_text.document_version_id,
                `part-${a.asset.asset_id}`,
              ] as [string, string],
            ]
          : [],
      ),
    ]),
  };
  const shownPart = useRef("main");
  // Once describe tells an older version's part, the marks are placed again.
  const versionKey = [...parts.current.version].join(";");
  useEffect(() => {
    surface.current?.setMarks(latest.current.marks);
  }, [versionKey]);

  const highlight = useCallback(
    (color: MarkColor, quiet = false): ReadingMark | null => {
      const d = draft.current;
      if (!d) return null;
      surface.current?.preview(null);
      const mark = latest.current.store.create({
        kind: "highlight",
        color,
        quote: d.quote,
        prefix: d.prefix,
        suffix: d.suffix,
        pdf: d.pdf,
        document: d.document,
      });
      setPen(color);
      surface.current?.clearSelection();
      draft.current = null;
      setBar(null);
      latest.current.translation?.dismiss();
      if (!quiet)
        toast({
          message: `已高亮为「${MARK_COLOR_LABELS[color]}」`,
          replace: "marks",
          action: {
            label: "撤销",
            onPress: () => latest.current.store.remove(mark.mark_id),
          },
        });
      return mark;
    },
    [toast],
  );
  const events = useMemo<MarkSurfaceEvents>(
    () => ({
      hot: setHot,
      // User organization 9.4: found on another material, recorded once.
      record: (markId, target, similarity) => {
        if (!latest.current.readOnly)
          latest.current.store.place(markId, target, similarity);
      },
      // A mark whose part cannot be told is not looked for (9.4).
      samePart: (m) => samePart(m, shownPart.current, parts.current),
      peek: (markId, anchor) =>
        setPeek(markId && anchor ? { id: markId, anchor } : null),
      activate(markId, _anchor, viaMarker) {
        setCurrent(markId);
        if (
          viaMarker &&
          !latest.current.readOnly &&
          find(markId)?.note.trim()
        ) {
          setBar(null);
          setNote(markId);
        } else setBar({ kind: "mark", id: markId });
      },
      selection(next) {
        draft.current = next;
        const t = latest.current.translation;
        if (!next) {
          setBar((b) => (b?.kind === "selection" ? null : b));
          t?.dismiss();
          return;
        }
        setNote(null);
        if (latest.current.tool === "pen" && !latest.current.readOnly)
          highlight(latest.current.pen, true);
        else {
          setBar({ kind: "selection" });
          // A selection on the translation is not translated (ADR 0076).
          if (!next.translated) t?.selected(next.quote);
        }
      },
      region(next) {
        if (latest.current.readOnly) return;
        const mark = latest.current.store.create({
          kind: "region",
          color: latest.current.pen,
          quote: "",
          prefix: "",
          suffix: "",
          pdf: next.pdf,
          document: null,
        });
        setCurrent(mark.mark_id);
        setBar({ kind: "mark", id: mark.mark_id });
      },
      place(markId, anchor) {
        if (!latest.current.readOnly)
          latest.current.store.update(markId, anchor);
      },
      placed(all, near) {
        setPlaced({ all, near });
      },
    }),
    [highlight],
  );
  /** Reader calls this when its engine mounts; the returned surface lives as long as that mount. */
  const attach = useCallback(
    (
      host: HTMLElement,
      material:
        | { kind: "pdf"; sha256: string }
        | { kind: "doc"; version: string },
      /** Records the reader's place before the marks list moves it (spec 4.4). */
      onJump?: () => void,
    ) => {
      body.current = host;
      shownPart.current =
        material.kind === "pdf"
          ? (parts.current.pdf.get(material.sha256) ?? "main")
          : (parts.current.version.get(material.version) ?? "main");
      jump.current = onJump ?? null;
      const created =
        material.kind === "pdf"
          ? createPdfMarkSurface(host, material.sha256, {
              ...events,
              place: events.place,
            })
          : createDocumentMarkSurface(host, material.version, events);
      created.setTool(latest.current.tool);
      created.setMarks(latest.current.marks);
      created.setAlternates?.(alternatesNow.current);
      surface.current = created;
      // A PDF leaf beside the text (reading-experience 3.10) is a second
      // live surface: the page last touched is the one marks go to.
      const entry = {
        surface: created,
        host,
        part: shownPart.current,
        jump: jump.current,
      };
      live.current.add(entry);
      const focus = () => {
        if (surface.current === created) return;
        body.current = host;
        shownPart.current = entry.part;
        jump.current = entry.jump;
        surface.current = created;
      };
      host.addEventListener("pointerdown", focus, true);
      const wrapped: MarkSurface = {
        ...created,
        pdfPage(pageView) {
          created.pdfPage(pageView);
        },
        destroy() {
          created.destroy();
          host.removeEventListener("pointerdown", focus, true);
          live.current.delete(entry);
          if (surface.current === created) {
            // The other page still on the desk takes the marks back.
            const other = [...live.current].pop();
            surface.current = other?.surface ?? null;
            if (other) {
              body.current = other.host;
              shownPart.current = other.part;
              jump.current = other.jump;
            }
          }
          setBar(null);
          setNote(null);
        },
      };
      return wrapped;
    },
    [events],
  );
  /**
   * The PDF beside the reading copy (reading-experience 1.9): its marks are
   * drawn and open as on the PDF; the page beside makes none (its pages
   * stand for the reading copy, where marks are made).
   */
  const beside = useRef<MarkSurface | null>(null);
  const attachBeside = useCallback(
    (host: HTMLElement, sha256: string): MarkSurface => {
      const created = createPdfMarkSurface(host, sha256, {
        hot: events.hot,
        activate: events.activate,
        ...(events.peek ? { peek: events.peek } : {}),
        selection: () => {},
        region: () => {},
        place: () => {},
      });
      created.setTool("select");
      created.setMarks(latest.current.marks);
      created.setAlternates?.(alternatesNow.current);
      beside.current = created;
      return {
        ...created,
        destroy() {
          created.destroy();
          if (beside.current === created) beside.current = null;
        },
      };
    },
    [events],
  );
  useEffect(() => {
    surface.current?.setMarks(store.marks);
    beside.current?.setMarks(store.marks);
    for (const one of others()) one.setMarks(store.marks);
  }, [store.marks]);
  useEffect(() => {
    surface.current?.setAlternates?.(alternates);
    beside.current?.setAlternates?.(alternates);
    for (const one of others()) one.setAlternates?.(alternates);
  }, [alternates]);
  useEffect(() => {
    surface.current?.setHot(hot);
    beside.current?.setHot(hot);
    for (const one of others()) one.setHot(hot);
  }, [hot]);
  useEffect(() => {
    surface.current?.setTool(tool);
    for (const one of others()) one.setTool(tool);
  }, [tool]);
  const cite = useCallback(
    (quote: string, page: number | null) => {
      if (!detail) return;
      void copyText(citation(detail, quote, page))
        .then(() => notify("已复制引用，含页码与 DOI"))
        .catch(() => notify("浏览器未允许写入剪贴板。"));
    },
    [detail, notify],
  );
  const remove = useCallback(
    (markId: string) => {
      const mark = find(markId);
      latest.current.store.remove(markId);
      setBar(null);
      setNote(null);
      if (mark)
        toast({
          message: mark.kind === "region" ? "已删除框选" : "已删除批注",
          replace: "marks",
          action: {
            label: "撤销",
            onPress: () => latest.current.store.restore(markId),
          },
        });
    },
    [toast],
  );
  const jump = useRef<(() => void) | null>(null);
  const hidden = useRef(onHiddenMark);
  hidden.current = onHiddenMark;
  const open = useCallback(
    (markId: string) => {
      setCurrent(markId);
      if (surface.current?.reveal(markId)) return;
      const block = surface.current?.blockOf?.(markId);
      if (block && hidden.current)
        void hidden.current(markId, block).then(() => {
          if (!surface.current?.reveal(markId))
            notify("当前视图中未找到此批注对应的文字。");
        });
      else notify("当前视图中未找到此批注对应的文字。");
    },
    [notify],
  );
  const step = useCallback(
    (direction: 1 | -1) => {
      const list = latest.current.marks.filter((m) =>
        view === "pdf" ? !!m.pdf : placed.all.has(m.mark_id),
      );
      if (!list.length) return;
      const at = list.findIndex((m) => m.mark_id === current);
      const next =
        list[
          at < 0
            ? direction > 0
              ? 0
              : list.length - 1
            : (at + direction + list.length) % list.length
        ]!;
      open(next.mark_id);
    },
    [current, open, placed.all, view],
  );

  /**
   * Reading-experience 1.8: the marking operations, for the reader's table.
   * The keys reach them only outside text fields; N, C and the digits act on
   * a selection or a chosen mark, and let the key go otherwise.
   */
  const colorOf = (event?: KeyboardEvent) =>
    event && /^[1-5]$/u.test(event.key)
      ? MARK_COLORS[Number(event.key) - 1]!
      : null;
  const noteOnSelection = () => {
    const mark = highlight(latest.current.pen, true);
    if (mark) setNote(mark.mark_id);
  };
  const citeSelection = () => {
    // A quotation is of the original the reader selected (spec 3.4.1).
    if (!draft.current || draft.current.translated) return;
    cite(draft.current.quote, draft.current.pdf?.page ?? null);
    surface.current?.clearSelection();
    setBar(null);
  };
  const citeMark = (markId: string) => {
    const mark = find(markId);
    if (mark) cite(mark.quote, mark.pdf?.page ?? null);
  };
  const recolor = (markId: string, color: MarkColor) => {
    latest.current.store.update(markId, { color });
    setPen(color);
  };
  const allCommands: ReaderCommand[] = active
    ? [
        {
          id: "tool-select",
          checked: tool === "select",
          run: () => setTool("select"),
        },
        {
          id: "tool-pen",
          checked: tool === "pen",
          // The key chooses it; the menu item switches it on and off.
          run: (event) => setTool(event || tool !== "pen" ? "pen" : "select"),
        },
        ...(view === "pdf"
          ? [
              {
                id: "tool-region" as const,
                checked: tool === "region",
                run: (event?: KeyboardEvent) =>
                  setTool(event || tool !== "region" ? "region" : "select"),
              },
            ]
          : []),
        {
          id: "mark-color",
          label: "笔颜色",
          submenu: MARK_COLORS.map((color, index) => ({
            id: `mark-color-${color}`,
            label: MARK_COLOR_LABELS[color],
            checked: pen === color,
            shortcut: String(index + 1),
            onAction: () => {
              setPen(color);
              setTool("pen");
            },
          })),
          run: (event) => {
            const color = colorOf(event);
            if (!color) return false;
            if (bar?.kind === "selection") highlight(color);
            else if (bar?.kind === "mark") recolor(bar.id, color);
            else return false;
          },
        },
        {
          id: "note",
          enabled: !!bar,
          run: () => {
            if (bar?.kind === "selection") noteOnSelection();
            else if (bar?.kind === "mark") {
              setNote(bar.id);
              setBar(null);
            } else return false;
          },
        },
        {
          id: "cite",
          enabled: !!bar,
          run: () => {
            if (bar?.kind === "selection" && draft.current?.translated)
              return false;
            if (bar?.kind === "selection" && draft.current) citeSelection();
            else if (bar?.kind === "mark") citeMark(bar.id);
            else return false;
          },
        },
        { id: "mark-previous", run: () => step(-1) },
        { id: "mark-next", run: () => step(1) },
        {
          id: "mark-delete",
          enabled: bar?.kind === "mark",
          run: () => {
            if (bar?.kind !== "mark") return false;
            remove(bar.id);
          },
        },
      ]
    : [];
  const commands = readOnly
    ? allCommands.filter((command) => !MARK_WRITES.has(command.id))
    : allCommands;
  /** Esc (spec 1.8.6): the note, the selection bar and the translation popup first. */
  const escape = () => {
    if (!(bar || note || translation?.popupOpen)) return false;
    setBar(null);
    setNote(null);
    translation?.dismiss();
    surface.current?.preview(null);
    if (bar?.kind === "selection") surface.current?.clearSelection();
    return true;
  };
  /** What the context menu needs from the marks (spec 1.8.2). */
  const menu = {
    selection: () => draft.current,
    markAt: (event: MouseEvent) => surface.current?.markAt(event) ?? null,
    /** A right-click on a mark chooses it. */
    choose: (markId: string) => {
      setCurrent(markId);
      setNote(null);
      setBar({ kind: "mark", id: markId });
    },
    mark: find,
    highlight: (color: MarkColor) => highlight(color),
    noteOnSelection,
    citeSelection,
    citeMark,
    /** Any quote, as “复制为引用” writes it (with page and DOI). */
    cite,
    note: (markId: string) => {
      setNote(markId);
      setBar(null);
    },
    recolor,
    remove,
    /** The bars hide while a context menu is open over them. */
    setMenuOpen: setMenuOpen,
    escape,
  };
  const barMark = bar?.kind === "mark" ? find(bar.id) : undefined;
  const noteMark = note ? find(note) : undefined;
  const anchorFor = useCallback(
    (markId: string) => () => surface.current?.anchorRect(markId) ?? null,
    [],
  );
  // The 批注 tab (page specs “附件”): a PDF leaf's own marks while it is on
  // the desk, otherwise the text's (marks on attachments left out).
  const attachmentShas = new Set(attachmentPdfs.map((a) => a.sha256));
  const listed = leafPdf
    ? store.marks.filter((m) => m.pdf?.sha256 === leafPdf)
    : attachmentShas.size
      ? store.marks.filter((m) => !m.pdf || !attachmentShas.has(m.pdf.sha256))
      : store.marks;
  const panel: ReactNode = active ? (
    <MarksPanel
      marks={listed}
      levels={levels}
      view={view!}
      hot={hot}
      active={current}
      placed={placed.all}
      approximate={placed.near}
      thumbnail={(markId, target) =>
        surface.current?.drawThumbnail(markId, target) ?? false
      }
      onHot={(markId) => {
        setHot(markId);
        surface.current?.setHot(markId);
      }}
      // Opening a mark from the list is a jump: its place is recorded first.
      onOpen={(markId) => {
        jump.current?.();
        open(markId);
      }}
      {...(readOnly
        ? {}
        : {
            onNote: (markId: string) => {
              jump.current?.();
              open(markId);
              setNote(markId);
            },
            onDelete: remove,
          })}
      onCite={(markId) => {
        const m = find(markId);
        if (m) cite(m.quote || "框选区域", m.pdf?.page ?? null);
      }}
      onExport={() => {
        void store
          .exportText("markdown")
          .then(setExported)
          .catch(() => notify("批注导出失败，请重试。"));
      }}
    />
  ) : null;
  const peeked = peek ? find(peek.id) : undefined;
  const overlays: ReactNode = active ? (
    <>
      {peeked && peek && !note ? (
        <div
          className="mark-note-peek"
          role="tooltip"
          data-origin="machine"
          style={{
            top: peek.anchor.bottom + 6,
            left: Math.max(8, peek.anchor.right - 280),
          }}
        >
          {peeked.note}
        </div>
      ) : null}
      {view === "doc" ? (
        <MarginNotes
          body={body.current}
          marks={store.marks}
          placed={placed.all}
          anchorRect={(markId) => surface.current?.anchorRect(markId) ?? null}
          blockOf={(markId) => surface.current?.blockOf?.(markId) ?? null}
          onOpen={(markId) => {
            setCurrent(markId);
            if (readOnly) {
              setBar({ kind: "mark", id: markId });
              return;
            }
            setBar(null);
            setNote(markId);
          }}
          onHover={(markId) => {
            setHot(markId);
            surface.current?.setHot(markId);
          }}
          revision={0}
        />
      ) : null}
      {bar?.kind === "selection" && draft.current && !menuOpen ? (
        <MarkBar
          label="选中文字"
          anchor={() => draft.current?.anchor ?? null}
          scroller={body.current}
          {...(readOnly
            ? {}
            : {
                onPreview: (color: MarkColor | null) =>
                  surface.current?.preview(color),
                onColor: (color: MarkColor) => highlight(color),
              })}
        >
          {readOnly ? null : (
            <MarkBarButton
              icon="note"
              label="写笔记"
              shortcut="N"
              onPress={() => {
                const mark = highlight(pen, true);
                if (mark) setNote(mark.mark_id);
              }}
            >
              笔记
            </MarkBarButton>
          )}
          {/* On an aligned translation (spec 3.4.1): marked and noted on
              the original, copied as it shows; never quoted or translated. */}
          {draft.current.translated ? (
            <MarkBarButton
              icon="copy"
              label="复制"
              onPress={() => {
                const text = getSelection()?.toString() ?? "";
                void copyText(text)
                  .then(() => notify("已复制"))
                  .catch(() => notify("浏览器未允许写入剪贴板。"));
              }}
            >
              复制
            </MarkBarButton>
          ) : (
            <MarkBarButton
              icon="copy"
              label="复制为引用"
              shortcut="C"
              onPress={() => {
                if (draft.current)
                  cite(draft.current.quote, draft.current.pdf?.page ?? null);
                surface.current?.clearSelection();
                setBar(null);
              }}
            >
              引用
            </MarkBarButton>
          )}
          {/* Plan 25 block 30: a translation shows only once asked for, and
              “翻译” only where translation is set up. */}
          {translation?.available && !draft.current.translated ? (
            <MarkBarButton
              icon="translate"
              label="翻译选中文字"
              onPress={() => {
                const selected = draft.current;
                if (!selected) return;
                const page = selected.pdf?.page ?? null;
                if (translation.settings.popup)
                  translation.show(selected.quote, page);
                else {
                  void translation.translate(selected.quote, page);
                  onTranslate?.();
                }
              }}
            >
              翻译
            </MarkBarButton>
          ) : null}
        </MarkBar>
      ) : null}
      {bar?.kind === "selection" &&
      draft.current &&
      !menuOpen &&
      translation?.settings.popup &&
      translation.popupOpen &&
      translation.current ? (
        <TranslationPopover
          translation={translation}
          anchor={() => draft.current?.anchor ?? null}
          scroller={body.current}
          notify={notify}
        />
      ) : null}
      {barMark && !menuOpen ? (
        <MarkBar
          label="批注"
          anchor={anchorFor(barMark.mark_id)}
          scroller={body.current}
          current={barMark.color}
          {...(readOnly
            ? {}
            : {
                onColor: (color: MarkColor) => {
                  store.update(barMark.mark_id, { color });
                  setPen(color);
                },
              })}
        >
          {readOnly ? null : (
            <MarkBarButton
              icon="note"
              label={barMark.note.trim() ? "编辑笔记" : "写笔记"}
              shortcut="N"
              onPress={() => {
                setNote(barMark.mark_id);
                setBar(null);
              }}
            >
              笔记
            </MarkBarButton>
          )}
          <MarkBarButton
            icon="copy"
            label="复制为引用"
            onPress={() =>
              cite(barMark.quote || "框选区域", barMark.pdf?.page ?? null)
            }
          />
          {readOnly ? null : (
            <MarkBarButton
              icon="trash"
              label="删除"
              shortcut="⌫"
              tone="danger"
              onPress={() => remove(barMark.mark_id)}
            />
          )}
        </MarkBar>
      ) : null}
      {noteMark && !readOnly ? (
        <NotePopover
          key={noteMark.mark_id}
          anchor={() =>
            surface.current?.anchorRect(noteMark.mark_id) ??
            draft.current?.anchor ??
            null
          }
          scroller={body.current}
          color={noteMark.color}
          quote={
            noteMark.kind === "region"
              ? `第 ${noteMark.pdf?.page} 页的框选区域`
              : noteMark.quote
          }
          initial={noteMark.note}
          onClose={() => setNote(null)}
          onSave={(text) => {
            if (text !== noteMark.note) {
              store.update(noteMark.mark_id, { note: text });
              notify(text ? "笔记已保存" : "笔记已清空");
            }
            setNote(null);
          }}
        />
      ) : null}
      <Dialog
        title="导出批注"
        isOpen={exported !== null}
        onOpenChange={(isOpen) => {
          if (!isOpen) setExported(null);
        }}
        footer={
          <>
            <Button onPress={() => setExported(null)}>关闭</Button>
            <Button
              variant="primary"
              onPress={() => {
                void copyText(exported ?? "")
                  .then(() => notify("已复制 Markdown"))
                  .catch(() =>
                    notify("浏览器未允许写入剪贴板，可选中文本复制。"),
                  );
              }}
            >
              复制 Markdown
            </Button>
          </>
        }
      >
        <p className="ui-description">
          按页排列，引文保留页码与颜色含义，可粘贴到笔记软件。
        </p>
        <pre className="marks-export">{exported}</pre>
      </Dialog>
    </>
  ) : null;
  const blockCounts = useCallback(() => {
    const counts = new Map<number, number>();
    for (const markId of placed.all) {
      const block = surface.current?.blockOf?.(markId);
      if (!block) continue;
      const start = Number(block.dataset.byteStart);
      counts.set(start, (counts.get(start) ?? 0) + 1);
    }
    return counts;
  }, [placed.all]);
  /** The marks on this text and where each is drawn, for 概览 and 脉络 (3.3.6). */
  const onText = useCallback(
    () => surface.current?.onText?.() ?? [],
    // Asked again whenever the marks placed change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [placed.all],
  );
  // 共同视野: the selection, the mark chosen and those drawn on screen are
  // read again when they change.
  useEffect(() => {
    sharedViewChanged();
  }, [bar, current, placed]);
  return {
    attach,
    commands,
    /**
     * What the shared view says of the marks (product interface 4.6): the
     * words selected and not yet marked, the mark chosen or just made, and
     * the marks drawn on screen now.
     */
    shared: () => {
      const d = bar?.kind === "selection" ? draft.current : null;
      const area = body.current?.getBoundingClientRect();
      const onScreen = [...placed.all].filter((markId) => {
        const box = surface.current?.anchorRect(markId);
        return (
          !!box &&
          !!area &&
          box.bottom > area.top &&
          box.top < area.bottom &&
          box.height + box.width > 0
        );
      });
      return {
        selection:
          d && d.quote
            ? {
                quote: d.quote.slice(0, SHARED_QUOTE_LIMIT),
                quote_prefix: d.prefix,
                quote_suffix: d.suffix,
                pdf: d.pdf
                  ? {
                      sha256: d.pdf.sha256,
                      page: d.pdf.page,
                      rects: d.pdf.rects,
                    }
                  : null,
                document: d.document,
              }
            : null,
        focused_mark_id: current,
        visible_mark_ids: onScreen.slice(0, SHARED_VISIBLE_MARKS_LIMIT),
      };
    },
    escape,
    menu,
    panel,
    overlays,
    /** A spine tick hovered (reading-experience 1.5): its mark lights up. */
    hover: (markId: string | null) => {
      setHot(markId);
      surface.current?.setHot(markId);
    },
    count: listed.length,
    active,
    /** For the translated pages: the marks to tint and how to show one in the original. */
    list: store.marks,
    open,
    /**
     * How many marks each full-text block holds, by its UTF-8 start: the
     * translation reading's signs in the margin (reading-experience 9).
     */
    blockCounts,
    onText,
    attachBeside,
  };
}
