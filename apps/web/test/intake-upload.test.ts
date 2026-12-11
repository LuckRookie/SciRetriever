import { expect, it } from "vitest";
import { ApiError } from "../src/app/data/api.js";
import {
  failedLine,
  fileSender,
  RETRY_WAITS,
  sendEach,
  UPLOAD_SLOTS,
} from "../src/app/data/intake-upload.js";

/**
 * The batch page sends a folder's owed files a few at a time, retries a file
 * while the connection or the service fails for the moment, and leaves a file
 * the service refuses for this run while the others go on.
 */
const files = (n: number) => Array.from({ length: n }, (_, i) => `f${i}.pdf`);
const unavailable = () =>
  new ApiError("intake-unavailable", "intake-unavailable", "business");
const refused = () =>
  new ApiError("intake-pdf-invalid", "intake-pdf-invalid", "business");
const serverError = () => new ApiError("http-502", "http-502", "retryable");
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 1));

it("sends at most four files at once and every file once", async () => {
  let open = 0,
    most = 0;
  const sent: string[] = [];
  const failed = await sendEach(files(11), async (name) => {
    open += 1;
    most = Math.max(most, open);
    await tick();
    sent.push(name);
    open -= 1;
  });
  expect(UPLOAD_SLOTS).toBe(4);
  expect(most).toBe(4);
  expect(failed).toEqual([]);
  expect([...sent].sort()).toEqual(files(11).sort());
});

it("retries a file after a lost connection, a 5xx and intake-unavailable, then counts it received", async () => {
  const failures = [new TypeError("Failed to fetch"), serverError()];
  const tries = new Map<string, number>(),
    waits: number[] = [],
    ended: [string, boolean][] = [];
  const failed = await sendEach(
    files(2),
    async (name) => {
      const n = (tries.get(name) ?? 0) + 1;
      tries.set(name, n);
      if (name === "f0.pdf" && n <= failures.length) throw failures[n - 1];
      if (name === "f1.pdf" && n === 1) throw unavailable();
    },
    { ended: (name, received) => ended.push([name, received]) },
    async (ms) => void waits.push(ms),
  );
  expect(failed).toEqual([]);
  expect(Object.fromEntries(tries)).toEqual({ "f0.pdf": 3, "f1.pdf": 2 });
  expect([...waits].sort((a, b) => a - b)).toEqual([1000, 1000, 2000]);
  expect([...ended].sort()).toEqual([
    ["f0.pdf", true],
    ["f1.pdf", true],
  ]);
});

it("gives up a file after three attempts and goes on with the others", async () => {
  const tries = new Map<string, number>(),
    ended: [string, boolean][] = [];
  const failed = await sendEach(
    files(6),
    async (name) => {
      tries.set(name, (tries.get(name) ?? 0) + 1);
      if (name === "f1.pdf") throw new TypeError("Failed to fetch");
    },
    { ended: (name, received) => ended.push([name, received]) },
    async () => undefined,
  );
  expect(tries.get("f1.pdf")).toBe(RETRY_WAITS.length + 1);
  expect(failed.map(({ item }) => item)).toEqual(["f1.pdf"]);
  expect(ended.filter(([, received]) => received)).toHaveLength(5);
  expect(failedLine(failed)).toBe(
    "1 个文件上传失败：网络连接失败，请检查连接后重试。",
  );
});

it("does not retry a refusal about the file itself", async () => {
  const tries = new Map<string, number>();
  const waits: number[] = [];
  const failed = await sendEach(
    files(3),
    async (name) => {
      tries.set(name, (tries.get(name) ?? 0) + 1);
      if (name === "f0.pdf") throw refused();
      if (name === "f2.pdf") throw new TypeError("Failed to fetch");
    },
    {},
    async (ms) => void waits.push(ms),
  );
  expect(tries.get("f0.pdf")).toBe(1);
  expect(failed.map(({ item }) => item).sort()).toEqual(["f0.pdf", "f2.pdf"]);
  // Each reason once, with how many files it stopped.
  expect(failedLine(failed)).toBe(
    "2 个文件上传失败：此文件不是可接受的 PDF（1 个）；网络连接失败，请检查连接后重试（1 个）。",
  );
});

it("ends the run on a lost login once the files being sent settle", async () => {
  const sent: string[] = [];
  await expect(
    sendEach(files(8), async (name) => {
      await tick();
      if (name === "f0.pdf")
        throw new ApiError(
          "登录已过期，请重新登录。",
          "login-required",
          "login",
        );
      sent.push(name);
    }),
  ).rejects.toMatchObject({ code: "login-required" });
  // The three sent beside it finish; nothing new starts.
  expect([...sent].sort()).toEqual(["f1.pdf", "f2.pdf", "f3.pdf"]);
});

/** A file's routes as the service answers them, with the calls recorded. */
function routes(answers: {
  bytes?: (() => unknown)[];
  hash?: (() => unknown)[];
  owed?: (() => unknown)[];
}) {
  const calls: string[] = [];
  const answer = (name: "bytes" | "hash" | "owed") => async () => {
    calls.push(name);
    const next = answers[name]?.shift();
    if (!next) throw new Error(`unexpected ${name}`);
    return next() as never;
  };
  return {
    calls,
    routes: {
      bytes: answer("bytes"),
      hash: answer("hash"),
      owed: answer("owed"),
    },
  };
}
const settled = (status: string, action = "upload") => ({
  file: { file_id: "f", file_name: "f.pdf", status, action },
});
const hashRequired = () => {
  throw new ApiError(
    "intake-file-hash-required",
    "intake-file-hash-required",
    "business",
  );
};
const lost = () => {
  throw new TypeError("Failed to fetch");
};
const noWait = async () => undefined;

it("sends the hash once when the paper's PDF arrived meanwhile, and counts the file received", async () => {
  const { calls, routes: r } = routes({
    bytes: [hashRequired],
    hash: [() => settled("existing", "hash")],
  });
  const waits: number[] = [];
  const failed = await sendEach(
    ["f.pdf"],
    fileSender("upload", r),
    {},
    async (ms) => void waits.push(ms),
  );
  expect(failed).toEqual([]);
  expect(calls).toEqual(["bytes", "hash"]);
  expect(waits).toEqual([]);
});

it("sends the bytes once more when the hash differs from the paper's PDF", async () => {
  const { calls, routes: r } = routes({
    bytes: [hashRequired, () => settled("attached")],
    hash: [() => settled("pending", "upload")],
  });
  expect(await sendEach(["f.pdf"], fileSender("upload", r))).toEqual([]);
  expect(calls).toEqual(["bytes", "hash", "bytes"]);
});

it("after a lost connection on the bytes reads the file again: settled, it is received and not sent again", async () => {
  const { calls, routes: r } = routes({ bytes: [lost], owed: [() => null] });
  const ended: boolean[] = [];
  const failed = await sendEach(
    ["f.pdf"],
    fileSender("upload", r),
    { ended: (_, received) => ended.push(received) },
    noWait,
  );
  expect(failed).toEqual([]);
  expect(ended).toEqual([true]);
  expect(calls).toEqual(["bytes", "owed"]);
});

it("after a lost connection sends what the file's entry now asks for", async () => {
  const { calls, routes: r } = routes({
    bytes: [lost],
    hash: [() => settled("existing", "hash")],
    owed: [() => ({ file_id: "f", file_name: "f.pdf", action: "hash" })],
  });
  expect(
    await sendEach(["f.pdf"], fileSender("upload", r), {}, noWait),
  ).toEqual([]);
  expect(calls).toEqual(["bytes", "owed", "hash"]);
  // Still owed as an upload: the bytes go again.
  const again = routes({
    bytes: [lost, () => settled("uploaded")],
    owed: [() => ({ file_id: "f", file_name: "f.pdf", action: "upload" })],
  });
  expect(
    await sendEach(["f.pdf"], fileSender("upload", again.routes), {}, noWait),
  ).toEqual([]);
  expect(again.calls).toEqual(["bytes", "owed", "bytes"]);
});

it("retries a file whose paper's record changed meanwhile (intake-source-stale) with the same waits", async () => {
  const stale = () => {
    throw new ApiError(
      "intake-source-stale",
      "intake-source-stale",
      "business",
    );
  };
  const { calls, routes: r } = routes({
    bytes: [stale, stale, () => settled("uploaded")],
  });
  const waits: number[] = [];
  expect(
    await sendEach(
      ["f.pdf"],
      fileSender("upload", r),
      {},
      async (ms) => void waits.push(ms),
    ),
  ).toEqual([]);
  expect(calls).toEqual(["bytes", "bytes", "bytes"]);
  expect(waits).toEqual([1000, 2000]);
});
