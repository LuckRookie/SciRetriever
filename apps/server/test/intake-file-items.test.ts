import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { EMPTY_METADATA } from "@sciretriever/contracts";
import {
  INTAKE_RECOGNITION_MAX_CONCURRENCY,
  IntakeFileItems,
} from "../src/entry/intake-file-items.js";
import { IntakeLookupItems } from "../src/entry/intake-lookup-items.js";
import type { FileClues } from "../src/literature/file-clues.js";
import {
  IntakeRecognitionService,
  type RecognitionResult,
} from "../src/literature/intake-recognition.js";
import type { StoredImportSession } from "../src/storage/sqlite/import-engine.js";
import type { StoredIntakeItem } from "../src/storage/sqlite/intake-items.js";
import type { CatalogWriteAdmission } from "../src/storage/write-admission.js";
import {
  SCHEMA_MANIFEST_V16,
  LIBRARY_STATE_INPUT_TABLES_V16,
} from "../src/storage/sqlite/schema.js";

it("finds all file-item, recognition and needs-metadata storage in the frozen schema 16", () => {
  const db = new DatabaseSync(":memory:");
  try {
    for (const sql of SCHEMA_MANIFEST_V16) db.exec(sql);
    const columns = (table: string) =>
      db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .map((r) => r.name);
    for (const [table, required] of Object.entries({
      intake_batches: [
        "state",
        "result",
        "confirmation",
        "confirmed_at",
        "initiated_by",
      ],
      import_sessions: ["batch_id", "active", "phase", "storage_failures"],
      import_parts: ["batch_id"],
      import_staged_keys: ["batch_id"],
      import_record_results: ["batch_id", "item_id", "disposition"],
      intake_open_batches: ["opener", "day", "batch_id"],
      intake_page_requests: [
        "connection_id",
        "request_id",
        "request_sha256",
        "item_id",
        "batch_id",
      ],
      intake_batch_objects: ["object_kind", "object_id", "batch_id"],
      intake_withdrawals: [
        "batch_id",
        "prior_state",
        "withdrawn_at",
        "withdrawn_by",
        "restored_at",
        "report_json",
        "restoration_json",
      ],
      intake_withdrawn_objects: [
        "object_kind",
        "object_id",
        "batch_id",
        "withdrawn_at",
      ],
    }))
      expect(columns(table), table).toEqual(expect.arrayContaining(required));
    expect(columns("intake_batches")).not.toContain("status");
    expect(columns("import_sessions")).not.toContain("state");
    for (const table of [
      "import_sessions",
      "import_parts",
      "import_staged_keys",
      "import_record_results",
      "import_files",
    ])
      expect(columns(table)).not.toContain("session_id");
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE name IN ('capture_daily_batches','capture_items')",
        )
        .all(),
    ).toEqual([]);
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND name IN ('import_sessions_active_library','device_exchange_limits_window')",
        )
        .all(),
    ).toHaveLength(2);
    expect(columns("intake_items")).toEqual(
      expect.arrayContaining([
        "item_id",
        "batch_id",
        "origin",
        "sequence",
        "record_index",
        "external_id",
        "title",
        "file_name",
        "candidate_transfer_id",
        "recognition_json",
        "possible_duplicates_json",
        "unpaired",
        "needs_decision",
        "decision_json",
        "decided_by",
        "decided_at",
        "disposition",
        "literature_id",
        "retain_until",
        "created_at",
      ]),
    );
    expect(columns("literature_needs_metadata")).toEqual([
      "literature_id",
      "set_at",
      "batch_id",
    ]);
    expect(columns("import_files")).toEqual(
      expect.arrayContaining(["item_id", "source_url"]),
    );
    expect(columns("external_object_mappings")).toContain("state");
    expect(db.prepare("PRAGMA foreign_key_list(intake_items)").all()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          table: "execution_candidates",
          from: "candidate_transfer_id",
          to: "transfer_id",
          on_delete: "RESTRICT",
        }),
        expect.objectContaining({
          table: "intake_batches",
          from: "batch_id",
          on_delete: "CASCADE",
        }),
        expect.objectContaining({
          table: "literatures",
          from: "literature_id",
          on_delete: "SET NULL",
        }),
      ]),
    );
    expect(
      db.prepare("PRAGMA foreign_key_list(literature_needs_metadata)").all(),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          table: "literatures",
          from: "literature_id",
          on_delete: "CASCADE",
        }),
        expect.objectContaining({
          table: "intake_batches",
          from: "batch_id",
          on_delete: "SET NULL",
        }),
      ]),
    );
    for (const table of [
      "intake_items",
      "literature_needs_metadata",
      "intake_batch_objects",
      "intake_withdrawals",
      "intake_withdrawn_objects",
    ])
      expect(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n).toBe(0);
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='index' AND name IN ('intake_items_batch','intake_items_retention')",
        )
        .all(),
    ).toHaveLength(2);
    expect(LIBRARY_STATE_INPUT_TABLES_V16).not.toContain("intake_items");
    expect(LIBRARY_STATE_INPUT_TABLES_V16).not.toContain(
      "literature_needs_metadata",
    );
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    db.close();
  }
});

function fakeSession(batchId: string): StoredImportSession {
  return {
    batch_id: batchId,
    state: "collecting",
    format: "file",
    metadata_only: false,
    recognition_started: false,
    record_count: 6,
  } as unknown as StoredImportSession;
}

function fakeFileItem(batchId: string, index: number): StoredIntakeItem {
  const stem = `paper-${index + 1}`;
  const clues: FileClues = {
    file_name: stem,
    status: "read",
    reason: null,
    unread: null,
    info: { title: `Title ${index + 1}`, subject: null, keywords: null },
    xmp: { title: null, identifier: null, dois: [] },
    pages: [{ page_index: 0, text: `Title ${index + 1} 2026` }],
    prominent_titles: [`Title ${index + 1}`],
    identifiers: [],
  };
  return {
    item_id: `item-${index + 1}`,
    batch_id: batchId,
    origin: "file",
    sequence: null,
    record_index: null,
    external_id: `item-${index + 1}`,
    title: `Title ${index + 1}`,
    file_name: `${stem}.pdf`,
    candidate_transfer_id: `transfer-${index + 1}`,
    recognition: null,
    possible_duplicates: [],
    unpaired: false,
    needs_decision: false,
    decision: null,
    disposition: null,
    literature_id: null,
    decided_by: null,
    decided_at: null,
    work: {
      relative_path: null,
      paired_to: null,
      clues,
      result: null,
      reason: null,
      source_url: null,
    },
  };
}

function fakeLookupItem(batchId: string, index: number): StoredIntakeItem {
  const title = `Lookup Paper ${index + 1}`;
  return {
    item_id: `lookup-${index + 1}`,
    batch_id: batchId,
    origin: "data",
    sequence: 1,
    record_index: index,
    external_id: title,
    title,
    file_name: null,
    candidate_transfer_id: null,
    recognition: null,
    possible_duplicates: [],
    unpaired: false,
    needs_decision: false,
    decision: null,
    disposition: null,
    literature_id: null,
    decided_by: null,
    decided_at: null,
    work: {
      relative_path: null,
      paired_to: null,
      clues: null,
      result: null,
      reason: null,
      source_url: null,
      record: {
        external_id: title,
        metadata: { ...EMPTY_METADATA, title },
        source_type: null,
        groups: [],
        user_tags: [],
        annotations: [],
        files: [],
      },
      lookup: { line: index + 1, text: title, kind: "title", reason: null },
    },
  };
}

function makeIntakeFileItems(
  recognition: IntakeRecognitionService,
  stored: Map<string, StoredIntakeItem>,
  onWrite?: (itemId: string, result: RecognitionResult) => void,
) {
  let writeChain: Promise<unknown> = Promise.resolve();
  const writes = {
    run<T>(fn: () => Promise<T>): Promise<T> {
      const next = writeChain.then(fn, fn);
      writeChain = next.catch(() => undefined);
      return next;
    },
  } as unknown as CatalogWriteAdmission;
  const db = {
    async run(req: {
      kind: string;
      action: {
        op: string;
        query?: { kind: string; item_id?: string };
        action?: {
          kind: string;
          item_id: string;
          work: StoredIntakeItem["work"];
        };
      };
    }) {
      if (req.action.op === "items-read") {
        if (req.action.query?.kind === "one")
          return { ok: true, value: stored.get(req.action.query.item_id!) };
        return { ok: true, value: [...stored.values()] };
      }
      if (
        req.action.op === "items-write" &&
        req.action.action?.kind === "update"
      ) {
        const cur = stored.get(req.action.action.item_id)!;
        const next: StoredIntakeItem = {
          ...cur,
          work: req.action.action.work,
          recognition:
            req.action.action.work?.result?.recognition ?? cur.recognition,
        };
        stored.set(cur.item_id, next);
        if (req.action.action.work?.result)
          onWrite?.(cur.item_id, req.action.action.work.result);
        return { ok: true, value: next };
      }
      return { ok: true, value: null };
    },
  };
  const items = new IntakeFileItems(
    db as never,
    {} as never,
    writes,
    {} as never,
    {} as never,
    recognition,
  );
  // Stub candidate recovery for unit tests without touching disk transfers.
  items.transfers.recover = async (id: string) =>
    ({ transfer_id: id, sha256: "a".repeat(64), size_bytes: 100 }) as never;
  return { items, writes };
}

function delayAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

it("recognizes 6 file items with bounded concurrency (max 4), isolates single-item failure, and stops writes on cancel", async () => {
  expect(INTAKE_RECOGNITION_MAX_CONCURRENCY).toBe(4);
  const batchId = "batch-concurrent-6";
  const session = fakeSession(batchId);
  const itemsList = Array.from({ length: 6 }, (_, i) =>
    fakeFileItem(batchId, i),
  );
  const stored = new Map(itemsList.map((i) => [i.item_id, i]));
  const written: string[] = [];
  let activeCount = 0;
  let maxConcurrent = 0;
  const delays = [120, 40, 60, 80, 30, 20];

  const emptySources = {
    lookup: async () => [],
    search: async () => [],
  };
  const recognition = new IntakeRecognitionService(emptySources);
  recognition.recognize = async (input, signal) => {
    const idx = Number(input.fallback.replace(/\D+/gu, "")) - 1;
    activeCount++;
    maxConcurrent = Math.max(maxConcurrent, activeCount);
    try {
      await delayAbortable(delays[idx] ?? 20, signal);
      // Item 3 throws an unexpected error; it must fall back without affecting the other 5.
      if (idx === 2) throw new Error("boom-single-paper");
      return {
        metadata: { ...EMPTY_METADATA, title: `Recognized ${idx + 1}` },
        observation: null,
        candidates: [],
        recognition: {
          state: "recognized",
          step: 2,
          literature_id: null,
          candidates: [],
        },
      };
    } finally {
      activeCount--;
    }
  };

  const { items } = makeIntakeFileItems(recognition, stored, (id) =>
    written.push(id),
  );
  let doneCalled = false;
  let resolveDone!: () => void;
  const donePromise = new Promise<void>((r) => {
    resolveDone = r;
  });
  expect(
    items.start(session, itemsList, () => {
      doneCalled = true;
      resolveDone();
    }),
  ).toBe(true);
  // Immediately after start, progress reports the earliest file in active.
  expect(items.progress(batchId, [...stored.values()])).toMatchObject({
    state: "running",
    total: 6,
    current: { file_name: "paper-1.pdf", step: 1 },
  });
  await donePromise;
  expect(doneCalled).toBe(true);
  expect(maxConcurrent).toBe(4);
  expect(written).toHaveLength(6);
  expect(new Set(written)).toEqual(new Set(itemsList.map((i) => i.item_id)));
  expect(stored.get("item-3")!.work!.result!.recognition.state).toBe(
    "unrecognized",
  );
  for (const id of ["item-1", "item-2", "item-4", "item-5", "item-6"])
    expect(stored.get(id)!.work!.result!.recognition.state).toBe("recognized");
  expect(items.progress(batchId, [...stored.values()])).toMatchObject({
    state: "done",
    recognized: 6,
    total: 6,
    current: null,
  });

  // Cancellation: 6 slow items start 4 in parallel; stopping cancels all and leaves zero writes afterwards.
  const cancelBatchId = "batch-cancel-6";
  const cancelSession = fakeSession(cancelBatchId);
  const cancelList = Array.from({ length: 6 }, (_, i) =>
    fakeFileItem(cancelBatchId, i),
  );
  const cancelStored = new Map(cancelList.map((i) => [i.item_id, i]));
  let startedCount = 0;
  let fourEntered!: () => void;
  const allFourStarted = new Promise<void>((r) => {
    fourEntered = r;
  });
  let writesAfterStop = 0;
  let stopped = false;
  let cancelDoneCalled = false;
  const slowRecognition = new IntakeRecognitionService(emptySources);
  slowRecognition.recognize = async (_input, signal) => {
    startedCount++;
    if (startedCount === 4) fourEntered();
    await delayAbortable(5_000, signal);
    return {
      metadata: { ...EMPTY_METADATA, title: "Should Not Write" },
      observation: null,
      candidates: [],
      recognition: {
        state: "recognized",
        step: 2,
        literature_id: null,
        candidates: [],
      },
    };
  };
  const { items: cancelItems } = makeIntakeFileItems(
    slowRecognition,
    cancelStored,
    () => {
      if (stopped) writesAfterStop++;
    },
  );
  cancelItems.start(cancelSession, cancelList, () => {
    cancelDoneCalled = true;
  });
  await allFourStarted;
  expect(startedCount).toBe(4);
  stopped = true;
  await cancelItems.stopRecognition(cancelBatchId);
  expect(writesAfterStop).toBe(0);
  expect(cancelDoneCalled).toBe(false);
  expect([...cancelStored.values()].every((i) => i.work?.result === null)).toBe(
    true,
  );
});

it("recognizes 6 lookup items with bounded concurrency (max 4), isolates failure, and stops writes on cancel", async () => {
  const batchId = "batch-lookup-6";
  const session = fakeSession(batchId);
  const lookupList = Array.from({ length: 6 }, (_, i) =>
    fakeLookupItem(batchId, i),
  );
  const stored = new Map(lookupList.map((i) => [i.item_id, i]));
  let activeCount = 0;
  let maxConcurrent = 0;
  const emptySources = {
    lookup: async () => [],
    search: async () => [],
  };
  const recognition = new IntakeRecognitionService(emptySources);
  recognition.recognizeNamed = async (target, _fallback, signal) => {
    const label = "title" in target ? target.title : target.identifier.value;
    const idx = Number(label.replace(/\D+/gu, "")) - 1;
    activeCount++;
    maxConcurrent = Math.max(maxConcurrent, activeCount);
    try {
      await delayAbortable(idx === 0 ? 100 : 30, signal);
      if (idx === 1) throw new Error("lookup-single-error");
      return {
        metadata: { ...EMPTY_METADATA, title: `Found ${idx + 1}` },
        observation: null,
        candidates: [],
        recognition: {
          state: "recognized",
          step: 3,
          literature_id: null,
          candidates: [],
        },
      };
    } finally {
      activeCount--;
    }
  };
  const { items, writes } = makeIntakeFileItems(recognition, stored);
  const lookup = new IntakeLookupItems(items, writes, recognition, Date.now);
  let resolveDone!: () => void;
  const done = new Promise<void>((r) => {
    resolveDone = r;
  });
  expect(lookup.start(session, lookupList, () => resolveDone())).toBe(true);
  await done;
  expect(maxConcurrent).toBe(4);
  expect(stored.get("lookup-2")!.work!.result!.recognition.state).toBe(
    "unrecognized",
  );
  for (const id of ["lookup-1", "lookup-3", "lookup-4", "lookup-5", "lookup-6"])
    expect(stored.get(id)!.work!.result!.recognition.state).toBe("recognized");

  // Cancel mid-flight: no writes after stopRecognition.
  const cancelBatchId = "batch-lookup-cancel-6";
  const cancelSession = fakeSession(cancelBatchId);
  const cancelList = Array.from({ length: 6 }, (_, i) =>
    fakeLookupItem(cancelBatchId, i),
  );
  const cancelStored = new Map(cancelList.map((i) => [i.item_id, i]));
  let started = 0;
  let fourReady!: () => void;
  const waitFour = new Promise<void>((r) => {
    fourReady = r;
  });
  let writesAfterStop = 0;
  let stopped = false;
  const slowRec = new IntakeRecognitionService(emptySources);
  slowRec.recognizeNamed = async (_target, _fallback, signal) => {
    started++;
    if (started === 4) fourReady();
    await delayAbortable(5_000, signal);
    return slowRec.unrecognized({ ...EMPTY_METADATA, title: "x" });
  };
  const { items: cancelItems, writes: cancelWrites } = makeIntakeFileItems(
    slowRec,
    cancelStored,
    () => {
      if (stopped) writesAfterStop++;
    },
  );
  const cancelLookup = new IntakeLookupItems(
    cancelItems,
    cancelWrites,
    slowRec,
    Date.now,
  );
  cancelLookup.start(cancelSession, cancelList);
  await waitFour;
  expect(started).toBe(4);
  stopped = true;
  await cancelLookup.stopRecognition(cancelBatchId);
  expect(writesAfterStop).toBe(0);
  expect([...cancelStored.values()].every((i) => i.work?.result === null)).toBe(
    true,
  );
});
