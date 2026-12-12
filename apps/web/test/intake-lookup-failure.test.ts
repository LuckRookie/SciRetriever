import { expect, it } from "vitest";
import type { ApiClient } from "../src/app/data/api.js";
import { LookupFailure, submitLookup } from "../src/app/data/intake-lookup.js";

/**
 * “指定文献” when its data or preview step fails (F13): the library is said
 * to be unchanged only when the batch is read back cancelled with nothing
 * taken in; a batch that went on opens its page, which says what happened;
 * one that cannot be read back is said to be unconfirmed.
 */
const BATCH = "00000000-0000-4000-8000-0000000000c1";
function batchValue(state: string, created = 0) {
  return {
    batch_id: BATCH,
    kind: "import",
    label: "指定文献",
    default_label: "指定文献",
    renamed: false,
    origin: "web",
    created_at: "2026-12-12T01:00:00.000Z",
    finished_at: state === "collecting" ? null : "2026-12-12T01:02:00.000Z",
    state,
    result: state === "finished" ? "completed" : null,
    confirmation: null,
    confirmed_at: null,
    initiated_by: "local:web",
    source: null,
    progress: null,
    request: { format: "lookup", file_name: null },
    counts: {
      hits: created,
      created,
      enriched: 0,
      matched: 0,
      rejected: 0,
      restored: 0,
      conflicts: 0,
      possible_duplicates: 0,
      pending_decision: 0,
      needs_metadata: 0,
    },
    pdf: { has_pdf: 0, unavailable: 0, pending: created },
    discovery_run_id: null,
    source_failures: 0,
    full_text: { total: 0, obtained: 0, missing: 0, exhausted: 0 },
    estimates: { acquire_pdf: 0, parse: 0 },
    folder_ids: [],
    file_items: 0,
    recognition: null,
  };
}
/** The service stood in for: the preview fails; cancel and status as given. */
function fakeApi(options: {
  cancel: "ok" | "fails";
  status: ReturnType<typeof batchValue> | "fails";
}) {
  const asked: string[] = [];
  const api = {
    call: async (path: string) => {
      asked.push(path.split("/").pop()!);
      if (path === "/api/v1/intake/batches")
        return { batch: batchValue("collecting") };
      if (path.endsWith("/data")) return {};
      if (path.endsWith("/preview")) throw new Error("网络连接中断");
      if (path.endsWith("/cancel")) {
        if (options.cancel === "fails") throw new Error("网络连接中断");
        return { batch: batchValue("cancelled") };
      }
      if (path.endsWith("/status")) {
        if (options.status === "fails") throw new Error("网络连接中断");
        return { batch: options.status };
      }
      throw new Error(`unexpected ${path}`);
    },
  } as unknown as ApiClient;
  return { api, asked };
}
const failure = async (api: ApiClient) => {
  const error = await submitLookup(api, "10.1000/x").catch((e: unknown) => e);
  expect(error).toBeInstanceOf(LookupFailure);
  return error as LookupFailure;
};

it("says the library is unchanged only when the batch is read back cancelled with nothing taken in", async () => {
  const { api, asked } = fakeApi({
    cancel: "ok",
    status: batchValue("cancelled"),
  });
  const error = await failure(api);
  expect(error.library).toBe("unchanged");
  expect(error.batchId).toBe(BATCH);
  expect(error.message).toBe("网络连接中断");
  expect(asked).toEqual(["batches", "data", "preview", "cancel", "status"]);
});

it("opens the batch's page when it went on or took papers in, and says unconfirmed when it cannot be read back", async () => {
  // Recognition finished within the preview: cancelled, but papers taken in.
  const taken = fakeApi({ cancel: "ok", status: batchValue("cancelled", 2) });
  expect(await submitLookup(taken.api, "10.1000/x")).toBe(BATCH);
  // The cancel did not arrive: the batch goes on by itself.
  const going = fakeApi({ cancel: "fails", status: batchValue("running") });
  expect(await submitLookup(going.api, "10.1000/x")).toBe(BATCH);
  // Neither the cancel nor the read arrived.
  const lost = fakeApi({ cancel: "fails", status: "fails" });
  expect((await failure(lost.api)).library).toBe("unconfirmed");
});
