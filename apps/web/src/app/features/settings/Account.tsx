import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Fragment, useState, type ReactNode } from "react";
import {
  Badge,
  Button,
  Definition,
  Definitions,
  ErrorNotice,
  LocalTime,
  Radio,
  RadioGroup,
  Section,
  TextField,
} from "../../components/index.js";
import { ApiError } from "../../data/api.js";
import {
  accountFailure,
  auditText,
  changePassword,
  listAudit,
  createAccount,
  listAccounts,
  manageAccount,
  resetPassword,
  resetServices,
  type Account,
  type AccountRole,
  type ManagedAccount,
} from "../../data/accounts.js";
import {
  OWN_SERVICE_FAILURES,
  PASSWORD_RULE,
  passwordFailure,
} from "../../data/auth.js";
import { useApi } from "../../data/query.js";
import { errorMessage } from "../../strings.js";

const ROLES: Readonly<Record<AccountRole, string>> = {
  admin: "管理员",
  member: "成员",
};
const accountsKey = ["accounts"] as const;
const failureText = (error: unknown, fallback = "") =>
  (error instanceof ApiError &&
    (accountFailure(error.code) || passwordFailure(error.code))) ||
  fallback ||
  errorMessage(error);

/**
 * A block's last row (page specs “设置”): its save at the bottom right, with
 * “有未保存的改动” beside it while there is something to save.
 */
function SaveRow({
  dirty,
  label,
  pending,
  onPress,
}: {
  dirty: boolean;
  label: string;
  pending: boolean;
  onPress: () => void;
}) {
  return (
    <>
      {dirty ? (
        <span className="ui-block-footer-note">有未保存的改动</span>
      ) : null}
      <Button
        variant={dirty ? "primary" : "secondary"}
        isPending={pending}
        disabledReason={dirty ? undefined : "尚无改动"}
        onPress={onPress}
      >
        {label}
      </Button>
    </>
  );
}

/** A new password and the same again, with the rule under them. */
function NewPasswordFields({
  value,
  again,
  onValue,
  onAgain,
  label = "新密码",
}: {
  value: string;
  again: string;
  onValue: (value: string) => void;
  onAgain: (value: string) => void;
  label?: string;
}) {
  return (
    <>
      <Definition term={label} description={PASSWORD_RULE}>
        <TextField
          label={label}
          type="password"
          autoComplete="new-password"
          value={value}
          onChange={onValue}
        />
      </Definition>
      <Definition term="再输一次">
        <TextField
          label="再输一次"
          type="password"
          autoComplete="new-password"
          value={again}
          onChange={onAgain}
          {...(again && value !== again
            ? { errorMessage: "两次输入的密码不一致。" }
            : {})}
        />
      </Definition>
    </>
  );
}

/** 修改密码: current, new and again; the other browsers sign in again after it. */
function ChangePassword() {
  const api = useApi();
  const [current, setCurrent] = useState(""),
    [next, setNext] = useState(""),
    [again, setAgain] = useState(""),
    [done, setDone] = useState(false);
  const change = useMutation({
    mutationFn: () => changePassword(api, current, next),
    onSuccess: () => {
      setCurrent("");
      setNext("");
      setAgain("");
      setDone(true);
    },
  });
  const dirty = !!(current || next || again);
  return (
    <Section
      title="修改密码"
      footer={
        <SaveRow
          dirty={dirty}
          label="修改密码"
          pending={change.isPending}
          onPress={() => {
            if (!current || !next || next !== again) return;
            setDone(false);
            change.mutate();
          }}
        />
      }
    >
      <Definitions>
        <Definition term="当前密码">
          <TextField
            label="当前密码"
            type="password"
            autoComplete="current-password"
            value={current}
            onChange={(value) => {
              setCurrent(value);
              setDone(false);
            }}
          />
        </Definition>
        <NewPasswordFields
          value={next}
          again={again}
          onValue={setNext}
          onAgain={setAgain}
        />
      </Definitions>
      {done ? (
        <p className="settings-account-done" role="status">
          已修改，其他浏览器需要重新登录。
        </p>
      ) : null}
      {change.isError ? (
        <ErrorNotice message={failureText(change.error)} />
      ) : null}
    </Section>
  );
}

/** 新建账号: the block that opens above the table. */
function NewAccount({ onClose }: { onClose: () => void }) {
  const api = useApi(),
    queries = useQueryClient();
  const [username, setUsername] = useState(""),
    [displayName, setDisplayName] = useState(""),
    [role, setRole] = useState<AccountRole>("member"),
    [password, setPassword] = useState(""),
    [again, setAgain] = useState("");
  const create = useMutation({
    mutationFn: () =>
      createAccount(api, {
        username: username.trim(),
        displayName: displayName.trim() || username.trim(),
        role,
        initialPassword: password,
      }),
    onSuccess: () => {
      void queries.invalidateQueries({ queryKey: accountsKey });
      onClose();
    },
  });
  const ready = !!username.trim() && !!password && password === again;
  return (
    <div className="settings-account-new" role="group" aria-label="新建账号">
      <p className="ui-description">此人首次登录后需要修改密码。</p>
      <Definitions>
        <Definition term="用户名">
          <TextField
            label="用户名"
            autoComplete="off"
            value={username}
            onChange={setUsername}
          />
        </Definition>
        <Definition term="显示名" description="不填时与用户名相同。">
          <TextField
            label="显示名"
            autoComplete="off"
            value={displayName}
            onChange={setDisplayName}
          />
        </Definition>
        <Definition term="身份">
          <RadioGroup
            label="身份"
            segmented
            value={role}
            onChange={(value) =>
              setRole(value === "admin" ? "admin" : "member")
            }
          >
            <Radio value="member">成员</Radio>
            <Radio value="admin">管理员</Radio>
          </RadioGroup>
        </Definition>
        <NewPasswordFields
          label="初始密码"
          value={password}
          again={again}
          onValue={setPassword}
          onAgain={setAgain}
        />
      </Definitions>
      {create.isError ? (
        <ErrorNotice message={failureText(create.error)} />
      ) : null}
      <div className="settings-account-actions">
        <Button variant="text" onPress={onClose}>
          取消
        </Button>
        <Button
          variant="primary"
          isPending={create.isPending}
          disabledReason={
            ready ? undefined : "填写用户名，并输入两次相同的初始密码"
          }
          onPress={() => create.mutate()}
        >
          新建账号
        </Button>
      </div>
    </div>
  );
}

/** 重置密码, opened in its row: a new password and the same again. */
function ResetPassword({
  account,
  onClose,
}: {
  account: ManagedAccount;
  onClose: () => void;
}) {
  const api = useApi(),
    queries = useQueryClient();
  const [password, setPassword] = useState(""),
    [again, setAgain] = useState("");
  const reset = useMutation({
    mutationFn: () => resetPassword(api, account.id, password),
    onSuccess: () => {
      void queries.invalidateQueries({ queryKey: accountsKey });
      onClose();
    },
  });
  return (
    <div
      className="settings-account-reset"
      role="group"
      aria-label={`重置密码：${account.username}`}
    >
      <Definitions>
        <NewPasswordFields
          value={password}
          again={again}
          onValue={setPassword}
          onAgain={setAgain}
        />
      </Definitions>
      <p className="ui-description">
        重置后此人立即退出登录，下次登录时需要修改密码。
      </p>
      {reset.isError ? (
        <ErrorNotice message={failureText(reset.error)} />
      ) : null}
      <div className="settings-account-actions">
        <Button variant="text" onPress={onClose}>
          取消
        </Button>
        <Button
          variant="primary"
          isPending={reset.isPending}
          disabledReason={
            password && password === again ? undefined : "输入两次相同的新密码"
          }
          onPress={() => reset.mutate()}
        >
          重置密码
        </Button>
      </div>
    </div>
  );
}

const libraryState = (library: ManagedAccount["library"]): ReactNode =>
  library.failed ? (
    <Badge status="failed">出错</Badge>
  ) : library.open || library.busy ? (
    <Badge status="completed">已打开</Badge>
  ) : (
    <Badge status="unavailable">未打开</Badge>
  );

/**
 * 账号管理 (page specs “设置 → 账号”; technical 10, 6): one row an account,
 * nothing of anyone's papers; 新建账号 opens above the table, 重置密码 in its
 * row, 停用 asks first.
 */
function ManageAccounts({ me }: { me: Account }) {
  const api = useApi(),
    queries = useQueryClient();
  const [creating, setCreating] = useState(false),
    [resetting, setResetting] = useState<string | null>(null);
  const accounts = useQuery({
    queryKey: accountsKey,
    queryFn: ({ signal }) => listAccounts(api, signal),
  });
  const act = useMutation({
    mutationFn: ({
      id,
      action,
    }: {
      id: string;
      action: "disable" | "enable" | "reopen" | "reset-services";
    }) =>
      action === "reset-services"
        ? resetServices(api, id)
        : manageAccount(api, id, action),
    onSettled: () => void queries.invalidateQueries({ queryKey: accountsKey }),
  });
  const busy = (id: string, action: string) =>
    act.isPending &&
    act.variables?.id === id &&
    act.variables.action === action;
  return (
    <Section
      title="账号管理"
      action={
        creating ? null : (
          <Button onPress={() => setCreating(true)}>新建账号</Button>
        )
      }
    >
      {creating ? <NewAccount onClose={() => setCreating(false)} /> : null}
      {accounts.isError ? (
        <ErrorNotice
          message={errorMessage(accounts.error)}
          onRetry={() => void accounts.refetch()}
        />
      ) : accounts.isPending ? (
        <p role="status">正在读取账号…</p>
      ) : (
        <div className="ui-table-wrap">
          <table className="ui-data-table settings-accounts" aria-label="账号">
            <thead>
              <tr>
                <th scope="col">用户名</th>
                <th scope="col">身份</th>
                <th scope="col">状态</th>
                <th scope="col">文献库</th>
                <th scope="col">最近登录</th>
                <th scope="col">操作</th>
              </tr>
            </thead>
            <tbody>
              {accounts.data.map((item) => {
                const self = item.id === me.id;
                return (
                  <Fragment key={item.id}>
                    <tr data-account={item.username}>
                      <td>
                        <span className="settings-account-name">
                          {item.username}
                        </span>
                        {item.displayName &&
                        item.displayName !== item.username ? (
                          <span className="settings-account-display">
                            {item.displayName}
                          </span>
                        ) : null}
                      </td>
                      <td>{ROLES[item.role]}</td>
                      <td>
                        {item.status === "disabled" ? (
                          <Badge status="unavailable">已停用</Badge>
                        ) : (
                          <Badge status="completed">启用</Badge>
                        )}
                      </td>
                      <td>{libraryState(item.library)}</td>
                      <td>
                        {item.lastLoginAt ? (
                          <LocalTime value={item.lastLoginAt} />
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className="settings-account-ops">
                        {item.status === "disabled" ? (
                          <Button
                            variant="text"
                            size="compact"
                            aria-label={`启用：${item.username}`}
                            isPending={busy(item.id, "enable")}
                            onPress={() =>
                              act.mutate({ id: item.id, action: "enable" })
                            }
                          >
                            启用
                          </Button>
                        ) : self ? null : (
                          <Button
                            variant="text"
                            size="compact"
                            aria-label={`停用：${item.username}`}
                            isPending={busy(item.id, "disable")}
                            confirm={{
                              title: `停用「${item.username}」？`,
                              description:
                                "停用后此人立即退出登录，文献库原样保留。",
                              confirmLabel: "停用",
                            }}
                            onPress={() =>
                              act.mutate({ id: item.id, action: "disable" })
                            }
                          >
                            停用
                          </Button>
                        )}
                        <Button
                          variant="text"
                          size="compact"
                          aria-label={`重置密码：${item.username}`}
                          aria-expanded={resetting === item.id}
                          onPress={() =>
                            setResetting(resetting === item.id ? null : item.id)
                          }
                        >
                          重置密码
                        </Button>
                        {item.library.failed ? (
                          // Hovered, it says why (page specs “设置 → 账号”).
                          <span
                            className="settings-account-why"
                            title={item.library.failureReason ?? undefined}
                          >
                            <Button
                              variant="text"
                              size="compact"
                              aria-label={`重新打开：${item.username}`}
                              isPending={busy(item.id, "reopen")}
                              onPress={() =>
                                act.mutate({ id: item.id, action: "reopen" })
                              }
                            >
                              重新打开
                            </Button>
                          </span>
                        ) : null}
                        {item.library.failed &&
                        item.library.failureCode &&
                        OWN_SERVICE_FAILURES.has(item.library.failureCode) ? (
                          <Button
                            variant="text"
                            size="compact"
                            aria-label={`恢复统一配置：${item.username}`}
                            isPending={busy(item.id, "reset-services")}
                            confirm={{
                              title: `恢复「${item.username}」的统一配置？`,
                              description:
                                "将删除此人自己的模型服务与解析服务，含密钥，然后重新打开文献库。",
                              confirmLabel: "恢复统一配置",
                            }}
                            onPress={() =>
                              act.mutate({
                                id: item.id,
                                action: "reset-services",
                              })
                            }
                          >
                            恢复统一配置
                          </Button>
                        ) : null}
                      </td>
                    </tr>
                    {resetting === item.id ? (
                      <tr className="settings-account-expanded">
                        <td colSpan={6}>
                          <ResetPassword
                            account={item}
                            onClose={() => setResetting(null)}
                          />
                        </td>
                      </tr>
                    ) : null}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {act.isError ? <ErrorNotice message={failureText(act.error)} /> : null}
    </Section>
  );
}

/**
 * 维护记录 (page specs “设置 → 账号”; technical 10, 9.5): every record
 * about this account, newest first, twenty at a time.
 */
function MaintenanceRecords() {
  const api = useApi();
  const records = useInfiniteQuery({
    queryKey: ["account", "audit"],
    queryFn: ({ pageParam, signal }) => listAudit(api, pageParam, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
  });
  const rows = (records.data?.pages ?? []).flatMap((page) => page.items);
  return (
    <Section title="维护记录">
      {records.isError && !records.data ? (
        <ErrorNotice
          message={errorMessage(records.error)}
          onRetry={() => void records.refetch()}
        />
      ) : records.isPending ? (
        <p role="status">正在读取维护记录…</p>
      ) : (
        <>
          {rows.length ? (
            <div className="ui-table-wrap">
              <table
                className="ui-data-table settings-audit"
                aria-label="维护记录"
              >
                <thead>
                  <tr>
                    <th scope="col">时间</th>
                    <th scope="col">事项</th>
                    <th scope="col">操作者</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((item) => {
                    const { text, raw } = auditText(item);
                    return (
                      <tr key={item.id}>
                        <td>
                          <LocalTime value={item.at} />
                        </td>
                        <td {...(raw ? { title: raw } : {})}>{text}</td>
                        <td>{item.actorName ?? "—"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="ui-description">没有记录</p>
          )}
          {records.hasNextPage ? (
            <div className="settings-account-actions">
              <Button
                variant="text"
                isPending={records.isFetchingNextPage}
                onPress={() => void records.fetchNextPage()}
              >
                显示更多
              </Button>
            </div>
          ) : null}
          {records.isError && records.data ? (
            <ErrorNotice message={errorMessage(records.error)} />
          ) : null}
        </>
      )}
    </Section>
  );
}

/**
 * “设置 → 账号” (page specs): only on a service with accounts. 我的账号,
 * 修改密码 and 维护记录 for everyone; the administrator also manages the
 * accounts.
 */
export function AccountSettings({ me }: { me: Account }) {
  return (
    <>
      <Section title="我的账号">
        <Definitions>
          <Definition term="用户名">{me.username}</Definition>
          <Definition term="显示名">{me.displayName || "—"}</Definition>
          <Definition term="身份">{ROLES[me.role]}</Definition>
        </Definitions>
      </Section>
      <ChangePassword />
      {me.role === "admin" ? <ManageAccounts me={me} /> : null}
      <MaintenanceRecords />
    </>
  );
}
