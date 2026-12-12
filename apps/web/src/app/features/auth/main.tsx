import { useEffect, useId, useRef, useState, type RefObject } from "react";
import { createRoot } from "react-dom/client";
import { Button, IconButton } from "../../components/actions.js";
import { MotionProvider } from "../../motion/index.js";
import {
  OWN_SERVICE_FAILURES,
  PASSWORD_RULE,
  libraryProblem,
  loginDestination,
  loginStatus,
  resetOwnServices,
  setFirstPassword,
  signIn,
  signOut,
} from "../../data/auth.js";
import { readTheme, bindTheme } from "../../data/preferences.js";
import "../../styles/tokens.css";
import "../../styles/font-faces.css";
import "../../styles/font-faces-cjk.css";
import "../../styles/base.css";
import "../../styles/components.css";
import "../../styles/motion.css";
import "./auth.css";
import "../../../../entry/public/react-aria.css";

/** A password box with its show/hide eye (page specs “登录”). */
function PasswordInput({
  id,
  label,
  value,
  onChange,
  autoComplete,
  autoFocus = false,
  invalid,
  inputRef,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  autoComplete: string;
  autoFocus?: boolean;
  invalid: boolean;
  inputRef?: RefObject<HTMLInputElement | null>;
}) {
  const [show, setShow] = useState(false);
  return (
    <>
      <label className="ui-label" htmlFor={id}>
        {label}
      </label>
      <div className="auth-input">
        <input
          ref={inputRef}
          id={id}
          name={id}
          type={show ? "text" : "password"}
          autoComplete={autoComplete}
          required
          autoFocus={autoFocus}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          aria-describedby="login-error"
          aria-invalid={invalid}
        />
        <IconButton
          aria-label={show ? "隐藏密码" : "显示密码"}
          aria-pressed={show}
          variant="text"
          type="button"
          onPress={() => setShow((value) => !value)}
        >
          <svg
            viewBox="0 0 24 24"
            width="20"
            height="20"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            aria-hidden="true"
          >
            <path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12Z" />
            <circle cx="12" cy="12" r="3" />
            {show ? <path d="M3 3 21 21" /> : null}
          </svg>
        </IconButton>
      </div>
    </>
  );
}

/**
 * “设置新密码” (page specs “登录”; accounts 4.2): the same card, asked for
 * when the account must set its own password before anything else.
 */
function NewPassword({ onDone }: { onDone: () => void }) {
  const [current, setCurrent] = useState(""),
    [next, setNext] = useState(""),
    [again, setAgain] = useState(""),
    [pending, setPending] = useState(false),
    [error, setError] = useState("");
  const busy = useRef(false),
    controller = useRef(new AbortController()),
    rule = useId();
  useEffect(() => {
    const stop = controller.current;
    return () => stop.abort();
  }, []);
  return (
    <>
      <h1>设置新密码</h1>
      <p className="auth-intro">首次登录或密码已重置，请先设置新密码。</p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (busy.current || !current || !next) return;
          if (next !== again) {
            setError("两次输入的新密码不一致。");
            return;
          }
          busy.current = true;
          setPending(true);
          setError("");
          void setFirstPassword(current, next, controller.current.signal)
            .then(onDone)
            .catch((failure) => {
              if (!controller.current.signal.aborted)
                setError(
                  failure instanceof Error
                    ? failure.message
                    : "暂时无法修改密码，请稍后重试。",
                );
            })
            .finally(() => {
              busy.current = false;
              setPending(false);
            });
        }}
      >
        <PasswordInput
          id="current-password"
          label="当前密码"
          value={current}
          onChange={setCurrent}
          autoComplete="current-password"
          autoFocus
          invalid={!!error}
        />
        <div className="auth-gap" />
        <PasswordInput
          id="new-password"
          label="新密码"
          value={next}
          onChange={setNext}
          autoComplete="new-password"
          invalid={!!error}
        />
        <div className="auth-gap" />
        <PasswordInput
          id="new-password-again"
          label="再输一次"
          value={again}
          onChange={setAgain}
          autoComplete="new-password"
          invalid={!!error}
        />
        <p id={rule} className="auth-rule">
          {PASSWORD_RULE}
        </p>
        <p
          id="login-error"
          className="auth-error"
          role="alert"
          aria-live="polite"
        >
          {error}
        </p>
        <Button
          id="login-submit"
          type="submit"
          variant="primary"
          isPending={pending}
        >
          {pending ? "正在保存…" : "保存并进入"}
        </Button>
      </form>
    </>
  );
}

/**
 * “文献库暂时打不开” (page specs “登录”; accounts 10.3): signed in, but the
 * library does not open. The reason as the portal gives it, 重试, and for
 * the member's own broken services 恢复为统一配置, asked first.
 */
function LibraryUnavailable({
  problem,
  onEnter,
}: {
  problem: { code: string | null; reason: string | null };
  onEnter: () => void;
}) {
  const [asking, setAsking] = useState(false),
    [pending, setPending] = useState<"" | "reset" | "out">(""),
    [error, setError] = useState("");
  const controller = useRef(new AbortController());
  useEffect(() => {
    const stop = controller.current;
    return () => stop.abort();
  }, []);
  const own = !!problem.code && OWN_SERVICE_FAILURES.has(problem.code);
  const act = (kind: "reset" | "out") => {
    if (pending) return;
    setPending(kind);
    setError("");
    void (
      kind === "reset"
        ? resetOwnServices(controller.current.signal).then(onEnter)
        : signOut(controller.current.signal).then(() =>
            location.replace("/auth"),
          )
    )
      .catch((failure) => {
        if (!controller.current.signal.aborted)
          setError(
            failure instanceof Error ? failure.message : "操作未完成，请重试。",
          );
      })
      .finally(() => setPending(""));
  };
  return (
    <>
      <h1>文献库暂时打不开</h1>
      <p className="auth-intro auth-library-reason">
        {problem.code === "library-capacity"
          ? "同时打开的文献库已满，请稍后再试。"
          : (problem.reason ??
            "文献库未能打开，请稍后重试；问题持续时请联系管理员。")}
      </p>
      {asking ? (
        <div className="auth-confirm" role="group" aria-label="恢复为统一配置">
          <p>将删除你自己的模型服务与解析服务，含密钥。</p>
          <div className="auth-actions">
            <Button onPress={() => setAsking(false)}>取消</Button>
            <Button
              variant="danger"
              isPending={pending === "reset"}
              onPress={() => act("reset")}
            >
              恢复为统一配置
            </Button>
          </div>
        </div>
      ) : (
        <div className="auth-actions">
          {own ? (
            <Button onPress={() => setAsking(true)}>恢复为统一配置</Button>
          ) : null}
          <Button variant="primary" onPress={onEnter}>
            重试
          </Button>
        </div>
      )}
      <p className="auth-error" role="alert" aria-live="polite">
        {error}
      </p>
      <Button
        variant="text"
        isPending={pending === "out"}
        onPress={() => act("out")}
      >
        退出登录
      </Button>
    </>
  );
}

function Login() {
  const [status, setStatus] = useState<{
    accounts: boolean;
    change: boolean;
    /** Signed in, but the library does not open (page specs “登录”). */
    library?: { code: string | null; reason: string | null };
  } | null>(null);
  const [username, setUsername] = useState(""),
    [password, setPassword] = useState(""),
    [pending, setPending] = useState(false),
    [error, setError] = useState(""),
    // The status could not be read: which form to show is not known yet.
    [unknown, setUnknown] = useState(false),
    [checking, setChecking] = useState(false);
  const input = useRef<HTMLInputElement>(null),
    busy = useRef(false),
    controller = useRef(new AbortController()),
    check = useRef(() => {});
  const enter = () =>
    location.replace(loginDestination(location.search, location.origin));
  useEffect(() => {
    const unbindTheme = bindTheme(readTheme());
    const stop = controller.current;
    check.current = () => {
      setChecking(true);
      void loginStatus(stop.signal)
        .then(async (value) => {
          if (stop.signal.aborted) return;
          setUnknown(false);
          if (value.authenticated && !value.mustChangePassword) {
            // A service with accounts sends a page whose library does not
            // open here with `library=<code>`; the portal says why.
            const asked = new URLSearchParams(location.search).get("library");
            const problem = value.accounts
              ? await libraryProblem(stop.signal).catch(() => null)
              : null;
            if (stop.signal.aborted) return;
            if (value.accounts && (asked || problem?.failed))
              setStatus({
                accounts: true,
                change: false,
                library: {
                  code: problem?.code ?? asked,
                  reason: problem?.reason ?? null,
                },
              });
            else
              location.replace(
                loginDestination(location.search, location.origin),
              );
          } else
            setStatus({
              accounts: value.accounts,
              change: value.authenticated && value.mustChangePassword,
            });
        })
        .catch(() => {
          // Neither form is right until the status is known: a password
          // alone fails behind the account portal (page specs “登录”).
          if (!stop.signal.aborted) setUnknown(true);
        })
        .finally(() => {
          if (!stop.signal.aborted) setChecking(false);
        });
    };
    check.current();
    return () => {
      unbindTheme();
      stop.abort();
    };
  }, []);
  const accounts = status?.accounts ?? false;
  return (
    <div className="auth-page">
      <header className="auth-brand">
        <span aria-hidden="true" className="auth-logo">
          S
        </span>
        SciRetriever
      </header>
      <main className="auth-main" data-accounts={accounts ? "" : undefined}>
        {status?.change ? (
          <NewPassword onDone={enter} />
        ) : status?.library ? (
          <LibraryUnavailable problem={status.library} onEnter={enter} />
        ) : unknown && !status ? (
          <>
            <h1>打开文献库</h1>
            <p className="auth-error" role="alert">
              暂时无法确认登录方式。
            </p>
            <Button
              variant="primary"
              isPending={checking}
              onPress={() => check.current()}
            >
              {checking ? "正在确认…" : "重试"}
            </Button>
          </>
        ) : (
          <>
            <h1>打开文献库</h1>
            <p className="auth-intro">
              {accounts
                ? "用你的账号登录。"
                : "输入访问密码，或启动终端显示的 API key，继续阅读与处理文献。"}
            </p>
            <form
              aria-busy={status === null}
              onSubmit={(event) => {
                event.preventDefault();
                // Until the status is known, which credentials to send is not.
                if (
                  busy.current ||
                  !status ||
                  !password ||
                  (accounts && !username)
                )
                  return;
                busy.current = true;
                setPending(true);
                setError("");
                void signIn(
                  accounts ? { username, password } : { password },
                  controller.current.signal,
                )
                  .then((result) => {
                    setPassword("");
                    if (result.mustChangePassword)
                      setStatus({ accounts, change: true });
                    else enter();
                  })
                  .catch((failure) => {
                    if (!controller.current.signal.aborted) {
                      setError(
                        failure instanceof Error
                          ? failure.message
                          : "登录失败，请重试。",
                      );
                      input.current?.focus();
                      input.current?.select();
                    }
                  })
                  .finally(() => {
                    busy.current = false;
                    setPending(false);
                  });
              }}
            >
              {accounts ? (
                <>
                  <label className="ui-label" htmlFor="access-username">
                    用户名
                  </label>
                  <div className="auth-input">
                    <input
                      id="access-username"
                      name="username"
                      type="text"
                      autoComplete="username"
                      autoCapitalize="none"
                      spellCheck={false}
                      required
                      autoFocus
                      value={username}
                      onChange={(event) => setUsername(event.target.value)}
                      aria-describedby="login-error"
                      aria-invalid={!!error}
                    />
                  </div>
                  <div className="auth-gap" />
                </>
              ) : null}
              <PasswordInput
                id="access-password"
                label={accounts ? "密码" : "密码或 API key"}
                value={password}
                onChange={setPassword}
                autoComplete="current-password"
                autoFocus={!accounts}
                invalid={!!error}
                inputRef={input}
              />
              <p
                id="login-error"
                className="auth-error"
                role="alert"
                aria-live="polite"
              >
                {error}
              </p>
              <Button
                id="login-submit"
                type="submit"
                variant="primary"
                isPending={pending}
                isDisabled={!status}
              >
                {pending ? "正在登录…" : "进入文献库"}
              </Button>
            </form>
            <p className="auth-note">
              文献与任务保存在服务器上。登录有效期为 30 天，可在设置中退出。
            </p>
          </>
        )}
      </main>
    </div>
  );
}
const root = document.getElementById("auth-root");
if (!root) throw new Error("Authentication root is missing");
createRoot(root).render(
  <MotionProvider>
    <Login />
  </MotionProvider>,
);
