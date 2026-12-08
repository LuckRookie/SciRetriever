import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LiteratureNote, LiteratureId } from "@sciretriever/contracts";
import {
  NoteDraft,
  RETRY_MS,
  SAVE_PAUSE_MS,
  type NoteDraftWrites,
} from "../src/app/features/reader/attachments/note-draft.js";

const note = (
  revision: number,
  body: string,
  by: LiteratureNote["updated_by_kind"] = "human",
): LiteratureNote => ({
  note_id: "00000000-0000-4000-8000-00000000000a",
  literature_id: "lit" as LiteratureId,
  title: null,
  display_title: null,
  body,
  revision,
  created_at: "2026-12-08T00:00:00.000Z",
  updated_at: "2026-12-08T00:00:00.000Z",
  created_by_kind: "human",
  updated_by_kind: by,
  source_ref: null,
  source_sha256: null,
  removed_at: null,
});
const conflict = () =>
  Object.assign(new Error("note-revision-conflict"), {
    code: "note-revision-conflict",
    details: {
      revision: 7,
      updated_at: "2026-12-08T03:03:00.000Z",
      updated_by_kind: "agent",
    },
  });
/** The service: every write answered as the test says, each one recorded. */
function service() {
  const calls: string[] = [];
  let revision = 1;
  const writes: NoteDraftWrites & { fail: Error | null } = {
    fail: null,
    create: vi.fn(async (_title, body) => {
      calls.push(`create:${body}`);
      return note(revision, body);
    }),
    update: vi.fn(async (_id, expected, _title, body) => {
      calls.push(`update@${expected}:${body}`);
      if (writes.fail) throw writes.fail;
      revision = expected + 1;
      return note(revision, body);
    }),
    read: vi.fn(async () => note(9, "别处写的", "agent")),
  };
  return { writes, calls };
}

describe("autosave of a note (page specs “自动保存”, “别处改过时”)", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("saves once about a second after typing stops, with the revision it read", async () => {
    const { writes, calls } = service();
    const draft = new NoteDraft(writes, note(1, ""));
    draft.edit({ body: "一" });
    await vi.advanceTimersByTimeAsync(SAVE_PAUSE_MS - 100);
    draft.edit({ body: "一二" });
    await vi.advanceTimersByTimeAsync(SAVE_PAUSE_MS - 100);
    expect(calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(calls).toEqual(["update@1:一二"]);
    expect(draft.state).toBe("saved");
    // The next save names the revision this one made.
    draft.edit({ body: "一二三" });
    await draft.flush();
    expect(calls).toEqual(["update@1:一二", "update@2:一二三"]);
  });

  it("makes a new note only at its first word, and nothing for an empty one", async () => {
    const { writes, calls } = service();
    const made: string[] = [];
    const draft = new NoteDraft(writes, null, (n) => made.push(n.note_id));
    await draft.flush();
    expect(calls).toEqual([]);
    expect(draft.state).toBe("idle");
    draft.edit({ body: "第" });
    await vi.advanceTimersByTimeAsync(SAVE_PAUSE_MS);
    expect(calls).toEqual(["create:第"]);
    expect(made).toHaveLength(1);
    draft.edit({ body: "第一" });
    await draft.flush();
    expect(calls.at(-1)).toBe("update@1:第一");
  });

  it("tries a failed save again every 5 s and says so until it works", async () => {
    const { writes, calls } = service();
    const draft = new NoteDraft(writes, note(1, ""));
    writes.fail = new Error("offline");
    draft.edit({ body: "改动" });
    await vi.advanceTimersByTimeAsync(SAVE_PAUSE_MS);
    expect(draft.state).toBe("retrying");
    expect(draft.unsaved()).toBe(true);
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    expect(calls).toHaveLength(2);
    writes.fail = null;
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    expect(calls).toHaveLength(3);
    expect(draft.state).toBe("saved");
    expect(draft.unsaved()).toBe(false);
  });

  it("stops saving on a newer version elsewhere, and saves the text as a new note or takes the newer one", async () => {
    const { writes, calls } = service();
    const draft = new NoteDraft(writes, note(1, "原文"));
    writes.fail = conflict();
    draft.edit({ body: "我的修改" });
    await vi.advanceTimersByTimeAsync(SAVE_PAUSE_MS);
    expect(draft.state).toBe("conflict");
    expect(draft.conflict).toEqual({
      revision: 7,
      updated_at: "2026-12-08T03:03:00.000Z",
      updated_by_kind: "agent",
    });
    // No more saves while it stands, typing or not.
    draft.edit({ body: "我的修改，继续写" });
    await vi.advanceTimersByTimeAsync(RETRY_MS * 3);
    expect(calls).toHaveLength(1);
    expect(draft.unsaved()).toBe(true);
    const mine = await draft.saveAsNew();
    expect(calls.at(-1)).toBe("create:我的修改，继续写");
    expect(mine.body).toBe("我的修改，继续写");
    await draft.discard();
    expect(draft.body).toBe("别处写的");
    expect(draft.state).toBe("saved");
    expect(draft.conflict).toBeNull();
  });

  it("takes a newer version in quietly when nothing here is unsaved", async () => {
    const { writes } = service();
    const draft = new NoteDraft(writes, note(1, "旧"));
    expect(await draft.remote(1)).toBe(false);
    expect(await draft.remote(9)).toBe(true);
    expect(draft.body).toBe("别处写的");
    expect(draft.updatedBy?.kind).toBe("agent");
    // With something unsaved, nothing is replaced.
    draft.edit({ body: "我在写" });
    expect(await draft.remote(10)).toBe(false);
    expect(draft.body).toBe("我在写");
  });

  it("stops at 200,000 characters and goes on once shorter", async () => {
    const { writes, calls } = service();
    const draft = new NoteDraft(writes, note(1, ""));
    draft.edit({ body: "字".repeat(200_001) });
    await vi.advanceTimersByTimeAsync(SAVE_PAUSE_MS * 2);
    expect(draft.state).toBe("too-long");
    expect(calls).toEqual([]);
    draft.edit({ body: "字".repeat(10) });
    await vi.advanceTimersByTimeAsync(SAVE_PAUSE_MS);
    expect(calls).toHaveLength(1);
    expect(draft.state).toBe("saved");
  });

  it("keeps line ends and control characters as the service keeps them", () => {
    const { writes } = service();
    const draft = new NoteDraft(writes, null);
    draft.edit({ body: "a\r\nb\u0007c", title: "题\n目" });
    expect(draft.body).toBe("a\nbc");
    expect(draft.title).toBe("题 目");
  });
});
