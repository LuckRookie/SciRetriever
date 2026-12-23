import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import type {
  WritingCompileStatus,
  WritingPdfPlace,
  WritingSourceAnswer,
} from "@sciretriever/contracts";
import { unzipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";
import type {
  CompileInput,
  WritingCompiler,
} from "../src/writing/compile/index.js";
import { startWriting, type WritingPage } from "./writing-fixture.js";

type Output = Awaited<ReturnType<WritingCompiler["compile"]>>;

/** LaTeX that is done when the test says so. */
class FakeCompiler implements WritingCompiler {
  available = true;
  readonly runs: {
    readonly input: CompileInput;
    readonly aborted: () => boolean;
    succeed(): void;
    fail(state?: "failed" | "timed-out"): void;
    crash(): void;
  }[] = [];
  readonly asked: unknown[] = [];
  released: string[] = [];

  probe = () =>
    Promise.resolve({
      available: this.available,
      missing: this.available ? [] : (["latexmk"] as const),
      engines: ["pdflatex"] as const,
    });

  compile = (input: CompileInput) =>
    new Promise<Output>((done, fail) => {
      input.signal.addEventListener("abort", () =>
        fail(new DOMException("called off", "AbortError")),
      );
      const problems = [
        {
          severity: "error",
          file: "main.tex",
          line: 2,
          message: null,
          original: "!",
        },
      ] as const;
      this.runs.push({
        input,
        aborted: () => input.signal.aborted,
        succeed: () => {
          mkdirSync(input.buildDir, { recursive: true });
          const path = join(input.buildDir, `${input.compileId}.pdf`);
          const bbl = join(input.buildDir, "main.bbl");
          writeFileSync(path, `%PDF ${input.compileId}`);
          writeFileSync(bbl, "made");
          done({
            state: "succeeded",
            engine: "xelatex",
            problems: [],
            pdf: { path, pages: 3, bytes: 41 },
            bbl,
          });
        },
        fail: (state = "failed") =>
          done({ state, engine: "pdflatex", problems, pdf: null, bbl: null }),
        crash: () => fail(new Error("bwrap: no")),
      });
    });

  toPdf = (buildDir: string, ...rest: unknown[]) => {
    this.asked.push([basename(buildDir), ...rest]);
    return Promise.resolve([{ page: 1, x: 1, y: 2, width: 3, height: 4 }]);
  };
  toSource = () => Promise.resolve({ file: "main.tex", line: 3 });
  releaseOld = (_: string, keep: string) => {
    this.released.push(keep);
    return Promise.resolve();
  };
}

let writing: Awaited<ReturnType<typeof startWriting>> | undefined;
afterEach(() => writing?.close());

async function start(count = 1, available = true) {
  const compiler = new FakeCompiler();
  compiler.available = available;
  writing = await startWriting({ compiler, quietMs: 60 });
  const ann = writing.account("Ann");
  const open: { id: string; page: WritingPage }[] = [];
  for (let i = 0; i < count; i++) {
    const { manuscript_id: id } = await ann.create();
    open.push({ id, page: await ann.open(id).ready() });
  }
  const status = async (id: string) =>
    (await ann.call("GET", `manuscripts/${id}/compile`))
      .json as WritingCompileStatus;
  const quiet = () => new Promise((done) => setTimeout(done, 250));
  return { compiler, ann, open, status, quiet, writing };
}
const latest = (page: WritingPage) => page.statuses.at(-1)?.latest?.state;

describe("compiling", () => {
  it("starts when it is quiet, once for one content, and tells the page", async () => {
    const { compiler, ann, open, status, quiet } = await start();
    const { id, page } = open[0]!;
    // Opening it is enough: it was never compiled.
    await expect.poll(() => compiler.runs.length).toBe(1);
    expect(compiler.runs[0]!.input).toMatchObject({
      mainFile: "main.tex",
      engine: null,
    });
    await expect.poll(() => latest(page)).toBe("running");
    compiler.runs[0]!.succeed();
    await expect.poll(() => latest(page)).toBe("succeeded");
    expect(page.statuses.at(-1)!.pdf).toMatchObject({ pages: 3, bytes: 41 });
    expect(compiler.released).toEqual([compiler.runs[0]!.input.compileId]);

    // Typed and taken back; asked for by hand: nothing is new.
    page.text().insert(0, "x");
    page.text().delete(0, 1);
    await page.allSaved();
    await quiet();
    await ann.call("POST", `manuscripts/${id}/compile`);
    expect(compiler.runs).toHaveLength(1);

    // A failure leaves the PDF there was; by hand it is tried again.
    page.text().insert(0, "% bad\n");
    await expect.poll(() => compiler.runs.length).toBe(2);
    compiler.runs[1]!.fail("timed-out");
    await expect.poll(() => latest(page)).toBe("timed-out");
    const failed = await status(id);
    expect(failed.latest!.problems).toHaveLength(1);
    expect(failed.pdf!.compile_id).toBe(compiler.runs[0]!.input.compileId);
    await quiet();
    expect(compiler.runs).toHaveLength(2);
    await ann.call("POST", `manuscripts/${id}/compile`);
    await expect.poll(() => compiler.runs.length).toBe(3);

    // Not even a compiler that breaks off leaves it running.
    compiler.runs[2]!.crash();
    await expect.poll(() => latest(page)).toBe("failed");
    expect(page.statuses.at(-1)!.latest!.problems[0]!.message).toContain(
      "再试一次",
    );

    // `builds/` may be cleared: then the same content is made again.
    page.text().delete(0, 6);
    await expect.poll(() => compiler.runs.length).toBe(4);
    compiler.runs[3]!.succeed();
    await expect.poll(() => latest(page)).toBe("succeeded");
    rmSync(join(writing!.root, "builds"), { recursive: true });
    expect((await status(id)).pdf).toBeNull();
    await ann.call("POST", `manuscripts/${id}/compile`);
    await expect.poll(() => compiler.runs.length).toBe(5);
  });

  it("waits for what runs when the text changes, and calls it off when someone asks", async () => {
    const { compiler, ann, open, quiet } = await start();
    const { id, page } = open[0]!;
    await expect.poll(() => compiler.runs.length).toBe(1);
    page.text().insert(0, "% one\n");
    await page.allSaved();
    await quiet();
    expect(compiler.runs).toHaveLength(1);
    compiler.runs[0]!.succeed();
    await expect.poll(() => compiler.runs.length).toBe(2);
    expect(compiler.runs[1]!.input.files[0]!.text).toMatch(/^% one\n/u);

    page.text().insert(0, "% two\n");
    await page.allSaved();
    const asked = await ann.call("POST", `manuscripts/${id}/compile`);
    expect(asked.status).toBe(200);
    await expect.poll(() => compiler.runs.length).toBe(3);
    expect(compiler.runs[1]!.aborted()).toBe(true);
    expect(compiler.runs[2]!.input.files[0]!.text).toMatch(/^% two\n/u);
    // What was called off is no result.
    expect(page.statuses.some((s) => s.latest?.state === "failed")).toBe(false);

    // Deleted, nothing of it runs or stays; back again, it is made again.
    await ann.call("POST", `manuscripts/${id}/delete`);
    expect(compiler.runs[2]!.aborted()).toBe(true);
    await ann.call("POST", `manuscripts/${id}/restore`);
    const again = await ann.open(id, page.doc).ready();
    await expect.poll(() => compiler.runs.length).toBe(4);
    compiler.runs[3]!.succeed();
    await expect.poll(() => latest(again)).toBe("succeeded");
    const builds = join(writing!.root, "builds", id);
    expect(existsSync(builds)).toBe(true);
    await ann.call("POST", `manuscripts/${id}/delete`);
    await expect.poll(() => existsSync(builds)).toBe(false);
    await ann.call("POST", `manuscripts/${id}/restore`);
    await ann.open(id, page.doc).ready();
    await expect.poll(() => compiler.runs.length).toBe(5);
  });

  it("is over when the service stops, however far it was and whatever was typed", async () => {
    const { compiler, ann, open, quiet } = await start();
    const { id, page } = open[0]!;
    await expect.poll(() => compiler.runs.length).toBe(1);
    page.text().insert(0, "% newer\n");
    await page.allSaved();
    await quiet(); // it is to be compiled again after this one
    const stopping = writing!.stop();
    compiler.runs[0]!.succeed();
    await stopping;
    expect(compiler.runs).toHaveLength(1);
    await expect(ann.call("GET", `manuscripts/${id}`)).rejects.toThrow();
  });

  it("runs two at most, and lets the one asked for by hand go first", async () => {
    const { compiler, ann, open, status } = await start(4);
    await expect.poll(() => compiler.runs.length).toBe(2);
    const running = () =>
      compiler.runs.map((run) => basename(run.input.buildDir));
    const states = async () =>
      Promise.all(open.map(async ({ id }) => (await status(id)).latest?.state));
    await expect
      .poll(states)
      .toEqual(["running", "running", "queued", "queued"]);
    await ann.call("POST", `manuscripts/${open[3]!.id}/compile`);
    expect(compiler.runs).toHaveLength(2);
    compiler.runs[0]!.succeed();
    await expect.poll(() => running()[2]).toBe(open[3]!.id);
    // Asked for again while it runs: the slot stays its own.
    open[1]!.page.text().insert(0, "% new\n");
    await open[1]!.page.allSaved();
    await ann.call("POST", `manuscripts/${open[1]!.id}/compile`);
    await expect.poll(() => running()[3]).toBe(open[1]!.id);
    compiler.runs[2]!.succeed();
    await expect.poll(() => running()[4]).toBe(open[2]!.id);
  });

  it("does not happen without LaTeX, without a main file, or with nobody there", async () => {
    const { compiler, ann, open, quiet } = await start(1, false);
    const { id, page } = open[0]!;
    await quiet();
    expect((await ann.call("GET", "status")).json).toEqual({
      compile: {
        available: false,
        missing: ["latexmk"],
        engines: ["pdflatex"],
      },
    });
    expect((await ann.call("POST", `manuscripts/${id}/compile`)).json).toEqual({
      code: "writing-compile-unavailable",
    });
    compiler.available = true;
    page.text().delete(0, page.text().length);
    await page.allSaved();
    expect((await ann.call("POST", `manuscripts/${id}/compile`)).json).toEqual({
      code: "writing-no-main-file",
    });
    page.text().insert(0, "\\documentclass{a}\\begin{document}");
    await page.allSaved();
    await page.goOffline();
    await quiet();
    expect(compiler.runs).toHaveLength(0);
  });
});

describe("the PDF", () => {
  it("is served in parts, and its places follow later edits", async () => {
    const { compiler, ann, open } = await start();
    const { id, page } = open[0]!;
    await expect.poll(() => compiler.runs.length).toBe(1);
    compiler.runs[0]!.succeed();
    await expect.poll(() => latest(page)).toBe("succeeded");
    const { compileId } = compiler.runs[0]!.input;
    const pdf = (headers?: Record<string, string>) =>
      ann.call("GET", `manuscripts/${id}/pdf/${compileId}`, undefined, headers);
    expect((await pdf()).bytes.toString()).toBe(`%PDF ${compileId}`);
    const part = await pdf({ range: "bytes=1-3" });
    expect([
      part.status,
      part.bytes.toString(),
      part.headers["content-range"],
    ]).toEqual([206, "PDF", "bytes 1-3/41"]);
    expect((await pdf({ range: "bytes=99-" })).status).toBe(416);
    expect((await ann.call("GET", `manuscripts/${id}/pdf/other`)).status).toBe(
      404,
    );

    const file = [...page.doc.getMap("files").keys()][0]!;
    page.text().insert(0, "% new\n% lines\n");
    await page.allSaved();
    const place = await ann.call(
      "GET",
      `manuscripts/${id}/place?compile_id=${compileId}&file_id=${file}&line=5`,
    );
    expect((place.json as WritingPdfPlace).boxes).toHaveLength(1);
    expect(compiler.asked).toEqual([[id, compileId, "main.tex", 3]]);
    const source = await ann.call(
      "GET",
      `manuscripts/${id}/source?compile_id=${compileId}&page=1&x=10.5&y=20`,
    );
    expect((source.json as WritingSourceAnswer).place).toEqual({
      file_id: file,
      line: 5,
    });
    expect(
      (
        await ann.call(
          "GET",
          `manuscripts/${id}/source?compile_id=${compileId}&page=a&x=1&y=1`,
        )
      ).status,
    ).toBe(400);

    const zip = unzipSync(
      (await ann.call("GET", `manuscripts/${id}/export`)).bytes,
    );
    expect(Object.keys(zip)).toEqual(["main.tex", "main.bbl"]);
    expect(Buffer.from(zip["main.bbl"]!).toString()).toBe("made");
    expect(
      readFileSync(join(writing!.root, "builds", id, "main.bbl"), "utf8"),
    ).toBe("made");
  });
});
