import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  SHARED_VIEW_LIMITS,
  SHARED_VIEW_PAGES,
  SHARED_VIEW_READING_LAYERS,
  SHARED_VIEW_READING_VIEWS,
  SHARED_VIEW_SETTINGS_SECTIONS,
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
  it("parses valid SharedView upsert payload, strips client_id, and preserves batch session param", () => {
    const viewId = uuid(1);
    const parsed = parseSharedViewUpsertRequest({
      view_id: viewId,
      view: {
        interacted_at: ts,
        page: "reader",
        address:
          "/?view=lib&session=batch-123&client_id=tab-9&literature=lit%3Atest-1",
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
          view: "doc",
          layer: "map",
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
    expect(parsed.view.address).toBe(
      "/?view=lib&session=batch-123&literature=lit%3Atest-1",
    );
    expect(parsed.view.reading?.view).toBe("doc");
    expect(parsed.view.reading?.layer).toBe("map");
    expect(parsed.view.reading?.visible_mark_ids).toEqual([uuid(5), uuid(6)]);

    // All web-aligned page, reading.view, reading.layer, and settings values are accepted
    expect(SHARED_VIEW_PAGES).toEqual([
      "lib",
      "archive",
      "dups",
      "tags",
      "snapshots",
      "disc",
      "ins",
      "ask",
      "syn",
      "ext",
      "task",
      "web",
      "agent",
      "stats",
      "set",
      "lab",
      "gallery",
      "reader",
    ]);
    expect(SHARED_VIEW_READING_VIEWS).toEqual([
      "pdf",
      "doc",
      "know",
      "edit",
      "results",
    ]);
    expect(SHARED_VIEW_READING_LAYERS).toEqual([
      "map",
      "overview",
      "outline",
      "full",
    ]);
    expect(SHARED_VIEW_SETTINGS_SECTIONS).toEqual([
      "appearance",
      "models",
      "acquire",
      "fulltext",
      "agents",
      "network",
      "paths",
      "status",
      "advanced",
    ]);
    for (const page of SHARED_VIEW_PAGES)
      expect(
        parseSharedViewUpsertRequest({ view_id: viewId, view: { page } }).view
          .page,
      ).toBe(page);
    for (const view of SHARED_VIEW_READING_VIEWS)
      expect(
        parseSharedViewUpsertRequest({
          view_id: viewId,
          view: { reading: { view } },
        }).view.reading?.view,
      ).toBe(view);
    for (const layer of SHARED_VIEW_READING_LAYERS)
      expect(
        parseSharedViewUpsertRequest({
          view_id: viewId,
          view: { reading: { layer } },
        }).view.reading?.layer,
      ).toBe(layer);
    for (const settings of SHARED_VIEW_SETTINGS_SECTIONS)
      expect(
        parseSharedViewUpsertRequest({ view_id: viewId, view: { settings } })
          .view.settings,
      ).toBe(settings);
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

    // Settings and reading.view only allow aligned web values (never form values or retired names)
    for (const badSettings of [
      "api_key=secret",
      "sources",
      "parser",
      "cred",
      "archive",
    ]) {
      expect(() =>
        parseSharedViewUpsertRequest({
          view_id: viewId,
          view: { settings: badSettings },
        }),
      ).toThrow();
    }
    for (const badView of ["document", "overview", "outline", "split"]) {
      expect(() =>
        parseSharedViewUpsertRequest({
          view_id: viewId,
          view: { reading: { view: badView } },
        }),
      ).toThrow();
    }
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

    // Address validation: accepts batch session param; rejects external host, client_id, credentials, path outside '/', over 2048 chars
    expect(parseSharedShowAddress(`/?view=lib&session=${uuid(9)}`)).toBe(
      `/?view=lib&session=${uuid(9)}`,
    );
    for (const badAddress of [
      "https://evil.example/?view=lib",
      "//evil.example/?view=lib",
      "/other?view=lib",
      "/?view=lib&client_id=xyz",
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

    // sanitizeSharedViewAddress strips client_id, preserves session, and rejects external host / credentials
    expect(
      sanitizeSharedViewAddress("/?client_id=abc&session=batch-1&view=lib"),
    ).toBe("/?session=batch-1&view=lib");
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
