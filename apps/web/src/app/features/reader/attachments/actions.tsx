import { useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  ATTACHMENT_LIMITS,
  type AttachmentListResult,
} from "@sciretriever/contracts";
import {
  Button,
  ConfirmDialog,
  Dialog,
  TextField,
  useToast,
  type MenuOption,
} from "../../../components/index.js";
import { ApiError } from "../../../data/api.js";
import {
  addLink,
  attachmentCounts,
  attachmentsKey,
  canBeside,
  downloadAttachment,
  leafKind,
  linkProblem,
  removeAttachment,
  renameAttachment,
  restoreAttachment,
  setPrimaryPdf,
  updateLink,
  uploadAttachment,
  type PaperChild,
} from "../../../data/attachments.js";
import { progress } from "../../../data/progress.js";
import { invalidateMaterials, useApi } from "../../../data/query.js";
import { navigate } from "../../../data/url.js";
import { errorMessage } from "../../../strings.js";

import type { OpenHow } from "../open-attachment.js";
export type { OpenHow };
/** The full limit (page specs “添加”): the three ways of adding stop. */
export const LIMIT_REASON = "附件已达 500 个上限，请移除不用的附件后添加";
/** A child's name in a sentence. */
export const childName = (child: PaperChild) =>
  child.kind === "primary"
    ? child.name || "主 PDF"
    : child.kind === "note"
      ? (child.note.display_title ?? "无标题笔记")
      : child.kind === "file"
        ? child.file.label
        : child.link.label || child.link.url;
const childId = (child: Exclude<PaperChild, { kind: "primary" }>) =>
  child.kind === "note"
    ? child.note.note_id
    : child.kind === "file"
      ? child.file.attachment_id
      : child.link.link_id;

type Editing =
  | { kind: "rename"; child: Exclude<PaperChild, { kind: "primary" | "note" }> }
  | { kind: "link"; child: Extract<PaperChild, { kind: "link" }> | null }
  | { kind: "primary"; child: Extract<PaperChild, { kind: "file" }> };

/** The row menu's items that change the paper's contents. */
const WRITES: ReadonlySet<string> = new Set([
  "rename",
  "address",
  "primary",
  "remove",
]);
/**
 * What can be done with a paper's contents (page specs “附件”): the rows'
 * menu — the same for a row of the attachments tab and a child of an
 * opened-up library row —, its dialogs, adding files and links, and
 * removing with 撤销. `open` does what the “打开” table says.
 */
export function useAttachmentActions({
  paper,
  list,
  open,
  besideReason,
  readOnly = false,
}: {
  paper: { id: string; title: string };
  list: AttachmentListResult | undefined;
  open: (child: PaperChild, how: OpenHow) => void;
  /**
   * The paper is in 最近删除 (page specs “删除的文献”): its contents open
   * and download; renaming, changing and removing are left out.
   */
  readOnly?: boolean;
  /** Why “与正文并排” cannot be done now; null when it can, undefined where it is not offered. */
  besideReason?: string | null;
}) {
  const api = useApi(),
    toast = useToast(),
    queries = useQueryClient();
  const [editing, setEditing] = useState<Editing | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const refresh = () =>
    void queries.invalidateQueries({ queryKey: attachmentsKey(paper.id) });
  const full =
    !!list &&
    attachmentCounts(list).total >= ATTACHMENT_LIMITS.max_per_literature;
  const close = () => {
    setEditing(null);
    setFailure(null);
  };
  const run = async (write: () => Promise<unknown>, done: () => void) => {
    setPending(true);
    setFailure(null);
    try {
      await write();
      close();
      done();
    } catch (error) {
      setFailure(errorMessage(error));
    } finally {
      setPending(false);
    }
  };
  const remove = (child: Exclude<PaperChild, { kind: "primary" }>) => {
    const item = { kind: child.kind, id: childId(child) },
      name = childName(child);
    void removeAttachment(api, item)
      .then(() => {
        refresh();
        void queries.invalidateQueries({ queryKey: ["library", "trash"] });
        toast({
          message: `已移除「${name}」`,
          action: {
            label: "撤销",
            onPress: () =>
              void restoreAttachment(api, item)
                .then(refresh)
                .catch((error: unknown) => toast(errorMessage(error))),
          },
        });
      })
      .catch((error: unknown) => toast(`移除失败：${errorMessage(error)}`));
  };
  const download = (child: PaperChild) => {
    const saving =
      child.kind === "file"
        ? downloadAttachment(api, child.file)
        : child.kind === "primary" && list?.primary_pdf
          ? downloadPrimary(paper.id, list.primary_pdf)
          : Promise.resolve();
    void saving.catch((error: unknown) =>
      toast(`下载失败：${errorMessage(error)}`),
    );
  };
  const downloadPrimary = async (
    id: string,
    primary: NonNullable<AttachmentListResult["primary_pdf"]>,
  ) => {
    const response = await api.fetch(
      `/api/v1/query/material-bytes/${[id, primary.asset_id, primary.sha256]
        .map(encodeURIComponent)
        .join("/")}`,
    );
    if (!response.ok) throw new Error("无法读取主 PDF");
    const url = URL.createObjectURL(await response.blob());
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = primary.file_name ?? `${paper.title}.pdf`;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  };
  /** The row menu, “打开” first (page specs “打开”, the right-hand column). */
  const items = (child: PaperChild): MenuOption[] => {
    const all = menuOf(child);
    return readOnly ? all.filter((item) => !WRITES.has(item.id)) : all;
  };
  const menuOf = (child: PaperChild): MenuOption[] => {
    const openItem: MenuOption = {
      id: "open",
      label: "打开",
      onAction: () => open(child, "click"),
    };
    const besideItem = (): MenuOption[] =>
      besideReason === undefined
        ? []
        : [
            {
              id: "beside",
              label: "与正文并排",
              onAction: () => open(child, "beside"),
              ...(besideReason
                ? { disabled: true, description: besideReason }
                : {}),
            },
          ];
    const removeItem: MenuOption[] =
      child.kind === "primary"
        ? []
        : [
            {
              id: "remove",
              label: "移除",
              divider: true,
              onAction: () => remove(child),
            },
          ];
    switch (child.kind) {
      case "primary":
        return [
          openItem,
          { id: "download", label: "下载", onAction: () => download(child) },
        ];
      case "note":
        return [
          openItem,
          {
            id: "alone",
            label: "单独打开",
            onAction: () => open(child, "replace"),
          },
          ...removeItem,
        ];
      case "link":
        return [
          openItem,
          {
            id: "rename",
            label: "改名…",
            onAction: () => setEditing({ kind: "rename", child }),
          },
          {
            id: "address",
            label: "修改地址…",
            onAction: () => setEditing({ kind: "link", child }),
          },
          ...removeItem,
        ];
      case "file": {
        const kind = leafKind(child.file);
        return [
          openItem,
          ...(canBeside(kind) ? besideItem() : []),
          { id: "download", label: "下载", onAction: () => download(child) },
          {
            id: "rename",
            label: "改名…",
            onAction: () => setEditing({ kind: "rename", child }),
          },
          ...(kind === "pdf"
            ? [
                {
                  id: "primary",
                  label: "设为主 PDF…",
                  onAction: () => setEditing({ kind: "primary", child }),
                },
              ]
            : []),
          ...removeItem,
        ];
      }
    }
  };
  /** 上传文件…, or files dropped on the tab: followed in “进行中”. */
  const upload = (files: readonly File[]) => {
    if (!files.length) return;
    const known = new Set(
      (list?.files ?? [])
        .filter((file) => !file.removed_at)
        .map((file) => file.attachment_id),
    );
    const tooLarge = files.filter(
      (file) => file.size > ATTACHMENT_LIMITS.max_file_bytes,
    );
    const sending = files.filter(
      (file) => file.size <= ATTACHMENT_LIMITS.max_file_bytes,
    );
    const stop = new AbortController();
    const item = progress.start({
      title: `添加附件 · 《${paper.title}》`,
      stage: `正在上传文件 0 / ${sending.length.toLocaleString()}`,
      kind: "attachment",
      literatureIds: [paper.id],
    });
    progress.update(item, {
      count: { done: 0, total: sending.length },
      notes: tooLarge.map(
        (file) => `「${file.name}」超过单个附件的大小上限，未添加`,
      ),
      actions: [{ label: "取消", run: () => stop.abort() }],
    });
    void (async () => {
      let added = 0,
        already = 0;
      try {
        for (const [index, file] of sending.entries()) {
          progress.update(item, {
            stage: `正在上传文件 ${(index + 1).toLocaleString()} / ${sending.length.toLocaleString()}`,
            count: { done: index, total: sending.length },
          });
          const saved = await uploadAttachment(
            api,
            paper.id,
            file,
            stop.signal,
          );
          if (known.has(saved.attachment_id)) already++;
          else {
            added++;
            known.add(saved.attachment_id);
          }
        }
        refresh();
        progress.finish(
          item,
          `已添加 ${added.toLocaleString()} 个附件${already ? `，${already.toLocaleString()} 个已是本文献的附件` : ""}`,
          [
            {
              label: "查看",
              run: () =>
                navigate(
                  { literature: paper.id, side: "attachments" },
                  { clearSource: true },
                ),
            },
          ],
        );
      } catch (error) {
        refresh();
        if (stop.signal.aborted)
          progress.finish(
            item,
            `已取消，已添加 ${added.toLocaleString()} 个附件`,
          );
        else
          progress.fail(
            item,
            error instanceof ApiError && error.code === "attachment-limit"
              ? LIMIT_REASON
              : error instanceof ApiError &&
                  error.code === "attachment-too-large"
                ? "文件超过单个附件的大小上限，未添加"
                : `添加附件失败：${errorMessage(error)}`,
          );
      }
    })();
  };
  const dialogs: ReactNode =
    editing?.kind === "rename" ? (
      <RenameDialog
        name={childName(editing.child)}
        pending={pending}
        failure={failure}
        onClose={close}
        onSave={(label) =>
          void run(
            () =>
              renameAttachment(
                api,
                { kind: editing.child.kind, id: childId(editing.child) },
                label,
              ),
            () => {
              refresh();
              toast(`已改名为「${label}」`);
            },
          )
        }
      />
    ) : editing?.kind === "link" ? (
      <LinkDialog
        link={editing.child}
        pending={pending}
        failure={failure}
        onClose={close}
        onSave={(url, label) =>
          void run(
            async () => {
              const link = editing.child;
              if (!link) return addLink(api, paper.id, url, label);
              if (url !== link.link.url)
                await updateLink(api, link.link.link_id, url);
              if (label && label !== link.link.label)
                await renameAttachment(
                  api,
                  { kind: "link", id: link.link.link_id },
                  label,
                );
            },
            () => {
              refresh();
              toast(editing.child ? "已修改地址" : "已添加链接");
            },
          )
        }
      />
    ) : editing?.kind === "primary" ? (
      <ConfirmDialog
        title={`将「${editing.child.file.label}」设为主 PDF`}
        isOpen
        onOpenChange={(isOpen) => {
          if (!isOpen && !pending) close();
        }}
        confirmLabel="设为主 PDF"
        isPending={pending}
        {...(failure ? { errorMessage: failure } : {})}
        description={
          <ul className="attachment-primary-lines">
            {list?.primary_pdf ? (
              <li>
                原主 PDF 改为附件，名称为「
                {list.primary_pdf.file_name ?? "原主 PDF"}」；
              </li>
            ) : null}
            <li>
              本文献改以「{editing.child.file.label}
              」为解析依据：全文、概览、脉络与译文须按新的主 PDF
              重新解析全文，在此之前文献状态为“有 PDF”；
            </li>
            <li>
              划线按原文在新的主 PDF 上重新定位；画在各个 PDF
              上的批注留在各自的文件上。
            </li>
          </ul>
        }
        onConfirm={async () => {
          const name = editing.child.file.label;
          setPending(true);
          setFailure(null);
          try {
            await setPrimaryPdf(api, editing.child.file.attachment_id);
            close();
            invalidateMaterials(queries);
            toast(`已将「${name}」设为主 PDF`);
            // The desk goes back to the paper, on its new primary PDF.
            navigate(
              { attachment: null, leaf: null, reader: "pdf", layer: null },
              { replace: true },
            );
          } catch (error) {
            setFailure(
              error instanceof ApiError &&
                error.code === "attachment-pdf-invalid"
                ? "设为主 PDF 失败：此文件不是可读的 PDF"
                : `设为主 PDF 失败：${errorMessage(error)}`,
            );
          } finally {
            setPending(false);
          }
        }}
      />
    ) : null;
  return {
    items,
    dialogs,
    upload,
    full,
    addLink: () => setEditing({ kind: "link", child: null }),
  };
}

function RenameDialog({
  name,
  pending,
  failure,
  onClose,
  onSave,
}: {
  name: string;
  pending: boolean;
  failure: string | null;
  onClose: () => void;
  onSave: (label: string) => void;
}) {
  const [value, setValue] = useState(name);
  const label = value.trim();
  return (
    <Dialog
      title="改名"
      isOpen
      isDismissable={!pending}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      footer={
        <>
          <Button isDisabled={pending} onPress={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            isPending={pending}
            isDisabled={
              !label || label.length > ATTACHMENT_LIMITS.label_max_length
            }
            onPress={() => onSave(label)}
          >
            改名
          </Button>
        </>
      }
    >
      <TextField
        label="名称"
        value={value}
        onChange={setValue}
        maxLength={ATTACHMENT_LIMITS.label_max_length}
        {...(failure ? { errorMessage: failure } : {})}
      />
    </Dialog>
  );
}

/** 添加链接… (no link) and 修改地址… (a link): 地址 and 名称 (page specs). */
function LinkDialog({
  link,
  pending,
  failure,
  onClose,
  onSave,
}: {
  link: Extract<PaperChild, { kind: "link" }> | null;
  pending: boolean;
  failure: string | null;
  onClose: () => void;
  onSave: (url: string, label: string | null) => void;
}) {
  const [url, setUrl] = useState(link?.link.url ?? "");
  const [label, setLabel] = useState(link?.link.label ?? "");
  const problem = linkProblem(url);
  return (
    <Dialog
      title={link ? "修改地址" : "添加链接"}
      isOpen
      isDismissable={!pending}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      footer={
        <>
          <Button isDisabled={pending} onPress={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            isPending={pending}
            isDisabled={!url.trim() || !!problem}
            onPress={() => onSave(url.trim(), label.trim() || null)}
          >
            {link ? "保存" : "添加"}
          </Button>
        </>
      }
    >
      <TextField
        label="地址"
        type="url"
        value={url}
        onChange={setUrl}
        placeholder="https://"
        {...(problem || failure
          ? { errorMessage: problem ?? failure ?? "" }
          : {})}
      />
      <TextField
        label="名称"
        value={label}
        onChange={setLabel}
        placeholder="可不填，不填时显示地址"
        maxLength={ATTACHMENT_LIMITS.label_max_length}
      />
    </Dialog>
  );
}
