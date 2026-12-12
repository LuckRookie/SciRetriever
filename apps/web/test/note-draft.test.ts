import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  NOTE_LIMITS,
  normalizeNoteBody,
  normalizeNoteTitle,
  type LiteratureNote,
  type LiteratureId,
} from "@sciretriever/contracts";
import {
  asNewTitle,
  keptDraft,
  LEAVE_TRIES,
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
/**
 * The service: every write answered as the test says, each one recorded;
 * what it keeps is normalized as the service normalizes it.
 */
function service() {
  const calls: string[] = [];
  let revision = 1;
  const kept = (title: string | null, body: string) => ({
    title: normalizeNoteTitle(title).ok
      ? (normalizeNoteTitle(title) as { value: string | null }).value
      : title,
    body: normalizeNoteBody(body).ok
      ? (normalizeNoteBody(body) as { value: string }).value
      : body,
  });
  const writes: NoteDraftWrites & { fail: Error | null } = {
    fail: null,
    create: vi.fn(async (title, body) => {
      calls.push(`create:${body}`);
      if (writes.fail) throw writes.fail;
      return { ...note(revision, body), ...kept(title, body) };
    }),
    update: vi.fn(async (_id, expected, title, body) => {
      calls.push(`update@${expected}:${body}`);
      if (writes.fail) throw writes.fail;
      revision = expected + 1;
      return { ...note(revision, body), ...kept(title, body) };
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
    const draft = new NoteDraft(writes, null);
    draft.attach({ created: (n) => made.push(n.note_id) });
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
    writes.fail = null;
    const mine = await draft.saveAsNew();
    expect(calls.at(-1)).toBe("create:我的修改，继续写");
    expect(mine.body).toBe("我的修改，继续写");
    // Asked again, the same note: one is made.
    expect(await draft.saveAsNew()).toBe(mine);
    // Saved as a new note, the draft ends: leaving writes nothing more.
    expect(draft.phase).toBe("done");
    expect(draft.unsaved()).toBe(false);
    await draft.leave();
    await vi.advanceTimersByTimeAsync(RETRY_MS * 3);
    expect(calls).toHaveLength(2);
  });

  it("takes the version there now on “放弃我的修改”", async () => {
    const { writes } = service();
    const draft = new NoteDraft(writes, note(1, "原文"));
    writes.fail = conflict();
    draft.edit({ body: "我的修改" });
    await vi.advanceTimersByTimeAsync(SAVE_PAUSE_MS);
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

  it("compares a title and body as the service keeps them: spaces at the ends of a title save once (F05)", async () => {
    const { writes, calls } = service();
    const draft = new NoteDraft(writes, note(1, "正文"));
    draft.edit({ title: "合成路线 " });
    await vi.advanceTimersByTimeAsync(SAVE_PAUSE_MS * 6);
    expect(calls).toEqual(["update@1:正文"]);
    expect(draft.base?.title).toBe("合成路线");
    expect(draft.title).toBe("合成路线 ");
    expect(draft.dirty()).toBe(false);
    expect(draft.state).toBe("saved");
    expect(vi.getTimerCount()).toBe(0);
    // A body in another Unicode form is the same body.
    draft.edit({ body: "Cafe\u0301" });
    await vi.advanceTimersByTimeAsync(SAVE_PAUSE_MS * 6);
    expect(calls).toHaveLength(2);
    expect(draft.state).toBe("saved");
    // Nothing unsaved: a newer version elsewhere is taken in, no conflict.
    expect(await draft.remote(9)).toBe(true);
    expect(draft.body).toBe("别处写的");
    expect(draft.state).toBe("saved");
  });

  it("saves the writing as a new note with a title within the limit (F06)", async () => {
    const { writes } = service();
    const long = "长".repeat(NOTE_LIMITS.title);
    const draft = new NoteDraft(writes, { ...note(1, "原文"), title: long });
    draft.edit({ body: "我的修改" });
    await draft.saveAsNew();
    const title = vi.mocked(writes.create).mock.calls[0]![0]!;
    expect(title).toHaveLength(NOTE_LIMITS.title);
    expect(title.endsWith("（我的版本）")).toBe(true);
    expect(normalizeNoteTitle(title).ok).toBe(true);
    // A character outside the BMP is never split; spaces at the ends go.
    const astral = asNewTitle(" " + "𝔸".repeat(NOTE_LIMITS.title));
    expect(astral.length).toBeLessThanOrEqual(NOTE_LIMITS.title);
    expect(normalizeNoteTitle(astral).ok).toBe(true);
    expect(asNewTitle(" 题目 ")).toBe("题目（我的版本）");
  });
});

describe("a draft after its sheet has gone (page specs “离开时”)", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("goes on trying a failed last save after leaving, says it was lost when the tries run out, and is there again (F02)", async () => {
    const { writes, calls } = service();
    const draft = new NoteDraft(writes, note(1, "原文"), { paper: "F02" });
    draft.attach({ created: () => {} });
    writes.fail = new Error("offline");
    // Leaving before the pause: saving, not yet failed, so nothing asks.
    draft.edit({ body: "最后一笔" });
    expect(draft.unsaved()).toBe(false);
    const saved = vi.fn(),
      lost = vi.fn();
    await draft.leave({ saved, lost });
    expect(draft.state).toBe("retrying");
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(RETRY_MS * (LEAVE_TRIES - 2));
    expect(calls).toHaveLength(LEAVE_TRIES - 1);
    expect(lost).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    expect(calls).toHaveLength(LEAVE_TRIES);
    expect(lost).toHaveBeenCalledTimes(1);
    // The tries end; the draft, with its writing, stays for the note.
    await vi.advanceTimersByTimeAsync(RETRY_MS * 3);
    expect(calls).toHaveLength(LEAVE_TRIES);
    expect(saved).not.toHaveBeenCalled();
    expect(keptDraft("F02", draft.base!.note_id)).toBe(draft);
    expect(draft.body).toBe("最后一笔");
    // Back on the desk, it is tried again and saved.
    writes.fail = null;
    draft.attach({ created: () => {} });
    expect(draft.phase).toBe("open");
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    expect(calls.at(-1)).toBe("update@1:最后一笔");
    expect(draft.state).toBe("saved");
    // Left again with everything saved: off the page's list.
    await draft.leave({ saved });
    expect(saved).toHaveBeenCalledTimes(1);
    expect(keptDraft("F02", draft.base!.note_id)).toBeNull();
  });

  it("saves in the background when a retry after leaving works", async () => {
    const { writes, calls } = service();
    const draft = new NoteDraft(writes, note(1, "原文"), { paper: "F02b" });
    writes.fail = new Error("offline");
    draft.edit({ body: "改动" });
    const saved = vi.fn(),
      lost = vi.fn();
    await draft.leave({ saved, lost });
    writes.fail = null;
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    expect(calls).toEqual(["update@1:改动", "update@1:改动"]);
    expect(saved).toHaveBeenCalledTimes(1);
    expect(lost).not.toHaveBeenCalled();
    expect(keptDraft("F02b", draft.base!.note_id)).toBeNull();
  });

  it("writes nothing more after “放弃修改” while trying again (F03)", async () => {
    const { writes, calls } = service();
    const draft = new NoteDraft(writes, note(1, "原文"), { paper: "F03" });
    writes.fail = new Error("offline");
    draft.edit({ body: "不要了" });
    await draft.flush();
    expect(draft.unsaved()).toBe(true);
    writes.fail = null;
    draft.abandon();
    expect(draft.unsaved()).toBe(false);
    await vi.advanceTimersByTimeAsync(RETRY_MS * 3);
    const lost = vi.fn();
    await draft.leave({ lost });
    await vi.advanceTimersByTimeAsync(RETRY_MS * 3);
    expect(calls).toEqual(["update@1:不要了"]);
    expect(lost).not.toHaveBeenCalled();
    expect(keptDraft("F03", draft.base!.note_id)).toBeNull();
  });

  it("writes nothing more when a save in flight fails after “放弃修改”", async () => {
    const { writes, calls } = service();
    let fail: (error: Error) => void = () => {};
    vi.mocked(writes.update).mockImplementationOnce(
      (_id, expected, _title, body) => {
        calls.push(`update@${expected}:${body}`);
        return new Promise((_resolve, reject) => (fail = reject));
      },
    );
    const draft = new NoteDraft(writes, note(1, "原文"), { paper: "F03b" });
    draft.edit({ body: "不要了" });
    void draft.flush();
    draft.abandon();
    const left = draft.leave();
    fail(new Error("offline"));
    await left;
    await vi.advanceTimersByTimeAsync(RETRY_MS * 3);
    expect(calls).toEqual(["update@1:不要了"]);
  });

  it("tells no sheet of a new note whose answer came after leaving, and keeps each paper's blank sheet apart (F04)", async () => {
    const { writes } = service();
    const answers: (() => void)[] = [];
    const delayed = (paper: string): NoteDraftWrites => ({
      ...writes,
      create: (title, body) =>
        new Promise((resolve) =>
          answers.push(() =>
            resolve({
              ...note(1, body),
              note_id: `note-${paper}`,
              literature_id: paper as LiteratureId,
              title,
            }),
          ),
        ),
    });
    // Paper A: a blank sheet written in and left before its first save.
    const a = new NoteDraft(delayed("A"), null, { paper: "A" });
    const createdA = vi.fn();
    a.attach({ created: createdA });
    a.edit({ body: "甲" });
    const savedA = vi.fn();
    void a.leave({ saved: savedA });
    // Then paper B, the same, at once.
    expect(keptDraft("B", null)).toBeNull();
    const b = new NoteDraft(delayed("B"), null, { paper: "B" });
    const createdB = vi.fn();
    b.attach({ created: createdB });
    b.edit({ body: "乙" });
    const savedB = vi.fn();
    void b.leave({ saved: savedB });
    expect(keptDraft("A", null)).toBe(a);
    expect(keptDraft("B", null)).toBe(b);
    // The answers come late, the second paper's first.
    answers[1]!();
    answers[0]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(createdA).not.toHaveBeenCalled();
    expect(createdB).not.toHaveBeenCalled();
    expect(a.base?.note_id).toBe("note-A");
    expect(b.base?.note_id).toBe("note-B");
    expect(savedA).toHaveBeenCalledTimes(1);
    expect(savedB).toHaveBeenCalledTimes(1);
    expect(keptDraft("A", null)).toBeNull();
    expect(keptDraft("A", "note-A")).toBeNull();
    expect(keptDraft("B", "note-B")).toBeNull();
  });

  it("names the new note to its sheet while the sheet is there, under its id", async () => {
    const { writes } = service();
    const draft = new NoteDraft(writes, null, { paper: "F04b" });
    const created = vi.fn();
    draft.attach({ created });
    draft.edit({ body: "新的一条" });
    await vi.advanceTimersByTimeAsync(SAVE_PAUSE_MS);
    expect(created).toHaveBeenCalledTimes(1);
    expect(keptDraft("F04b", null)).toBeNull();
    expect(keptDraft("F04b", draft.base!.note_id)).toBe(draft);
  });
});
