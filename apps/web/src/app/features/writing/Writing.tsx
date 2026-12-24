import {
  Suspense,
  lazy,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  WritingImportResult,
  WritingManuscriptSummary,
} from "@sciretriever/contracts";
import {
  Button,
  Dialog,
  Disclosure,
  EmptyState,
  ErrorNotice,
  LocalTime,
  Menu,
  PageHeader,
  Skeleton,
} from "../../components/index.js";
import {
  createManuscript,
  importManuscript,
  manuscriptsQuery,
  writingKeys,
} from "../../data/writing.js";
import { useApi } from "../../data/query.js";
import { useUrlState } from "../../data/url.js";
import { useShell } from "../../shell/context.js";
import { errorMessage } from "../../strings.js";
import { useManuscriptActions } from "./manuscript-actions.js";
import { PeopleRow } from "./People.js";
import { accountOf, personColours } from "./persons.js";
import "./writing.css";

// The editor and what it needs come with the first manuscript opened, never
// before (it is not among the pages warmed when the shell is idle).
const Manuscript = lazy(() => import("./Manuscript.js"));

const SKIPPED: Record<
  WritingImportResult["skipped"][number]["reason"],
  string
> = {
  "unsafe-path": "路径不安全",
  hidden: "隐藏文件",
  link: "链接，不是文件",
  "build-product": "编译生成的，会重新生成",
};

/** 写作 (page specs “写作”): the list of manuscripts, or the one that is open. */
export default function Writing() {
  const { manuscript } = useUrlState(),
    shell = useShell(),
    queries = useQueryClient();
  const [skipped, setSkipped] = useState<WritingImportResult["skipped"]>([]);
  const open = (id: string, title: string) => {
    void queries.invalidateQueries({ queryKey: writingKeys.list });
    shell.openManuscript(id, title);
  };
  return (
    <>
      {manuscript ? (
        <Suspense
          fallback={
            <div className="page-recovery" role="status">
              正在打开…
            </div>
          }
        >
          <Manuscript key={manuscript} id={manuscript} />
        </Suspense>
      ) : (
        <ManuscriptList
          onOpen={open}
          onImported={(result) => {
            setSkipped(result.skipped);
            open(result.manuscript.manuscript_id, result.manuscript.title);
          }}
        />
      )}
      <Dialog
        title={`有 ${skipped.length} 个文件没有导入`}
        isOpen={skipped.length > 0}
        onOpenChange={() => setSkipped([])}
        footer={
          <Button variant="primary" onPress={() => setSkipped([])}>
            知道了
          </Button>
        }
      >
        <ul className="writing-skipped">
          {skipped.map((item) => (
            <li key={item.path}>
              <span>{item.path}</span>
              <small>{SKIPPED[item.reason]}</small>
            </li>
          ))}
        </ul>
      </Dialog>
    </>
  );
}

function ManuscriptList({
  onOpen,
  onImported,
}: {
  onOpen: (id: string, title: string) => void;
  onImported: (result: WritingImportResult) => void;
}) {
  const list = useQuery(manuscriptsQuery(false)),
    actions = useManuscriptActions(),
    shell = useShell();
  const [creating, setCreating] = useState(false),
    [importing, setImporting] = useState<string | null>(null),
    [over, setOver] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const create = async () => {
    if (creating) return;
    setCreating(true);
    try {
      const made = await createManuscript({ title: "未命名稿件" });
      onOpen(made.manuscript_id, made.title);
    } catch (error) {
      shell.notify(`没有新建：${errorMessage(error)}`);
    } finally {
      setCreating(false);
    }
  };
  const take = async (file: File | undefined) => {
    if (!file || importing) return;
    if (!/\.zip$/iu.test(file.name))
      return shell.notify("只能导入 zip：在 Overleaf 里选“下载源文件”。");
    setImporting(file.name);
    try {
      onImported(await importManuscript(file));
    } catch (error) {
      shell.notify(`没有导入：${errorMessage(error)}`);
    } finally {
      setImporting(null);
    }
  };
  const drag = {
    // Taken here, not by the window's own import into the library.
    "data-own-drop": "",
    "data-over": over || undefined,
    onDragOver: (event: ReactDragEvent) => {
      if (!event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      setOver(true);
    },
    onDragLeave: (event: ReactDragEvent<HTMLElement>) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null))
        setOver(false);
    },
    onDrop: (event: ReactDragEvent) => {
      event.preventDefault();
      setOver(false);
      void take(event.dataTransfer.files[0]);
    },
  };
  const items = list.data ?? [];
  const buttons = (
    <div className="writing-actions">
      <Button
        isPending={importing !== null}
        onPress={() => picker.current?.click()}
      >
        导入 Overleaf 项目
      </Button>
      <Button variant="primary" isPending={creating} onPress={create}>
        新建稿件
      </Button>
    </div>
  );
  return (
    <section className="writing-page" {...drag}>
      <PageHeader
        title="写作"
        count={items.length ? `${items.length} 份稿子` : null}
        action={buttons}
      />
      <input
        ref={picker}
        type="file"
        accept=".zip,application/zip"
        className="ui-visually-hidden"
        aria-label="选择 Overleaf 项目的 zip"
        tabIndex={-1}
        onChange={(event) => {
          void take(event.target.files?.[0]);
          event.target.value = "";
        }}
      />
      {over ? (
        <p className="writing-drop" aria-hidden="true">
          松开，导入成一份新稿件
        </p>
      ) : null}
      {list.isError ? (
        <ErrorNotice
          message={errorMessage(list.error)}
          onRetry={() => void list.refetch()}
        />
      ) : list.isPending ? (
        <Skeleton label="正在读取稿件" />
      ) : items.length ? (
        <div role="table" aria-label="稿件" className="writing-table">
          <div role="row" className="writing-row writing-head">
            <span role="columnheader">稿件</span>
            <span role="columnheader">一起写的人</span>
            <span role="columnheader">引用</span>
            <span role="columnheader">最后修改</span>
            <span role="columnheader" aria-label="操作" />
          </div>
          {items.map((item) => (
            <ManuscriptRow
              key={item.manuscript_id}
              item={item}
              actions={actions}
              onOpen={() => onOpen(item.manuscript_id, item.title)}
            />
          ))}
        </div>
      ) : (
        <EmptyState
          title="还没有稿件。"
          description="也可以导入从 Overleaf 下载的项目。"
          action={
            <Button isPending={creating} onPress={create}>
              新建稿件
            </Button>
          }
        />
      )}
      <Deleted actions={actions} />
      {actions.dialog}
    </section>
  );
}

function Deleted({
  actions,
}: {
  actions: ReturnType<typeof useManuscriptActions>;
}) {
  const deleted = useQuery(manuscriptsQuery(true));
  return deleted.data?.length ? (
    <div className="writing-deleted">
      <Disclosure title={`最近删除（${deleted.data.length}）`}>
        <ul>
          {deleted.data.map((item) => (
            <li key={item.manuscript_id}>
              <span className="writing-title">{item.title}</span>
              <small>
                <LocalTime value={item.deleted_at} /> 删除
              </small>
              <Button
                size="compact"
                aria-label={`恢复：${item.title}`}
                onPress={() => actions.restore(item.manuscript_id)}
              >
                恢复
              </Button>
            </li>
          ))}
        </ul>
      </Disclosure>
    </div>
  ) : null;
}

function ManuscriptRow({
  item,
  actions,
  onOpen,
}: {
  item: WritingManuscriptSummary;
  actions: ReturnType<typeof useManuscriptActions>;
  onOpen: () => void;
}) {
  const me = accountOf(useApi().actor),
    { members, updated_by: by } = item;
  return (
    <div role="row" className="writing-row">
      <span role="cell">
        <button type="button" className="writing-title" onClick={onOpen}>
          {item.title}
        </button>
        {item.pages === null ? null : <small>{item.pages} 页</small>}
      </span>
      <span role="cell">
        {members.length > 1 ? (
          <PeopleRow people={members} colourOf={personColours(members)} />
        ) : null}
      </span>
      <span role="cell">
        {item.missing_citations ? (
          <span className="paper-status" data-tone="problem">
            {item.missing_citations} 处引用没有书目
          </span>
        ) : item.cited ? (
          `${item.cited} 篇`
        ) : (
          ""
        )}
      </span>
      <span role="cell">
        <LocalTime value={item.updated_at} />
        {by && members.length > 1 ? (
          <small>
            {members.find((one) => one.account_id === me)?.display_name === by
              ? "你"
              : by}
          </small>
        ) : null}
      </span>
      <span role="cell">
        <Menu
          label={`${item.title}的操作`}
          iconOnly
          items={actions.items(item)}
        />
      </span>
    </div>
  );
}
