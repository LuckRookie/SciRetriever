import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, ErrorNotice } from "../../components/index.js";
import { useApi } from "../../data/query.js";
import {
  browserName,
  readBrowserSessions,
  signOutBrowser,
  signOutEveryBrowser,
  sinceTime,
} from "../../data/browser-sessions.js";
import { errorMessage, localTime } from "../../strings.js";

const sessionsKey = ["auth-sessions"] as const;

/**
 * The page's last part, in no section (page specs “设置”): the signed-in
 * browsers, each with its 退出, then 退出所有浏览器 (asked once) and 退出登录
 * (this browser only).
 */
export function SignedInBrowsers() {
  const api = useApi(),
    queries = useQueryClient();
  const sessions = useQuery({
    queryKey: sessionsKey,
    queryFn: ({ signal }) => readBrowserSessions(api, signal),
  });
  const signOut = useMutation({
    mutationFn: (id: string) => signOutBrowser(api, id),
    onSettled: () => void queries.invalidateQueries({ queryKey: sessionsKey }),
  });
  const everyone = useMutation({
    mutationFn: () => signOutEveryBrowser(api),
  });
  const logout = useMutation({ mutationFn: () => api.logout() });
  const failure = signOut.error ?? everyone.error ?? logout.error;
  return (
    <section className="settings-browsers" aria-label="已登录的浏览器">
      <h2>已登录的浏览器</h2>
      {sessions.isError ? (
        <ErrorNotice
          message={errorMessage(sessions.error)}
          onRetry={() => void sessions.refetch()}
        />
      ) : (
        <ul className="settings-browser-list">
          {(sessions.data ?? []).map((session) => (
            <li
              key={session.id}
              className="settings-browser"
              data-current={session.current || undefined}
            >
              <span className="settings-browser-name">
                {browserName(session)}
                {session.current ? (
                  <span className="settings-browser-current">当前</span>
                ) : null}
              </span>
              <span className="settings-browser-times">
                <span title={localTime(session.created_at)}>
                  登录 {sinceTime(session.created_at)}
                </span>
                {" · "}
                <span title={localTime(session.last_used_at)}>
                  最近使用 {sinceTime(session.last_used_at)}
                </span>
              </span>
              <Button
                variant="text"
                size="compact"
                aria-label={`退出：${browserName(session)}${session.current ? "（当前）" : ""}`}
                isPending={
                  signOut.isPending && signOut.variables === session.id
                }
                onPress={() => signOut.mutate(session.id)}
              >
                退出
              </Button>
            </li>
          ))}
        </ul>
      )}
      <div className="settings-logout">
        <Button
          variant="text"
          isPending={everyone.isPending}
          confirm={{
            title: "退出所有浏览器？",
            description:
              "这里列出的浏览器都要重新登录，包括当前这一个；已提交的后台任务继续运行。",
            confirmLabel: "全部退出",
          }}
          onPress={() => everyone.mutate()}
        >
          退出所有浏览器
        </Button>
        <Button
          variant="text"
          isPending={logout.isPending}
          onPress={() => logout.mutate()}
        >
          退出登录
        </Button>
        <span className="ui-description">
          退出登录只退出当前这个浏览器；已提交的后台任务继续运行。
        </span>
      </div>
      {failure ? <ErrorNotice message={errorMessage(failure)} /> : null}
    </section>
  );
}
