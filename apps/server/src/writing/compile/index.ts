import {
  link,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join, posix } from "node:path";
import {
  WRITING_ENGINES,
  type WritingEngine,
  type WritingPdfBox,
  type WritingProblem,
  type WritingStatus,
} from "@sciretriever/contracts";
import { createLogger } from "../../logging/index.js";
import { runMupdfScript } from "../../proofread/mupdf-script.js";
import { mupdfChildren, mupdfTurn } from "../../proofread/mupdf-turns.js";
import { resolveMupdfRuntime } from "../../proofread/mupdf.js";
import { chooseEngine } from "./engine.js";
import { readLogs, type LogReading } from "./log.js";
import { runInSandbox, SANDBOX_LIMITS, type SandboxResult } from "./sandbox.js";
import { pdfToSource, sourceToPdf } from "./synctex.js";

export interface CompileInput {
  readonly compileId: string;
  /** `builds/<manuscript_id>/`, made by the caller; one compile at a time. */
  readonly buildDir: string;
  readonly mainFile: string;
  readonly engine: WritingEngine | null;
  /** `text`, or the absolute path of the stored file, on the same disk. */
  readonly files: readonly {
    readonly path: string;
    readonly text?: string;
    readonly source?: string;
  }[];
  readonly signal: AbortSignal;
}
export interface CompileOutput {
  readonly state: "succeeded" | "failed" | "timed-out";
  readonly engine: WritingEngine;
  readonly problems: readonly WritingProblem[];
  /** Only of a compile that succeeded. */
  readonly pdf: {
    readonly path: string;
    readonly pages: number;
    readonly bytes: number;
  } | null;
  readonly bbl: string | null;
}
export interface WritingCompiler {
  probe(): Promise<WritingStatus["compile"]>;
  /** Rejects with an AbortError when cancelled. */
  compile(input: CompileInput): Promise<CompileOutput>;
  toPdf(
    buildDir: string,
    compileId: string,
    file: string,
    line: number,
  ): Promise<readonly WritingPdfBox[]>;
  toSource(
    buildDir: string,
    compileId: string,
    page: number,
    x: number,
    y: number,
  ): Promise<{ file: string; line: number } | null>;
  /** Removes what every compile but `keep` published. */
  releaseOld(buildDir: string, keep: string): Promise<void>;
}

const COMPILE_MS = 120_000;
const PROBE_MS = 20_000;
const PROBE_KEPT_MS = 60_000;
const LOG_MAX = 16 * 1024 * 1024;
/** The state of the last good compile, which makes the next one short. */
const STATE = "state.tar";
const LATEXMK_ENGINE = {
  pdflatex: "-pdf",
  xelatex: "-pdfxe",
  lualatex: "-pdflua",
} as const satisfies Record<WritingEngine, string>;
/** latexmk hands the main file's name to a shell, and TeX reads some itself. */
const UNUSABLE_NAME = /["$%~`#^{}&]/u;

const ENVIRONMENT = {
  // Kept in the state: LuaLaTeX needs many seconds to prepare its fonts.
  TEXMFVAR: "/w/.texmf-var",
  openout_any: "p",
  // All that a manuscript may start: EPS figures are turned into PDF.
  shell_escape_commands: "repstopdf",
  // Unwrapped logs; BibTeX refuses to start with a much larger number.
  max_print_line: "10000",
  error_line: "254",
  half_error_line: "238",
};
/** `$1` folder of the main file, `$2` its name, `$3` job name, `$4` engine. */
const COMPILE = `cp -r /src/. /w 2>&1 || exit 97
[ -f /${STATE} ] && tar -xf /${STATE} --skip-old-files 2>/dev/null
cd "/w/$1" || exit 97
rm -f -- "$3.pdf" "$3.synctex.gz" "$3.log" "$3.blg"
latexmk -norc "$4" -interaction=nonstopmode -file-line-error -synctex=1 -shell-restricted "./$2" 2>&1 3>&- 4>&- 5>&- 6>&- 7>&- 8>&-
code=$?
cat -- "$3.log" >&3 2>/dev/null
cat -- "$3.blg" >&4 2>/dev/null
[ $code = 0 ] || exit $code
cat -- "$3.pdf" >&5 2>/dev/null
cat -- "$3.synctex.gz" >&6 2>/dev/null
cat -- "$3.bbl" >&7 2>/dev/null
rm -f -- "$3.pdf" "$3.synctex.gz" "$3.log"
(cd /src && find . -type f -print0) | (cd /w && xargs -0 rm -f --)
cd /w && tar -cf - . >&8
exit 0`;

const log = createLogger("writing.compile");
const published = (buildDir: string, compileId: string) => ({
  pdf: join(buildDir, `${compileId}.pdf`),
  synctex: join(buildDir, `${compileId}.synctex.gz`),
  bbl: join(buildDir, `${compileId}.bbl`),
});
const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

export function createWritingCompiler(): WritingCompiler {
  let probed: { at: number; result: Promise<WritingStatus["compile"]> } | null =
    null;
  return {
    probe() {
      if (!probed || Date.now() - probed.at > PROBE_KEPT_MS)
        probed = { at: Date.now(), result: probe() };
      return probed.result;
    },
    compile,
    async toPdf(buildDir, compileId, file, line) {
      const { synctex } = published(buildDir, compileId);
      return (await exists(synctex)) ? sourceToPdf(synctex, file, line) : [];
    },
    async toSource(buildDir, compileId, page, x, y) {
      const { synctex } = published(buildDir, compileId);
      return (await exists(synctex)) ? pdfToSource(synctex, page, x, y) : null;
    },
    async releaseOld(buildDir, keep) {
      const kept = new Set<string>(Object.values(published(buildDir, keep)));
      for (const name of await readdir(buildDir)) {
        const path = join(buildDir, name);
        if (/\.(?:pdf|synctex\.gz|bbl)$/u.test(name) && !kept.has(path))
          await rm(path, { force: true });
      }
    },
  };
}

/** Starts the isolated environment for real: a file that is there may not run. */
async function probe(): Promise<WritingStatus["compile"]> {
  try {
    const { stdout } = await runInSandbox({
      script: `for name in latexmk synctex ${WRITING_ENGINES.join(" ")}; do command -v "$name" >/dev/null && echo "$name"; done`,
      args: [],
      mounts: [],
      outputs: [],
      timeoutMs: PROBE_MS,
    });
    const found = new Set(stdout.split("\n")),
      missing = (["latexmk", "synctex"] as const).filter(
        (name) => !found.has(name),
      ),
      engines = WRITING_ENGINES.filter((name) => found.has(name));
    return {
      available: !missing.length && engines.length > 0,
      missing,
      engines,
    };
  } catch (error) {
    log.warn(
      `The isolated environment for compiling does not start: ${error instanceof Error ? error.message : String(error)}`,
    );
    return { available: false, missing: ["bwrap"], engines: [] };
  }
}

const problem = (
  message: string | null,
  original: string,
  file: string | null = null,
): WritingProblem => ({
  severity: "error",
  file,
  line: null,
  message,
  original,
});
const NO_PAGES = "No pages of output.",
  NOTHING_SET = problem("没有生成 PDF：稿件里没有可以排出来的内容。", NO_PAGES);

async function compile(input: CompileInput): Promise<CompileOutput> {
  const texts = new Map(
      input.files.flatMap(({ path, text }) =>
        text === undefined ? [] : [[path, text] as const],
      ),
    ),
    engine = input.engine ?? chooseEngine(input.mainFile, texts),
    failed = (
      problems: readonly WritingProblem[],
      state: "failed" | "timed-out" = "failed",
    ): CompileOutput => ({ state, engine, problems, pdf: null, bbl: null });
  if (UNUSABLE_NAME.test(posix.basename(input.mainFile)))
    return failed([
      problem(
        '主文件的名字里有 LaTeX 不能用的字符（" $ % ~ ` # ^ { } &）。给它改名。',
        input.mainFile,
        input.mainFile,
      ),
    ]);

  const source = join(input.buildDir, "source"),
    deadline = Date.now() + COMPILE_MS;
  try {
    await writeSource(source, input.files);
    for (;;) {
      const resumed = await exists(join(input.buildDir, STATE)),
        run = await latexmk(input, engine, source, deadline - Date.now()),
        stopped = stoppedProblem(run.result);
      if (stopped)
        return failed(
          [stopped],
          run.result.end === "timed-out" ? "timed-out" : "failed",
        );
      const { problems, generatedFileFailed } = run.reading,
        errors = problems.some(({ severity }) => severity === "error");
      // An older compile's `.toc` or `.aux` may use what is gone since.
      if (generatedFileFailed && resumed) {
        await rm(join(input.buildDir, STATE), { force: true });
        continue;
      }
      if (errors) return failed(problems);
      if (run.result.code !== 0)
        return failed([
          // Making no page is a failure to some engines, not to all.
          run.result.stdout.includes(NO_PAGES)
            ? NOTHING_SET
            : problem(null, latexmkSummary(run.result.stdout)),
          ...problems,
        ]);
      const published = await publish(input, run.out);
      return published
        ? { state: "succeeded", engine, problems, ...published }
        : failed([NOTHING_SET, ...problems]);
    }
  } finally {
    await rm(source, { recursive: true, force: true });
    await rm(join(input.buildDir, "out"), { recursive: true, force: true });
  }
}

async function writeSource(source: string, files: CompileInput["files"]) {
  await rm(source, { recursive: true, force: true });
  await mkdir(source, { mode: 0o700 });
  for (const file of files) {
    const path = join(source, file.path);
    await mkdir(posix.dirname(path), { recursive: true, mode: 0o700 });
    // Inside, the source is read-only, so a stored file needs no copy.
    if (file.source !== undefined) await link(file.source, path);
    else await writeFile(path, file.text ?? "", { flag: "wx", mode: 0o600 });
  }
}

async function latexmk(
  input: CompileInput,
  engine: WritingEngine,
  source: string,
  timeoutMs: number,
): Promise<{ result: SandboxResult; reading: LogReading; out: string }> {
  const out = join(input.buildDir, "out"),
    state = join(input.buildDir, STATE),
    { dir, base, name } = posix.parse(input.mainFile);
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { mode: 0o700 });
  const result = await runInSandbox({
    script: COMPILE,
    args: [dir || ".", base, name, LATEXMK_ENGINE[engine]],
    environment: ENVIRONMENT,
    mounts: [
      { host: source, at: "/src" },
      ...((await exists(state)) ? [{ host: state, at: `/${STATE}` }] : []),
    ],
    outputs: [
      { file: join(out, "log"), max: LOG_MAX },
      { file: join(out, "blg"), max: LOG_MAX },
      { file: join(out, "pdf"), max: SANDBOX_LIMITS.file_bytes },
      { file: join(out, "synctex"), max: SANDBOX_LIMITS.file_bytes },
      { file: join(out, "bbl"), max: LOG_MAX },
      { file: join(out, "state"), max: SANDBOX_LIMITS.work_bytes },
    ],
    timeoutMs: Math.max(1, timeoutMs),
    signal: input.signal,
  });
  return {
    result,
    out,
    reading: readLogs(
      {
        log: await readFile(join(out, "log"), "utf8"),
        bibliography: await readFile(join(out, "blg"), "utf8"),
      },
      {
        mainFile: input.mainFile,
        files: new Map(
          input.files.map(({ path, text }) => [path, text ?? null]),
        ),
      },
    ),
  };
}

function stoppedProblem({ end }: SandboxResult): WritingProblem | null {
  switch (end) {
    case "exited":
      return null;
    case "timed-out":
      return problem(
        `编译超过 ${COMPILE_MS / 1000} 秒，已停止。检查最近的改动里有没有不会结束的循环。`,
        `Stopped after ${COMPILE_MS / 1000} s`,
      );
    case "too-much-output":
      return problem(
        "编译输出太多，已停止。检查最近的改动里有没有不会结束的循环。",
        "Stopped: too much output",
      );
    case "killed":
      return problem(
        "编译用的内存超过 4 GB，已停止。",
        "Killed: out of memory",
      );
  }
}

/** latexmk's own account of a failure that no log explains. */
function latexmkSummary(stdout: string): string {
  const fatal = stdout.split("\n").filter((line) => /:fatal:/u.test(line)),
    summary = /Collected error summary[^\n]*\n([\s\S]*?)\n\n/u.exec(
      stdout,
    )?.[1];
  return ([...fatal, summary].filter(Boolean).join("\n") || stdout.slice(-600))
    .trim()
    .slice(0, 600);
}

async function publish(
  { buildDir, compileId, signal }: CompileInput,
  out: string,
): Promise<Pick<CompileOutput, "pdf" | "bbl"> | null> {
  const made = join(out, "pdf"),
    { size } = await stat(made);
  if (!size) return null;
  const pages = await countPages(made, signal),
    to = published(buildDir, compileId);
  await rename(join(out, "synctex"), to.synctex);
  await rename(join(out, "state"), join(buildDir, STATE));
  const bbl = (await stat(join(out, "bbl"))).size > 0;
  if (bbl) await rename(join(out, "bbl"), to.bbl);
  await rename(made, to.pdf);
  return {
    pdf: { path: to.pdf, pages, bytes: size },
    bbl: bbl ? to.bbl : null,
  };
}

async function countPages(path: string, signal: AbortSignal): Promise<number> {
  const runtime = await resolveMupdfRuntime();
  if (!runtime) throw new Error("writing-pdf-reader-unavailable");
  const file = await open(path);
  try {
    return await mupdfTurn(
      [mupdfChildren],
      async (stop) =>
        Number(
          await runMupdfScript(
            runtime,
            "print(Document.openDocument(scriptArgs[0]).countPages())",
            [],
            file.fd,
            stop,
          ),
        ),
      PROBE_MS,
      signal,
    );
  } finally {
    await file.close();
  }
}
