import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  SHARED_VIEW_LIMITS,
  SharedViewAddressError,
  parseSharedShow,
  parseSharedShowAddress,
  parseSharedShowRequest,
  parseSharedShowResolveRequest,
  parseSharedView,
  parseSharedViewCloseRequest,
  parseSharedViewQueryRequest,
  parseSharedViewQueryResult,
  parseSharedViewSettings,
  parseSharedViewSettingsUpdateRequest,
  parseSharedViewShowResult,
  parseSharedViewUpsertRequest,
  sanitizeSharedViewAddress,
} from "../src/index.js";

const uuid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const litId = (n: number) =>
  `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const sha = "a".repeat(64);
const ts = "2026-12-05T06:00:00.000Z";

describe("shared-view contracts", () => {
  it("parses valid SharedView upsert payload and strips session param from address", () => {
    const viewId = uuid(1);
    const parsed = parseSharedViewUpsertRequest({
      view_id: viewId,
      view: {
        interacted_at: ts,
        page: "reader",
        address: "/?view=lib&session=abc123&literature=lit%3Atest-1",
        library: {
          query: { text: "argyrodite" },
          folder_id: uuid(2),
          batch_id: uuid(3),
          sort: "intake-desc",
          focused_literature_id: litId(1),
          selection: { count: 2, literature_ids: [litId(1), litId(2)] },
        },
        reading: {
          literature_id: litId(1),
          material: "document",
          pdf_sha256: sha,
          document_version_id: uuid(4),
          view: "document",
          layer: "full",
          language: "bilingual",
          anchor: {
            kind: "document",
            document_version_id: uuid(4),
            start_utf8: 100,
            end_utf8: 250,
            ratio: 0.28,
          },
          visible: {
            from: {
              kind: "document",
              document_version_id: uuid(4),
              start_utf8: 0,
              ratio: 0,
            },
            to: {
              kind: "pdf",
              page: 3,
              ratio: 0.75,
              region: [10, 20, 300, 400],
            },
          },
          selection: {
            quote: "Li6PS5Cl exhibits high ionic conductivity.",
            quote_prefix: "Solid electrolytes: ",
            quote_suffix: " at room temperature.",
            pdf: { sha256: sha, page: 2, rects: [[10, 20, 100, 12]] },
            document: {
              document_version_id: uuid(4),
              start_utf8: 100,
              end_utf8: 142,
            },
          },
          focused_mark_id: uuid(5),
          visible_mark_ids: [uuid(5), uuid(6)],
        },
        settings: "agents",
      },
    });
    expect(parsed.view_id).toBe(viewId);
    expect(parsed.view.address).toBe("/?view=lib&literature=lit%3Atest-1");
    expect(parsed.view.reading?.visible_mark_ids).toEqual([uuid(5), uuid(6)]);
  });

  it("enforces all field limits and rejects extra/spoofed fields", () => {
    const viewId = uuid(1);

    // Reject spoofed browser / current / updated_at / unknown extra keys
    for (const extra of [
      { browser: "FakeBrowser" },
      { current: true },
      { updated_at: ts },
      { unexpected: 1 },
    ]) {
      expect(() =>
        parseSharedViewUpsertRequest({
          view_id: viewId,
          view: { page: "lib", ...extra },
        }),
      ).toThrow();
    }
    expect(() =>
      parseSharedViewUpsertRequest({
        view_id: viewId,
        view: {},
        extra: true,
      }),
    ).toThrow();
    expect(() =>
      parseSharedViewCloseRequest({ view_id: viewId, extra: 1 }),
    ).toThrow();
    expect(() =>
      parseSharedViewSettingsUpdateRequest({ enabled: true, extra: 1 }),
    ).toThrow();
    expect(() => parseSharedViewQueryRequest({ extra: 1 })).toThrow();

    // Selection literatures limit (1,000)
    const maxLits = Array.from(
      { length: SHARED_VIEW_LIMITS.selection_literatures },
      (_, i) => litId(i),
    );
    expect(
      parseSharedViewUpsertRequest({
        view_id: viewId,
        view: {
          library: {
            selection: { count: maxLits.length, literature_ids: maxLits },
          },
        },
      }).view.library?.selection?.literature_ids,
    ).toHaveLength(1000);
    expect(() =>
      parseSharedViewUpsertRequest({
        view_id: viewId,
        view: {
          library: {
            selection: {
              count: maxLits.length + 1,
              literature_ids: [...maxLits, litId(9999)],
            },
          },
        },
      }),
    ).toThrow();

    // Visible marks limit (200)
    const maxMarks = Array.from(
      { length: SHARED_VIEW_LIMITS.visible_marks },
      (_, i) => uuid(i + 100),
    );
    expect(
      parseSharedViewUpsertRequest({
        view_id: viewId,
        view: { reading: { visible_mark_ids: maxMarks } },
      }).view.reading?.visible_mark_ids,
    ).toHaveLength(200);
    expect(() =>
      parseSharedViewUpsertRequest({
        view_id: viewId,
        view: { reading: { visible_mark_ids: [...maxMarks, uuid(9999)] } },
      }),
    ).toThrow();

    // Quote (4,000) and context prefix/suffix (200 each)
    expect(
      parseSharedViewUpsertRequest({
        view_id: viewId,
        view: {
          reading: {
            selection: {
              quote: "q".repeat(SHARED_VIEW_LIMITS.quote),
              quote_prefix: "p".repeat(SHARED_VIEW_LIMITS.context),
              quote_suffix: "s".repeat(SHARED_VIEW_LIMITS.context),
            },
          },
        },
      }).view.reading?.selection?.quote.length,
    ).toBe(4000);
    expect(() =>
      parseSharedViewUpsertRequest({
        view_id: viewId,
        view: {
          reading: {
            selection: { quote: "q".repeat(SHARED_VIEW_LIMITS.quote + 1) },
          },
        },
      }),
    ).toThrow();
    expect(() =>
      parseSharedViewUpsertRequest({
        view_id: viewId,
        view: {
          reading: {
            selection: {
              quote: "ok",
              quote_prefix: "p".repeat(SHARED_VIEW_LIMITS.context + 1),
            },
          },
        },
      }),
    ).toThrow();
    expect(() =>
      parseSharedViewUpsertRequest({
        view_id: viewId,
        view: {
          reading: {
            selection: {
              quote: "ok",
              quote_suffix: "s".repeat(SHARED_VIEW_LIMITS.context + 1),
            },
          },
        },
      }),
    ).toThrow();

    // Settings only allows known section names (never form values)
    expect(() =>
      parseSharedViewUpsertRequest({
        view_id: viewId,
        view: { settings: "api_key=secret" },
      }),
    ).toThrow();
  });

  it("validates SharedShow targets, note limit (200), addresses, and strict response shapes", () => {
    // Valid literature, scope, and address targets
    expect(
      parseSharedShowRequest({
        target: {
          kind: "literature",
          literature_id: litId(1),
          location: { mark_id: uuid(7) },
        },
        note: "a".repeat(SHARED_VIEW_LIMITS.note),
      }).note.length,
    ).toBe(200);
    expect(
      parseSharedShowRequest({
        target: { kind: "scope", folder_id: uuid(8) },
        note: "Check this folder",
      }).target,
    ).toEqual({ kind: "scope", folder_id: uuid(8) });
    expect(
      parseSharedShowRequest({
        target: { kind: "scope", query: { text: "solid state" } },
        note: "Search scope",
      }).target.kind,
    ).toBe("scope");
    expect(
      parseSharedShowRequest({
        target: { kind: "address", address: "/?view=lib&sort=intake-desc" },
        note: "Open library",
      }).target,
    ).toEqual({ kind: "address", address: "/?view=lib&sort=intake-desc" });

    // Note over 200 chars, empty, or multiline control chars rejected
    for (const badNote of [
      "",
      "   ",
      "x".repeat(SHARED_VIEW_LIMITS.note + 1),
      "line1\nline2",
    ]) {
      expect(() =>
        parseSharedShowRequest({
          target: { kind: "address", address: "/?view=lib" },
          note: badNote,
        }),
      ).toThrow();
    }

    // Scope with 0 or 2 specifiers rejected
    expect(() =>
      parseSharedShowRequest({ target: { kind: "scope" }, note: "bad" }),
    ).toThrow();
    expect(() =>
      parseSharedShowRequest({
        target: { kind: "scope", folder_id: uuid(1), batch_id: uuid(2) },
        note: "bad",
      }),
    ).toThrow();

    // Address validation: reject external host, session param, credentials, path outside '/', over 2048 chars
    for (const badAddress of [
      "https://evil.example/?view=lib",
      "//evil.example/?view=lib",
      "/other?view=lib",
      "/?view=lib&session=xyz",
      "/?view=lib&token=secret",
      "/?view=lib&api_key=123",
      "/?view=lib&authorization=Bearer+abc",
      "/?view=lib#frag",
      `/?view=lib&q=${"a".repeat(SHARED_VIEW_LIMITS.address)}`,
    ]) {
      expect(() => parseSharedShowAddress(badAddress)).toThrow(
        SharedViewAddressError,
      );
    }

    // sanitizeSharedViewAddress strips session, but still rejects external host / credentials
    expect(sanitizeSharedViewAddress("/?session=abc&view=set")).toBe(
      "/?view=set",
    );
    expect(() =>
      sanitizeSharedViewAddress("http://127.0.0.1:4174/?view=lib"),
    ).toThrow(SharedViewAddressError);
    expect(() => sanitizeSharedViewAddress("/?view=lib&password=123")).toThrow(
      SharedViewAddressError,
    );

    // Resolve, settings, view, show, and MCP result parsers
    expect(
      parseSharedShowResolveRequest({ show_id: uuid(10), action: "opened" }),
    ).toEqual({ show_id: uuid(10), action: "opened" });
    expect(() =>
      parseSharedShowResolveRequest({ show_id: uuid(10), action: "deleted" }),
    ).toThrow();

    expect(
      parseSharedViewSettings({
        enabled: true,
        last_read_at: ts,
        last_read_by: "mcp:web-key",
      }),
    ).toEqual({
      enabled: true,
      last_read_at: ts,
      last_read_by: "mcp:web-key",
    });

    const view = parseSharedView({
      view_id: randomUUID(),
      browser: "Chrome · macOS",
      current: true,
      updated_at: ts,
      interacted_at: ts,
      page: "lib",
      address: "/?view=lib",
      library: null,
      reading: null,
      settings: null,
    });
    const show = parseSharedShow({
      show_id: randomUUID(),
      target: { kind: "address", address: "/?view=lib" },
      note: "Take a look",
      status: "waiting",
      created_at: ts,
      created_by: "mcp:web-key",
      resolved_at: null,
      expires_at: "2026-12-06T06:00:00.000Z",
    });
    expect(
      parseSharedViewQueryResult({
        enabled: true,
        views: [view],
        shows: [show],
      }).views,
    ).toHaveLength(1);
    expect(
      parseSharedViewShowResult({ show_id: show.show_id, open_pages: 1 }),
    ).toEqual({ show_id: show.show_id, open_pages: 1 });
  });
});
