import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import type { ConfigurationReadinessItem } from "@sciretriever/contracts";
import {
  Button,
  CopyDiagnostics,
  ErrorNotice,
  ExpandRow,
  FormLine,
  FormNote,
  Icon,
  IconButton,
  Row,
  RowForm,
  RowSection,
  Rows,
  TextField,
} from "../../components/index.js";
import { useApi } from "../../data/query.js";
import { useShell } from "../../shell/context.js";
import { copyText } from "../../../browser-platform.js";
import { errorMessage, retrievalStrings } from "../../strings.js";
import { sourceName } from "../../data/acquisition-wording.js";
import { field, text, useSettingsConfiguration } from "./configuration.js";
import { runtimeStatus } from "./configuration-data.js";
import {
  rebuildProgress,
  useIndexStatus,
  useRebuildIndex,
  working,
} from "../retrieval/IndexLine.js";

/**
 * A status line's name for people (page specs “设置 → 系统”): what it is,
 * never its internal identifier; that is only copied by “复制诊断信息”.
 */
const PROFILES: Readonly<Record<string, string>> = {
  pipeline: "流水线",
  "vlm-engine": "视觉语言模型",
};
const ANALYSIS: Readonly<Record<string, string>> = {
  content: "正文",
  reference: "参考文献",
};
function itemName(item: ConfigurationReadinessItem): string {
  switch (item.owner) {
    case "storage":
      return "文献库";
    case "parsing": {
      const profile = item.target.startsWith("mineru:")
        ? item.target.slice("mineru:".length)
        : "";
      return profile
        ? `解析服务（${PROFILES[profile] ?? "其他方式"}）`
        : "解析服务";
    }
    case "analyze":
      return ANALYSIS[item.target]
        ? `摘要与分析（${ANALYSIS[item.target]}）`
        : "摘要与分析";
    case "tags":
      return "文献标注";
    case "browser":
      return "浏览器获取 PDF";
    case "model-provider":
      return `模型服务 ${item.target}`;
    case "metadata":
      return `书目来源 ${sourceName(item.target)}`;
    case "acquisition":
      return `PDF 来源 ${sourceName(item.target)}`;
    default:
      return "其他";
  }
}
const NEXT: Readonly<
  Record<ConfigurationReadinessItem["next_action"], string>
> = {
  none: "",
  configure: "需要配置",
  "set-credential": "需要填写密钥",
  "select-model": "需要选择模型",
  "install-runtime": "需要安装运行环境",
  "select-profile": "需要选择浏览器资料",
  "explicit-test": "需要测试一次",
};
const stateText = (item: ConfigurationReadinessItem) =>
  item.state === "ready"
    ? "就绪"
    : item.state === "configured"
      ? NEXT[item.next_action] || "已配置"
      : NEXT[item.next_action] ||
        (item.state === "blocked" ? "受阻" : "不可用");

/**
 * A library location (page specs “设置 → 系统”): the path in use, one line,
 * with 复制; opened, the configured path and 保存. A change takes effect
 * after a restart and moves no file.
 */
function PathRow({
  name,
  keyName,
  running,
}: {
  name: string;
  keyName: "catalog_path" | "artifact_root";
  running: string | null | undefined;
}) {
  const configuration = useSettingsConfiguration(),
    shell = useShell();
  const saved = text(field(configuration.saved, "paths", keyName));
  const [open, setOpen] = useState(false),
    [value, setValue] = useState(saved),
    [done, setDone] = useState(false);
  const save = useMutation({
    mutationFn: () =>
      configuration.saveFields([["paths", keyName, value.trim() || null]]),
    onSuccess: () => setDone(true),
  });
  const shown = running || saved;
  return (
    <ExpandRow
      name={name}
      item={`path:${keyName}`}
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setValue(saved);
        setDone(false);
        save.reset();
      }}
      body={
        <RowForm
          label={name}
          end={
            <Button
              variant="primary"
              isPending={save.isPending}
              disabledReason={
                value.trim() && value.trim() !== saved ? undefined : "尚无改动"
              }
              onPress={() => save.mutate()}
            >
              保存
            </Button>
          }
        >
          <FormLine label="位置">
            <TextField
              label={name}
              width="long"
              value={value}
              onChange={(next) => {
                setValue(next);
                setDone(false);
              }}
            />
          </FormLine>
          {done ? (
            <FormNote tone="done" role="status">
              已保存，点页头的“应用配置”后生效；已有文件不会移动。
            </FormNote>
          ) : null}
          {save.isError ? (
            <FormNote tone="problem" role="alert">
              {errorMessage(save.error)}
            </FormNote>
          ) : null}
        </RowForm>
      }
    >
      {shown ? (
        <span className="settings-path">
          <code title={shown}>
            <bdi>{shown}</bdi>
          </code>
          <IconButton
            size="inline"
            variant="text"
            aria-label={`复制${name}`}
            icon={<Icon name="copy" />}
            onPress={() =>
              void copyText(shown).then(() => shell.notify(`${name}已复制`))
            }
          />
        </span>
      ) : (
        "当前进程未提供"
      )}
    </ExpandRow>
  );
}

/**
 * “设置 → 系统” (page specs): where the library's files are, how the
 * running service stands, reading the configuration file again, and
 * rebuilding the full-text index.
 */
export function SystemSettings({
  onReload,
  reloading,
}: {
  /** 重新读取配置; the page asks first when its model drafts would go. */
  onReload: () => void;
  reloading: boolean;
}) {
  const api = useApi(),
    configuration = useSettingsConfiguration();
  const runtime = runtimeStatus(configuration.runtime);
  const items = configuration.readiness?.items ?? [];
  // The line above the rows says only the conclusion, then what a person
  // must do about a part not started; the internal names, codes and the
  // configuration's revision only go out by “复制诊断信息” (rule 8).
  const open = items.filter((item) => item.state !== "ready").length;
  const summary =
    [
      open ? `有 ${open} 项需要配置` : "",
      runtime.state === "restart-required"
        ? "已保存的配置尚未生效"
        : runtime.state === "current" && !open
          ? "配置与运行中的一致"
          : "",
    ]
      .filter(Boolean)
      .join("；") || "运行状态无法确认";
  const removed = configuration.readiness?.diagnostics?.filter(
    (d) => d.code === "configuration-option-removed",
  );
  return (
    <>
      <RowSection title="文献库位置">
        <Rows>
          <PathRow
            name="文献库文件"
            keyName="catalog_path"
            running={api.workspace.catalog}
          />
          <PathRow
            name="文件存放位置"
            keyName="artifact_root"
            running={api.workspace.artifacts}
          />
        </Rows>
      </RowSection>
      <RowSection
        title="运行状态"
        aside={
          <>
            <CopyDiagnostics
              text={() =>
                [
                  `runtime: ${runtime.state}`,
                  `configuration_revision: ${configuration.revision ?? "—"}`,
                  ...items.map(
                    (item) =>
                      `status: ${item.owner}/${item.target} · ${item.state} · ${item.code}`,
                  ),
                  `message: ${runtime.message}`,
                ].join("\n")
              }
            />
            <Button
              variant="text"
              size="compact"
              onPress={configuration.refetchReadiness}
            >
              刷新
            </Button>
          </>
        }
      >
        {configuration.readinessFailed ? (
          <ErrorNotice
            message="状态读取失败，已保存配置保持不变。"
            onRetry={configuration.refetchReadiness}
          />
        ) : (
          <>
            <Rows label="运行状态">
              <Row
                plain
                item="runtime"
                name={
                  <span className="settings-runtime" data-state={runtime.state}>
                    {summary}
                  </span>
                }
              />
              {runtime.notes.map((note) => (
                <Row
                  key={note}
                  plain
                  item={`runtime-note:${note}`}
                  name={<span className="settings-runtime-note">{note}</span>}
                />
              ))}
              {items.map((item) => (
                <Row
                  key={`${item.owner}/${item.target}`}
                  item={`status:${item.owner}/${item.target}`}
                  name={itemName(item)}
                >
                  <span data-state={item.state} className="settings-status">
                    {stateText(item)}
                  </span>
                </Row>
              ))}
            </Rows>
          </>
        )}
      </RowSection>
      <RowSection title="配置">
        <Rows>
          <Row name="配置文件">
            <Button variant="text" isPending={reloading} onPress={onReload}>
              重新读取配置
            </Button>
          </Row>
          {removed?.length ? (
            <Row name="已删除的配置项">
              <code className="settings-mono">
                {removed.map((d) => d.path).join("、")}
              </code>
              <span className="settings-quiet">不再生效，可从配置文件删除</span>
            </Row>
          ) : null}
        </Rows>
      </RowSection>
      <IndexRebuild />
    </>
  );
}
/** The configuration could not be read: the index can still be rebuilt. */
export function SystemWithoutConfiguration({
  error,
  onRetry,
}: {
  error: unknown;
  onRetry: () => void;
}) {
  return (
    <>
      <ErrorNotice
        message={`配置读取失败：${errorMessage(error)}`}
        onRetry={onRetry}
      />
      <IndexRebuild />
    </>
  );
}
/**
 * The administrator's on-demand rebuild of the full-text index; the
 * retrieval page offers one only while the index needs it. The rebuild runs
 * on the server: this row queues it and reads its state.
 */
function IndexRebuild() {
  const index = useIndexStatus(null).data,
    rebuild = useRebuildIndex();
  // The finish time seen when the rebuild was asked for, so an older
  // finished rebuild is not reported as this one.
  const [asked, setAsked] = useState<string | null | undefined>(undefined);
  const rebuilding = !!index && working(index) && index.operation === "rebuild";
  let text: string = retrievalStrings.indexRebuildSource;
  if (rebuilding) {
    const done = rebuildProgress(index);
    text = `正在重建全文索引${done && `，${done}`}。期间仍可检索，可离开本页。`;
  } else if (index && working(index)) text = "全文索引正在更新最近变化的文献。";
  else if (
    asked !== undefined &&
    index?.operation === "rebuild" &&
    index.finished_at !== asked
  )
    text =
      index.status === "failed"
        ? "重建未完成，原索引仍可检索。可重试。"
        : `全文索引已重建${index.last_refresh_ms ? `，用时 ${Math.max(1, Math.round(index.last_refresh_ms / 1000))} 秒` : ""}。`;
  else if (index?.index_state === "missing") text = "尚无全文索引。";
  else if (index?.index_state === "corrupt")
    text = "全文索引已损坏，需要重建。";
  return (
    <RowSection title="全文索引">
      <Rows>
        <Row
          plain
          item="index-rebuild"
          label="全文索引"
          name={
            <span className="settings-runtime-note" role="status">
              {text}
            </span>
          }
        >
          <Button
            variant="text"
            isDisabled={rebuilding}
            confirm={{
              title: "重建全文索引？",
              description:
                "约需数分钟，在后台进行，期间原索引仍可检索。可离开本页，完成后自动生效。",
              confirmLabel: "重建全文索引",
            }}
            onPress={async () => {
              setAsked(index?.finished_at ?? null);
              await rebuild();
            }}
          >
            重建全文索引
          </Button>
        </Row>
      </Rows>
    </RowSection>
  );
}
