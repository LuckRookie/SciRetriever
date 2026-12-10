import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { copyText } from "../../../browser-platform.js";
import {
  Button,
  ErrorNotice,
  ExpandRow,
  FormLine,
  FormNote,
  Icon,
  IconButton,
  NumberField,
  Radio,
  RadioGroup,
  RowForm,
  RowSection,
  Rows,
  TextField,
} from "../../components/index.js";
import {
  createAccount,
  dataRoot,
  dataRootFailure,
  diskText,
  LIMIT_SOURCES,
  listAccounts,
  manageAccount,
  measureDisk,
  resetPassword,
  resetServices,
  setDataRoot,
  setQuota,
  usageHistory,
  usedMonths,
  type Account,
  type AccountRole,
  type LibraryStats,
  type ManagedAccount,
  type QuotaCategory,
} from "../../data/accounts.js";
import { ApiError } from "../../data/api.js";
import { OWN_SERVICE_FAILURES } from "../../data/auth.js";
import { useApi } from "../../data/query.js";
import { usePresenceList } from "../../motion/templates.js";
import { useShell } from "../../shell/context.js";
import { errorMessage, localTime, shortTime } from "../../strings.js";
import {
  accountsKey,
  amount,
  failureText,
  NewPasswordLines,
  ROLES,
  usageFigures,
  usageKey,
} from "./Account.js";
import { ConfigNumberRow } from "./ConfigRows.js";

const CATEGORIES: readonly QuotaCategory[] = ["agents", "parsing"];
const QUOTA_FIELDS: Readonly<Record<QuotaCategory, string>> = {
  agents: "Agents 额度",
  parsing: "文件解析额度",
};
const SHORT: Readonly<Record<QuotaCategory, string>> = {
  agents: "Agents",
  parsing: "解析",
};
const MEASURE_POLL = 5_000,
  MEASURE_POLL_LIMIT = 120_000;

/**
 * A library's size in its member's row (page specs “设置 → 成员”):
 * “12,345 篇 · 3.2 GB”, “统计中” for the disk while it is measured, “—”
 * before anything is known.
 */
function librarySize(stats: LibraryStats, measuring: boolean): string {
  return (
    [
      stats.literatures === null
        ? ""
        : `${stats.literatures.toLocaleString()} 篇`,
      measuring
        ? "统计中"
        : stats.diskBytes === null
          ? ""
          : diskText(stats.diskBytes),
    ]
      .filter(Boolean)
      .join(" · ") || "—"
  );
}

/**
 * The row's figures: the library's size, this month's use of each kind,
 * and the last sign-in.
 */
function MemberSummary({
  account,
  measuring,
}: {
  account: ManagedAccount;
  measuring: boolean;
}) {
  const stats = account.libraryStats;
  const size = (
    <span
      data-library=""
      title={
        !measuring && stats.diskAt
          ? `${localTime(stats.diskAt)} 统计`
          : undefined
      }
    >
      {librarySize(stats, measuring)}
    </span>
  );
  if (account.status === "disabled")
    return (
      <>
        {size}
        <span className="settings-quiet">已停用</span>
      </>
    );
  return (
    <>
      {account.library.failed ? (
        <span
          className="settings-member-problem"
          title={account.library.failureReason ?? undefined}
        >
          文献库打不开
        </span>
      ) : null}
      {size}
      {account.usage
        ? CATEGORIES.map((category) => {
            const row = account.usage!.categories.find(
              (item) => item.category === category,
            );
            return (
              <span key={category} data-usage={category}>
                {SHORT[category]}{" "}
                {account.usage!.own[category]
                  ? "自己的服务"
                  : row
                    ? usageFigures(row)
                    : "—"}
              </span>
            );
          })
        : null}
      {account.lastLoginAt ? (
        <span className="settings-quiet" title={localTime(account.lastLoginAt)}>
          {shortTime(account.lastLoginAt)}
        </span>
      ) : (
        <span className="settings-quiet">未登录过</span>
      )}
    </>
  );
}

const monthName = (month: string) =>
  `${month.slice(0, 4)}年${Number(month.slice(5, 7))}月`;

/**
 * 近 12 个月用量 (page specs “设置 → 成员”; technical 10, 12.2): a line a
 * month, newest first, from the earliest month with any use.
 */
function UsageHistoryLines({ id }: { id: string }) {
  const api = useApi();
  const history = useQuery({
    queryKey: [...accountsKey, id, "usage-history"],
    queryFn: ({ signal }) => usageHistory(api, id, signal),
  });
  if (history.isError)
    return (
      <span className="settings-member-problem">
        {errorMessage(history.error)}
      </span>
    );
  if (history.isPending)
    return <span className="settings-quiet">正在读取…</span>;
  const months = usedMonths(history.data);
  if (!months.length) return <span className="settings-quiet">还没有用量</span>;
  return (
    <table className="settings-history" aria-label="近 12 个月用量">
      <thead>
        <tr>
          <th scope="col">月份</th>
          <th scope="col">Agents</th>
          <th scope="col">文件解析</th>
        </tr>
      </thead>
      <tbody>
        {months.map((entry) => (
          <tr key={entry.month} data-month={entry.month}>
            <th scope="row">{monthName(entry.month)}</th>
            <td>{amount(entry.agents)}</td>
            <td>{entry.parsing.toLocaleString()} 页</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/**
 * One member opened (page specs “设置 → 成员”): the two monthly limits, each
 * “默认” or “单独设置” with 恢复默认; the last 12 months' use; the library's
 * disk use and 重新统计; their own services and 恢复为统一配置; 停用 or 启用
 * and 重置密码 bottom left, 保存 bottom right. A save sets only the kinds
 * changed here, so an untouched default stays the default.
 */
function MemberEditor({
  account,
  self,
  measuring,
  onMeasure,
}: {
  account: ManagedAccount;
  self: boolean;
  /** The disk is being measured, or 重新统计 was pressed and no new figure came yet. */
  measuring: boolean;
  onMeasure: () => void;
}) {
  const api = useApi(),
    queries = useQueryClient();
  const limit = (category: QuotaCategory) =>
    account.usage?.categories.find((row) => row.category === category)?.limit ??
    null;
  const source = (category: QuotaCategory) =>
    account.usage?.categories.find((row) => row.category === category)
      ?.limitSource ?? null;
  const [values, setValues] = useState<Record<QuotaCategory, number | null>>(
    () => ({ agents: limit("agents"), parsing: limit("parsing") }),
  );
  const [resetting, setResetting] = useState(false),
    [password, setPassword] = useState(""),
    [again, setAgain] = useState(""),
    [done, setDone] = useState("");
  const changed = CATEGORIES.filter(
    (category) => values[category] !== limit(category),
  );
  const settle = () => {
    void queries.invalidateQueries({ queryKey: accountsKey });
    void queries.invalidateQueries({ queryKey: usageKey });
  };
  const quota = useMutation({
    mutationFn: (
      change: { kind: "values" } | { kind: "default"; category: QuotaCategory },
    ) =>
      setQuota(
        api,
        account.id,
        change.kind === "default"
          ? { reset: [change.category] }
          : Object.fromEntries(
              changed.map((category) => [category, values[category]]),
            ),
      ),
    onSuccess: (_, change) => {
      setDone("额度已保存。");
      if (change.kind === "default")
        setValues((current) => ({ ...current, [change.category]: null }));
      settle();
    },
  });
  // After a save the list is read again: the fields follow what was saved.
  const [seen, setSeen] = useState(account.usage);
  if (seen !== account.usage) {
    setSeen(account.usage);
    setValues({ agents: limit("agents"), parsing: limit("parsing") });
  }
  const act = useMutation({
    mutationFn: (action: "disable" | "enable" | "reopen" | "reset-services") =>
      action === "reset-services"
        ? resetServices(api, account.id)
        : manageAccount(api, account.id, action),
    onSettled: settle,
  });
  const reset = useMutation({
    mutationFn: () => resetPassword(api, account.id, password),
    onSuccess: () => {
      setResetting(false);
      setPassword("");
      setAgain("");
      setDone("密码已重置，此人下次登录时需要修改。");
      settle();
    },
  });
  const measure = useMutation({
    mutationFn: () => measureDisk(api, account.id),
    onSuccess: () => {
      onMeasure();
      void queries.invalidateQueries({ queryKey: accountsKey, exact: true });
    },
  });
  const own = account.usage?.own ?? { agents: false, parsing: false };
  const ownFailure =
    account.library.failed &&
    !!account.library.failureCode &&
    OWN_SERVICE_FAILURES.has(account.library.failureCode);
  const busy = (action: string) => act.isPending && act.variables === action;
  const failure = quota.error ?? act.error ?? reset.error ?? measure.error;
  const stats = account.libraryStats;
  return (
    <RowForm
      label={`成员：${account.username}`}
      start={
        resetting ? null : (
          <>
            {account.status === "disabled" ? (
              <Button
                variant="text"
                isPending={busy("enable")}
                onPress={() => act.mutate("enable")}
              >
                启用
              </Button>
            ) : self ? null : (
              <Button
                variant="text"
                className="ui-button-danger"
                isPending={busy("disable")}
                confirm={{
                  title: `停用「${account.username}」？`,
                  description: "停用后此人立即退出登录，文献库原样保留。",
                  confirmLabel: "停用",
                }}
                onPress={() => act.mutate("disable")}
              >
                停用
              </Button>
            )}
            <Button
              variant="text"
              onPress={() => {
                setDone("");
                setResetting(true);
              }}
            >
              重置密码
            </Button>
          </>
        )
      }
      end={
        resetting ? (
          <>
            <Button
              variant="text"
              onPress={() => {
                setResetting(false);
                setPassword("");
                setAgain("");
              }}
            >
              取消
            </Button>
            <Button
              variant="primary"
              isPending={reset.isPending}
              disabledReason={
                password && password === again
                  ? undefined
                  : "输入两次相同的新密码"
              }
              onPress={() => reset.mutate()}
            >
              重置密码
            </Button>
          </>
        ) : (
          <Button
            variant="primary"
            isPending={quota.isPending && quota.variables?.kind === "values"}
            disabledReason={changed.length ? undefined : "尚无改动"}
            onPress={() => {
              setDone("");
              quota.mutate({ kind: "values" });
            }}
          >
            保存
          </Button>
        )
      }
    >
      {resetting ? (
        <NewPasswordLines
          value={password}
          again={again}
          onValue={setPassword}
          onAgain={setAgain}
        />
      ) : (
        <>
          {CATEGORIES.map((category) => (
            <FormLine key={category} label={QUOTA_FIELDS[category]}>
              <NumberField
                label={QUOTA_FIELDS[category]}
                stepper={false}
                live
                minValue={0}
                placeholder="不限"
                suffix={category === "parsing" ? "页 / 月" : "/ 月"}
                value={values[category] ?? Number.NaN}
                onChange={(value) =>
                  setValues((current) => ({
                    ...current,
                    [category]: Number.isFinite(value) ? value : null,
                  }))
                }
              />
              {source(category) ? (
                <span
                  className="settings-quota-source"
                  data-source={source(category)}
                >
                  {LIMIT_SOURCES[source(category)!]}
                </span>
              ) : null}
              {source(category) === "account" ? (
                <Button
                  variant="text"
                  size="compact"
                  aria-label={`${QUOTA_FIELDS[category]}恢复默认`}
                  isPending={
                    quota.isPending &&
                    quota.variables?.kind === "default" &&
                    quota.variables.category === category
                  }
                  onPress={() => quota.mutate({ kind: "default", category })}
                >
                  恢复默认
                </Button>
              ) : null}
            </FormLine>
          ))}
          <FormLine label="近 12 个月用量">
            <UsageHistoryLines id={account.id} />
          </FormLine>
          <FormLine label="磁盘占用">
            {measuring ? (
              <span data-disk="">统计中</span>
            ) : (
              <>
                <span data-disk="">
                  {stats.diskBytes === null ? "—" : diskText(stats.diskBytes)}
                </span>
                {stats.diskAt ? (
                  <span
                    className="settings-quiet"
                    title={localTime(stats.diskAt)}
                  >
                    {shortTime(stats.diskAt)} 统计
                  </span>
                ) : null}
                <Button
                  variant="text"
                  size="compact"
                  isPending={measure.isPending}
                  onPress={() => {
                    setDone("");
                    measure.mutate();
                  }}
                >
                  重新统计
                </Button>
              </>
            )}
          </FormLine>
          <FormLine label="自配服务">
            <span>
              模型{own.agents ? "使用自己的服务" : "使用管理员提供"} · 解析
              {own.parsing ? "使用自己的服务" : "使用管理员提供"}
            </span>
            {own.agents || own.parsing || ownFailure ? (
              <Button
                variant="text"
                size="compact"
                isPending={busy("reset-services")}
                confirm={{
                  title: `恢复「${account.username}」的统一配置？`,
                  description:
                    "将删除此人自己的模型服务与解析服务，含密钥，然后重新打开文献库。",
                  confirmLabel: "恢复为统一配置",
                }}
                onPress={() => act.mutate("reset-services")}
              >
                恢复为统一配置
              </Button>
            ) : null}
          </FormLine>
          {account.library.failed ? (
            <FormLine label="文献库">
              <span className="settings-member-problem">
                {account.library.failureReason ?? "打不开"}
              </span>
              <Button
                variant="text"
                size="compact"
                isPending={busy("reopen")}
                onPress={() => act.mutate("reopen")}
              >
                重新打开
              </Button>
            </FormLine>
          ) : null}
        </>
      )}
      {done ? (
        <FormNote tone="done" role="status">
          {done}
        </FormNote>
      ) : null}
      {failure ? (
        <FormNote tone="problem" role="alert">
          {failureText(failure)}
        </FormNote>
      ) : null}
    </RowForm>
  );
}

/** “＋ 新建成员”, opened in place: who, as what, and a first password. */
function NewMember({ onCreated }: { onCreated: () => void }) {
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
      setUsername("");
      setDisplayName("");
      setPassword("");
      setAgain("");
      onCreated();
    },
  });
  const ready = !!username.trim() && !!password && password === again;
  return (
    <RowForm
      label="新建成员"
      end={
        <Button
          variant="primary"
          isPending={create.isPending}
          disabledReason={
            ready ? undefined : "填写用户名，并输入两次相同的初始密码"
          }
          onPress={() => create.mutate()}
        >
          新建
        </Button>
      }
    >
      <FormLine label="用户名">
        <TextField
          label="用户名"
          autoComplete="off"
          value={username}
          onChange={setUsername}
        />
      </FormLine>
      <FormLine label="显示名">
        <TextField
          label="显示名"
          autoComplete="off"
          placeholder={username.trim() || "与用户名相同"}
          value={displayName}
          onChange={setDisplayName}
        />
      </FormLine>
      <FormLine label="身份">
        <RadioGroup
          label="身份"
          segmented
          value={role}
          onChange={(value) => setRole(value === "admin" ? "admin" : "member")}
        >
          <Radio value="member">成员</Radio>
          <Radio value="admin">管理员</Radio>
        </RadioGroup>
      </FormLine>
      <NewPasswordLines
        label="初始密码"
        value={password}
        again={again}
        onValue={setPassword}
        onAgain={setAgain}
      />
      {create.isError ? (
        <FormNote tone="problem" role="alert">
          {failureText(create.error)}
        </FormNote>
      ) : null}
    </RowForm>
  );
}

/**
 * 成员 (page specs “设置 → 成员”; technical 10, 6): one row a person, nothing
 * of anyone's papers; a row opens its limits and actions; “＋ 新建成员” is
 * the list's last row.
 */
function MemberList({ me }: { me: Account }) {
  const api = useApi();
  const [open, setOpen] = useState<string | null>(null);
  // 重新统计 pressed: the disk figure each library had then. Its row says
  // 统计中 until the list shows another.
  const [asked, setAsked] = useState<Readonly<Record<string, string | null>>>(
    {},
  );
  const measuring = (account: ManagedAccount) =>
    account.libraryStats.measuring ||
    (Object.hasOwn(asked, account.id) &&
      asked[account.id] === account.libraryStats.diskAt);
  // While a library is measured the list is read again every 5 s, for at
  // most 2 minutes.
  const since = useRef<number | null>(null);
  const accounts = useQuery({
    queryKey: accountsKey,
    queryFn: ({ signal }) => listAccounts(api, signal),
    refetchInterval: (query) => {
      if (!(query.state.data ?? []).some(measuring)) {
        since.current = null;
        return false;
      }
      since.current ??= Date.now();
      return Date.now() - since.current < MEASURE_POLL_LIMIT
        ? MEASURE_POLL
        : false;
    },
  });
  const rows = usePresenceList(accounts.data ?? [], (account) => account.id);
  return (
    <RowSection
      title="成员"
      aside={accounts.data ? `${accounts.data.length} 人` : undefined}
    >
      {accounts.isError ? (
        <ErrorNotice
          message={errorMessage(accounts.error)}
          onRetry={() => void accounts.refetch()}
        />
      ) : accounts.isPending ? (
        <p role="status" className="settings-quiet">
          正在读取成员…
        </p>
      ) : (
        <Rows label="成员" className="settings-members">
          {rows.map(({ key, item: account, state }) => (
            <ExpandRow
              key={key}
              presence={state}
              item={`member:${account.username}`}
              label={account.username}
              name={
                <>
                  {account.displayName || account.username}
                  {account.displayName &&
                  account.displayName !== account.username ? (
                    <small>{account.username}</small>
                  ) : null}
                  {account.role === "admin" &&
                  account.displayName !== ROLES.admin ? (
                    <small>{ROLES.admin}</small>
                  ) : null}
                </>
              }
              open={open === account.id}
              onOpenChange={(value) => setOpen(value ? account.id : null)}
              body={
                <MemberEditor
                  account={account}
                  self={account.id === me.id}
                  measuring={measuring(account)}
                  onMeasure={() => {
                    since.current = null;
                    setAsked((current) => ({
                      ...current,
                      [account.id]: account.libraryStats.diskAt,
                    }));
                  }}
                />
              }
            >
              <MemberSummary account={account} measuring={measuring(account)} />
            </ExpandRow>
          ))}
          <ExpandRow
            add
            name="新建成员"
            open={open === "new"}
            onOpenChange={(value) => setOpen(value ? "new" : null)}
            body={<NewMember onCreated={() => setOpen(null)} />}
          />
        </Rows>
      )}
    </RowSection>
  );
}

const dataRootKey = [...accountsKey, "data-root"] as const;

/**
 * 新成员的库位置 (page specs “设置 → 成员”; technical 10, 12.3): the data
 * root, one line with 复制, and the room left on its disk; opened, the path
 * and 保存. Libraries already made stay where they are.
 */
function NewLibraryPlace() {
  const api = useApi(),
    shell = useShell(),
    queries = useQueryClient();
  const root = useQuery({
    queryKey: dataRootKey,
    queryFn: ({ signal }) => dataRoot(api, signal),
  });
  const [open, setOpen] = useState(false),
    [value, setValue] = useState(""),
    [done, setDone] = useState(false);
  const save = useMutation({
    mutationFn: () => setDataRoot(api, value.trim()),
    onSuccess: () => {
      setDone(true);
      void queries.invalidateQueries({ queryKey: dataRootKey });
    },
  });
  const saved = root.data?.path ?? "";
  const refused =
    save.error instanceof ApiError ? dataRootFailure(save.error.code) : "";
  const room =
    root.data && root.data.freeBytes !== null && root.data.totalBytes !== null
      ? `剩余 ${diskText(root.data.freeBytes)} / 共 ${diskText(root.data.totalBytes)}`
      : "";
  return (
    <RowSection title="新成员的库位置">
      {root.isError ? (
        <ErrorNotice
          message={errorMessage(root.error)}
          onRetry={() => void root.refetch()}
        />
      ) : root.isPending ? (
        <p role="status" className="settings-quiet">
          正在读取…
        </p>
      ) : (
        <Rows>
          <ExpandRow
            plain
            item="data-root"
            label="新成员的库位置"
            name={
              saved ? (
                <span className="settings-path">
                  <code title={saved}>
                    <bdi>{saved}</bdi>
                  </code>
                  <IconButton
                    size="inline"
                    variant="text"
                    aria-label="复制新成员的库位置"
                    icon={<Icon name="copy" />}
                    onPress={() =>
                      void copyText(saved).then(() =>
                        shell.notify("新成员的库位置已复制"),
                      )
                    }
                  />
                </span>
              ) : (
                <span className="settings-quiet">未设置</span>
              )
            }
            open={open}
            onOpenChange={(next) => {
              setOpen(next);
              setValue(saved);
              setDone(false);
              save.reset();
            }}
            body={
              <RowForm
                label="新成员的库位置"
                end={
                  <Button
                    variant="primary"
                    isPending={save.isPending}
                    disabledReason={
                      value.trim() && value.trim() !== saved
                        ? undefined
                        : "尚无改动"
                    }
                    onPress={() => {
                      setDone(false);
                      save.mutate();
                    }}
                  >
                    保存
                  </Button>
                }
              >
                <FormLine label="位置">
                  <TextField
                    label="新成员的库位置"
                    width="long"
                    value={value}
                    onChange={(next) => {
                      setValue(next);
                      setDone(false);
                      save.reset();
                    }}
                    description="只影响以后新建的成员，已有的库不搬"
                    {...(refused ? { errorMessage: refused } : {})}
                  />
                </FormLine>
                {done ? (
                  <FormNote tone="done" role="status">
                    已保存。
                  </FormNote>
                ) : null}
                {save.isError && !refused ? (
                  <FormNote tone="problem" role="alert">
                    {errorMessage(save.error)}
                  </FormNote>
                ) : null}
              </RowForm>
            }
          >
            {root.data.supported ? null : (
              <span className="settings-member-problem">不是本机磁盘</span>
            )}
            {room ? <span data-room="">{room}</span> : null}
          </ExpandRow>
        </Rows>
      )}
    </RowSection>
  );
}

/**
 * 默认额度与总并发 (page specs “设置 → 成员”; accounts 11.1): numbers that
 * save as they change, through the system configuration's `[accounts]`.
 */
function Defaults() {
  const queries = useQueryClient();
  const settle = () => {
    void queries.invalidateQueries({ queryKey: accountsKey });
    void queries.invalidateQueries({ queryKey: usageKey });
  };
  return (
    <RowSection title="默认额度与总并发">
      <Rows>
        <ConfigNumberRow
          name="Agents 默认额度"
          section="accounts"
          keyName="default_agents_quota"
          min={0}
          empty
          unit="/ 月"
          onSaved={settle}
        />
        <ConfigNumberRow
          name="文件解析默认额度"
          section="accounts"
          keyName="default_parsing_quota"
          min={0}
          empty
          unit="页 / 月"
          onSaved={settle}
        />
        <ConfigNumberRow
          name="模型请求并发"
          section="accounts"
          keyName="model_concurrency"
          min={1}
          max={256}
        />
        <ConfigNumberRow
          name="解析并发"
          section="accounts"
          keyName="parsing_concurrency"
          min={1}
          max={64}
        />
        <ConfigNumberRow
          name="浏览器会话"
          section="accounts"
          keyName="browser_sessions"
          min={1}
          max={64}
        />
      </Rows>
    </RowSection>
  );
}

export function MembersSettings({
  me,
  configured,
}: {
  me: Account;
  /** The configuration is read: the defaults can be shown. */
  configured: boolean;
}) {
  return (
    <>
      <MemberList me={me} />
      <NewLibraryPlace />
      {configured ? <Defaults /> : null}
    </>
  );
}
