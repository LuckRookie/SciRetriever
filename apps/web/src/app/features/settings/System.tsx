import { lazy, Suspense, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import type { ConfigurationReadinessItem } from "@sciretriever/contracts";
import {
  Button,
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
  TechDetails,
  TextField,
} from "../../components/index.js";
import { useApi } from "../../data/query.js";
import { useShell } from "../../shell/context.js";
import { copyText } from "../../../browser-platform.js";
import { errorMessage } from "../../strings.js";
import { field, text, useSettingsConfiguration } from "./configuration.js";
import { runtimeStatus } from "./configuration-data.js";

const Maintenance = lazy(() => import("../maintenance/Maintenance.js"));

const OWNERS: Readonly<Record<ConfigurationReadinessItem["owner"], string>> = {
  storage: "文献库",
  parsing: "解析服务",
  tags: "文献标注",
  analyze: "摘要与分析",
  browser: "浏览器",
  "model-provider": "模型服务",
  metadata: "书目来源",
  acquisition: "PDF 来源",
};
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
              已保存，重启服务后生效；已有文件不会移动。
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
 * running service stands, reading the configuration file again, and the
 * maintenance tools.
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
          <Button
            variant="text"
            size="compact"
            onPress={configuration.refetchReadiness}
          >
            刷新
          </Button>
        }
      >
        {configuration.readinessFailed ? (
          <ErrorNotice
            message="状态读取失败，已保存配置保持不变。"
            onRetry={configuration.refetchReadiness}
          />
        ) : (
          <Rows label="运行状态">
            <Row
              plain
              item="runtime"
              name={
                <span className="settings-runtime" data-state={runtime.state}>
                  {runtime.message}
                </span>
              }
            />
            {configuration.readiness?.items.map((item) => (
              <Row
                key={`${item.owner}/${item.target}`}
                item={`status:${item.owner}/${item.target}`}
                name={
                  <>
                    {OWNERS[item.owner] ?? item.owner}
                    {item.target && item.target !== item.owner ? (
                      <small>{item.target}</small>
                    ) : null}
                  </>
                }
              >
                <span data-state={item.state} className="settings-status">
                  {stateText(item)}
                </span>
              </Row>
            ))}
          </Rows>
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
        <TechDetails>
          <p>
            配置版本：<code>{configuration.revision}</code>
          </p>
        </TechDetails>
      </RowSection>
      <Suspense fallback={<p role="status">正在打开维护工具…</p>}>
        <Maintenance embedded />
      </Suspense>
    </>
  );
}
/** The configuration could not be read: the tools still open. */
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
      <Suspense fallback={<p role="status">正在打开维护工具…</p>}>
        <Maintenance embedded />
      </Suspense>
    </>
  );
}
