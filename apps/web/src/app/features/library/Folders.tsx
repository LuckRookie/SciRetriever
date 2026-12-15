import {
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type ReactNode,
} from "react";
import {
  useMutation,
  useQuery,
  useQueryClient,
  keepPreviousData,
} from "@tanstack/react-query";
import type { FolderNode, LibraryQuery } from "@sciretriever/contracts";
import {
  Button,
  Checkbox,
  ConfirmDialog,
  Dialog,
  Icon,
  IconButton,
  Menu,
  Select,
  TextField,
  useToast,
  type MenuOption,
} from "../../components/index.js";
import {
  ContextMenu,
  type ContextMenuRequest,
} from "../reader/input/ContextMenu.js";
import { useApi } from "../../data/query.js";
import { navigate, useUrlState } from "../../data/url.js";
import { preferences } from "../../data/preferences.js";
import { emptyQuery, readLibraryCounts } from "../../data/library.js";
import {
  exportFolders,
  listFolders,
  manageFolder,
  previewFolderDeletion,
} from "../../data/folders.js";
import { download } from "../../data/download.js";
import { useShell } from "../../shell/context.js";
import { errorMessage } from "../../strings.js";
import { useTrashCount } from "../../data/library-trash.js";

/** Drag payloads between library rows and the folder tree. */
export const LITERATURE_DRAG = "application/x-sciretriever-literature";
const FOLDER_DRAG = "application/x-sciretriever-folder";
const EXPANDED_KEY = "sciretriever:folders:expanded:v1";
/** The library row, the tree's root, folded away on this machine. */
const ROOT_FOLDED_KEY = "sciretriever:folders:root-folded:v1";
/** The opening timer's id for the library row, which has no folder id. */
const ROOT = "";

export function useFolders() {
  const api = useApi();
  return useQuery({
    queryKey: ["folders"],
    queryFn: ({ signal }) => listFolders(api, signal),
    enabled: api.kind === "workspace" && api.workspace.readiness === "ready",
  });
}
function children(items: readonly FolderNode[]) {
  const map = new Map<string | null, FolderNode[]>();
  for (const item of items) {
    const list = map.get(item.parent_id) ?? [];
    list.push(item);
    map.set(item.parent_id, list);
  }
  for (const list of map.values())
    list.sort(
      (a, b) =>
        a.position - b.position || a.folder_id.localeCompare(b.folder_id),
    );
  return map;
}
/** "Parent / Child" labels in tree order, for pickers and headings. */
export function folderPaths(items: readonly FolderNode[]) {
  const tree = children(items),
    paths: { id: string; label: string }[] = [];
  const visit = (parent: string | null, prefix: string) => {
    for (const node of tree.get(parent) ?? []) {
      const label = prefix ? `${prefix} / ${node.name}` : node.name;
      paths.push({ id: node.folder_id, label });
      visit(node.folder_id, label);
    }
  };
  visit(null, "");
  return paths;
}
/**
 * The folders a paper is in, as "Parent / Child" paths in tree order; ids the
 * tree no longer holds are left out. Empty while the tree is read.
 */
export function usePaperFolders(ids: readonly string[] | undefined) {
  const folders = useFolders();
  if (!ids?.length || !folders.data) return [];
  const member = new Set(ids);
  return folderPaths(folders.data.items).filter((path) => member.has(path.id));
}
/** Folder scope replaces the filters: a folder shows its own papers. */
export function scopeQuery(
  scope: Pick<LibraryQuery, "folder" | "recently_opened" | "deleted">,
): LibraryQuery {
  // Absent keys keep plain library URLs and snapshot definitions unchanged.
  return {
    ...emptyQuery(),
    ...(scope.folder ? { folder: scope.folder } : {}),
    ...(scope.recently_opened ? { recently_opened: true } : {}),
    ...(scope.deleted ? { deleted: true } : {}),
  };
}
/** The same filters without a folder, "recently read" or 最近删除 scope. */
export function withoutScope(query: LibraryQuery): LibraryQuery {
  const rest: { -readonly [K in keyof LibraryQuery]: LibraryQuery[K] } = {
    ...query,
  };
  delete rest.folder;
  delete rest.recently_opened;
  delete rest.deleted;
  return rest;
}
function openScope(
  scope: Pick<LibraryQuery, "folder" | "recently_opened" | "deleted">,
) {
  // Each working set opens in its own default order (page specs “文献库”).
  navigate(
    {
      view: "lib",
      literature: null,
      query: JSON.stringify(scopeQuery(scope)),
      sort: null,
    },
    { clearSource: true },
  );
}
/** The papers read in the last 30 days, the last opened first. */
export function openRecent() {
  openScope({ recently_opened: true });
}
/** 最近删除, opened as a folder is (page specs “最近删除”). */
export function openTrash() {
  openScope({ deleted: true });
}
/** The library limited to one intake batch, newest intake first. */
export function openBatch(id: string) {
  navigate(
    {
      view: "lib",
      literature: null,
      query: JSON.stringify({ ...emptyQuery(), intake_batch_ids: [id] }),
      sort: null,
    },
    { clearSource: true },
  );
}
/**
 * The sidebar's way into 最近删除, after the folders; shown only while it
 * holds something, or while it is open, so an untouched library carries no
 * empty bin. Opened like a folder (page specs “最近删除”).
 */
function TrashEntry({ onNavigate }: { onNavigate: () => void }) {
  const route = useUrlState();
  const count = useTrashCount();
  const current = route.section === "lib" && !!route.query.deleted;
  const papers = count.data?.papers ?? 0,
    removed = count.data?.attachments ?? 0;
  if (!papers && !removed && !current) return null;
  return (
    <Button
      variant="text"
      className="folder-open folder-trash"
      aria-current={current ? "page" : false}
      icon={<Icon name="trash" />}
      onPress={() => {
        openTrash();
        onNavigate();
      }}
    >
      <span className="folder-name">最近删除</span>
      {/* The deleted papers; removed attachments alone carry no number. */}
      <span className="navigation-count">
        {papers ? papers.toLocaleString() : ""}
      </span>
    </Button>
  );
}
/** The library scoped to one folder, as clicking it in the tree does. */
export function openFolder(id: string) {
  openScope({ folder: { id, include_descendants: true } });
}
function dragKind(event: DragEvent) {
  const types = event.dataTransfer.types;
  return types.includes(LITERATURE_DRAG)
    ? "literature"
    : types.includes(FOLDER_DRAG)
      ? "folder"
      : null;
}

/** The sidebar's library entry, drawn as the root of the folder tree. */
export interface LibraryRoot {
  /** The library page with no folder, batch or “recently read” scope. */
  readonly current: boolean;
  /** The collected papers' count, as the sidebar writes it. */
  readonly count: ReactNode;
  readonly open: () => void;
}

/**
 * The sidebar's upper part (page specs “侧栏”): 最近读过, then the library as
 * the root of the folder tree with the top-level folders indented under it,
 * then 最近删除 at the library's level. The root is only a look: opening it
 * lists every paper, as the library entry always did.
 */
export function LibraryFolders({
  library,
  onNavigate,
}: {
  library: LibraryRoot;
  onNavigate: () => void;
}) {
  const api = useApi(),
    route = useUrlState(),
    shell = useShell(),
    queries = useQueryClient();
  const folders = useFolders();
  const counts = useQuery({
    queryKey: ["library", "counts", emptyQuery()],
    queryFn: ({ signal }) => readLibraryCounts(api, emptyQuery(), signal),
    enabled: api.workspace.readiness === "ready",
    placeholderData: keepPreviousData,
  });
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => {
    try {
      const values: unknown = JSON.parse(
        preferences.read(EXPANDED_KEY) ?? "[]",
      );
      return new Set(
        Array.isArray(values)
          ? values.filter((v): v is string => typeof v === "string")
          : [],
      );
    } catch {
      return new Set();
    }
  });
  const [folded, setFolded] = useState(
    () => preferences.read(ROOT_FOLDED_KEY) === "1",
  );
  const fold = (value: boolean) => {
    setFolded(value);
    if (value) preferences.write(ROOT_FOLDED_KEY, "1");
    else preferences.remove(ROOT_FOLDED_KEY);
  };
  const [editing, setEditing] = useState<{
    parent: string | null;
    folder?: FolderNode;
  } | null>(null);
  const [name, setName] = useState("");
  const [removing, setRemoving] = useState<FolderNode | null>(null);
  const [rowMenu, setRowMenu] = useState<ContextMenuRequest | null>(null);
  const [target, setTarget] = useState<string | null | undefined>(undefined);
  const [landed, setLanded] = useState<string | null>(null);
  const toast = useToast();
  // A collapsed folder held under a drag opens, so nested folders are reachable.
  const opening = useRef<{
    id: string;
    timer: ReturnType<typeof setTimeout>;
  } | null>(null);
  const stopOpening = () => {
    if (opening.current) clearTimeout(opening.current.timer);
    opening.current = null;
  };
  useEffect(() => {
    if (!landed) return;
    const timer = setTimeout(() => setLanded(null), 900);
    return () => clearTimeout(timer);
  }, [landed]);
  useEffect(() => stopOpening, []);
  const manage = useMutation({
    mutationFn: (command: unknown) => manageFolder(api, command),
    onSuccess: () => {
      void queries.invalidateQueries({ queryKey: ["folders"] });
      void queries.invalidateQueries({ queryKey: ["library"] });
    },
    onError: (error) => shell.notify(errorMessage(error)),
  });
  const impact = useQuery({
    queryKey: ["folders", "delete-preview", removing?.folder_id],
    queryFn: ({ signal }) =>
      previewFolderDeletion(api, removing!.folder_id, signal),
    enabled: removing !== null,
  });
  const items = folders.data?.items ?? [];
  const tree = children(items);
  const current = route.section === "lib" ? route.query.folder?.id : undefined;
  const toggle = (id: string, open: boolean) => {
    const next = new Set(expanded);
    if (open) next.add(id);
    else next.delete(id);
    setExpanded(next);
    preferences.write(EXPANDED_KEY, JSON.stringify([...next]));
  };
  const open = (node: FolderNode) => {
    openFolder(node.folder_id);
    onNavigate();
  };
  const move = (id: string, parent: string | null, position: number) =>
    manage.mutate({
      operation: "move",
      request: { folder_id: id, parent_id: parent, position },
    });
  const dragOver = (id: string | null) => (event: DragEvent) => {
    const kind = dragKind(event);
    if (!kind) return;
    // A folded library opens under a held paper too, so its folders can be
    // reached; the paper itself is not taken by the library row.
    if (id === null && folded && opening.current?.id !== ROOT) {
      stopOpening();
      opening.current = {
        id: ROOT,
        timer: setTimeout(() => fold(false), 650),
      };
    }
    if (kind === "literature" && id === null) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = kind === "literature" ? "copy" : "move";
    setTarget(id);
    if (
      id &&
      opening.current?.id !== id &&
      (tree.get(id)?.length ?? 0) > 0 &&
      !expanded.has(id)
    ) {
      stopOpening();
      opening.current = { id, timer: setTimeout(() => toggle(id, true), 650) };
    }
  };
  const leave = (event: DragEvent) => {
    // Moving between a row's own children is not leaving it.
    if (event.currentTarget.contains(event.relatedTarget as Node | null))
      return;
    setTarget(undefined);
    stopOpening();
  };
  const drop = (id: string | null) => (event: DragEvent) => {
    event.preventDefault();
    setTarget(undefined);
    stopOpening();
    const papers = event.dataTransfer.getData(LITERATURE_DRAG),
      folder = event.dataTransfer.getData(FOLDER_DRAG);
    if (papers && id) {
      const ids = (JSON.parse(papers) as unknown[]).filter(
        (v): v is string => typeof v === "string",
      );
      const label = items.find((item) => item.folder_id === id)?.name ?? "";
      if (ids.length)
        manage.mutate(
          {
            operation: "add",
            request: { folder_id: id, literature_ids: ids.slice(0, 1000) },
          },
          {
            onSuccess: (result) => {
              const added = "changed_ids" in result ? result.changed_ids : [];
              setLanded(id);
              if (!added.length) {
                toast(`所选文献已在「${label}」中`);
                return;
              }
              toast({
                message: `已放入「${label}」：新增 ${added.length.toLocaleString()} 篇`,
                action: {
                  label: "撤销",
                  onPress: () =>
                    manage.mutate(
                      {
                        operation: "remove",
                        request: { folder_id: id, literature_ids: added },
                      },
                      {
                        onSuccess: () =>
                          toast(
                            `已撤销，${added.length.toLocaleString()} 篇移出「${label}」`,
                          ),
                      },
                    ),
                },
              });
            },
          },
        );
    } else if (
      folder &&
      folder !== id &&
      // Already at the top level: the library row has nothing to do.
      !(
        id === null &&
        items.find((node) => node.folder_id === folder)?.parent_id === null
      )
    ) {
      move(folder, id, tree.get(id)?.length ?? 0);
      if (id) toggle(id, true);
    }
  };
  // One folder's actions: the same list behind the row's “⋯” button and
  // behind a right-click on the row.
  const folderItems = (node: FolderNode): MenuOption[] => {
    const siblings = tree.get(node.parent_id) ?? [],
      index = siblings.findIndex((item) => item.folder_id === node.folder_id);
    return [
      {
        id: "create",
        label: "新建子文件夹…",
        onAction: () => {
          setName("");
          setEditing({ parent: node.folder_id });
        },
      },
      {
        id: "rename",
        label: "重命名…",
        onAction: () => {
          setName(node.name);
          setEditing({ parent: node.parent_id, folder: node });
        },
      },
      {
        id: "up",
        label: "上移",
        disabled: index <= 0,
        onAction: () => move(node.folder_id, node.parent_id, index - 1),
      },
      {
        id: "down",
        label: "下移",
        disabled: index === siblings.length - 1,
        onAction: () => move(node.folder_id, node.parent_id, index + 1),
      },
      {
        id: "top",
        label: "移到顶层",
        disabled: node.parent_id === null,
        onAction: () => move(node.folder_id, null, tree.get(null)?.length ?? 0),
      },
      {
        id: "delete",
        label: "删除文件夹…",
        divider: true,
        onAction: () => setRemoving(node),
      },
    ];
  };
  const openRowMenu = (
    node: FolderNode,
    x: number,
    y: number,
    keyboard: boolean,
  ) =>
    setRowMenu({
      x,
      y,
      keyboard,
      label: `文件夹操作：${node.name}`,
      items: folderItems(node),
    });
  const level = (parent: string | null, depth: number) => (
    <ul className="folder-tree">
      {(tree.get(parent) ?? []).map((node) => {
        const nested = (tree.get(node.folder_id) ?? []).length > 0,
          isOpen = expanded.has(node.folder_id);
        return (
          <li key={node.folder_id} title={node.name}>
            <div
              className="folder-row"
              style={{
                paddingInlineStart: `calc(var(--space-2) + ${depth * 14}px)`,
              }}
              data-folder-id={node.folder_id}
              data-current={current === node.folder_id || undefined}
              data-drop={target === node.folder_id || undefined}
              data-landed={landed === node.folder_id || undefined}
              // Right-click opens the folder's menu; Shift keeps the browser's own.
              onContextMenu={(event) => {
                if (event.shiftKey) return;
                event.preventDefault();
                openRowMenu(node, event.clientX, event.clientY, false);
              }}
              onKeyDown={(event) => {
                if (
                  event.key !== "ContextMenu" &&
                  !(event.shiftKey && event.key === "F10")
                )
                  return;
                event.preventDefault();
                const box = event.currentTarget.getBoundingClientRect();
                openRowMenu(node, box.left + 8, box.bottom + 4, true);
              }}
              draggable
              onDragStart={(event) => {
                event.dataTransfer.setData(FOLDER_DRAG, node.folder_id);
                event.dataTransfer.effectAllowed = "move";
              }}
              onDragOver={dragOver(node.folder_id)}
              onDragLeave={leave}
              onDrop={drop(node.folder_id)}
            >
              {nested ? (
                <IconButton
                  className="folder-toggle"
                  size="inline"
                  variant="text"
                  aria-label={`${isOpen ? "收起" : "展开"} ${node.name}`}
                  aria-expanded={isOpen}
                  data-open={isOpen || undefined}
                  icon={<Icon name="chevron" />}
                  onPress={() => toggle(node.folder_id, !isOpen)}
                />
              ) : (
                <span className="folder-toggle" aria-hidden="true" />
              )}
              <Button
                variant="text"
                className="folder-open"
                aria-current={current === node.folder_id ? "page" : false}
                onPress={() => open(node)}
              >
                <span className="folder-name">{node.name}</span>
                <span
                  className="navigation-count"
                  // An empty folder's 0 is quieter than its name.
                  data-zero={node.total_count === 0 || undefined}
                >
                  {node.total_count.toLocaleString()}
                </span>
              </Button>
              <Menu
                iconOnly
                className="folder-menu"
                label={`文件夹操作：${node.name}`}
                items={folderItems(node)}
              />
            </div>
            {nested && isOpen ? level(node.folder_id, depth + 1) : null}
          </li>
        );
      })}
    </ul>
  );
  // User organization 9.5: the whole tree and its members, written by the
  // service; a failure says so and nothing is saved.
  const exporting = useMutation({
    mutationFn: () => exportFolders(api),
    onSuccess: (blob) => download(blob, "sciretriever-folders.json"),
    onError: (error) => shell.notify(`导出分组失败：${errorMessage(error)}`),
  });
  const recent = route.section === "lib" && route.query.recently_opened;
  const topLevel = tree.get(null) ?? [];
  return (
    <div
      className="folder-navigation"
      role="group"
      aria-label="文献文件夹"
      onDragOver={(event) => {
        // Dropping a folder on empty tree space moves it to the top level.
        if (event.target === event.currentTarget) dragOver(null)(event);
      }}
      onDrop={(event) => {
        if (event.target === event.currentTarget) drop(null)(event);
      }}
    >
      <Button
        variant="text"
        className="folder-open folder-recent"
        aria-current={recent ? "page" : false}
        icon={<Icon name="clock" />}
        onPress={() => {
          openRecent();
          onNavigate();
        }}
      >
        <span className="folder-name">最近读过</span>
        <span className="navigation-count">
          {counts.data?.recently_opened.toLocaleString() ?? ""}
        </span>
      </Button>
      {/* The library row, the tree's root. A folder dropped here goes to the
          top level; files dropped here go into the library and no folder
          (FileDrop reads data-library-root); a paper row does nothing. */}
      <div
        className="folder-row folder-root"
        data-library-root=""
        data-current={library.current || undefined}
        data-drop={target === null || undefined}
        onDragOver={dragOver(null)}
        onDragLeave={leave}
        onDrop={drop(null)}
      >
        <IconButton
          className="folder-toggle"
          size="inline"
          variant="text"
          aria-label={`${folded ? "展开" : "收起"} 文献库`}
          aria-expanded={!folded}
          data-open={!folded || undefined}
          icon={<Icon name="chevron" />}
          onPress={() => fold(!folded)}
        />
        <Button
          variant="text"
          className="folder-open"
          aria-current={library.current ? "page" : false}
          onPress={library.open}
        >
          <span className="folder-name">文献库</span>
          <span className="navigation-count">{library.count}</span>
        </Button>
        <IconButton
          size="inline"
          variant="text"
          className="folder-create"
          aria-label="新建文件夹"
          icon={<Icon name="plus" />}
          onPress={() => {
            setName("");
            setEditing({ parent: null });
          }}
        />
        <Menu
          iconOnly
          className="folder-menu"
          label="文件夹操作：文献库"
          items={[
            {
              id: "export",
              label: exporting.isPending ? "正在导出分组…" : "导出分组",
              disabled: exporting.isPending,
              onAction: () => exporting.mutate(),
            },
          ]}
        />
      </div>
      {folded ? null : folders.isError ? (
        <Button
          variant="text"
          className="folder-retry"
          onPress={() => void folders.refetch()}
        >
          文件夹读取失败，重试
        </Button>
      ) : folders.data && !topLevel.length ? (
        <p className="folder-empty">尚无文件夹。可新建文件夹，并将文献拖入。</p>
      ) : (
        level(null, 1)
      )}
      <TrashEntry onNavigate={onNavigate} />
      <Dialog
        title={editing?.folder ? "重命名文件夹" : "新建文件夹"}
        isOpen={editing !== null}
        onOpenChange={(value) => {
          if (!value) setEditing(null);
        }}
        footer={
          <Button
            variant="primary"
            isPending={manage.isPending}
            disabledReason={name.trim() ? undefined : "请输入文件夹名称。"}
            onPress={() =>
              manage.mutate(
                editing?.folder
                  ? {
                      operation: "rename",
                      request: {
                        folder_id: editing.folder.folder_id,
                        name: name.trim(),
                      },
                    }
                  : {
                      operation: "create",
                      request: {
                        parent_id: editing?.parent ?? null,
                        name: name.trim(),
                        position: null,
                      },
                    },
                {
                  onSuccess: () => {
                    if (editing?.parent) toggle(editing.parent, true);
                    // A new top-level folder shows under a folded library.
                    else if (!editing?.folder) fold(false);
                    setEditing(null);
                  },
                },
              )
            }
          >
            {editing?.folder ? "保存" : "创建"}
          </Button>
        }
      >
        {editing?.parent && !editing.folder ? (
          <p>
            放在「
            {items.find((item) => item.folder_id === editing.parent)?.name}
            」下。
          </p>
        ) : null}
        <TextField label="文件夹名称" value={name} onChange={setName} />
      </Dialog>
      <ContextMenu
        request={rowMenu}
        onClose={() => setRowMenu(null)}
        onRetarget={(event, element) => {
          const id = element?.closest<HTMLElement>(
              ".folder-row[data-folder-id]",
            )?.dataset.folderId,
            node = items.find((item) => item.folder_id === id);
          if (node) openRowMenu(node, event.clientX, event.clientY, false);
          else setRowMenu(null);
        }}
      />
      <ConfirmDialog
        title="删除文件夹"
        isOpen={removing !== null}
        onOpenChange={(value) => {
          if (!value) setRemoving(null);
        }}
        confirmLabel="删除文件夹"
        isPending={manage.isPending}
        description={
          impact.isPending ? (
            <p role="status">正在统计受影响的文件夹与文献…</p>
          ) : impact.isError ? (
            <p>{errorMessage(impact.error)}</p>
          ) : (
            <p>
              将删除「{removing?.name}」
              {impact.data!.descendant_count
                ? `及其 ${impact.data!.descendant_count} 个子文件夹`
                : ""}
              。其中的 {impact.data!.literature_count.toLocaleString()}{" "}
              篇文献仅移出上述文件夹，文献本身不会删除。
            </p>
          )
        }
        onConfirm={() => {
          const node = removing!;
          manage.mutate(
            { operation: "delete", request: { folder_id: node.folder_id } },
            {
              onSuccess: () => {
                setRemoving(null);
                // Leave a folder view that no longer exists.
                const gone = (id: string): boolean =>
                  id === current ||
                  (tree.get(id) ?? []).some((child) => gone(child.folder_id));
                if (current && gone(node.folder_id)) openScope({});
              },
            },
          );
        }}
      />
    </div>
  );
}

/**
 * Pick or create a folder, then put the given papers in it. Opened from a
 * folder (`from`), it moves them: they leave that folder unless the reader
 * keeps them there. A paper never leaves the library this way.
 */
export function MoveToFolderDialog({
  ids,
  from,
  onClose,
}: {
  ids: readonly string[];
  from?: { id: string; label: string } | null;
  onClose: () => void;
}) {
  const api = useApi(),
    shell = useShell(),
    queries = useQueryClient();
  const folders = useFolders();
  const paths = folderPaths(folders.data?.items ?? []);
  const [chosen, setChosen] = useState("");
  const [created, setCreated] = useState("");
  const [keep, setKeep] = useState(false);
  const same = !!from && chosen === from.id && !created.trim();
  const move = useMutation({
    mutationFn: async () => {
      let id = chosen;
      if (created.trim()) {
        const node = await manageFolder(api, {
          operation: "create",
          request: {
            parent_id: chosen || null,
            name: created.trim(),
            position: null,
          },
        });
        id = "folder_id" in node ? node.folder_id : "";
      }
      const result = await manageFolder(api, {
        operation: "add",
        request: { folder_id: id, literature_ids: ids },
      });
      const leaves = !!from && !keep && id !== from.id;
      if (leaves)
        await manageFolder(api, {
          operation: "remove",
          request: { folder_id: from.id, literature_ids: ids },
        });
      return {
        name:
          created.trim() ||
          paths.find((path) => path.id === id)?.label ||
          "文件夹",
        changed: "changed" in result ? result.changed : 0,
        leaves,
      };
    },
    // Even a failure may have changed one of the two folders.
    onSettled: () => {
      void queries.invalidateQueries({ queryKey: ["folders"] });
      void queries.invalidateQueries({ queryKey: ["library"] });
    },
    onSuccess: ({ name, changed, leaves }) => {
      if (leaves) shell.setSelected(new Set());
      shell.notify(
        leaves
          ? `已移动 ${ids.length.toLocaleString()} 篇文献到「${name}」`
          : `已放入「${name}」：新增 ${changed.toLocaleString()} 篇`,
      );
      onClose();
    },
  });
  return (
    <Dialog
      title={from ? "移动到文件夹" : "放入文件夹"}
      isOpen
      onOpenChange={(value) => {
        if (!value) onClose();
      }}
      footer={
        <Button
          variant="primary"
          isPending={move.isPending}
          disabledReason={
            same
              ? "所选文献已在此文件夹中。"
              : chosen || created.trim()
                ? undefined
                : "请选择或新建一个文件夹。"
          }
          onPress={() => move.mutate()}
        >
          {from && !keep ? "移动" : "放入"}
        </Button>
      }
    >
      <p>
        {from
          ? `将已选的 ${ids.length.toLocaleString()} 篇文献从「${from.label}」移动到另一个文件夹。`
          : `将已选的 ${ids.length.toLocaleString()} 篇文献放入文件夹。它们仍在文献库中。`}
      </p>
      <Select
        label="文件夹"
        value={chosen}
        onChange={setChosen}
        placeholder={paths.length ? "请选择" : "尚无文件夹"}
        options={paths.map((path) => ({ value: path.id, label: path.label }))}
      />
      <TextField
        label={chosen ? "或在其中新建子文件夹" : "或新建文件夹"}
        value={created}
        onChange={setCreated}
      />
      {from ? (
        <Checkbox isSelected={keep} onChange={setKeep}>
          同时保留在「{from.label}」里
        </Checkbox>
      ) : null}
      {move.isError ? (
        <p className="ui-error-text" role="alert">
          {errorMessage(move.error)}
        </p>
      ) : null}
    </Dialog>
  );
}
