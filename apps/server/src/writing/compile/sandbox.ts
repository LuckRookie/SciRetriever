import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, readFileSync, writeFileSync } from "node:fs";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const MiB = 1024 * 1024;
export const SANDBOX_LIMITS = {
  /** All processes together, with what they write: `/w` and `/tmp` are memory. */
  memory_bytes: 4096 * MiB,
  processes: 64,
  file_bytes: 300_000_000,
  work_bytes: 1024 * MiB,
  tmp_bytes: 256 * MiB,
  output_bytes: 16 * MiB,
} as const;

/** The isolated environment itself did not start; nothing in it ran. */
class SandboxUnavailable extends Error {}

interface SandboxRun {
  /** For `sh -c`; `args` are its `$1`, `$2`, … */
  readonly script: string;
  readonly args: readonly string[];
  readonly environment?: Readonly<Record<string, string>>;
  /** Host files or directories the script may read, and where it sees them. */
  readonly mounts: readonly { readonly host: string; readonly at: string }[];
  /** What the script writes to descriptors 3, 4, …: the only way out. */
  readonly outputs: readonly { readonly file: string; readonly max: number }[];
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}
export interface SandboxResult {
  /** `killed`: ended from outside the script, which only the memory limit does. */
  readonly end: "exited" | "timed-out" | "too-much-output" | "killed";
  readonly code: number | null;
  readonly stdout: string;
}

const STARTED = "started\n";
const abortError = () =>
  new DOMException("The compile was cancelled", "AbortError");

function command(run: SandboxRun): string[] {
  const environment = {
    PATH: "/usr/bin",
    HOME: "/tmp",
    LANG: "C.UTF-8",
    TZ: Intl.DateTimeFormat().resolvedOptions().timeZone,
    ...run.environment,
  };
  const { memory_bytes, processes, file_bytes, work_bytes, tmp_bytes } =
    SANDBOX_LIMITS;
  return [
    // The control group holds the whole tree; prlimit alone bounds one process.
    ...["systemd-run", "--user", "--scope", "--quiet", "--collect"],
    ...["-p", `MemoryMax=${memory_bytes}`, "-p", "MemorySwapMax=0"],
    ...["-p", `TasksMax=${processes}`, "-p", "OOMPolicy=kill"],
    // Should this process die before it can end the compile itself.
    ...["-p", `RuntimeMaxSec=${Math.ceil(run.timeoutMs / 1000) + 30}`, "--"],
    ...["prlimit", `--fsize=${file_bytes}`, "--core=0", "--"],
    ...["bwrap", "--unshare-all", "--die-with-parent", "--new-session"],
    "--clearenv",
    ...Object.entries(environment).flatMap(([k, v]) => ["--setenv", k, v]),
    ...["--ro-bind", "/usr", "/usr"],
    ...["bin", "lib", "lib64"].flatMap((name) => [
      "--symlink",
      `usr/${name}`,
      `/${name}`,
    ]),
    ...["/etc/texmf", "/etc/fonts", "/etc/alternatives"].flatMap(readable),
    ...["/var/lib/texmf", "/var/cache/fontconfig"].flatMap(readable),
    ...["--proc", "/proc", "--dev", "/dev"],
    ...["--size", String(64 * MiB), "--tmpfs", "/dev/shm"],
    ...["--size", String(tmp_bytes), "--tmpfs", "/tmp"],
    ...["--size", String(work_bytes), "--tmpfs", "/w"],
    ...run.mounts.flatMap(({ host, at }) => ["--ro-bind", host, at]),
    ...["--remount-ro", "/dev", "--remount-ro", "/", "--chdir", "/w"],
    ...["sh", "-c", `echo ${STARTED.trim()}\n${run.script}`, "sh", ...run.args],
  ];
}
/**
 * Ends everything the command started. Killing bwrap alone is not enough: one
 * that has only just started leaves what is inside running without a parent.
 */
function endAll(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  // Held still, it cannot enter its control group after we have looked.
  child.kill("SIGSTOP");
  try {
    const group = /^0::(\/.+\/run-[^/]+\.scope)$/mu.exec(
      readFileSync(`/proc/${child.pid}/cgroup`, "utf8"),
    )?.[1];
    if (group) writeFileSync(`/sys/fs/cgroup${group}/cgroup.kill`, "1");
  } catch {
    // It is gone, and its group with it.
  }
  child.kill("SIGKILL");
}
const readable = (path: string) => ["--ro-bind-try", path, path];

/**
 * Runs a script where it sees only TeX, fonts and `mounts`, without network,
 * and can write only to memory. Nothing it names is ever opened by this
 * process: results come back over descriptors, each cut at its own size.
 * Settles after the last process inside is gone; rejects with an AbortError
 * when cancelled.
 */
export async function runInSandbox(run: SandboxRun): Promise<SandboxResult> {
  if (run.signal?.aborted) throw abortError();
  const [program, ...args] = command(run) as [string, ...string[]];
  const child = spawn(program, args, {
    stdio: [
      "ignore",
      "pipe",
      "pipe",
      ...run.outputs.map(() => "pipe" as const),
    ],
    env: {
      PATH: "/usr/bin:/bin",
      XDG_RUNTIME_DIR: `/run/user/${process.getuid!()}`,
    },
  });
  let stopped: "timed-out" | "too-much-output" | "cancelled" | null = null;
  const stop = (why: NonNullable<typeof stopped>) => {
    stopped ??= why;
    endAll(child);
  };
  const collect = (stream: Readable, max: number) => {
    const parts: Buffer[] = [];
    let size = 0;
    stream.on("data", (part: Buffer) => {
      size += part.length;
      if (size > max) stop("too-much-output");
      else parts.push(part);
    });
    return () => Buffer.concat(parts).toString("utf8");
  };
  const stdout = collect(child.stdout!, SANDBOX_LIMITS.output_bytes),
    stderr = collect(child.stderr!, MiB);
  const saved = run.outputs.map(({ file, max }, index) => {
    let size = 0;
    const cut = new Transform({
      transform(part: Buffer, _encoding, done) {
        size += part.length;
        if (size <= max) return done(null, part);
        stop("too-much-output");
        done();
      },
    });
    return pipeline(
      child.stdio[index + 3] as Readable,
      cut,
      createWriteStream(file, { flags: "wx", mode: 0o600 }),
    );
  });
  const cancel = () => stop("cancelled");
  const timer = setTimeout(() => stop("timed-out"), run.timeoutMs);
  run.signal?.addEventListener("abort", cancel, { once: true });
  if (run.signal?.aborted) cancel();
  try {
    // "close" waits for the pipes, which every process inside holds open.
    const closed = new Promise<{ code: number | null; killed: boolean }>(
      (resolve, reject) => {
        child.once("error", (cause) =>
          reject(new SandboxUnavailable(cause.message, { cause })),
        );
        child.once("close", (code, signal) =>
          resolve({ code, killed: signal !== null }),
        );
      },
    );
    const [{ code, killed }] = await Promise.all([closed, ...saved]);
    if (stopped === "cancelled") throw abortError();
    const text = stdout();
    if (!stopped && !text.startsWith(STARTED))
      throw new SandboxUnavailable(stderr().trim().slice(0, 500));
    return {
      end: stopped ?? (killed ? "killed" : "exited"),
      code,
      stdout: text.slice(STARTED.length),
    };
  } finally {
    clearTimeout(timer);
    run.signal?.removeEventListener("abort", cancel);
    endAll(child);
  }
}
