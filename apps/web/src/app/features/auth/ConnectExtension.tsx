import { useEffect, useRef, useState } from "react";
import { Button } from "../../components/actions.js";
import { loginStatus } from "../../data/auth.js";
import {
  grantExtension,
  signedIn,
  type SignedIn,
} from "../../data/extension-connect.js";
import { AuthPage } from "./AuthPage.js";

/**
 * “允许浏览器扩展” (page specs; technical 10 §9.6): the extension opened
 * this page with its request number; the person signed in here allows it,
 * and the library holds a key for the extension to take. Not signed in,
 * the login page comes first and returns here with the same address.
 */
type Card =
  | { kind: "checking" }
  /** Asking; `who` is the account on a service with accounts. */
  | { kind: "ask"; accounts: boolean; who: SignedIn | null }
  | { kind: "granted" }
  | { kind: "refused" }
  | { kind: "expired" }
  | { kind: "full" };

const said = (who: SignedIn) =>
  who.displayName === who.username
    ? who.username
    : `${who.displayName}（${who.username}）`;

/** What the extension's key may do: always the highest tier. */
const MAY = "能整理与导入文献、取 PDF、解析和加工，会联网或花钱";

export function ConnectExtension() {
  const parameters = new URLSearchParams(location.search);
  const request = parameters.get("request") ?? "";
  const browser = parameters.get("browser")?.trim() || "浏览器";
  const [card, setCard] = useState<Card>(() =>
    !request
      ? { kind: "expired" }
      : parameters.get("done") === "1"
        ? { kind: "granted" }
        : { kind: "checking" },
  );
  const [pending, setPending] = useState(false),
    [error, setError] = useState("");
  const controller = useRef(new AbortController());
  useEffect(() => {
    document.title = "允许浏览器扩展 · SciRetriever";
    const stop = controller.current;
    const asked = new URLSearchParams(location.search);
    // Settled by the address alone: nothing to ask the library.
    if (asked.get("request") && asked.get("done") !== "1")
      void loginStatus(stop.signal)
        .then(async (status) => {
          if (!status.authenticated || status.mustChangePassword) {
            location.replace(
              `/auth?next=${encodeURIComponent(`${location.pathname}${location.search}`)}`,
            );
            return;
          }
          const who = status.accounts ? await signedIn(stop.signal) : null;
          if (!stop.signal.aborted)
            setCard({ kind: "ask", accounts: status.accounts, who });
        })
        .catch(() => {
          if (!stop.signal.aborted) setError("暂时无法确认登录状态。");
        });
    return () => stop.abort();
  }, []);
  const allow = () => {
    if (pending) return;
    setPending(true);
    setError("");
    void grantExtension({ request, browser }, controller.current.signal)
      .then((outcome) => {
        if (outcome === "granted") {
          // The extension watches for this address, then closes the page.
          // The address as it was, `done=1` added: the request is in it.
          history.replaceState(
            null,
            "",
            `${location.pathname}${location.search}&done=1`,
          );
          setCard({ kind: "granted" });
        } else setCard({ kind: outcome === "used" ? "expired" : "full" });
      })
      .catch((failure) => {
        if (!controller.current.signal.aborted)
          setError(
            failure instanceof Error
              ? failure.message
              : "暂时无法允许，请稍后重试。",
          );
      })
      .finally(() => setPending(false));
  };
  return (
    <AuthPage accounts={card.kind === "ask" && card.accounts}>
      <h1>允许浏览器扩展</h1>
      {card.kind === "ask" ? (
        <>
          <p className="auth-question">
            {card.accounts
              ? `让 ${browser} 上的 SciRetriever 扩展以 ${card.who ? said(card.who) : "你的账号"}的身份把网页收进你的文献库？`
              : `让 ${browser} 上的 SciRetriever 扩展把网页收进这个文献库？`}
          </p>
          <p className="auth-rule">
            {card.accounts
              ? `扩展会得到一把“联网与加工”的钥匙，${MAY}；它列在“设置 → Agent 接入”里，可以随时收回。`
              : `扩展会得到这个文献库的密钥，${MAY}。`}
          </p>
          <p className="auth-error" role="alert" aria-live="polite">
            {error}
          </p>
          <div className="auth-actions">
            <Button
              isDisabled={pending}
              onPress={() => setCard({ kind: "refused" })}
            >
              不允许
            </Button>
            <Button variant="primary" isPending={pending} onPress={allow}>
              允许
            </Button>
          </div>
        </>
      ) : card.kind === "checking" ? (
        <p className="auth-error" role="alert" aria-live="polite">
          {error}
        </p>
      ) : (
        <Outcome kind={card.kind} />
      )}
    </AuthPage>
  );
}

/** What is left to say once the question is settled. */
function Outcome({
  kind,
}: {
  kind: "granted" | "refused" | "expired" | "full";
}) {
  switch (kind) {
    case "granted":
      return <p className="auth-intro">已连接，可以回到原来的页面。</p>;
    case "refused":
      return <p className="auth-intro">已拒绝，可以关闭这一页。</p>;
    case "expired":
      return (
        <p className="auth-intro">
          这个连接请求已失效，请回到扩展重新按“连接”。
        </p>
      );
    case "full":
      return (
        <>
          <p className="auth-intro">
            你的 Agent 钥匙已满 20 把，请先在“设置 → Agent 接入”吊销不用的。
          </p>
          <div className="auth-actions">
            <Button
              variant="primary"
              onPress={() => location.assign("/?view=set&setting=agents")}
            >
              打开 Agent 接入
            </Button>
          </div>
        </>
      );
    default: {
      const unhandled: never = kind;
      return unhandled;
    }
  }
}
