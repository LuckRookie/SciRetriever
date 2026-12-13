import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { password } from "@inquirer/prompts";
import { fixedConfigurationHome } from "../configuration/owner.js";
import * as lockApi from "../storage/write-admission.js";
import * as storeApi from "../workbench/account-store.js";
import type { CliOptions, CliResult } from "./main.js";

/** Open AccountStore while holding the cross-process accounts.sqlite lock. */
export async function openLockedAccountStore(
  home: string,
  opts: storeApi.OpenAccountStoreOptions,
) {
  const dbPath = storeApi.accountsDbPath(home);
  await mkdir(dirname(dbPath), { recursive: true, mode: 0o700 });
  const lock = await lockApi.acquireCatalogWriteLock(dbPath);
  try {
    return { store: await storeApi.AccountStore.open(home, opts), lock };
  } catch (e) {
    await lock.release().catch(() => undefined);
    throw e;
  }
}

export async function executeAccountsResetPassword(
  args: readonly string[],
  opts: CliOptions,
  invalidInput: () => never,
): Promise<CliResult> {
  const [, sub, user] = args;
  if (args.length !== 3 || sub !== "reset-password" || !user?.match(/^[^-]/u))
    invalidInput();
  const fail = (code: number, err: string, msg: string): CliResult => {
    const body = opts.json ? JSON.stringify({ code: err, message: msg }) : msg;
    opts.stderr?.(`${body}\n`);
    return { code };
  };
  const home = opts.home ?? fixedConfigurationHome();
  await storeApi.assertAccountsDbFile(storeApi.accountsDbPath(home));
  const openOpts = { initialKey: "", keySource: "web-key-file" as const };
  const opened = await openLockedAccountStore(home, openOpts).catch((e) => {
    const Err = lockApi.WriteAdmissionError;
    if (e instanceof Err && e.code === "write-admission-conflict") return null;
    throw e;
  });
  if (!opened) return fail(3, "portal-running", "服务正在运行，请先停服务。");
  try {
    const norm = storeApi.normalizeUsername(user);
    const acc = norm && opened.store.findAccountByUsername(norm.usernameKey);
    if (!acc) return fail(4, "account-not-found", `未找到账号：${user}`);
    if (acc.status !== "active")
      return fail(3, "account-disabled", "账号已停用。");
    const stdin = opts.stdin ?? process.stdin;
    let pw = "";
    if (stdin === process.stdin && process.stdin.isTTY) {
      const io = { input: process.stdin, output: process.stderr };
      try {
        pw = await password({ message: "输入新密码" }, io);
        if (pw !== (await password({ message: "再次输入新密码" }, io)))
          return fail(2, "password-mismatch", "两次输入的密码不一致。");
      } catch (e) {
        if (e instanceof Error && e.name === "ExitPromptError")
          return { code: 130 };
        throw e;
      }
    } else {
      let buf = Buffer.alloc(0);
      for await (const chunk of stdin) {
        const b = Buffer.from(chunk),
          nl = b.indexOf(0x0a);
        buf = Buffer.concat([buf, nl < 0 ? b : b.subarray(0, nl)]);
        if (nl >= 0 || buf.byteLength > 4096) break;
      }
      if (buf.byteLength <= 4096) pw = buf.toString("utf8").replace(/\r$/u, "");
    }
    const res = await opened.store.resetAccountPassword({
      targetAccountId: acc.account_id,
      actorAccountId: null,
      newPassword: pw,
      auditDetail: { via: "cli", os_user: storeApi.currentOsUsername() },
    });
    if (!res.ok)
      return fail(2, res.code, "密码须为 8 到 1024 字节，且不能与用户名相同。");
    const value = {
      reset: true,
      username: acc.username,
      must_change_password: true,
      revoked_sessions: res.revokedSessionIds.length,
    };
    opts.stdout?.(`${JSON.stringify(value, null, opts.json ? 0 : 2)}\n`);
    return { code: 0, value };
  } finally {
    opened.store.close();
    await opened.lock.release().catch(() => undefined);
  }
}
