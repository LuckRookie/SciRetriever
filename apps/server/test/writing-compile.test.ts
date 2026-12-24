import { readFileSync, readdirSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createWritingCompiler,
  type CompileInput,
  type CompileOutput,
  type WritingCompiler,
} from "../src/writing/compile/index.js";
import { runInSandbox } from "../src/writing/compile/sandbox.js";
import { NEW_MANUSCRIPT } from "../src/writing/manuscripts.js";

// Real LaTeX in the real isolated environment, on small manuscripts written
// here. Skipped where either is missing, as on CI, which has no TeX Live.
const compiler: WritingCompiler = createWritingCompiler();
const status = await compiler.probe();

it("says what is missing when it cannot compile", () => {
  expect(status.available).toBe(status.missing.length === 0);
  if (status.available) expect(status.engines).toContain("pdflatex");
});

describe.skipIf(!status.available)(
  "compiling (needs TeX Live and bwrap)",
  () => {
    let root = "";
    let made = 0;
    beforeAll(async () => {
      root = await mkdtemp(join(tmpdir(), "sciretriever-compile-"));
    });
    afterAll(() => rm(root, { recursive: true, force: true }));

    const newBuild = async () => {
      const buildDir = join(root, `build-${made++}`);
      await mkdir(buildDir);
      return buildDir;
    };
    type Files = Record<string, string | { source: string }>;
    const compile = async (
      files: Files,
      options: Partial<CompileInput> = {},
    ): Promise<CompileOutput> =>
      compiler.compile({
        compileId: `c${made++}`,
        buildDir: options.buildDir ?? (await newBuild()),
        mainFile: "main.tex",
        engine: null,
        files: Object.entries(files).map(([path, content]) =>
          typeof content === "string"
            ? { path, text: content }
            : { path, ...content },
        ),
        signal: new AbortController().signal,
        ...options,
      });
    const article = (body: string, preamble = "") =>
      `\\documentclass{article}\n${preamble}\n\\begin{document}\nText.\n${body}\n\\end{document}\n`;
    /** Makes the compile fail when TeX can open `path`. */
    const unseen = (path: string) =>
      `\\IfFileExists{${path}}{\\errmessage{SEEN}}{}`;
    /** Processes of this user whose command line has `mark`. */
    const running = (mark: string) =>
      // At once: thousands of processes read one by one outlast what is counted.
      readdirSync("/proc").filter((pid) => {
        if (!/^\d+$/u.test(pid) || Number(pid) === process.pid) return false;
        try {
          return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(mark);
        } catch {
          return false;
        }
      }).length;
    const script = (text: string, timeoutMs = 20_000) =>
      runInSandbox({
        script: text,
        args: [],
        mounts: [],
        outputs: [],
        timeoutMs,
      });

    it("compiles, finds places both ways, and keeps the last good PDF", async () => {
      const buildDir = await newBuild(),
        files = {
          "main.tex": article(
            "\\newpage\n\\input{章节/第 一章}\n\\cite{a}\n\\bibliographystyle{plain}\\bibliography{refs}",
          ),
          "章节/第 一章.tex": "First.\n\nThird line here.\n",
          "refs.bib":
            "@book{a, title={T}, author={B, C}, publisher={P}, year=2000}",
        },
        first = await compile(files, { buildDir, compileId: "one" });
      expect(first).toMatchObject({
        state: "succeeded",
        engine: "pdflatex",
        problems: [],
        pdf: { path: join(buildDir, "one.pdf"), pages: 2 },
        bbl: join(buildDir, "one.bbl"),
      });
      const [box] = await compiler.toPdf(
        buildDir,
        "one",
        "章节/第 一章.tex",
        3,
      );
      expect(box).toMatchObject({ page: 2 });
      // The first page's text starts about 125 pt below the top edge.
      expect(box!.y).toBeGreaterThan(100);
      expect(box!.y).toBeLessThan(200);
      await expect(
        compiler.toSource(
          buildDir,
          "one",
          2,
          box!.x + 5,
          box!.y + box!.height / 2,
        ),
      ).resolves.toEqual({ file: "章节/第 一章.tex", line: 3 });

      const failed = await compile(
        { ...files, "章节/第 一章.tex": "\n\\nosuch\n" },
        { buildDir, compileId: "two" },
      );
      expect(failed).toMatchObject({ state: "failed", pdf: null, bbl: null });
      expect(failed.problems).toEqual([
        expect.objectContaining({ file: "章节/第 一章.tex", line: 2 }),
      ]);
      expect(await readdir(buildDir)).toContain("one.pdf");

      await compile(files, { buildDir, compileId: "three" });
      await compiler.releaseOld(buildDir, "three");
      expect((await readdir(buildDir)).sort()).toEqual([
        "state.tar",
        "three.bbl",
        "three.pdf",
        "three.synctex.gz",
      ]);
      await expect(
        compiler.toPdf(buildDir, "one", "main.tex", 4),
      ).resolves.toEqual([]);
    }, 60_000);

    it("makes a PDF of a new manuscript once there is a word in it, of any language", async () => {
      const write = (words: string) =>
        compile({
          "main.tex": NEW_MANUSCRIPT.replace(
            "}\n\n\\end",
            `}\n${words}\n\\end`,
          ),
        });
      const { state, problems } = await write("");
      expect([state, problems[0]?.message]).toEqual([
        "failed",
        "没有生成 PDF：稿件里没有可以排出来的内容。",
      ]);
      const made = await write("\\section{Gaps}\nEdge states 边缘态");
      expect(made.problems.filter((p) => p.severity === "error")).toEqual([]);
      expect([made.state, made.pdf?.pages]).toEqual(["succeeded", 1]);
    }, 60_000);

    it("sets Chinese with XeLaTeX", async () => {
      const made = await compile({
        "main.tex":
          "\\documentclass{ctexart}\n\\begin{document}\n中文\n\\end{document}\n",
      });
      expect(made).toMatchObject({
        state: "succeeded",
        engine: "xelatex",
        pdf: { pages: 1 },
      });
      // Which fonts it warns about depends on those installed.
      expect(made.problems.filter((p) => p.severity === "error")).toEqual([]);
    }, 60_000);

    it.each(["pdflatex", "xelatex", "lualatex"] as const)(
      "puts an EPS figure in with %s, as journals ask for them",
      async (engine) => {
        await expect(
          compile(
            {
              "main.tex": article(
                "\\includegraphics{figures/one}",
                "\\usepackage{graphicx}",
              ),
              "figures/one.eps":
                "%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 40 20\n0 0 moveto 40 20 lineto stroke\nshowpage\n%%EOF\n",
            },
            { engine },
          ),
        ).resolves.toMatchObject({ state: "succeeded", problems: [] });
      },
      60_000,
    );

    it("writes long names in the log on one line", async () => {
      const name = `${"很长的文件夹名".repeat(6)}/${"long name ".repeat(9)}x.tex`,
        { problems } = await compile({
          "main.tex": article(`\\input{${name}}`),
          [name]: "a\n\\nosuch\n",
        });
      expect(problems).toEqual([
        expect.objectContaining({ severity: "error", file: name, line: 2 }),
      ]);
    });

    it("starts afresh when an earlier compile's file is what fails", async () => {
      const buildDir = await newBuild();
      await compile(
        {
          "main.tex": article(
            "\\tableofcontents\\section{A \\protect\\mine}",
            "\\newcommand{\\mine}{M}",
          ),
        },
        { buildDir },
      );
      await expect(
        compile(
          { "main.tex": article("\\tableofcontents\\section{A}") },
          { buildDir },
        ),
      ).resolves.toMatchObject({ state: "succeeded", problems: [] });
    }, 60_000);

    it("does not leave files that were deleted, or turned into folders", async () => {
      const buildDir = await newBuild();
      await compile(
        {
          "main.tex": article("\\include{part/a}\\input{gone}"),
          "part/a.tex": "a",
          "gone.tex": "b",
        },
        { buildDir },
      );
      await expect(
        compile(
          {
            "main.tex": article(`${unseen("gone.tex")}\\input{part}`),
            part: "c",
          },
          { buildDir },
        ),
      ).resolves.toMatchObject({ state: "succeeded" });
    }, 60_000);

    describe("isolation", () => {
      it("shows no file outside the manuscript, however it is named", async () => {
        const secret = join(root, "secret.tex");
        await writeFile(secret, "SECRET");
        await symlink(secret, join(root, "stored-link"));
        const output = await compile({
          "main.tex": article(
            [
              "/etc/passwd",
              "/etc/hostname",
              secret,
              join(process.env.HOME ?? "/root", ".profile"),
              "/workplace",
              "link.tex",
            ]
              .map(unseen)
              .join("\n"),
          ),
          "link.tex": { source: join(root, "stored-link") },
        });
        expect(output).toMatchObject({ state: "succeeded", problems: [] });
        const { stdout } = await script(
          "ls / /etc /home /root 2>/dev/null; env",
        );
        expect(stdout.split("\n")).not.toContain("home");
        expect(stdout).not.toMatch(/passwd|shadow|SCIRETRIEVER/u);
      });

      it("runs no command, from the text or from a latexmkrc", async () => {
        const rc = 'system("touch /w/ran"); die "read";';
        await expect(
          compile({
            "main.tex": article(
              `\\immediate\\write18{touch ran}\\immediate\\write18{bibtex -version > ran}${unseen("ran")}\\ifnum\\pdfshellescape=1 \\errmessage{ON}\\fi`,
            ),
            latexmkrc: rc,
          }),
        ).resolves.toMatchObject({ state: "succeeded" });
        // latexmk gives the main file's name to a shell.
        const name = "a`touch ran`.tex";
        await expect(
          compile({ [name]: article("") }, { mainFile: name }),
        ).resolves.toMatchObject({
          state: "failed",
          problems: [
            { file: name, message: expect.stringContaining("改名") as string },
          ],
        });
      });

      it("cannot write outside its own folder", async () => {
        const buildDir = await newBuild();
        const { state, problems } = await compile(
          {
            "main.tex": article(
              "\\newwrite\\f\\immediate\\openout\\f=../escaped.txt \\immediate\\write\\f{x}",
            ),
          },
          { buildDir },
        );
        expect(state).toBe("failed");
        expect(problems[0]!.original).toMatch(/can't write on file/u);
        expect(await readdir(dirname(buildDir))).not.toContain("escaped.txt");
        const { stdout } = await script(
          "for f in /x /usr/x /etc/x /dev/x /proc/sys/x; do (echo x > $f) 2>/dev/null && echo wrote $f; done; true",
        );
        expect(stdout).toBe("");
      });

      it("has no network", async () => {
        let connections = 0;
        const server = createServer((socket) => {
          connections++;
          socket.destroy();
        });
        await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
        const { port } = server.address() as { port: number };
        try {
          const connect = await script(
            `perl -MIO::Socket::INET -e 'exit(IO::Socket::INET->new(PeerAddr=>"127.0.0.1:${port}",Timeout=>5)?0:7)'`,
          );
          expect(connect.code).toBe(7);
          expect(connections).toBe(0);
        } finally {
          server.close();
        }
      });

      it("ends an endless compile with everything it started", async () => {
        const mark = `mark${process.pid}`,
          loop = runInSandbox({
            script: 'sh -c "while :; do sleep 1; done" "$1" & wait',
            args: [mark],
            mounts: [],
            outputs: [],
            timeoutMs: 4_000,
          });
        await expect.poll(() => running(mark)).toBeGreaterThan(1);
        await expect(loop).resolves.toMatchObject({ end: "timed-out" });
        expect(running(mark)).toBe(0);

        const cancel = new AbortController(),
          name = `cancelled${process.pid}.tex`,
          endless = compile(
            { [name]: article("\\def\\x{\\x}\\x") },
            { mainFile: name, signal: cancel.signal },
          );
        const rejected = expect(endless).rejects.toMatchObject({
          name: "AbortError",
        });
        await expect.poll(() => running(name)).toBeGreaterThan(1);
        cancel.abort();
        await rejected;
        expect(running(name)).toBe(0);

        // However early: half set up, it must not be left to run on its own.
        for (let wait = 0; wait < 60; wait += 4) {
          const early = `early${process.pid}x${wait}`,
            stop = new AbortController(),
            begun = runInSandbox({
              script: "while :; do :; done",
              args: [early],
              mounts: [],
              outputs: [],
              timeoutMs: 20_000,
              signal: stop.signal,
            }).catch((error: unknown) => (error as Error).name);
          await expect.poll(() => running(early), { interval: 1 }).not.toBe(0);
          await delay(wait);
          stop.abort();
          expect(await begun).toBe("AbortError");
          expect(running(early)).toBe(0);
        }
      }, 60_000);

      it("ends a compile that takes all its memory", async () => {
        const { state, problems } = await compile(
          {
            "main.tex": article(
              '\\directlua{local t = {} while true do t[\\string#t+1] = string.rep("x", 1000000) .. \\string#t end}',
            ),
          },
          { engine: "lualatex" },
        );
        expect(state).toBe("failed");
        expect(problems[0]!.message).toContain("内存");
      }, 60_000);

      it("bounds processes, output and what is written", async () => {
        // 100 at most, so the test is harmless even without the limit.
        const forks = await script(
          "i=0; while [ $i -lt 100 ]; do sleep 20 & i=$((i+1)); done; echo all",
          10_000,
        );
        expect(forks.stdout).not.toContain("all");
        const fill = await script(
          "for i in 1 2 3 4 5; do head -c 250000000 /dev/zero > /w/$i || exit 9; done",
        );
        expect(fill.code).toBe(9);
        const { state, problems } = await compile({
          "main.tex": article(
            "\\loop\\message{endless output}\\iftrue\\repeat",
          ),
        });
        expect(state).toBe("failed");
        expect(problems[0]!.message).toContain("输出太多");
      }, 60_000);
    });
  },
);
