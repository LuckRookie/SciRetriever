import {
  chmod,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { getEventListeners } from "node:events";
import { availableParallelism, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { MupdfPageRenderer } from "../src/proofread/mupdf.js";
import {
  backgroundTurn,
  mupdfChildren,
  mupdfTurn,
  onDemandChildren,
} from "../src/proofread/mupdf-turns.js";
import { MupdfGaveUp, runMupdfScript } from "../src/proofread/mupdf-script.js";

const CHILDREN_MAX = Math.max(
  1,
  Math.min(
    4,
    Math.floor(availableParallelism() / 2),
    Math.floor(totalmem() / 2 ** 31),
  ),
);
let root: string,
  temporary: string | undefined,
  runtime: { executable: string; version: string };
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "sciretriever-children-"));
  temporary = process.env.TMPDIR;
  process.env.TMPDIR = root;
  // Stands for mutool: notes when it starts and ends, and fails when its PDF
  // is gone. As a renderer it writes its last argument, else it prints JSON.
  runtime = { executable: join(root, "mutool"), version: "test" };
  await writeFile(
    runtime.executable,
    `#!/bin/sh
echo start >> ${root}/log
sleep 0.15
cat "$3" > /dev/null || exit 1
for last; do :; done
case "$last" in *.png) cp "$3" "$last";; esac
echo end >> ${root}/log
echo '{"width":1,"height":1}'
`,
  );
  await chmod(runtime.executable, 0o700);
});
afterEach(async () => {
  if (temporary === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = temporary;
  await rm(root, { recursive: true, force: true });
});
const most = async () => {
  let now = 0,
    top = 0;
  for (const line of (await readFile(join(root, "log"), "utf8")).split("\n")) {
    if (line === "start") top = Math.max(top, ++now);
    if (line === "end") now--;
  }
  return top;
};
const left = async () =>
  (await readdir(root)).filter((name) => name.startsWith("sciretriever-"));

it("draws many papers at once without losing one, and leaves nothing behind", async () => {
  const images = new MupdfPageRenderer(runtime);
  const drawn = await Promise.all(
    // Two pages of each paper, so that files are also used again.
    Array.from({ length: 24 }, (_, i) => {
      const paper = `paper ${i % 12}`;
      return images
        .render(Buffer.from(paper), `hash${i % 12}`, i, null)
        .then(({ data }) => Buffer.from(data).toString() === paper);
    }),
  );
  expect(drawn).toEqual(drawn.map(() => true));
  expect(
    (await readdir(join(root, (await left())[0]!))).filter((f) =>
      f.endsWith(".pdf"),
    ).length,
  ).toBeLessThanOrEqual(4);
  // Closing in the middle of work clears that too.
  const late = Array.from({ length: 8 }, (_, i) =>
    images.render(Buffer.from("late"), `late${i}`, 0, null),
  );
  const settled = Promise.allSettled(late);
  await images.close();
  expect((await settled).every((r) => r.status === "rejected")).toBe(true);
  expect(await left()).toEqual([]);
});

it("shares one limit between text and images, and lets a waiting call leave", async () => {
  const images = new MupdfPageRenderer(runtime),
    pdf = join(root, "paper.pdf");
  await writeFile(pdf, "%PDF");
  const file = await open(pdf),
    text = (signal: AbortSignal) =>
      mupdfTurn(
        [mupdfChildren],
        (stop) => runMupdfScript(runtime, "", [], file.fd, stop),
        30_000,
        signal,
      );
  try {
    const running = Promise.all(
        Array.from({ length: 16 }, (_, i) =>
          i % 2
            ? text(new AbortController().signal)
            : images.render(Buffer.from("a"), "a", i, null),
        ),
      ),
      stop = new AbortController(),
      waiting = text(stop.signal).catch((error: unknown) => error);
    stop.abort(new Error("left"));
    expect(await waiting).toMatchObject({ message: "left" });
    expect(await running).toHaveLength(16);
    expect(await most()).toBeLessThanOrEqual(CHILDREN_MAX);
    expect(await most()).toBeGreaterThanOrEqual(Math.min(2, CHILDREN_MAX));
  } finally {
    await file.close();
    await images.close();
  }
});

it("keeps nothing of a turn that is over, however long its signal lives", async () => {
  const lasting = new AbortController();
  let seen: AbortSignal | undefined;
  await mupdfTurn(
    [mupdfChildren],
    async (stop) => (seen = stop),
    30_000,
    lasting.signal,
  );
  // Node never frees a combined signal that is still listened to.
  expect(getEventListeners(seen!, "abort")).toEqual([]);
});

it("reads in the background only while nobody else has a PDF read", async () => {
  let end = () => {};
  const other = mupdfTurn(
    [onDemandChildren],
    () => new Promise<void>((done) => (end = done)),
    30_000,
  );
  let began = false;
  const background = backgroundTurn(async () => {
    began = true;
  }, 30_000);
  await new Promise((done) => setTimeout(done, 250));
  expect(began).toBe(false);
  end();
  await Promise.all([other, background]);
  expect(began).toBe(true);
});

it("tells a PDF its reader gave up on from a reader that could not run", async () => {
  const file = await open(join(root, "mutool")),
    run = () =>
      runMupdfScript(runtime, "", [], file.fd, AbortSignal.timeout(20_000));
  try {
    await writeFile(runtime.executable, "#!/bin/sh\nexit 1\n");
    await expect(run()).rejects.toBeInstanceOf(MupdfGaveUp);
    await writeFile(runtime.executable, "#!/bin/sh\necho nonsense\n");
    await expect(run()).rejects.toBeInstanceOf(MupdfGaveUp);
    await rm(runtime.executable);
    await expect(run()).rejects.not.toBeInstanceOf(MupdfGaveUp);
    process.env.TMPDIR = join(root, "gone");
    await expect(run()).rejects.not.toBeInstanceOf(MupdfGaveUp);
  } finally {
    await file.close();
  }
});
