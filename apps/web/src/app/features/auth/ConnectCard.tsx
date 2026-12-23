import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "../../components/actions.js";
import { loginStatus } from "../../data/auth.js";
import {
  signedIn,
  type GrantOutcome,
  type SignedIn,
} from "../../data/connect.js";
import { AuthPage } from "./AuthPage.js";

/**
 * The card a connection is allowed on (page specs “允许浏览器扩展”“允许
 * Agent 连接”; technical 10 §9.6): what asks opened this page with its
 * request number; the person signed in here allows it, and the library
 * holds a key for it to take. Not signed in, the login page comes first and
 * returns here with the same address.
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

export function ConnectCard({
  title,
  usable,
  granted,
  expired,
  problem,
  grant,
  children,
}: {
  title: string;
  /** False when the address has no request that could be allowed. */
  usable: boolean;
  /** What is said once it is allowed, and when the request is no longer good. */
  granted: string;
  expired: string;
  /** Why it cannot be allowed as it stands. */
  problem?: (accounts: boolean) => string;
  grant: (accounts: boolean, signal: AbortSignal) => Promise<GrantOutcome>;
  /** The question; `who` is the account asked for, on a service with accounts. */
  children: (accounts: boolean, who: string) => ReactNode;
}) {
  // As the page was opened: `done=1` is added once it is allowed.
  const [opened] = useState<Card>(() =>
    !usable
      ? { kind: "expired" }
      : new URLSearchParams(location.search).get("done") === "1"
        ? { kind: "granted" }
        : { kind: "checking" },
  );
  const [card, setCard] = useState(opened);
  const [pending, setPending] = useState(false),
    [error, setError] = useState("");
  const controller = useRef(new AbortController());
  useEffect(() => {
    document.title = `${title} · SciRetriever`;
    const stop = controller.current;
    // Settled by the address alone: nothing to ask the library.
    if (opened.kind === "checking")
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
  }, [title, opened]);
  const allow = (accounts: boolean) => {
    if (pending) return;
    setPending(true);
    setError("");
    void grant(accounts, controller.current.signal)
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
      <h1>{title}</h1>
      {card.kind === "ask" ? (
        <>
          {children(card.accounts, card.who ? said(card.who) : "你的账号")}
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
            <Button
              variant="primary"
              isPending={pending}
              disabledReason={problem?.(card.accounts) || undefined}
              onPress={() => allow(card.accounts)}
            >
              允许
            </Button>
          </div>
        </>
      ) : card.kind === "checking" ? (
        <p className="auth-error" role="alert" aria-live="polite">
          {error}
        </p>
      ) : (
        <Outcome kind={card.kind} granted={granted} expired={expired} />
      )}
    </AuthPage>
  );
}

/** What is left to say once the question is settled. */
function Outcome({
  kind,
  granted,
  expired,
}: {
  kind: "granted" | "refused" | "expired" | "full";
  granted: string;
  expired: string;
}) {
  const words = {
    granted,
    refused: "已拒绝，可以关闭这一页。",
    expired,
    full: "你的 Agent 钥匙已满 20 把，请先在“设置 → Agent 与扩展”吊销不用的。",
  };
  return (
    <>
      <p className="auth-intro" role="status">
        {words[kind]}
      </p>
      {kind === "full" ? (
        <div className="auth-actions">
          <Button
            variant="primary"
            onPress={() => location.assign("/?view=set&setting=agents")}
          >
            打开“Agent 与扩展”
          </Button>
        </div>
      ) : null}
    </>
  );
}
