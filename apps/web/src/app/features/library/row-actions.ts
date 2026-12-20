import type { QueryClient } from "@tanstack/react-query";
import type {
  LiteratureDetail,
  LiteratureSearchItem,
} from "@sciretriever/contracts";
import { copyText } from "../../../browser-platform.js";
import type { MenuOption } from "../../components/index.js";
import type { ApiClient } from "../../data/api.js";
import { readLiterature } from "../../data/library.js";
import type { ShellState } from "../../shell/context.js";
import { errorMessage } from "../../strings.js";
import type { OperatorScope } from "../processing/RunOperator.js";
import type { AcquireScope } from "./AcquireDialog.js";
import { paperDiagnostics } from "./diagnostics.js";
import type { DeletionRequest } from "./Trash.js";
import type { LibraryRemovalRequest } from "./Uncollect.js";

/** What the library lends one paper's actions, as of its last render. */
export interface RowActionPage {
  api: ApiClient;
  queries: QueryClient;
  /** The rows seen in this session. */
  known: ReadonlyMap<string, LiteratureSearchItem>;
  shell: Pick<ShellState, "openPaper" | "notify">;
  collect: (ids: readonly string[]) => Promise<unknown>;
  removeFromFolder: (ids: readonly string[]) => void;
  remove: (target: DeletionRequest) => void;
  uncollect: (target: LibraryRemovalRequest) => void;
  move: (ids: string[]) => void;
  recognize: (ids: string[]) => void;
  acquire: (scope: AcquireScope) => void;
  operate: (operation: { ids: string[]; kind: string; label: string }) => void;
  runOperator: (runner: { scope: OperatorScope; label: string }) => void;
  cite: (ids: string[]) => void;
}
type Row = { item: LiteratureSearchItem; folder: string | null };
interface RowActionDefinition {
  /** Where the group changes, a hairline above the item. */
  group: "paper" | "material" | "report";
  label: string | ((row: Row) => string);
  shortcut?: string;
  /** Left out of the menu when false. */
  shown?: (row: Row) => boolean;
  /** Why it cannot act yet: it stays, disabled, saying so (rule 12). */
  blocked?: (item: LiteratureSearchItem) => string | null;
  /** First of its group when true: the next step once the others are spent. */
  leads?: (row: Row) => boolean;
  act: (page: RowActionPage, id: string, title: string) => void;
}
// A candidate is one press from the library; a paper of the library can
// leave it again, and only it goes in folders (ADR 0067 sections 4 and 5).
const candidate = ({ item }: Row) => item.collected === false;
const status = (item: LiteratureSearchItem) => item.literature.status;
/**
 * A paper's own actions, in its menu's order (page specs “文献库”). First
 * what one does with any paper; below the hairline what makes or uses its
 * material; last, on its own, what reports a problem. What a paper never
 * needs is left out — 获取 PDF once it has one, 解析全文 once it has its
 * full text.
 */
export const ROW_ACTIONS = {
  open: {
    group: "paper",
    label: "打开阅读",
    act: (page, id, title) =>
      page.shell.openPaper(id, undefined, undefined, title),
  },
  collect: {
    group: "paper",
    label: "加入文献库",
    shown: candidate,
    act: (page, id) =>
      void page
        .collect([id])
        .catch((error: unknown) => page.shell.notify(errorMessage(error))),
  },
  folder: {
    group: "paper",
    label: ({ folder }) => moveLabel(folder),
    shown: (row) => !candidate(row),
    act: (page, id) => page.move([id]),
  },
  "remove-folder": {
    group: "paper",
    label: ({ folder }) => `移出「${folder ?? ""}」`,
    shown: ({ folder }) => folder !== null,
    act: (page, id) => page.removeFromFolder([id]),
  },
  export: {
    group: "paper",
    label: "导出…",
    act: (page, id, title) =>
      page.operate({ ids: [id], kind: "export", label: `《${title}》` }),
  },
  uncollect: {
    group: "paper",
    label: "移出文献库…",
    shown: (row) => !candidate(row),
    act: (page, id, title) =>
      page.uncollect({ ids: [id], label: `《${title}》` }),
  },
  delete: {
    group: "paper",
    label: "删除",
    shortcut: "Del",
    act: (page, id, title) => page.remove({ ids: [id], label: `《${title}》` }),
  },
  // Only a paper marked 书目不全 needs it; it reads the paper's own PDF.
  recognize: {
    group: "material",
    label: "识别书目…",
    shown: ({ item }) => !!item.needs_metadata,
    blocked: (item) =>
      status(item) === "UNREVIEWED" ? "尚无 PDF，无法识别书目" : null,
    act: (page, id) => page.recognize([id]),
  },
  // Named, a paper already tried without a PDF found is tried again, as a
  // selection of several is (DECISIONS 2-D8).
  acquire: {
    group: "material",
    label: ({ item }) => acquireLabel(item),
    // A software item is never searched for a PDF (literature materials 4.5).
    shown: ({ item }) => needsPdf(item),
    act: (page, id, title) =>
      page.acquire({ kind: "literatures", ids: [id], label: `《${title}》` }),
  },
  // The reader's own upload (OperationDialog “补充 PDF”); dropping a PDF on
  // the row stays the shortcut. Once the automatic routes are spent it is
  // the paper's next step, so it leads.
  upload: {
    group: "material",
    label: "上传 PDF…",
    shown: ({ item }) => needsPdf(item),
    leads: ({ item }) => !!item.needs_manual_pdf,
    act: (page, id, title) =>
      page.operate({ ids: [id], kind: "upload", label: `《${title}》` }),
  },
  archive: {
    group: "material",
    label: "解析全文",
    shown: ({ item }) =>
      status(item) !== "READY" && status(item) !== "EXCLUDED",
    blocked: (item) =>
      status(item) === "UNREVIEWED"
        ? "尚无 PDF，无法解析全文"
        : status(item) === "ARCHIVING"
          ? "正在解析全文"
          : null,
    act: (page, id, title) =>
      page.operate({ ids: [id], kind: "archive", label: `《${title}》` }),
  },
  cite: {
    group: "material",
    label: "扩展引用…",
    act: (page, id) => page.cite([id]),
  },
  run: {
    group: "material",
    label: "运行算子…",
    blocked: (item) => runBlocked(item),
    act: (page, id, title) =>
      page.runOperator({
        scope: { kind: "literatures", ids: [id] },
        label: `《${title}》`,
      }),
  },
  // For reporting a problem (design core rule 8): the paper's record as the
  // preview read it, else read now; the row's own fields when it cannot be
  // read (what is at hand).
  diagnostics: {
    group: "report",
    label: "复制诊断信息",
    act: ({ api, queries, known, shell }, id) => {
      const row = known.get(id);
      const cached = queries.getQueryData<LiteratureDetail>(["literature", id]);
      const detail = cached
        ? Promise.resolve(cached)
        : queries
            .fetchQuery({
              queryKey: ["literature", id],
              queryFn: ({ signal }) => readLiterature(api, id, signal),
            })
            .catch(() => row);
      void detail
        .then((paper) => {
          if (!paper) throw new Error("文献已不在列表中");
          return copyText(paperDiagnostics(paper));
        })
        .then(() => shell.notify("已复制诊断信息"))
        .catch((error: unknown) => shell.notify(errorMessage(error)));
    },
  },
} satisfies Record<string, RowActionDefinition>;
export type RowActionName = keyof typeof ROW_ACTIONS;
const NAMES = Object.keys(ROW_ACTIONS) as RowActionName[];

/** The paper's menu: the row's own button and a right-click on it show it. */
export function rowMenuItems(
  item: LiteratureSearchItem,
  act: (kind: RowActionName) => void,
  /** The folder being shown, when there is one: the paper can leave it. */
  folder: string | null,
): MenuOption[] {
  const row = { item, folder },
    items: MenuOption[] = [];
  let group: RowActionDefinition["group"] | null = null;
  for (const id of ordered(row)) {
    const action: RowActionDefinition = ROW_ACTIONS[id];
    if (action.shown && !action.shown(row)) continue;
    const reason = action.blocked?.(item);
    items.push({
      id,
      label:
        typeof action.label === "string" ? action.label : action.label(row),
      ...(action.shortcut ? { shortcut: action.shortcut } : {}),
      ...(reason ? { disabled: true, description: reason } : {}),
      ...(group && group !== action.group ? { divider: true } : {}),
      onAction: () => act(id),
    });
    group = action.group;
  }
  return items;
}

/** The actions in menu order: one that leads goes first in its group. */
function ordered(row: Row): RowActionName[] {
  const leading = NAMES.filter((id) => {
    const action: RowActionDefinition = ROW_ACTIONS[id];
    return action.leads?.(row) === true;
  });
  if (!leading.length) return NAMES;
  const rest = NAMES.filter((id) => !leading.includes(id));
  for (const id of leading) {
    const first = rest.findIndex(
      (other) => ROW_ACTIONS[other].group === ROW_ACTIONS[id].group,
    );
    rest.splice(first < 0 ? rest.length : first, 0, id);
  }
  return rest;
}

/** No PDF yet and one to look for: a software item has none (literature materials 4.5). */
export const needsPdf = (item: LiteratureSearchItem) =>
  status(item) === "UNREVIEWED" && !item.software;
/** “获取 PDF”, or once the automatic routes found none, trying them again. */
export const acquireLabel = (item: LiteratureSearchItem) =>
  item.needs_manual_pdf ? "重新获取 PDF" : "获取 PDF";
/**
 * Why “运行算子” waits: an operator reads the proofread full text, so a
 * paper with only the unproofread one says it has that much (2-B2).
 */
export function runBlocked(item: LiteratureSearchItem): string | null {
  if (status(item) === "READY") return null;
  return item.text_level === "draft"
    ? "已有未校对的全文；运行算子需要已校对的全文"
    : "尚无全文，无法运行算子";
}
/** The same, as a gap of the chosen operator's scope (RunOperator). */
export const fullTextGap = (item: LiteratureSearchItem) =>
  item.text_level === "draft"
    ? "已有未校对的全文；本算子需要已校对的全文"
    : "尚无全文";

/** Inside a folder the default takes papers out of it; at the root they are only put in (D11). */
export const moveLabel = (folder: string | null | undefined) =>
  folder ? "移动…" : "放入文件夹…";
