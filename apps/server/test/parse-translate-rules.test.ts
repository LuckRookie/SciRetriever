import { expect, it, vi } from "vitest";
import { parseTranslateHandler } from "../src/application/jobs/parse-translate.js";
import { createMinerUProtocolTransport } from "../src/parsing/backends/mineru/index.js";
import { ParsingFailure } from "../src/parsing/ports.js";
import { TranslationProgress } from "../src/translation/progress.js";

const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

it("keeps one translation at a time when somebody waiting for it gives up", async () => {
  const progress = new TranslationProgress(),
    stop = new AbortController(),
    running: string[] = [];
  let finish!: () => void;
  const first = progress.exclusive("version", "ja", undefined, async () => {
    running.push("first");
    await new Promise<void>((resolve) => (finish = resolve));
    running.splice(running.indexOf("first"), 1);
  });
  const second = progress.exclusive("version", "ja", stop.signal, () =>
    Promise.reject(new Error("never begun")),
  );
  await settled();
  stop.abort(new Error("gave up"));
  await expect(second).rejects.toThrow("gave up");
  const third = progress.exclusive("version", "ja", undefined, async () => {
    running.push("third");
    return [...running];
  });
  await settled();
  expect(running).toEqual(["first"]);
  finish();
  await first;
  expect(await third).toEqual(["third"]);
});

it("leaves a paper being archived to the archive only in the language that one translates into", async () => {
  const translate = (language: "zh-Hans" | "ja") =>
    parseTranslateHandler({
      jobId: "job",
      language,
      archive: {
        language: "zh-Hans",
        textState: vi.fn(),
        translate: async () => ({ outcome: "archive-busy" }),
      } as never,
      documents: { parseDocuments: vi.fn() },
      repository: { updateTarget: vi.fn() } as never,
      published: vi.fn(),
      fail: (error) => {
        throw error;
      },
    }).runLane2(
      { target_id: "target", literature_id: "paper" } as never,
      null,
      new AbortController().signal,
    );
  expect(await translate("zh-Hans")).toBe("skipped");
  await expect(translate("ja")).rejects.toMatchObject({
    code: "archive-busy",
    retryable: true,
  });
});

it("says whether the parse service had taken the paper when it was lost", async () => {
  const json = (status: number, value: unknown) => ({
    status,
    headers: [["content-type", "application/json"]] as [string, string][],
    body: Buffer.from(JSON.stringify(value)),
  });
  const lostAt = (last: "health" | "tasks" | "tasks/one") =>
    createMinerUProtocolTransport(
      {
        request: async (url) => {
          if (url.endsWith(`/${last}`)) throw new Error("connection refused");
          return url.endsWith("/health")
            ? json(200, {
                status: "healthy",
                version: "3.4.4",
                protocol_version: 2,
              })
            : json(202, { task_id: "one", status: "pending" });
        },
      },
      { baseUrl: "http://127.0.0.1:1", pollIntervalMs: 1 },
    )
      .request("", { body: new Uint8Array(), headers: {} })
      .catch((error: unknown) => error);
  for (const [last, taken] of [
    ["health", false],
    ["tasks", false],
    ["tasks/one", true],
  ] as const) {
    const error = await lostAt(last);
    expect(error).toBeInstanceOf(ParsingFailure);
    expect(error).toMatchObject({ code: "parser-unavailable", taken });
  }
});
