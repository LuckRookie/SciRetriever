import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Button,
  ErrorNotice,
  Section,
  Switch,
} from "../../components/index.js";
import {
  readSharedViewSettings,
  writeSharedViewSettings,
} from "../../data/shared-view.js";
import { useApi } from "../../data/query.js";
import { ApiError, type ApiClient } from "../../data/api.js";
import {
  agentBrief,
  libraryAddress,
  WEB_KEY_COMMAND,
} from "../../data/agents.js";
import { copyText } from "../../../browser-platform.js";
import { errorMessage, localTime, shortTime } from "../../strings.js";

const DOWNLOADS = {
  extension: {
    label: "下载扩展安装包",
    path: "/api/v1/intake/extension",
    file: "sciretriever-browser-extension.zip",
    missing: "扩展安装包尚未构建",
  },
  skill: {
    label: "下载 skill",
    path: "/api/v1/intake/skill",
    file: "sciretriever-skill.zip",
    missing: "skill 包尚未构建",
  },
} as const;
export type Download = keyof typeof DOWNLOADS;
/** The library's answer when a package has not been built. */
const UNBUILT = new Set([
  "artifact-unavailable",
  "device-artifact-unavailable",
]);
/**
 * A package the library builds, saved as a file. Resolves to what to say
 * beside its button: empty once saved, or why it was not.
 */
export async function downloadPackage(
  api: ApiClient,
  kind: Download,
): Promise<string> {
  const { path, file, missing } = DOWNLOADS[kind];
  try {
    const response = await api.fetch(path);
    if (!response.ok) await api.json(response);
    const url = URL.createObjectURL(await response.blob()),
      link = document.createElement("a");
    link.href = url;
    link.download = file;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return "";
  } catch (error) {
    return error instanceof ApiError && UNBUILT.has(error.code)
      ? missing
      : errorMessage(error);
  }
}

/** A button that copies its text and says so until another is copied. */
export function CopyButton({
  text,
  label = "复制",
  done = "已复制",
}: {
  text: string;
  label?: string;
  done?: string;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      size="compact"
      onPress={async () => {
        try {
          await copyText(text);
          setCopied(true);
        } catch {
          setCopied(false);
        }
      }}
    >
      {copied ? done : label}
    </Button>
  );
}

/** A package's button with what to say beside it. */
function DownloadRow({ kind, note }: { kind: Download; note: string }) {
  const api = useApi();
  const [failure, setFailure] = useState("");
  return (
    <div className="settings-agents-row">
      <Button
        size="compact"
        onPress={async () => setFailure(await downloadPackage(api, kind))}
      >
        {DOWNLOADS[kind].label}
      </Button>
      <span className="ui-description">{failure || note}</span>
    </div>
  );
}

/**
 * 共同视野 (page specs “设置 → Agent 与扩展”, last bullet; product
 * interface 4.6): one switch, on by default; what it lets an Agent read,
 * and when one last did.
 */
function SharedViewSetting() {
  const api = useApi(),
    queries = useQueryClient();
  const key = ["shared-view", "settings"];
  const settings = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => readSharedViewSettings(api, signal),
  });
  const change = useMutation({
    mutationFn: (enabled: boolean) => writeSharedViewSettings(api, enabled),
    onSuccess: (value) => queries.setQueryData(key, value),
  });
  const value = settings.data;
  const on = change.isPending ? change.variables : (value?.enabled ?? true);
  const read = value?.last_read_at;
  return (
    <Section title="共同视野">
      <div className="settings-shared-view">
        <Switch
          isSelected={on}
          isDisabled={!value || change.isPending}
          onChange={(next) => change.mutate(next)}
        >
          让 Agent 看到我正在看的内容
        </Switch>
        <p className="ui-description">
          {on
            ? "Agent 能读到你此刻打开的页面、选中的文献、阅读的位置与选中的文字；只有这一刻，不留记录。"
            : "Agent 现在看不到你在看什么；发给你看的内容照常出现在“进行中”。"}
        </p>
        <p className="ui-description">
          {read ? (
            <>
              最近一次被 Agent 读取：
              <span title={localTime(read)}>{shortTime(read)}</span>
            </>
          ) : value ? (
            "还没有被 Agent 读取过"
          ) : null}
        </p>
        {settings.isError || change.isError ? (
          <ErrorNotice message={errorMessage(settings.error ?? change.error)} />
        ) : null}
      </div>
    </Section>
  );
}

/**
 * “设置 → Agent 与扩展” (page specs, ADR 0075 revised 2026-12-04): the
 * command that stores the Web key and the sentence for an Agent, the
 * extension's package and the library's address, and the skill. Both use the
 * Web key only; there is no list of connections.
 */
export function AgentsAndExtension() {
  const address = libraryAddress(),
    brief = agentBrief(address);
  return (
    <>
      <Section title="Agent">
        <ol className="settings-agents-steps">
          <li>
            <div className="settings-agents-step">
              <span>
                在 Agent 所在的电脑上，打开终端运行这条命令，输入 Web
                密钥（输入时不显示）：
              </span>
              <CopyButton text={WEB_KEY_COMMAND} />
            </div>
            <pre className="settings-agents-text">{WEB_KEY_COMMAND}</pre>
            <p className="ui-description">
              密钥只存在你自己的电脑上，不要贴进对话。换了密码或重启后 api_key
              变了，重新运行这条命令。
            </p>
          </li>
          <li>
            <div className="settings-agents-step">
              <span>把这句话交给 Agent：</span>
              <CopyButton text={brief} />
            </div>
            <pre className="settings-agents-text" data-wrap="">
              {brief}
            </pre>
          </li>
        </ol>
      </Section>
      <Section title="浏览器扩展">
        <DownloadRow
          kind="extension"
          note="在浏览器的扩展页面以开发者模式加载，再在扩展里填地址与 Web 密钥。"
        />
        <div className="settings-agents-row">
          <span>地址</span>
          <code className="settings-agents-address">{address}</code>
          <CopyButton text={address} />
        </div>
      </Section>
      <SharedViewSetting />
      <Section title="skill">
        <DownloadRow kind="skill" note="给 Agent 用的文献库使用说明。" />
      </Section>
    </>
  );
}
