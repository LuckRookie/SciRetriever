import { useState } from "react";
import { Button } from "../../components/index.js";
import { useApi } from "../../data/query.js";
import { useAccount } from "../../data/accounts.js";
import { ApiError, type ApiClient } from "../../data/api.js";
import { copyText } from "../../../browser-platform.js";
import { errorMessage, intakeStrings } from "../../strings.js";

/** The page's own address with an explicit port, as the owner requires. */
function libraryAddress(origin = location.origin): string {
  const url = new URL(origin);
  return `${url.protocol}//${url.hostname}:${url.port || (url.protocol === "https:" ? "443" : "80")}`;
}

/** The library's answer when the package has not been built. */
const UNBUILT = new Set([
  "artifact-unavailable",
  "device-artifact-unavailable",
]);
/**
 * The extension's package, saved as a file. Resolves to what to say beside
 * its button: empty once saved, or why it was not.
 */
async function downloadExtension(api: ApiClient): Promise<string> {
  try {
    const response = await api.fetch("/api/v1/intake/extension");
    if (!response.ok) await api.json(response);
    const url = URL.createObjectURL(await response.blob()),
      link = document.createElement("a");
    link.href = url;
    link.download = "sciretriever-browser-extension.zip";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return "";
  } catch (error) {
    return error instanceof ApiError && UNBUILT.has(error.code)
      ? "扩展安装包尚未构建"
      : errorMessage(error);
  }
}

/** A button that copies its text and says so once copied. */
function CopyButton({
  text,
  label,
  done,
}: {
  text: string;
  label: string;
  done: string;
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

/**
 * “网页” (page specs “找文献 · 网页”): a paper's page is saved from the
 * extension's toolbar button, and three steps set the extension up, each
 * with its own button. This is the one place the page offers the package;
 * the library does not register extensions, so no connection state is
 * shown. The key is not shown either: a single library's is in the file it
 * wrote at startup (ADR 0077); on a service with accounts each person makes
 * an Agent 钥匙 of their own under “设置 → Agent 接入” (technical 10, 9.4),
 * the key file being the administrator's alone (ADR 0081 §4).
 */
export function WebIntake() {
  const api = useApi();
  const [note, setNote] = useState("");
  const address = libraryAddress();
  const account = useAccount();
  const accounts = !!account.data;
  return (
    <div className="intake-extension">
      <p>在出版社或预印本的文献页面，点击浏览器工具栏中的扩展按钮即可收藏。</p>
      <ol className="intake-extension-steps">
        <li>
          <span>下载扩展安装包。</span>
          <Button
            size="compact"
            onPress={async () => setNote(await downloadExtension(api))}
          >
            下载扩展安装包
          </Button>
          {note ? <span className="ui-description">{note}</span> : null}
        </li>
        <li>
          <span>在浏览器的扩展页面以开发者模式加载。</span>
          <CopyButton
            text="chrome://extensions"
            label="复制扩展页面地址"
            done="已复制扩展页面地址"
          />
        </li>
        <li>
          <span>
            在扩展中填写文献库地址 {address} 与{accounts ? "钥匙" : " Web 密钥"}
            。
          </span>
          <CopyButton
            text={address}
            label="复制文献库地址"
            done="已复制文献库地址"
          />
          {account.isLoading ? null : (
            <p className="ui-description">
              {accounts
                ? intakeStrings.agentKeyWhere
                : intakeStrings.webKeyWhere}
            </p>
          )}
        </li>
      </ol>
    </div>
  );
}
