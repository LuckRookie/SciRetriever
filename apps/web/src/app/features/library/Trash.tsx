import { useCallback, useState } from "react";
import {
  useInfiniteQuery,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import {
  Button,
  ConfirmDialog,
  EmptyState,
  ErrorNotice,
  useToast,
} from "../../components/index.js";
import {
  invalidateMaterials,
  invalidateMembership,
  useApi,
} from "../../data/query.js";
import { trashLiteratures } from "../../data/library-trash.js";
import { useShell } from "../../shell/context.js";
import type {
  LibraryTrashAttachmentItem,
  LiteratureDetail,
} from "@sciretriever/contracts";
import {
  listRemovedAttachments,
  restoreAttachment as bringBack,
} from "../../data/attachments.js";

/** The kind of a removed attachment, in words (page specs “最近删除”). */
const REMOVED_KINDS: Readonly<
  Record<LibraryTrashAttachmentItem["kind"], string>
> = { file: "文件", link: "链接", note: "笔记" };
/** A removed item's name; a note without a title is called so. */
const removedName = (item: LibraryTrashAttachmentItem) =>
  item.label ?? (item.kind === "note" ? "无标题笔记" : "未命名");
import { errorMessage, localTime, shortTime } from "../../strings.js";

/** What is being deleted: the papers and how to name them in a sentence. */
export interface DeletionRequest {
  ids: readonly string[];
  /** “《题名》” for one paper, “已选的 12 篇文献” for several. */
  label: string;
}
/**
 * Deleting moves papers to 最近删除; nothing is erased. One paper goes at
 * once, with 撤销 in the notice. Several are confirmed first (`pending`), as
 * a slip there costs more to notice.
 */
export function useDeletion() {
  const api = useApi(),
    shell = useShell(),
    toast = useToast(),
    queries = useQueryClient();
  const [pending, setPending] = useState<DeletionRequest | null>(null);
  const refresh = useCallback(() => invalidateMembership(queries), [queries]);
  const remove = useMutation({
    mutationFn: async ({ ids }: DeletionRequest) => {
      const changed = await trashLiteratures(api, "delete", ids);
      return { ids, changed };
    },
    onSuccess: ({ ids, changed }, { label }) => {
      setPending(null);
      // Their tabs close with them: a deleted paper cannot be read.
      for (const id of ids)
        if (shell.tabs.list.some((tab) => tab.id === id))
          shell.tabs.close("one", id);
      shell.setSelected(new Set());
      refresh();
      toast({
        message:
          ids.length === 1
            ? `已删除${label}，可在“最近删除”里恢复`
            : `已删除 ${changed.toLocaleString()} 篇，可在“最近删除”里恢复`,
        replace: "library-trash",
        action: {
          label: "撤销",
          onPress: () =>
            void trashLiteratures(api, "restore", ids)
              .then((restored) => {
                refresh();
                toast(`已恢复 ${restored.toLocaleString()} 篇`);
              })
              .catch((error: unknown) => toast(errorMessage(error))),
        },
      });
    },
    onError: (error) => {
      // One paper has no dialog to carry the failure; several do.
      if (!pending) toast(`删除失败：${errorMessage(error)}`);
    },
  });
  const request = useCallback(
    (target: DeletionRequest) => {
      if (!target.ids.length) return;
      if (target.ids.length === 1) remove.mutate(target);
      else {
        remove.reset();
        setPending(target);
      }
    },
    [remove],
  );
  const dialog = (
    <ConfirmDialog
      title="删除文献"
      isOpen={pending !== null}
      onOpenChange={(open) => {
        if (!open) setPending(null);
      }}
      confirmLabel="删除"
      isPending={remove.isPending}
      {...(remove.isError && pending
        ? { errorMessage: errorMessage(remove.error) }
        : {})}
      description={
        <>
          <p>将删除{pending?.label}。</p>
          <p>
            它们将从文献库、文件夹和搜索结果中移除，放入“最近删除”；书目、PDF、全文和批注均保留，可在“最近删除”中恢复。
          </p>
        </>
      }
      onConfirm={() => {
        if (pending) remove.mutate(pending);
      }}
    />
  );
  return { request, dialog, isPending: remove.isPending };
}
/**
 * Restoring papers from 最近删除 (page specs “最近删除”): they go back to
 * their folders, leave the view, and every count is read again, the
 * sidebar's included. `said` is the notice (the reader's “已恢复”, page
 * specs “删除的文献”).
 */
export function useRestore(
  said: (restored: number) => string = (restored) =>
    `已恢复 ${restored.toLocaleString()} 篇`,
) {
  const api = useApi(),
    shell = useShell(),
    toast = useToast(),
    queries = useQueryClient();
  const restore = useMutation({
    mutationFn: (ids: readonly string[]) =>
      trashLiteratures(api, "restore", ids),
    onSuccess: (restored, ids) => {
      const left = new Set(shell.selected);
      for (const id of ids) left.delete(id);
      if (left.size !== shell.selected.size) shell.setSelected(left);
      invalidateMembership(queries);
      toast(said(restored));
    },
    onError: (error) => toast(`恢复失败：${errorMessage(error)}`),
  });
  const request = useCallback(
    (ids: readonly string[]) => {
      if (ids.length) restore.mutate(ids);
    },
    [restore],
  );
  return { request, isPending: restore.isPending };
}
/**
 * Where a deleted paper was (page specs “最近删除”): its folders, each as
 * its path; none, the library, or the candidates for one never collected.
 */
export function deletedPlace(detail: LiteratureDetail): string {
  const paths = (detail.deleted_folder_paths ?? []).filter(
    (path) => path.length,
  );
  if (paths.length)
    return paths.map((path) => `「${path.join(" / ")}」`).join("、");
  return detail.collected === false ? "文献池" : "文献库";
}
/** “删除于 11月19日 14:28，原在「综述 / 四唑」” for the right column. */
export function DeletedLine({ detail }: { detail: LiteratureDetail }) {
  if (!detail.deleted_at) return null;
  return (
    <p className="trash-place">
      删除于{" "}
      <time dateTime={detail.deleted_at} title={localTime(detail.deleted_at)}>
        {shortTime(detail.deleted_at)}
      </time>
      ，原在{deletedPlace(detail)}
    </p>
  );
}
/**
 * The files, links and notes removed from papers (ADR 0080 section 1), the
 * other kind 最近删除 holds: each with its paper and “恢复”, which puts it
 * back among its paper's attachments.
 */
export function RemovedAttachments() {
  const api = useApi(),
    toast = useToast(),
    queries = useQueryClient();
  const removed = useInfiniteQuery({
    queryKey: ["library", "trash", "attachments"],
    queryFn: ({ pageParam, signal }) =>
      listRemovedAttachments(api, pageParam, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.next_cursor,
  });
  const restore = useMutation({
    mutationFn: (item: LibraryTrashAttachmentItem) =>
      bringBack(api, item).then(() => item),
    onSuccess: (item) => {
      invalidateMaterials(queries);
      toast(`已恢复「${removedName(item)}」`);
    },
    onError: (error) => toast(`恢复失败：${errorMessage(error)}`),
  });
  const items = removed.data?.pages.flatMap((page) => page.items) ?? [];
  if (removed.isError)
    return (
      <ErrorNotice
        message={errorMessage(removed.error)}
        onRetry={() => void removed.refetch()}
      />
    );
  if (removed.isPending)
    return (
      <p role="status" className="library-loading">
        正在读取…
      </p>
    );
  if (!items.length)
    return (
      <div className="library-empty">
        <EmptyState title="没有移除的附件与笔记" />
      </div>
    );
  return (
    <>
      <ul className="trash-list" aria-label="附件与笔记">
        {items.map((item) => (
          <li key={`${item.kind}:${item.id}`}>
            <span className="trash-title">
              {removedName(item)}
              <small className="trash-detail">
                {REMOVED_KINDS[item.kind]} ·{" "}
                {item.literature.title
                  ? `《${item.literature.title}》`
                  : "（无题名）"}
              </small>
            </span>
            <time dateTime={item.removed_at} title={localTime(item.removed_at)}>
              {shortTime(item.removed_at)} 移除
            </time>
            <Button
              size="compact"
              isDisabled={restore.isPending}
              aria-label={`恢复：${removedName(item)}`}
              onPress={() => restore.mutate(item)}
            >
              恢复
            </Button>
          </li>
        ))}
      </ul>
      {removed.hasNextPage ? (
        <Button
          variant="text"
          size="compact"
          isPending={removed.isFetchingNextPage}
          onPress={() => void removed.fetchNextPage()}
        >
          显示更多
        </Button>
      ) : null}
    </>
  );
}
