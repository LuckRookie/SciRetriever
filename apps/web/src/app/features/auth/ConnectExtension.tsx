import { grantExtension } from "../../data/connect.js";
import { ConnectCard } from "./ConnectCard.js";

/** What the extension's key may do: always the highest tier. */
const MAY = "能整理与导入文献、取 PDF、解析和加工，会联网或花钱";

/**
 * “允许浏览器扩展” (page specs; technical 10 §9.6): the extension opened
 * this page and takes its key once the address has `done=1`.
 */
export function ConnectExtension() {
  const parameters = new URLSearchParams(location.search);
  const request = parameters.get("request") ?? "";
  const browser = parameters.get("browser")?.trim() || "浏览器";
  return (
    <ConnectCard
      title="允许浏览器扩展"
      usable={!!request}
      granted="已连接，可以回到原来的页面。"
      expired="这个连接请求已失效，请回到扩展重新按“连接”。"
      grant={(_accounts, signal) =>
        grantExtension({ request, browser }, signal)
      }
    >
      {(accounts, who) => (
        <>
          <p className="auth-question">
            {accounts
              ? `让 ${browser} 上的 SciRetriever 扩展以 ${who}的身份把网页收进你的文献库？`
              : `让 ${browser} 上的 SciRetriever 扩展把网页收进这个文献库？`}
          </p>
          <p className="auth-rule">
            {accounts
              ? `扩展会得到一把“联网与加工”的钥匙，${MAY}；它列在“设置 → Agent 与扩展”里，可以随时收回。`
              : `扩展会得到这个文献库的密钥，${MAY}。`}
          </p>
        </>
      )}
    </ConnectCard>
  );
}
