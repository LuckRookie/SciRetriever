import { expect, it } from "vitest";
import type { WritingNote } from "@sciretriever/contracts";
import { asked, withdrawable } from "../src/app/features/writing/notes.js";

it("leaves out the empty line at the end that the quote has not", () => {
  const said = (words: string, quote: string) =>
    asked({ text: " Why? ", words }, quote);
  expect(said("one", "a\nb")).toEqual({ text: "Why?", replacement: "one" });
  expect(said("one\n", "a\nb").replacement).toBe("one");
  // One of them, and none where the quote ends so too.
  expect(said("one\n\n", "a\nb").replacement).toBe("one\n");
  expect(said("one\n", "a\nb\n").replacement).toBe("one\n");
  // Nothing else was changed: it proposes nothing.
  expect(said("a\nb\n", "a\nb").replacement).toBeNull();
  expect(said("a\nb", "a\nb").replacement).toBeNull();
  expect(said("", "a").replacement).toBe("");
});

it("takes back what one Agent wrote that is open and that nobody answered", () => {
  const person = (account_id: string) => ({ account_id, display_name: "" });
  const note = (
    note_id: string,
    by: string,
    agent: string | null,
    more: { state?: WritingNote["state"]; replies?: [string, string | null][] },
  ): WritingNote => ({
    note_id,
    file_id: "f",
    start: "",
    end: "",
    quote: "gap",
    text: "Why?",
    replacement: null,
    by: person(by),
    agent,
    cites: [],
    at: "",
    edited_at: null,
    state: more.state ?? "open",
    settled_by: null,
    settled_at: null,
    replies: (more.replies ?? []).map(([who, name], i) => ({
      reply_id: String(i),
      by: person(who),
      agent: name,
      at: "",
      text: "So.",
    })),
  });
  const notes = [
    note("open", "a", "Claude", {}),
    note("settled", "a", "Claude", { state: "resolved" }),
    note("went on", "a", "Claude", { replies: [["a", "Claude"]] }),
    note("its person answered", "a", "Claude", { replies: [["a", null]] }),
    note("another Agent", "a", "Codex", {}),
    note("another's Agent", "b", "Claude", {}),
    note("by hand", "a", null, {}),
  ];
  const gone = (one: WritingNote) =>
    withdrawable(notes, one).map(({ note_id }) => note_id);
  expect(gone(notes[1]!)).toEqual(["open", "went on"]);
  expect(gone(notes[5]!)).toEqual(["another's Agent"]);
  expect(gone(notes[6]!)).toEqual([]);
});
