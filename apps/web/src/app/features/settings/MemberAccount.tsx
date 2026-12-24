import type { AccountProfileUpdateRequest } from "@sciretriever/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { copyText } from "../../../browser-platform.js";
import {
  Button,
  ConfirmDialog,
  Dialog,
  FormLine,
  FormNote,
  Icon,
  IconButton,
  Radio,
  RadioGroup,
  TextField,
} from "../../components/index.js";
import {
  deleteAccount,
  renameAccount,
  setAccountRole,
  type DeletedAccount,
} from "../../data/account-changes.js";
import type { AccountRole, ManagedAccount } from "../../data/accounts.js";
import { ApiError } from "../../data/api.js";
import { useApi } from "../../data/query.js";
import { useShell } from "../../shell/context.js";
import { accountsKey, failureText } from "./Account.js";
import { useOwned } from "./MemberManuscripts.js";

/**
 * The 账号 lines atop a member's editor and the actions at its bottom left
 * (page specs “设置 → 成员”): the names, saved with the limits by the
 * editor's 保存; the role, which takes effect once confirmed; 停用 or 启用,
 * 重置密码 and 删除账号.
 */
const nameOf = (account: ManagedAccount) =>
  account.displayName || account.username;
const settle = (queries: ReturnType<typeof useQueryClient>) =>
  Promise.all([
    queries.invalidateQueries({ queryKey: accountsKey }),
    // One's own row renamed is also who is signed in, and a record of it.
    queries.invalidateQueries({ queryKey: ["account"] }),
  ]);

/** The user name and display name being edited; `save` sends only what changed. */
export function useNameDraft(account: ManagedAccount) {
  const api = useApi(),
    queries = useQueryClient();
  const [username, setUsername] = useState(account.username),
    [displayName, setDisplayName] = useState(account.displayName);
  // Read again after a save, or renamed elsewhere: the fields follow.
  const saved = `${account.username}\n${account.displayName}`;
  const [seen, setSeen] = useState(saved);
  if (seen !== saved) {
    setSeen(saved);
    setUsername(account.username);
    setDisplayName(account.displayName);
  }
  const change: AccountProfileUpdateRequest = {
    ...(username.trim() === account.username
      ? {}
      : { username: username.trim() }),
    ...(displayName.trim() === account.displayName
      ? {}
      : { display_name: displayName.trim() }),
  };
  const rename = useMutation({
    mutationFn: () => renameAccount(api, account.id, change),
    onSuccess: () => settle(queries),
  });
  return {
    username,
    displayName,
    edit(field: "username" | "displayName", value: string) {
      (field === "username" ? setUsername : setDisplayName)(value);
      rename.reset();
    },
    changed: Object.keys(change).length > 0,
    filled: !!username.trim(),
    pending: rename.isPending,
    error: rename.error,
    /** False when refused; the reason shows under the names. */
    save: () =>
      rename.mutateAsync().then(
        () => true,
        () => false,
      ),
  };
}
type NameDraft = ReturnType<typeof useNameDraft>;

/** 用户名, 显示名 and 身份, the first lines of a member's editor. */
export function AccountLines({
  account,
  self,
  names,
}: {
  account: ManagedAccount;
  self: boolean;
  names: NameDraft;
}) {
  const taken =
    names.error instanceof ApiError && names.error.code === "username-taken";
  return (
    <>
      <FormLine label="用户名">
        <TextField
          label="用户名"
          autoComplete="off"
          value={names.username}
          onChange={(value) => names.edit("username", value)}
          {...(taken ? { errorMessage: failureText(names.error) } : {})}
        />
      </FormLine>
      <FormLine label="显示名">
        <TextField
          label="显示名"
          autoComplete="off"
          placeholder={names.username.trim() || "与用户名相同"}
          value={names.displayName}
          onChange={(value) => names.edit("displayName", value)}
        />
      </FormLine>
      {names.error && !taken ? (
        <FormNote tone="problem" role="alert">
          {failureText(names.error)}
        </FormNote>
      ) : null}
      <RoleLine account={account} self={self} />
    </>
  );
}

const ROLE_ASKS: Readonly<
  Record<AccountRole, { title: (name: string) => string; then: string }>
> = {
  admin: {
    title: (name) => `把 ${name} 设为管理员？`,
    then: "此后他能管理成员、服务与系统设置。",
  },
  member: {
    title: (name) => `把 ${name} 改为成员？`,
    then: "此后他只能管理自己的账号与文献库。",
  },
};

/**
 * 身份: 成员 or 管理员, asked first and in effect at once. Refused, it goes
 * back and the line says why; one's own 成员 is not offered.
 */
function RoleLine({
  account,
  self,
}: {
  account: ManagedAccount;
  self: boolean;
}) {
  const api = useApi(),
    queries = useQueryClient();
  const [asking, setAsking] = useState<AccountRole | null>(null);
  const change = useMutation({
    mutationFn: (role: AccountRole) => setAccountRole(api, account.id, role),
    onSuccess: () => settle(queries),
  });
  // Shown at once; refused, the account's own role is back.
  const shown = (change.isPending && change.variables) || account.role;
  const ask = asking ? ROLE_ASKS[asking] : null;
  return (
    <FormLine label="身份">
      <RadioGroup
        label="身份"
        segmented
        value={shown}
        onChange={(value) => {
          const role = value === "admin" ? "admin" : "member";
          if (role === account.role) return;
          change.reset();
          setAsking(role);
        }}
      >
        <Radio value="member" isDisabled={self}>
          成员
        </Radio>
        <Radio value="admin">管理员</Radio>
      </RadioGroup>
      {self ? <span className="settings-quiet">不能降低自己的身份</span> : null}
      {change.isSuccess ? (
        <span className="settings-done" role="status">
          {change.data.libraryRestarted
            ? "已切换。他的文献库已重新打开，进行中的任务会自动接着做。"
            : "已切换。"}
        </span>
      ) : null}
      {change.isError ? (
        <span className="settings-member-problem" role="alert">
          {failureText(change.error)}
        </span>
      ) : null}
      <ConfirmDialog
        isOpen={!!ask}
        onOpenChange={(open) => {
          if (!open) setAsking(null);
        }}
        title={ask?.title(nameOf(account)) ?? ""}
        description={ask?.then ?? ""}
        confirmLabel={asking === "admin" ? "设为管理员" : "改为成员"}
        onConfirm={() => {
          if (asking) change.mutate(asking);
          setAsking(null);
        }}
      />
    </FormLine>
  );
}

/**
 * The editor's bottom left: 启用 or 停用 (asked first; never one's own),
 * 重置密码, and 删除账号, which only a disabled account offers.
 */
export function MemberActions({
  account,
  self,
  pending,
  onAct,
  onResetPassword,
  onDeleted,
}: {
  account: ManagedAccount;
  self: boolean;
  /** The action under way, if any. */
  pending: string | undefined;
  onAct: (action: "disable" | "enable") => void;
  onResetPassword: () => void;
  onDeleted: (gone: DeletedAccount) => void;
}) {
  return (
    <>
      {account.status === "disabled" ? (
        <Button
          variant="text"
          isPending={pending === "enable"}
          onPress={() => onAct("enable")}
        >
          启用
        </Button>
      ) : self ? null : (
        <Button
          variant="text"
          className="ui-button-danger"
          isPending={pending === "disable"}
          confirm={{
            title: `停用「${account.username}」？`,
            description:
              "停用后此人立即退出登录，文献库原样保留；他拥有的稿件可以转交给别人。",
            confirmLabel: "停用",
          }}
          onPress={() => onAct("disable")}
        >
          停用
        </Button>
      )}
      <Button variant="text" onPress={onResetPassword}>
        重置密码
      </Button>
      {self ? null : <DeleteAccount account={account} onDeleted={onDeleted} />}
    </>
  );
}

/**
 * 删除账号: only for a disabled account. The dialog says what goes and
 * what stays; its 删除 waits for the user name typed again.
 */
function DeleteAccount({
  account,
  onDeleted,
}: {
  account: ManagedAccount;
  onDeleted: (gone: DeletedAccount) => void;
}) {
  const api = useApi(),
    queries = useQueryClient();
  const [asking, setAsking] = useState(false),
    [typed, setTyped] = useState("");
  const remove = useMutation({
    mutationFn: () => deleteAccount(api, account.id, typed.trim()),
    onSuccess: (gone) => {
      setAsking(false);
      queries.setQueryData<ManagedAccount[]>(accountsKey, (list) =>
        list?.filter((item) => item.id !== account.id),
      );
      void queries.invalidateQueries({ queryKey: accountsKey });
      onDeleted(gone);
    },
  });
  const active = account.status !== "disabled";
  const owned = useOwned(account).data?.length;
  const name = nameOf(account);
  return (
    <>
      <Button
        variant="text"
        className="ui-button-danger"
        isDisabled={active}
        onPress={() => {
          setTyped("");
          remove.reset();
          setAsking(true);
        }}
      >
        删除账号
      </Button>
      {active ? <span className="settings-quiet">停用后才能删除</span> : null}
      <Dialog
        title={
          name === account.username
            ? `删除 ${name}？`
            : `删除 ${name}（${account.username}）？`
        }
        isOpen={asking}
        onOpenChange={setAsking}
        isDismissable={!remove.isPending}
        footer={
          <>
            <Button
              isDisabled={remove.isPending}
              onPress={() => setAsking(false)}
            >
              取消
            </Button>
            <Button
              variant="danger"
              isPending={remove.isPending}
              isDisabled={typed.trim() !== account.username}
              onPress={() => remove.mutate()}
            >
              删除
            </Button>
          </>
        }
      >
        <p className="ui-confirm-description">
          删除后此人不能再登录，Agent
          钥匙全部作废，这不能撤销。文献库的文件会留在服务器上。
          {owned
            ? `他拥有的 ${owned} 份稿件还没有转交，删除账号后不能再转交。`
            : null}
        </p>
        <TextField
          label="输入用户名以确认"
          autoComplete="off"
          placeholder={account.username}
          value={typed}
          onChange={setTyped}
        />
        {remove.isError ? (
          <p className="ui-error-text" role="alert">
            {failureText(remove.error)}
          </p>
        ) : null}
      </Dialog>
    </>
  );
}

/** Above the list once someone is deleted: where their files stay, to copy. */
export function DeletedNotice({
  gone,
  onClose,
}: {
  gone: DeletedAccount;
  onClose: () => void;
}) {
  const shell = useShell();
  return (
    <div className="settings-notice" role="status">
      <span>
        已删除 {gone.username}。文献库文件仍在{" "}
        <code className="settings-mono">{gone.libraryHome}</code>
      </span>
      <Button
        variant="text"
        size="compact"
        onPress={() =>
          void copyText(gone.libraryHome).then(() => shell.notify("路径已复制"))
        }
      >
        复制路径
      </Button>
      <IconButton
        size="inline"
        variant="text"
        aria-label="关闭这条提示"
        icon={<Icon name="close" />}
        onPress={onClose}
      />
    </div>
  );
}
