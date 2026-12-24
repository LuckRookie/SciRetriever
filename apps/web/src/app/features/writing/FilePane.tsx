import { useRef, useState, type DragEvent as ReactDragEvent } from "react";
import {
  WRITING_TEXT_EXTENSIONS,
  writingPath,
  type WritingFileOperation,
  type WritingManuscript,
} from "@sciretriever/contracts";
import {
  Icon,
  Menu,
  useToast,
  type MenuOption,
} from "../../components/index.js";
import { changeFiles, uploadFile } from "../../data/writing.js";
import { errorMessage } from "../../strings.js";
import {
  ContextMenu,
  type ContextMenuRequest,
} from "../reader/input/ContextMenu.js";
import { DeletedFiles, useRestoreFiles } from "./DeletedFiles.js";
import type { Heading } from "./latex.js";
import { NameDialog } from "./NameDialog.js";
import type { DocFile } from "./session.js";

const IMAGE = /\.(?:png|jpe?g|gif|webp|svg|pdf|eps|tiff?|bmp)$/iu;
const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const folderOf = (path: string) => path.slice(0, path.lastIndexOf("/") + 1);

type Row =
  | { readonly folder: string; readonly depth: number }
  | { readonly file: DocFile; readonly depth: number };
/** The files as a tree: in each folder the files, then its folders (`folded` ones shut). */
function treeRows(files: readonly DocFile[], folded: ReadonlySet<string>) {
  const rows: Row[] = [];
  const walk = (folder: string, depth: number) => {
    const inside = files.filter((file) => file.path.startsWith(folder));
    for (const file of inside
      .filter((one) => folderOf(one.path) === folder)
      // What is written first, then figures and the rest.
      .sort(
        (a, b) =>
          Number(a.kind !== "text") - Number(b.kind !== "text") ||
          Number(!/\.tex$/iu.test(a.path)) - Number(!/\.tex$/iu.test(b.path)) ||
          a.path.localeCompare(b.path),
      ))
      rows.push({ file, depth });
    for (const name of [
      ...new Set(
        inside.flatMap(({ path }) => {
          const [head, ...rest] = path.slice(folder.length).split("/");
          return rest.length ? [head!] : [];
        }),
      ),
    ].sort((a, b) => a.localeCompare(b))) {
      const path = `${folder}${name}/`;
      rows.push({ folder: path, depth });
      if (!folded.has(path)) walk(path, depth + 1);
    }
  };
  walk("", 0);
  return rows;
}

type Asking =
  | { readonly kind: "file"; readonly folder: string }
  | { readonly kind: "folder"; readonly folder: string }
  | { readonly kind: "rename"; readonly file: DocFile }
  | { readonly kind: "rename-folder"; readonly folder: string };

const addingOptions = (
  folder: string,
  ask: (asking: Asking) => void,
  choose: (folder: string) => void,
): MenuOption[] => [
  {
    id: "file",
    label: "新建文本文件…",
    onAction: () => ask({ kind: "file", folder }),
  },
  {
    id: "folder",
    label: "新建文件夹…",
    onAction: () => ask({ kind: "folder", folder }),
  },
  { id: "upload", label: "上传文件…", onAction: () => choose(folder) },
];
function rowOptions(
  row: Row,
  mainFile: string | null,
  adding: (folder: string) => MenuOption[],
  ask: (asking: Asking) => void,
  onMain: (id: string) => void,
  onDelete: (row: Row) => void,
): MenuOption[] {
  return "folder" in row
    ? [
        ...adding(row.folder),
        {
          id: "rename",
          label: "改名…",
          divider: true,
          onAction: () => ask({ kind: "rename-folder", folder: row.folder }),
        },
        {
          id: "delete",
          label: "删除",
          onAction: () => onDelete(row),
        },
      ]
    : [
        ...(/\.tex$/iu.test(row.file.path) && row.file.id !== mainFile
          ? [
              {
                id: "main",
                label: "设为主文件",
                onAction: () => onMain(row.file.id),
              },
            ]
          : []),
        {
          id: "rename",
          label: "改名…",
          onAction: () => ask({ kind: "rename", file: row.file }),
        },
        {
          id: "delete",
          label: "删除",
          divider: true,
          onAction: () => onDelete(row),
        },
      ];
}

interface Reader {
  readonly name: string;
  readonly colour: number;
}
function FileRow({
  row,
  shut,
  current,
  main,
  over,
  readers,
  options,
  onPress,
  onMenu,
}: {
  row: Row;
  /** A folder that is folded. */
  shut: boolean;
  current: boolean;
  main: boolean;
  /** A file dragged in would be put here. */
  over: boolean;
  /** The other people who look at it now. */
  readers: readonly Reader[];
  /** Left out where the manuscript can only be read. */
  options?: () => MenuOption[];
  onPress: () => void;
  onMenu: (request: ContextMenuRequest) => void;
}) {
  const folder = "folder" in row ? row.folder : null,
    path = "folder" in row ? row.folder.slice(0, -1) : row.file.path;
  return (
    <li
      className="writing-file"
      data-current={current || undefined}
      data-main={main || undefined}
      data-folder={folder ?? folderOf(path)}
      data-over={over || undefined}
      style={{ paddingInlineStart: 8 + row.depth * 20 }}
      onContextMenu={(event) => {
        if (event.shiftKey || !options) return;
        event.preventDefault();
        onMenu({
          x: event.clientX,
          y: event.clientY,
          keyboard: false,
          label: nameOf(path),
          items: options(),
        });
      }}
    >
      <button
        type="button"
        title={main ? `${path}（主文件）` : path}
        aria-current={current ? "true" : undefined}
        aria-expanded={folder ? !shut : undefined}
        onClick={onPress}
      >
        <Icon name={folder ? "folder" : IMAGE.test(path) ? "image" : "file"} />
        <span>{nameOf(path)}</span>
      </button>
      {readers.length ? (
        <span
          className="writing-readers"
          role="img"
          aria-label={`${readers.map(({ name }) => name).join("、")}正在看`}
          title={`${readers.map(({ name }) => name).join("、")}正在看`}
        >
          {readers.slice(0, 3).map(({ name, colour }) => (
            <i key={name} data-person={colour} />
          ))}
        </span>
      ) : null}
      {options ? (
        <Menu label={`${nameOf(path)}的操作`} iconOnly items={options()} />
      ) : null}
    </li>
  );
}

function Outline({
  list,
  section,
  onHeading,
}: {
  list: readonly Heading[];
  section: number;
  onHeading: (heading: Heading) => void;
}) {
  if (!list.length) return null;
  return (
    <>
      <h2>大纲</h2>
      <ul aria-label="大纲">
        {list.map((heading, i) => (
          <li
            key={`${i}:${heading.title}`}
            className="writing-file"
            data-current={i === section || undefined}
          >
            <button
              type="button"
              title={heading.title}
              aria-current={i === section ? "location" : undefined}
              style={{ paddingInlineStart: 8 + heading.level * 16 }}
              onClick={() => onHeading(heading)}
            >
              <span>{heading.title}</span>
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}

function useUpload(
  manuscriptId: string,
  onOpen: (file: { path: string }) => void,
) {
  const toast = useToast();
  return async (list: Iterable<File>, folder: string) => {
    let sent: string | null = null,
      count = 0;
    for (const file of list)
      try {
        sent = (await uploadFile(manuscriptId, folder + file.name, file)).path;
        count++;
      } catch (error) {
        toast(`“${file.name}”没有上传：${errorMessage(error)}`);
      }
    if (count === 1 && sent) onOpen({ path: sent });
    else if (count) toast(`已上传 ${count} 个文件`);
  };
}

/** Deleting a file or a folder at once, with the way back in what is said of it. */
function useRemoval(manuscriptId: string, files: readonly DocFile[]) {
  const toast = useToast();
  const { restore, dialog } = useRestoreFiles(manuscriptId);
  const remove = async (row: Row) => {
    const folder = "folder" in row ? row.folder : null,
      gone = files.filter((file) =>
        "folder" in row ? file.path.startsWith(row.folder) : file === row.file,
      );
    try {
      await changeFiles(
        manuscriptId,
        "folder" in row
          ? { operation: "delete-folder", path: row.folder.slice(0, -1) }
          : { operation: "delete", file_id: row.file.id },
      );
      toast({
        message: folder
          ? `已删除 ${folder.slice(0, -1)} 和里面的 ${gone.length} 个文件`
          : `已删除 ${gone[0]!.path}`,
        action: {
          label: "撤销",
          onPress: () =>
            void restore(gone.map(({ id, path }) => ({ file_id: id, path }))),
        },
      });
    } catch (error) {
      toast(`没有删除：${errorMessage(error)}`);
    }
  };
  return { remove, restore, dialog };
}

/** 文件 and 大纲 (page specs “稿件页”). */
export function FilePane({
  manuscriptId,
  files,
  deleted,
  readersOf,
  mainFile,
  current,
  readOnly,
  outline,
  section,
  onOpen,
  onMain,
  onHeading,
}: {
  manuscriptId: string;
  files: readonly DocFile[];
  deleted: WritingManuscript["deleted_files"];
  readersOf: (fileId: string) => readonly Reader[];
  mainFile: string | null;
  current: string | null;
  readOnly: boolean;
  outline: readonly Heading[];
  /** The heading the cursor is under. */
  section: number;
  /** An open file, by its path when it was only just made. */
  onOpen: (file: { id?: string; path: string }) => void;
  onMain: (id: string) => void;
  onHeading: (heading: Heading) => void;
}) {
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set()),
    [asking, setAsking] = useState<Asking | null>(null),
    [menu, setMenu] = useState<ContextMenuRequest | null>(null),
    [over, setOver] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement>(null),
    into = useRef("");
  const change = (operation: WritingFileOperation) =>
    changeFiles(manuscriptId, operation);
  const upload = useUpload(manuscriptId, onOpen);
  const choose = (folder: string) => {
    into.current = folder;
    picker.current?.click();
  };
  const adding = (folder: string) => addingOptions(folder, setAsking, choose);
  const { remove, restore, dialog } = useRemoval(manuscriptId, files);
  const options = (row: Row) =>
    rowOptions(
      row,
      mainFile,
      adding,
      setAsking,
      onMain,
      (gone) => void remove(gone),
    );
  const drop = {
    "data-own-drop": "",
    onDragOver: (event: ReactDragEvent) => {
      if (readOnly || !event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      setOver(
        (event.target as Element).closest<HTMLElement>("[data-folder]")?.dataset
          .folder ?? "",
      );
    },
    onDragLeave: (event: ReactDragEvent<HTMLElement>) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null))
        setOver(null);
    },
    onDrop: (event: ReactDragEvent) => {
      event.preventDefault();
      setOver(null);
      if (!readOnly) void upload([...event.dataTransfer.files], over ?? "");
    },
  };
  const rows = treeRows(files, folded);
  return (
    <aside
      className="writing-files"
      aria-label="文件与大纲"
      data-over={over === "" || undefined}
      {...drop}
    >
      <h2>
        文件
        {readOnly ? null : (
          <Menu
            label="新建或上传文件"
            iconOnly
            icon={<Icon name="plus" />}
            items={adding("")}
          />
        )}
      </h2>
      <ul aria-label="文件">
        {rows.map((row) => (
          <FileRow
            key={"folder" in row ? row.folder : row.file.id}
            row={row}
            shut={"folder" in row && folded.has(row.folder)}
            current={"file" in row && row.file.id === current}
            main={"file" in row && row.file.id === mainFile}
            over={"folder" in row && over === row.folder}
            readers={"file" in row ? readersOf(row.file.id) : []}
            {...(readOnly ? {} : { options: () => options(row) })}
            onPress={() => {
              if ("file" in row) return onOpen(row.file);
              const next = new Set(folded);
              if (!next.delete(row.folder)) next.add(row.folder);
              setFolded(next);
            }}
            onMenu={setMenu}
          />
        ))}
      </ul>
      <Outline list={outline} section={section} onHeading={onHeading} />
      {readOnly ? null : (
        <DeletedFiles files={deleted} onRestore={(file) => restore([file])} />
      )}
      {dialog}
      <input
        ref={picker}
        type="file"
        multiple
        className="ui-visually-hidden"
        aria-label="选择要上传的文件"
        tabIndex={-1}
        onChange={(event) => {
          void upload([...(event.target.files ?? [])], into.current);
          event.target.value = "";
        }}
      />
      <ContextMenu
        request={menu}
        onClose={() => setMenu(null)}
        onRetarget={() => setMenu(null)}
      />
      {asking ? (
        <FileDialog
          asking={asking}
          change={change}
          onOpen={onOpen}
          onClose={() => setAsking(null)}
        />
      ) : null}
    </aside>
  );
}

const wrongPath = (path: string) =>
  writingPath(path)
    ? null
    : "名字不能以点开头，不能含反斜杠，每一级都要有名字。";

/** `.tex` when no ending is given. */
const newPath = (path: string) =>
  /\.[^./]+$/u.test(path) ? path : `${path}.tex`;
const wrongNew = (path: string) =>
  wrongPath(path) ??
  ((WRITING_TEXT_EXTENSIONS as readonly string[]).includes(
    /[^.]*$/u.exec(newPath(path))![0].toLowerCase(),
  )
    ? null
    : `这里只能新建 ${WRITING_TEXT_EXTENSIONS.map((one) => `.${one}`).join("、")} 文件；别的文件请上传。`);

function FileDialog({
  asking,
  change,
  onOpen,
  onClose,
}: {
  asking: Asking;
  change: (operation: WritingFileOperation) => Promise<unknown>;
  onOpen: (file: { path: string }) => void;
  onClose: () => void;
}) {
  const create = (path: string) =>
    change({ operation: "create", path }).then(() => onOpen({ path }));
  switch (asking.kind) {
    case "file":
      return (
        <NameDialog
          title="新建文本文件"
          label="文件名"
          hint="写上后缀，例如 methods.tex。用 / 放进文件夹。"
          value={asking.folder}
          action="新建"
          check={wrongNew}
          onSubmit={(path) => create(newPath(path))}
          onClose={onClose}
        />
      );
    case "folder":
      return (
        <NameDialog
          title="新建文件夹"
          label="文件夹里的第一个文件"
          hint="文件夹随里面的文件存在，例如 sections/intro.tex。"
          value={`${asking.folder}新文件夹/`}
          action="新建"
          check={wrongNew}
          onSubmit={(path) => create(newPath(path))}
          onClose={onClose}
        />
      );
    case "rename":
      return (
        <NameDialog
          title="文件改名"
          label="文件名"
          hint="用 / 放进文件夹。正文里引用它的地方不会跟着改。"
          value={asking.file.path}
          action="改名"
          check={wrongPath}
          onSubmit={(path) =>
            change({ operation: "rename", file_id: asking.file.id, path })
          }
          onClose={onClose}
        />
      );
    case "rename-folder":
      return (
        <NameDialog
          title="文件夹改名"
          label="文件夹名"
          hint="正文里引用这些文件的地方不会跟着改。"
          value={asking.folder.slice(0, -1)}
          action="改名"
          check={wrongPath}
          onSubmit={(to) =>
            change({
              operation: "rename-folder",
              from: asking.folder.slice(0, -1),
              to,
            })
          }
          onClose={onClose}
        />
      );
  }
}
