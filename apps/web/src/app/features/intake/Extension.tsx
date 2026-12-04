import { useState } from "react";
import { Button } from "../../components/index.js";
import { useApi } from "../../data/query.js";
import { libraryAddress } from "../../data/agents.js";
import { CopyButton, downloadPackage } from "../settings/Agents.js";

/**
 * “网页” (page specs “找文献 · 网页”): a paper's page is saved from the
 * extension's toolbar button, and three steps set the extension up, each
 * with its own button. The library does not register extensions (ADR 0075,
 * revised 2026-12-04), so no connection state is shown.
 */
export function WebIntake() {
  const api = useApi();
  const [note, setNote] = useState("");
  const address = libraryAddress();
  return (
    <div className="intake-extension">
      <p>在出版社或预印本的文献页面上，点浏览器工具栏里的扩展按钮即可收藏。</p>
      <ol className="intake-extension-steps">
        <li>
          <span>下载扩展安装包。</span>
          <Button
            size="compact"
            onPress={async () =>
              setNote(await downloadPackage(api, "extension"))
            }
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
          <span>在扩展里填文献库地址 {address} 与 Web 密钥。</span>
          <CopyButton
            text={address}
            label="复制文献库地址"
            done="已复制文献库地址"
          />
        </li>
      </ol>
    </div>
  );
}
