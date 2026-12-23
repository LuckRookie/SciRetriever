import { useState } from "react";
import { Button, Row, RowSection, Rows } from "../../components/index.js";
import { useApi } from "../../data/query.js";
import { ApiError, type ApiClient } from "../../data/api.js";
import { copyText } from "../../../browser-platform.js";
import { errorMessage } from "../../strings.js";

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
 * 浏览器扩展 (page specs “设置 → Agent 与扩展”): three steps set the
 * extension up, each with its own button. This is the one place the Web
 * offers the package; the library does not register extensions, so no
 * connection state is shown. No key is asked for: the extension opens this
 * library's page to be allowed there (technical 10, 9.6).
 */
export function ExtensionSetup() {
  const api = useApi();
  const [note, setNote] = useState("");
  const address = libraryAddress();
  return (
    <RowSection
      title="浏览器扩展"
      aside="在文献的网页上点工具栏中的扩展按钮即可收藏"
    >
      <Rows label="安装浏览器扩展" className="settings-extension">
        <Row plain name="1. 下载安装包，解压到固定的文件夹" error={note}>
          <Button
            size="compact"
            onPress={async () => setNote(await downloadExtension(api))}
          >
            下载安装包
          </Button>
        </Row>
        <Row plain name="2. 在浏览器的扩展页面打开“开发者模式”，加载此文件夹">
          <CopyButton
            text="chrome://extensions"
            label="复制扩展页面地址"
            done="已复制扩展页面地址"
          />
        </Row>
        <Row
          plain
          name={
            <span>
              3. 在扩展中填写文献库地址 <code>{address}</code>
              ，按“连接”，在打开的网页中允许
            </span>
          }
        >
          <CopyButton
            text={address}
            label="复制文献库地址"
            done="已复制文献库地址"
          />
        </Row>
      </Rows>
    </RowSection>
  );
}
