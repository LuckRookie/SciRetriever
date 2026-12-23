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
  WritingTemplate,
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
  Radio,
  RadioGroup,
  Skeleton,
  TextField,
} from "../../components/index.js";
import {
  createManuscript,
  importManuscript,
  manuscriptsQuery,
  writingKeys,
} from "../../data/writing.js";
import { useUrlState } from "../../data/url.js";
import { useShell } from "../../shell/context.js";
import { errorMessage } from "../../strings.js";
import { useManuscriptActions } from "./manuscript-actions.js";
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
    deleted = useQuery(manuscriptsQuery(true)),
    actions = useManuscriptActions(),
    shell = useShell();
  const [creating, setCreating] = useState(false),
    [importing, setImporting] = useState<string | null>(null),
    [over, setOver] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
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
      <Button variant="primary" onPress={() => setCreating(true)}>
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
          action={<Button onPress={() => setCreating(true)}>新建稿件</Button>}
        />
      )}
      {deleted.data?.length ? (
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
      ) : null}
      {creating ? (
        <NewManuscript
          onClose={() => setCreating(false)}
          onCreated={(item) => onOpen(item.manuscript_id, item.title)}
        />
      ) : null}
      {actions.dialog}
    </section>
  );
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
  return (
    <div role="row" className="writing-row">
      <span role="cell">
        <button type="button" className="writing-title" onClick={onOpen}>
          {item.title}
        </button>
        {item.pages === null ? null : <small>{item.pages} 页</small>}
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
      </span>
      <span role="cell">
        <Menu
          label={`${item.title}的操作`}
          iconOnly
          items={actions.items(item, item.role === "owner")}
        />
      </span>
    </div>
  );
}

function NewManuscript({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (item: WritingManuscriptSummary) => void;
}) {
  const [title, setTitle] = useState(""),
    [template, setTemplate] = useState<WritingTemplate>("article-en"),
    [failure, setFailure] = useState<string | null>(null),
    [pending, setPending] = useState(false);
  const create = async () => {
    if (!title.trim() || pending) return;
    setPending(true);
    try {
      onCreated(await createManuscript({ title: title.trim(), template }));
    } catch (error) {
      setFailure(errorMessage(error));
      setPending(false);
    }
  };
  return (
    <Dialog
      title="新建稿件"
      isOpen
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
      footer={
        <>
          <Button onPress={onClose} isDisabled={pending}>
            取消
          </Button>
          <Button
            variant="primary"
            isPending={pending}
            isDisabled={!title.trim()}
            onPress={create}
          >
            新建
          </Button>
        </>
      }
    >
      <div className="writing-new">
        <TextField
          label="题名"
          width="full"
          value={title}
          onChange={setTitle}
          autoFocus
          {...(failure ? { errorMessage: failure } : {})}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing)
              void create();
          }}
        />
        <RadioGroup
          label="从什么开始"
          segmented
          value={template}
          onChange={(value) => setTemplate(value as WritingTemplate)}
        >
          <Radio value="article-en">英文论文</Radio>
          <Radio value="article-zh">中文论文</Radio>
          <Radio value="blank">空白</Radio>
        </RadioGroup>
      </div>
    </Dialog>
  );
}
