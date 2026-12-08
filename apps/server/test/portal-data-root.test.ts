import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  ConfigurationBoundaryError,
  defaultAccountsDataRoot,
  parseConfiguration,
  resolveAccountsDataRoot,
} from "../src/configuration/index.js";
import { renderConfigurationText } from "../src/configuration/owner.js";
import { AccountStore } from "../src/workbench/account-store.js";
import {
  checkDataRootFilesystem,
  findMountForPath,
  parseMountInfo,
} from "../src/workbench/data-root-fs.js";

const tempDirs: string[] = [];
async function makeTempDir(prefix = "sr-dr-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const SAMPLE_MOUNTINFO = [
  "31 1 259:6 / / rw,relatime shared:1 - ext4 /dev/nvme0n1p1 rw",
  "42 31 0:36 / /mnt/nfs-share rw,relatime - nfs4 10.0.0.2:/export rw",
  "43 31 0:37 / /mnt/smb\\040share rw,relatime - cifs //server/share rw",
  "44 31 0:38 / /mnt/fuse-drive rw,relatime - fuse.sshfs user@host:/ rw",
  "45 31 259:7 / /mnt/local-xfs rw,relatime - xfs /dev/nvme1n1p1 rw",
  "46 31 0:39 / /tmp rw,nosuid,nodev - tmpfs tmpfs rw",
].join("\n");

describe("[accounts] data_root configuration, filesystem check, and AccountStore management", () => {
  it("parses and validates [accounts] data_root, defaults to ~/.sciretriever/accounts, and round-trips", () => {
    const empty = parseConfiguration("");
    expect(empty.accounts.data_root).toBeNull();
    expect(resolveAccountsDataRoot(empty, "/srv/home")).toBe(
      defaultAccountsDataRoot("/srv/home"),
    );
    expect(defaultAccountsDataRoot("/srv/home")).toBe(
      resolve("/srv/home", ".sciretriever", "accounts"),
    );
    // Unset [accounts] omits empty section header so existing config serialization stays unchanged.
    expect(renderConfigurationText(empty)).not.toContain("[accounts]");

    const custom = parseConfiguration(
      '[accounts]\ndata_root = "/var/lib/sciretriever-accounts"\n',
    );
    expect(custom.accounts.data_root).toBe("/var/lib/sciretriever-accounts");
    expect(resolveAccountsDataRoot(custom, "/srv/home")).toBe(
      "/var/lib/sciretriever-accounts",
    );
    const rendered = renderConfigurationText(custom);
    expect(rendered).toContain('["accounts"]');
    expect(parseConfiguration(rendered).accounts.data_root).toBe(
      "/var/lib/sciretriever-accounts",
    );

    // Reject relative paths and unknown keys under [accounts].
    expect(() =>
      parseConfiguration('[accounts]\ndata_root = "relative/path"\n'),
    ).toThrow(ConfigurationBoundaryError);
    expect(() =>
      parseConfiguration("[accounts]\nunknown_key = true\n"),
    ).toThrow(ConfigurationBoundaryError);
  });

  it("allows local disk filesystems and rejects NFS, SMB/CIFS, FUSE, and symlink-escaped targets", async () => {
    const mounts = parseMountInfo(SAMPLE_MOUNTINFO);
    expect(findMountForPath("/mnt/nfs-share/accounts", mounts)).toEqual({
      mountPoint: "/mnt/nfs-share",
      fsType: "nfs4",
    });
    expect(findMountForPath("/mnt/smb share/data", mounts)).toEqual({
      mountPoint: "/mnt/smb share",
      fsType: "cifs",
    });
    expect(findMountForPath("/mnt/local-xfs/accounts", mounts)).toEqual({
      mountPoint: "/mnt/local-xfs",
      fsType: "xfs",
    });

    const readMountInfo = async () => SAMPLE_MOUNTINFO;

    const okExt4 = await checkDataRootFilesystem(
      "/var/lib/nonexistent-accounts",
      {
        readMountInfo,
      },
    );
    expect(okExt4).toEqual({
      supported: true,
      fsType: "ext4",
      mountPoint: "/",
    });
    // tmpfs loses every library on reboot.
    const tmpfs = await checkDataRootFilesystem("/tmp/accounts", {
      readMountInfo,
    });
    expect(tmpfs.supported).toBe(false);

    // Inject a mountinfo that maps a real temp directory onto nfs4 / cifs / fuse.sshfs.
    const dir = await makeTempDir();
    const nfsSub = join(dir, "nfs-dir");
    const fuseSub = join(dir, "fuse-dir");
    await mkdir(nfsSub, { recursive: true });
    await mkdir(fuseSub, { recursive: true });
    const linkToFuse = join(dir, "link-to-fuse");
    await symlink(fuseSub, linkToFuse);

    const syntheticMount = [
      "31 1 259:6 / / rw - ext4 /dev/nvme0n1p1 rw",
      `50 31 0:40 / ${nfsSub} rw - nfs4 10.0.0.9:/exports rw`,
      `51 31 0:41 / ${fuseSub} rw - fuse.sshfs remote:/data rw`,
    ].join("\n");

    const nfsCheck = await checkDataRootFilesystem(join(nfsSub, "accounts"), {
      readMountInfo: async () => syntheticMount,
    });
    expect(nfsCheck).toMatchObject({
      supported: false,
      code: "accounts-data-root-unsupported",
      fsType: "nfs4",
    });

    const fuseSymlinkCheck = await checkDataRootFilesystem(
      join(linkToFuse, "accounts"),
      { readMountInfo: async () => syntheticMount },
    );
    expect(fuseSymlinkCheck).toMatchObject({
      supported: false,
      code: "accounts-data-root-unsupported",
      fsType: "fuse.sshfs",
    });
  });

  it("enforces last-admin guard, self-disable guard, password reset, and secret-free audit log", async () => {
    const home = await makeTempDir("sr-store-");
    const store = await AccountStore.open(home, {
      initialKey: "admin-initial-secret-key",
      keySource: "configured-password",
    });
    try {
      const admin = store.findAdminAccount()!;

      // Cannot disable self.
      expect(
        store.disableAccount({
          targetAccountId: admin.account_id,
          actorAccountId: admin.account_id,
        }),
      ).toEqual({ ok: false, code: "cannot-disable-self" });

      // Create second admin and a member.
      const admin2Res = await store.createAccount({
        accountId: "11111111-1111-4111-8111-111111111111",
        username: "admin2",
        usernameKey: "admin2",
        displayName: "副管理员",
        role: "admin",
        libraryHome: join(home, "libs", "admin2"),
        initialPassword: "admin2-secret-password",
        actorAccountId: admin.account_id,
      });
      expect(admin2Res.ok).toBe(true);

      // Duplicate username (case-insensitive) is rejected.
      const dup = await store.createAccount({
        accountId: "22222222-2222-4222-8222-222222222222",
        username: "ADMIN2",
        usernameKey: "admin2",
        displayName: "Duplicate",
        role: "member",
        libraryHome: join(home, "libs", "dup"),
        initialPassword: "another-secret-password",
        actorAccountId: admin.account_id,
      });
      expect(dup).toEqual({ ok: false, code: "account-username-exists" });

      // Admin 1 can disable admin 2 while admin 1 remains active.
      const disabled2 = store.disableAccount({
        targetAccountId: "11111111-1111-4111-8111-111111111111",
        actorAccountId: admin.account_id,
      });
      expect(disabled2.ok).toBe(true);

      // Now only admin 1 is active: another actor cannot disable the last active admin.
      const lastAdminBlocked = store.disableAccount({
        targetAccountId: admin.account_id,
        actorAccountId: "11111111-1111-4111-8111-111111111111",
      });
      expect(lastAdminBlocked).toEqual({
        ok: false,
        code: "last-admin-required",
      });

      // Reset password sets must_change_password=true and revokes active sessions.
      const session = store.createSession({
        accountId: "11111111-1111-4111-8111-111111111111",
        browser: "Chrome",
        os: "Linux",
      });
      expect(session.ok).toBe(true);
      const reset = await store.resetAccountPassword({
        targetAccountId: "11111111-1111-4111-8111-111111111111",
        actorAccountId: admin.account_id,
        newPassword: "brand-new-reset-password",
      });
      expect(reset).toMatchObject({
        ok: true,
        revokedSessionIds: [session.ok ? session.sessionId : ""],
      });
      expect(
        store.findAccountById("11111111-1111-4111-8111-111111111111")
          ?.must_change_password,
      ).toBe(true);

      // Audit table contains all actions and never contains any password string.
      const db = new DatabaseSync(store.dbPath, { readOnly: true });
      try {
        const rows = db
          .prepare(
            "SELECT action, detail_json FROM account_audit ORDER BY rowid",
          )
          .all() as { action: string; detail_json: string }[];
        expect(rows.map((r) => r.action)).toEqual([
          "account.migrate-admin",
          "account.create",
          "account.disable",
          "account.reset-password",
        ]);
        const joined = rows.map((r) => r.detail_json).join("\n");
        expect(joined).not.toContain("admin2-secret-password");
        expect(joined).not.toContain("brand-new-reset-password");
      } finally {
        db.close();
      }
    } finally {
      store.close();
    }
  });
});
