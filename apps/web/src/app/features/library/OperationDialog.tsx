import { UsageEstimate } from "../processing/UsageEstimate.js";
import { jobRecord } from "../../data/wire.js";
import { useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { ProcessingOperation } from "@sciretriever/contracts";
import {
  Button,
  Dialog,
  FilePicker,
  Select,
  TechDetails,
  TextArea,
} from "../../components/index.js";
import { useApi } from "../../data/query.js";
import { archiveWrite } from "../../data/archive.js";
import {
  identityOperation,
  processingTask,
  type OperationContext,
} from "../../data/operations.js";
import { navigate } from "../../data/url.js";
import { useShell } from "../../shell/context.js";
import { randomId } from "../../../browser-platform.js";
import { AcquireDialog } from "./AcquireDialog.js";
import { errorMessage } from "../../strings.js";
import { track } from "../../data/progress.js";
import {
  answeredTask,
  openPaperAction,
  trackTask,
} from "../../data/progress-tasks.js";
import { supplementPdf } from "../../data/supplement.js";
import { download } from "../../data/download.js";

// Kept here for the pages that open this dialog; the helper lives in data so
// the sidebar can save a file without loading the dialog and its styles.
export { download };
const labels: Record<string, string> = {
  analyze: "生成总结",
  archive: "解析全文",
  identity: "核验文章身份",
  export: "导出书目",
  upload: "补充 PDF",
};
type OperationProps = {
  ids: readonly string[];
  kind: string;
  file?: File;
  /** The paper's name for “进行中” (“《题名》”); “n 篇” without it. */
  label?: string;
  onClose: () => void;
};
export function OperationDialog(props: OperationProps) {
  // Getting PDFs states its scope first; it has its own dialog.
  return props.kind === "acquire" ? (
    <AcquireDialog
      scope={{
        kind: "literatures",
        ids: props.ids,
        label:
          props.label ??
          (props.ids.length === 1
            ? "这篇文献"
            : `${props.ids.length.toLocaleString()} 篇文献`),
      }}
      onClose={props.onClose}
    />
  ) : (
    <MaterialDialog {...props} />
  );
}
function MaterialDialog({ ids, kind, file, label, onClose }: OperationProps) {
  const api = useApi(),
    shell = useShell(),
    queries = useQueryClient();
  const [key] = useState(randomId),
    [purpose, setPurpose] = useState("overview"),
    [question, setQuestion] = useState(""),
    [format, setFormat] = useState("bibtex"),
    [selectedFile, setSelectedFile] = useState<File | null>(file ?? null);
  const [status, setStatus] = useState(""),
    [skipped, setSkipped] = useState<string[]>([]),
    [tasks, setTasks] = useState<string[]>([]),
    [done, setDone] = useState(false);
  const guard = useRef(false);
  const controller = useRef(new AbortController());
  const count = new Set(ids).size.toLocaleString();
  const changed = () => {
    for (const queryKey of [
      ["tasks"],
      ["library"],
      ["literature"],
      ["knowledge"],
      ["processors"],
    ])
      void queries.invalidateQueries({ queryKey });
  };
  const operationContext: OperationContext = {
    api,
    signal: controller.current.signal,
    notify: shell.notify,
    onTasksChanged: changed,
  };
  const mutation = useMutation({
    mutationFn: async () => {
      setStatus("正在核对输入…");
      setSkipped([]);
      const unique = [...new Set(ids)];
      if (!unique.length || unique.length > 1000)
        throw new Error("请选择 1–1,000 篇文献。");
      if (kind === "export") {
        const parts: string[] = [];
        for (const id of unique) {
          const response = await api.fetch("/api/library/bibliography", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ literature_id: id, format }),
          });
          if (!response.ok) throw new Error(`导出未完成（${response.status}）`);
          parts.push(await response.text());
        }
        download(
          new Blob([parts.join("\n")], { type: "text/plain;charset=utf-8" }),
          `sciretriever.${format === "ris" ? "ris" : "bib"}`,
        );
        return `已导出 ${unique.length} 篇文献`;
      }
      // The long ones go on in “进行中” and the dialog closes: no toast, no
      // trip to the task page (page specs “进行中”).
      const object = label ?? `${unique.length.toLocaleString()} 篇`;
      if (kind === "upload") {
        if (!selectedFile || selectedFile.size < 1)
          throw new Error("请选择一个非空的 PDF。");
        const chosen = selectedFile;
        void track(
          {
            title: `补充 PDF · ${object}`,
            stage: `正在上传 ${chosen.name}`,
            kind: "supplement",
            literatureIds: unique,
          },
          () => supplementPdf(api, unique[0]!, chosen),
          (result) => ({
            result,
            actions: [openPaperAction(unique[0]!, "打开", { reader: "pdf" })],
          }),
          (error) => ({ reason: `没有补上：${errorMessage(error)}` }),
        ).then(changed);
        return null;
      }
      if (kind === "archive") {
        void trackTask(
          {
            title: `解析全文 · ${object}`,
            stage: "排队",
            kind: "parse",
            literatureIds: unique,
          },
          async () =>
            answeredTask(
              await archiveWrite(api, "archive", {
                operation: "build",
                request: {
                  schema_version: 2,
                  selector: { kind: "literatures", literature_ids: unique },
                  mode: "full",
                  from_step: null,
                  idempotency_key: key,
                },
              }),
            ),
          {
            noTask: "没有需要解析的文献",
            ending: () => ({
              result: "已解析全文",
              actions:
                unique.length === 1
                  ? [openPaperAction(unique[0]!, "打开", { reader: "doc" })]
                  : [],
            }),
          },
        )
          .then(changed)
          .catch(() => undefined);
        return null;
      }
      if (kind === "analyze") {
        const response = await api.submitProcessor(
          {
            schema_version: 1,
            idempotency_key: key,
            name: "文献总结",
            processor: { id: "summary", version: "2" },
            spec: {
              purpose,
              question: purpose === "question" ? question : null,
            },
            inputs: unique.map((literature_id) => ({
              kind: "literature",
              literature_id,
            })),
          },
          true,
          controller.current.signal,
        );
        setTasks([String(jobRecord(response.task).job_id)]);
        return "总结任务已提交；未就绪文献将作为缺口显示。";
      }
      const operations: ProcessingOperation[] = [],
        missing: string[] = [];
      for (const id of unique) {
        try {
          if (kind === "identity")
            operations.push(await identityOperation(operationContext, id));
          else throw new Error("不支持的操作");
        } catch (error) {
          missing.push(`${id}：${errorMessage(error)}`);
        }
      }
      setSkipped(missing);
      const submitted: string[] = [];
      for (let offset = 0; offset < operations.length; offset += 100) {
        const id = await processingTask(
          operationContext,
          operations.slice(offset, offset + 100),
          `${key}-${offset}`,
        );
        submitted.push(id);
        setTasks([...submitted]);
      }
      return `已提交 ${operations.length} 项，${missing.length} 篇未提交。`;
    },
    onSuccess: (message) => {
      if (message === null) {
        onClose();
        return;
      }
      setStatus(message);
      setDone(true);
      changed();
      shell.notify(message);
    },
    onError: (error) => setStatus(`操作未完成：${errorMessage(error)}`),
    onSettled: () => {
      guard.current = false;
    },
  });
  const submit = () => {
    if (guard.current || done) return;
    guard.current = true;
    mutation.mutate();
  };
  return (
    <Dialog
      title={labels[kind] ?? "处理文献"}
      isOpen
      onOpenChange={(open) => {
        if (!open && !mutation.isPending) onClose();
      }}
      footer={
        <>
          <Button onPress={onClose} isDisabled={mutation.isPending}>
            {done ? "关闭" : "取消"}
          </Button>
          {!done && (
            <Button
              variant="primary"
              isPending={mutation.isPending}
              onPress={submit}
            >
              {/* Design core rule 9: the action and how many, never “确认”. */}
              {kind === "export"
                ? `导出 ${count} 篇`
                : kind === "upload"
                  ? "上传 PDF"
                  : `${labels[kind] ?? "处理"} ${count} 篇`}
            </Button>
          )}
        </>
      }
    >
      <p>范围已固定：{ids.length} 篇文献。</p>
      {(kind === "archive" || kind === "analyze") && !done ? (
        // Model calls and tokens are internal numbers (rule 8): technical details.
        <TechDetails title="技术详情：预计用量">
          <UsageEstimate
            request={
              kind === "archive"
                ? {
                    kind: "archive",
                    request: {
                      selector: {
                        kind: "literatures",
                        literature_ids: [...new Set(ids)],
                      },
                    },
                  }
                : {
                    kind: "processor",
                    request: {
                      schema_version: 1,
                      idempotency_key: "estimate",
                      name: "文献总结",
                      processor: { id: "summary", version: "2" },
                      spec: {
                        purpose,
                        question: purpose === "question" ? question : null,
                      },
                      inputs: [...new Set(ids)].map((literature_id) => ({
                        kind: "literature",
                        literature_id,
                      })),
                    },
                  }
            }
          />
        </TechDetails>
      ) : null}
      <p className="muted">
        {kind === "export"
          ? "导出已有书目信息，不改动文献库。"
          : kind === "archive"
            ? "还没有解析的 PDF 先由解析服务读出版面和文字，已有解析直接复用；然后整理、逐页校订、补全元数据与标签，会调用模型。"
            : kind === "upload"
              ? "将文件接纳到所选文献，现有主 PDF 不会被覆盖。"
              : "将使用配置的模型处理已有材料；缺少的输入逐项说明，不自动生成前序材料。"}
      </p>
      {kind === "export" && (
        <Select
          label="导出格式"
          value={format}
          onChange={setFormat}
          options={[
            { value: "bibtex", label: "BibTeX" },
            { value: "ris", label: "RIS" },
          ]}
        />
      )}
      {kind === "upload" && (
        <FilePicker
          label="PDF 文件"
          accept="application/pdf,.pdf"
          buttonLabel="选择 PDF"
          file={selectedFile}
          onChange={setSelectedFile}
        />
      )}
      {kind === "analyze" && (
        <>
          <Select
            label="分析用途"
            value={purpose}
            onChange={setPurpose}
            options={[
              { value: "overview", label: "概览" },
              { value: "detailed", label: "详细分析" },
              { value: "question", label: "围绕问题" },
            ]}
          />
          {purpose === "question" && (
            <TextArea
              label="研究问题"
              value={question}
              onChange={setQuestion}
            />
          )}
          <p className="muted">
            DSH 在同一会话中阅读原文、图像与证据后提交结果。
          </p>
        </>
      )}
      <p role={mutation.isError ? "alert" : "status"}>{status}</p>
      {skipped.length > 0 && (
        <details>
          <summary>{skipped.length} 篇未提交</summary>
          <ul>
            {skipped.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </details>
      )}
      {tasks.map((id) => (
        <Button
          key={id}
          onPress={() => {
            onClose();
            navigate(
              { view: "task", task: id, literature: null },
              { clearSource: true },
            );
          }}
        >
          查看任务
        </Button>
      ))}
    </Dialog>
  );
}
