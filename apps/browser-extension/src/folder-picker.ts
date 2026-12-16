import { folderTree, type Folder } from "./capture.js";

/**
 * “文件夹” (page specs “选文件夹”): a button with the current choice that
 * opens a panel in the popup, not the browser's own drop-down, which lays
 * a library's whole tree out at once. The panel has a search box, the
 * folders chosen last, “不放入文件夹” and the folder tree, folded; a
 * folder the paper is already in says “已在” after its name.
 *
 * It is one ARIA tree: rows are tree items (the recent ones and the search
 * results at the first level), and the search box is a combobox over it,
 * so the arrow keys move through the rows from either place.
 */
interface FolderPicker {
  element: HTMLElement;
  /** The chosen folder's ID; "" for none. */
  readonly value: string;
  /** The chosen folder's name; null for none. */
  readonly name: string | null;
}
const NONE = "不放入文件夹";

interface Row {
  id: string;
  folder: Folder | null;
  level: number;
  /** Search results and recent folders: the path to it. */
  path: string | null;
  /** A recent folder: the path comes first, the name after it. */
  recent: boolean;
  /** A row of the tree (or “不放入文件夹”), not a result or a recent one. */
  inTree: boolean;
  parent: string | null;
  children: boolean;
}

/** The folder list as a tree: parents, paths and which have children. */
function shape(folders: Folder[]) {
  const ordered = folderTree(folders);
  const byId = new Map(folders.map((f) => [f.folder_id, f]));
  // A folder whose parent is not in the list stands at the top level.
  const parentOf = (folder: Folder) =>
    folder.parent_id !== null && byId.has(folder.parent_id)
      ? folder.parent_id
      : null;
  const ancestors = (folder: Folder) => {
    const out: Folder[] = [];
    for (let id = parentOf(folder); id !== null; ) {
      const parent = byId.get(id);
      if (!parent) break;
      out.unshift(parent);
      id = parentOf(parent);
    }
    return out;
  };
  const path = (folder: Folder) =>
    ancestors(folder)
      .map((f) => f.name)
      .join(" › ") || null;
  const parents = new Set(
    folders.flatMap((f) => {
      const parent = parentOf(f);
      return parent === null ? [] : [parent];
    }),
  );
  return { ordered, byId, parentOf, ancestors, path, parents };
}
type Shape = ReturnType<typeof shape>;

/**
 * “已在：…” under the badge (page specs “已在库”): the folders the paper is
 * in, in tree order, each as its parents' path and its name; two named,
 * “等 n 个” for more. Folders not in the list are not named; none, no line.
 */
export function heldLine(
  folders: Folder[],
  held: readonly string[],
): string | null {
  const tree = shape(folders);
  const named = tree.ordered
    .filter(({ folder }) => held.includes(folder.folder_id))
    .map(({ folder }) =>
      [tree.path(folder), folder.name].filter(Boolean).join(" › "),
    );
  if (!named.length) return null;
  const more = named.length > 2 ? ` 等 ${named.length} 个` : "";
  return `已在：${named.slice(0, 2).join("、")}${more}`;
}

const row = (folder: Folder | null, extra: Partial<Row> = {}): Row => ({
  id: folder?.folder_id ?? "",
  folder,
  level: 1,
  path: null,
  recent: false,
  inTree: false,
  parent: null,
  children: false,
  ...extra,
});

/** The rows shown: search results, or the recent ones, none and the tree. */
function rowsFor(
  tree: Shape,
  query: string,
  recent: Folder[],
  expanded: Set<string>,
): Row[] {
  const wanted = query.trim().toLocaleLowerCase();
  if (wanted)
    return tree.ordered
      .filter(({ folder }) => folder.name.toLocaleLowerCase().includes(wanted))
      .map(({ folder }) => row(folder, { path: tree.path(folder) }));
  return [
    ...recent.map((folder) =>
      row(folder, { path: tree.path(folder), recent: true }),
    ),
    row(null, { inTree: true }),
    ...tree.ordered
      .filter(({ folder }) =>
        tree.ancestors(folder).every((a) => expanded.has(a.folder_id)),
      )
      .map(({ folder, depth }) =>
        row(folder, {
          level: depth + 1,
          inTree: true,
          parent: tree.parentOf(folder),
          children: tree.parents.has(folder.folder_id),
        }),
      ),
  ];
}

const span = (className: string, text = "") =>
  Object.assign(document.createElement("span"), {
    className,
    textContent: text,
  });

/** One row: ▸／▾ for a folder with children, its name, its path. */
function rowElement(
  r: Row,
  {
    id,
    chosen,
    active,
    open,
    held,
  }: {
    id: string;
    chosen: boolean;
    active: boolean;
    open: boolean;
    held: boolean;
  },
): HTMLElement {
  const item = document.createElement("div");
  item.id = id;
  item.className = "picker-row";
  item.setAttribute("role", "treeitem");
  item.setAttribute("aria-level", String(r.level));
  item.setAttribute("aria-selected", String(chosen));
  if (active) item.dataset.active = "";
  item.style.setProperty("--level", String(r.level - 1));
  const name = r.folder?.name ?? NONE;
  if (r.children) {
    item.setAttribute("aria-expanded", String(open));
    const twisty = span("picker-twisty", open ? "▾" : "▸");
    twisty.setAttribute("aria-hidden", "true");
    item.append(twisty);
  } else if (r.inTree) item.append(span("picker-twisty"));
  const text = span("picker-name");
  if (r.recent && r.path) {
    text.append(span("picker-path", `${r.path} › `), name);
    item.setAttribute("aria-label", `最近用过：${r.path} › ${name}`);
  } else {
    text.append(name);
    if (r.path) text.append(span("picker-path", ` · ${r.path}`));
  }
  item.append(text);
  if (held) {
    // Said to assistive technology apart from the name, which stays the folder's.
    const mark = span("picker-held", "已在");
    mark.setAttribute("aria-hidden", "true");
    item.setAttribute("aria-description", "已在");
    item.append(mark);
  }
  return item;
}

/**
 * `held`: the folders the paper is already in. `initial`: the choice to
 * start from; a folder no longer in the list is none.
 */
export function folderPicker(
  folders: Folder[],
  recentIds: string[],
  held: readonly string[],
  initial: string,
  onChange: () => void,
): FolderPicker {
  const tree = shape(folders);
  const recent = recentIds.flatMap((id) => {
    const folder = tree.byId.get(id);
    return folder ? [folder] : [];
  });
  const tops = tree.ordered.filter(({ depth }) => depth === 0);
  const expanded = new Set(
    tops.length === 1 ? [tops[0]!.folder.folder_id] : [],
  );
  const start = tree.byId.has(initial) ? initial : "";
  const state = { chosen: start, open: false, active: 0, rows: [] as Row[] };
  const uid = `folder-${Math.random().toString(36).slice(2, 8)}`;
  const { element, button, label, search, list } = skeleton(uid, start, tree);

  function render() {
    state.rows = rowsFor(tree, search.value, recent, expanded);
    const last = Math.max(state.rows.length - 1, 0);
    state.active = Math.min(Math.max(state.active, 0), last);
    const items = state.rows.map((r, index) => {
      const item = rowElement(r, {
        id: `${uid}-${index}`,
        chosen: r.id === state.chosen,
        active: index === state.active,
        open: expanded.has(r.id),
        held: held.includes(r.id),
      });
      item.addEventListener("click", (event) => {
        state.active = index;
        if (
          r.children &&
          event.target instanceof Element &&
          event.target.classList.contains("picker-twisty")
        )
          fold(r, !expanded.has(r.id));
        else choose(r.id);
      });
      return item;
    });
    const searching = search.value.trim() !== "";
    const recentCount = searching ? 0 : recent.length;
    const decor = (className: string, text = "") => {
      const part = Object.assign(document.createElement("div"), {
        className,
        textContent: text,
      });
      part.setAttribute("aria-hidden", "true");
      return part;
    };
    list.replaceChildren(
      ...(recentCount ? [decor("picker-heading", "最近用过")] : []),
      ...items.slice(0, recentCount),
      ...(searching ? [] : [decor("picker-rule")]),
      ...items.slice(recentCount),
      ...(searching && !items.length
        ? [decor("picker-empty", `没有名为“${search.value.trim()}”的文件夹`)]
        : []),
    );
    const current = items[state.active];
    for (const owner of [search, list])
      if (current) owner.setAttribute("aria-activedescendant", current.id);
      else owner.removeAttribute("aria-activedescendant");
    current?.scrollIntoView({ block: "nearest" });
  }
  function fold(r: Row, to: boolean) {
    if (to) expanded.add(r.id);
    else expanded.delete(r.id);
    render();
  }
  function choose(id: string) {
    state.chosen = id;
    label.textContent = tree.byId.get(id)?.name ?? NONE;
    close();
    onChange();
  }
  function open() {
    state.open = true;
    search.value = "";
    const folder = tree.byId.get(state.chosen);
    if (folder)
      for (const a of tree.ancestors(folder)) expanded.add(a.folder_id);
    element.querySelector<HTMLElement>(".picker-panel")!.hidden = false;
    button.setAttribute("aria-expanded", "true");
    // The current choice in view: in the tree, not among the recent ones.
    state.active = Math.max(
      rowsFor(tree, "", recent, expanded).findIndex(
        (r) => r.id === state.chosen && !r.recent,
      ),
      0,
    );
    render();
    search.focus();
  }
  function close() {
    if (!state.open) return;
    state.open = false;
    element.querySelector<HTMLElement>(".picker-panel")!.hidden = true;
    button.setAttribute("aria-expanded", "false");
    button.focus();
  }

  button.addEventListener("click", () => (state.open ? close() : open()));
  search.addEventListener("input", () => {
    state.active = 0;
    render();
  });
  const onKey = (event: KeyboardEvent) => {
    // While an input method composes (Chinese, say), its keys are its own:
    // Enter takes a candidate, it does not choose a folder. Chromium
    // reports some of those keys only by the key code 229.
    if (event.isComposing || event.keyCode === 229) return;
    // In the search box the left and right keys move the caret while
    // something is typed; in the tree, and with nothing typed, they fold.
    const folding = event.currentTarget === list || !search.value.trim();
    const done = keys(event.key, state, expanded, folding, {
      choose,
      close,
    });
    if (done === "ignored") return;
    event.preventDefault();
    event.stopPropagation();
    if (done === "moved") render();
  };
  search.addEventListener("keydown", onKey);
  list.addEventListener("keydown", onKey);
  // A click anywhere else folds it, the choice kept.
  document.addEventListener("mousedown", (event) => {
    if (
      state.open &&
      event.target instanceof Node &&
      !element.contains(event.target)
    )
      close();
  });
  return {
    element,
    get value() {
      return state.chosen;
    },
    get name() {
      return tree.byId.get(state.chosen)?.name ?? null;
    },
  };
}

/**
 * Up and down move among the rows shown, right opens, left folds or goes
 * up to the parent, Enter chooses, Esc closes with the choice kept.
 */
function keys(
  key: string,
  state: { active: number; rows: Row[] },
  expanded: Set<string>,
  folding: boolean,
  act: { choose(id: string): void; close(): void },
): "moved" | "acted" | "ignored" {
  const r = state.rows[state.active];
  switch (key) {
    case "ArrowDown":
      state.active = Math.min(state.active + 1, state.rows.length - 1);
      return "moved";
    case "ArrowUp":
      state.active = Math.max(state.active - 1, 0);
      return "moved";
    case "ArrowRight":
      if (!folding || !r?.children) return "ignored";
      expanded.add(r.id);
      return "moved";
    case "ArrowLeft": {
      if (!folding || !r) return "ignored";
      if (r.children && expanded.has(r.id)) {
        expanded.delete(r.id);
        return "moved";
      }
      const up = state.rows.findIndex((p) => p.inTree && p.id === r.parent);
      if (!r.inTree || r.parent === null || up < 0) return "ignored";
      state.active = up;
      return "moved";
    }
    case "Enter":
      if (r) act.choose(r.id);
      return "acted";
    case "Escape":
      act.close();
      return "acted";
    default:
      return "ignored";
  }
}

/** The button, the search box and the list, with their ARIA relations. */
function skeleton(uid: string, chosen: string, tree: Shape) {
  const button = document.createElement("button");
  button.type = "button";
  button.id = "folder";
  button.className = "picker-button";
  button.setAttribute("aria-haspopup", "tree");
  button.setAttribute("aria-expanded", "false");
  button.setAttribute("aria-controls", `${uid}-panel`);
  const label = span("", tree.byId.get(chosen)?.name ?? NONE);
  const caret = span("picker-caret", "▾");
  caret.setAttribute("aria-hidden", "true");
  button.append(label, caret);
  const search = document.createElement("input");
  search.type = "text";
  search.placeholder = "搜索文件夹";
  search.autocomplete = "off";
  search.setAttribute("role", "combobox");
  search.setAttribute("aria-label", "搜索文件夹");
  search.setAttribute("aria-expanded", "true");
  search.setAttribute("aria-controls", `${uid}-tree`);
  const list = document.createElement("div");
  list.id = `${uid}-tree`;
  list.tabIndex = -1;
  list.setAttribute("role", "tree");
  list.setAttribute("aria-label", "文件夹列表");
  const panel = document.createElement("div");
  panel.id = `${uid}-panel`;
  panel.className = "picker-panel";
  panel.hidden = true;
  panel.append(search, list);
  const element = document.createElement("div");
  element.className = "picker";
  element.append(button, panel);
  return { element, button, label, search, list };
}
