import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { parseFolderNode } from "@sciretriever/contracts";
import { createApplication } from "../src/bootstrap/application.js";
import { zoteroAdapter } from "../src/literature/zotero-adapter.js";
import { zoteroHtmlToMarkdown } from "../src/literature/zotero-html-markdown.js";
import { workbenchPdf } from "../src/workbench/synthetic-fixture.js";
import { recognitionPdf } from "./intake-recognition-fixture.js";
import {
  A,
  COLLECTIONS,
  GROUP,
  GROUP_COLLECTIONS,
  GROUP_ITEM,
  LINKED_B,
  NOTE_A,
  PDF_A,
  PDF_A2,
  PREPRINT,
  REPORT,
  SNAPSHOT_E,
  STANDALONE,
  TRASHED,
  TRASHED_PDF,
  URL_E,
  USER,
  USER_ITEMS,
  annotation,
} from "./zotero-fixture.js";

const decode = (data: unknown) => zoteroAdapter.decode(data, 0);
const record = (result: ReturnType<typeof decode>, key: string) =>
  result.items.find((i) => i.external_id === key)!;

it("maps Zotero items, collections, tags, identifiers and the preferred PDF", () => {
  const result = decode({ items: USER_ITEMS, collections: COLLECTIONS });
  expect(result.groups).toEqual([
    {
      external_id: "COLL0001",
      parent_external_id: null,
      name: "Energetic materials",
    },
    {
      external_id: "COLL0002",
      parent_external_id: "COLL0001",
      name: "Tetrazoles",
    },
    { external_id: "COLL0003", parent_external_id: null, name: "Reviews" },
  ]);
  const a = record(result, "AAAA0001").record!;
  expect(a.metadata).toMatchObject({
    title: "Synthetic tetrazole salt A",
    publication_year: 2024,
    publication_date: "2024-03",
    venue: "Synthetic Journal of Energetic Materials",
    identifiers: [{ namespace: "doi", value: "10.5555/synth.0001" }],
    keywords: ["Crystal structure"],
  });
  expect(a.metadata.authors.map((x) => x.family_name)).toEqual([
    "Lin",
    "Okafor",
  ]);
  // Several collections, and the manual tag as a user tag.
  expect(a.groups).toEqual(["COLL0002", "COLL0003"]);
  expect(a.user_tags).toEqual(["tetrazole"]);
  expect(a.files).toEqual([
    {
      external_id: "PDFA0001",
      file_name: "Lin 2024 synthetic.pdf",
      media_type: "application/pdf",
      preferred: true,
      size_bytes: 482113,
      sha256: null,
      md5: "0f343b0931126a20f133d67c2b018a3b",
    },
    {
      external_id: "PDFA0002",
      file_name: "si.pdf",
      media_type: "application/pdf",
      preferred: false,
      size_bytes: null,
      sha256: null,
      md5: "5d41402abc4b2a76b9719d911017c592",
    },
  ]);
  expect(a.notes).toEqual([
    {
      external_id: "NOTEA003",
      markdown: "synthetic note",
      title: null,
    },
  ]);
  // CSL refused (string year): Zotero fields, the arXiv ID from Extra, and its linked PDF.
  const preprint = record(result, "BBBB0002").record!;
  expect(preprint.metadata).toMatchObject({
    title: "Synthetic furazan preprint B",
    publication_year: 2025,
    publisher: "arXiv",
    identifiers: [{ namespace: "arxiv", value: "2501.01234" }],
  });
  expect(preprint.files).toEqual([
    {
      external_id: "LINKB001",
      file_name: "2501.01234.pdf",
      media_type: "application/pdf",
      preferred: true,
      size_bytes: null,
      sha256: null,
      md5: null,
    },
  ]);
  const book = record(result, "CCCC0003").record!;
  expect(book.metadata.identifiers).toEqual([
    { namespace: "doi", value: "10.5555/synth.book.0003" },
    { namespace: "pmid", value: "31234567" },
  ]);
  expect(book.metadata.keywords).toEqual(["handbook"]);
  expect(book.user_tags).toEqual([]);
  // No DOI at all: still an item with its title, plus its snapshot file and external link.
  const report = record(result, "EEEE0005").record!;
  expect(report.metadata).toMatchObject({
    title: "Synthetic report without identifiers E",
    identifiers: [],
  });
  expect(report.groups).toEqual(["COLL0001"]);
  expect(report.files).toEqual([
    {
      external_id: "SNAPE001",
      file_name: "snapshot.html",
      media_type: "text/html",
      preferred: false,
      size_bytes: null,
      sha256: null,
      md5: "6f1ed002ab5595859014ebf0951522d9",
    },
  ]);
  expect(report.links).toEqual([
    {
      external_id: "URLE0001",
      url: "https://example.org/report-e",
      label: "Landing page",
    },
  ]);
  // A standalone PDF is only its file.
  expect(record(result, "SOLO0001").record).toMatchObject({
    file_only: true,
    metadata: { title: null, identifiers: [] },
    files: [{ external_id: "SOLO0001", file_name: "untitled scan.pdf" }],
  });
  expect(result.items.map((i) => i.external_id).sort()).toEqual(
    ["AAAA0001", "BBBB0002", "CCCC0003", "EEEE0005", "SOLO0001"].sort(),
  );
  expect(
    Object.fromEntries(result.excluded.map((e) => [e.kind, e.count])),
  ).toEqual({
    "trashed-item": 2,
  });
  // Annotations travel with the preferred file (6.4.13), as Zotero gave them.
  expect(a.annotations.map((x) => [x.external_id, x.kind])).toEqual([
    ["ANNO0001", "highlight"],
    ["ANNO0002", "underline"],
    ["ANNO0003", "region"],
    ["ANNO0004", "note"],
    ["ANNO0005", "ink"],
  ]);
  expect(a.annotations[0]).toEqual({
    external_id: "ANNO0001",
    file_external_id: "PDFA0001",
    kind: "highlight",
    quote: "synthetic highlighted sentence",
    note: "check density",
    color: "#ffd400",
    page_index: 2,
    coordinate_space: "pdf-bottom-left",
    rects: [[72, 640.2, 300.5, 652]],
  });
  // Ink keeps paths, not rectangles: no position to convert.
  expect(a.annotations[4]).toMatchObject({ page_index: 1, rects: [] });
});

it("attaches annotations to their own PDF (primary, attachment or standalone) and excludes only orphan, trashed or unsupported ones", () => {
  const onSi = annotation(
    "ANNO0101",
    "highlight",
    { pageIndex: 0, rects: [[1, 1, 2, 2]] },
    { annotationText: "on the SI" },
    "PDFA0002",
  );
  const orphan = annotation("ANNO0102", "highlight", {}, {}, "MISSING1");
  const scan = annotation("ANNO0103", "image", {}, {}, "SOLO0001");
  const trashed = annotation("ANNO0104", "image", {}, {}, "TRSHPDF1");
  const eraser = annotation("ANNO0105", "eraser", {});
  const result = decode({
    items: [
      A,
      PDF_A,
      PDF_A2,
      TRASHED,
      TRASHED_PDF,
      STANDALONE,
      onSi,
      orphan,
      scan,
      trashed,
      eraser,
    ],
  });
  expect(record(result, "AAAA0001").record!.annotations).toEqual([
    expect.objectContaining({
      external_id: "ANNO0101",
      file_external_id: "PDFA0002",
      quote: "on the SI",
    }),
  ]);
  expect(record(result, "SOLO0001").record!.annotations).toEqual([
    expect.objectContaining({
      external_id: "ANNO0103",
      file_external_id: "SOLO0001",
      kind: "region",
    }),
  ]);
  expect(
    Object.fromEntries(result.excluded.map((e) => [e.kind, e.count])),
  ).toEqual({
    "child-without-parent": 1,
    "annotation-unsupported-kind": 1,
    "trashed-item": 3,
  });
});

it("prefers links.attachment, else the earliest stored PDF, and reads a group library alike", () => {
  const second = {
    ...A,
    links: {
      ...A.links,
      attachment: {
        href: `https://api.zotero.org/users/${USER}/items/PDFA0002`,
        type: "application/json",
        attachmentType: "application/pdf",
      },
    },
  };
  expect(
    record(decode({ items: [second, PDF_A, PDF_A2] }), "AAAA0001").record!
      .files[0],
  ).toMatchObject({
    external_id: "PDFA0002",
    file_name: "si.pdf",
    size_bytes: null,
  });
  const { links, ...bare } = A;
  void links;
  const later = {
    ...PDF_A,
    data: { ...PDF_A.data, dateAdded: "2026-03-01T00:00:00Z" },
  };
  expect(
    record(decode({ items: [bare, later, PDF_A2] }), "AAAA0001").record!
      .files[0]!.external_id,
  ).toBe("PDFA0002");
  const group = decode({ items: [GROUP_ITEM], collections: GROUP_COLLECTIONS });
  expect(group.groups).toEqual([
    {
      external_id: "GCOL0001",
      parent_external_id: null,
      name: "Shared reading",
    },
  ]);
  expect(record(group, "GGGG0001").record).toMatchObject({
    metadata: {
      identifiers: [{ namespace: "doi", value: "10.5555/synth.group.0001" }],
    },
    groups: ["GCOL0001"],
    user_tags: ["shared"],
  });
  expect(GROUP_ITEM.library).toMatchObject({ type: "group", id: GROUP });
  // A child sent without its parent is counted, not guessed.
  expect(decode({ items: [PDF_A] }).excluded).toEqual([
    { kind: "child-without-parent", count: 1 },
  ]);
  expect(() => decode({ items: [], extra: [] })).toThrow();
  expect(() => decode("not data")).toThrow();
});

it("imports a Zotero library through the intake batch: folders, tags, files and a standalone PDF", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-zotero-"));
  const app = await createApplication(home, {
    indexRefreshIntervalMs: null,
    metadata: { lookup_ports: [], topic_search_ports: [] },
  });
  // No source port exists: recognition of the standalone PDF stays offline.
  expect(app.metadata.lookup_selection).toEqual([]);
  expect(app.metadata.topic_selection).toEqual([]);
  const actor = { kind: "local" as const, origin: "web" as const };
  const source = {
    system: "zotero",
    library_id: `users/${USER}`,
    identity: "global" as const,
    name: "synthetic-user",
  };
  try {
    await expect(
      app.importSessions.create(
        { format: "zotero-api", source: null, scope: "Zotero" },
        actor,
      ),
    ).rejects.toMatchObject({ code: "intake-input-invalid" });
    const batch = await app.importSessions.create(
      { format: "zotero-api", source, scope: "Synthetic Zotero library" },
      actor,
    );
    const id = batch.batch_id;
    await app.importSessions.putData(id, 0, { collections: COLLECTIONS });
    await app.importSessions.putData(id, 1, { items: USER_ITEMS });
    async function* bytes(value: Uint8Array) {
      yield value;
    }
    await app.importSessions.receiveFileItem(
      id,
      "untitled scan.pdf",
      null,
      bytes(recognitionPdf({ info: { title: "Synthetic standalone scan" } })),
    );
    await vi.waitFor(
      async () =>
        expect(
          (await app.importSessions.preview(id, { autoAdmit: false }))
            .recognition.state,
        ).toBe("done"),
      { timeout: 20000, interval: 30 },
    );
    const preview = await app.importSessions.preview(id, { autoAdmit: false });
    expect(preview.summary.records).toMatchObject({ created: 5, rejected: 0 });
    expect(preview.summary.files.unpaired).toBe(0);
    await app.importSessions.confirm(id);
    const report = await app.importSessions.report(id, null, 200);
    expect(report.summary.records).toMatchObject({ created: 5, rejected: 0 });
    expect(report.summary.excluded).toEqual([
      { kind: "trashed-item", count: 2 },
    ]);
    expect(report.summary.attachments).toMatchObject({
      notes: 1,
      links: 1,
    });
    expect(report.summary.excluded.map((e) => e.kind)).not.toContain(
      "linked-file",
    );
    expect(report.summary.excluded.map((e) => e.kind)).not.toContain(
      "annotation",
    );
    // Note and ink are counted; the three others wait for PDFA0001.
    expect(report.summary.annotations).toMatchObject({
      supported: 3,
      unsupported: 2,
      imported: 0,
      deferred: 3,
      importable: 3,
      by_reason: { "unsupported-kind": 2 },
    });
    const files = (await app.importSessions.missingFiles(id)).items;
    expect(
      files
        .map((f) => [f.external_id, f.file_name, f.size_bytes, f.use])
        .sort(),
    ).toEqual(
      [
        ["LINKB001", "2501.01234.pdf", null, "primary-pdf"],
        ["PDFA0001", "Lin 2024 synthetic.pdf", 482113, "primary-pdf"],
        ["PDFA0002", "si.pdf", null, "attachment"],
        ["SNAPE001", "snapshot.html", null, "attachment"],
      ].sort(),
    );
    const folders = (
      (await app.folders.query({ operation: "list", request: {} })) as {
        items: unknown[];
      }
    ).items.map(parseFolderNode);
    const name = (id: string | null) =>
      folders.find((f) => f.folder_id === id)?.name ?? null;
    // Since eaa22bd3 (ADR 0086 §3), Zotero manual tags import as tags, not folders.
    expect(
      folders.map((f) => `${name(f.parent_id) ?? "-"}/${f.name}`).sort(),
    ).toEqual(
      [
        "-/synthetic-user",
        "synthetic-user/Energetic materials",
        "Energetic materials/Tetrazoles",
        "synthetic-user/Reviews",
      ].sort(),
    );
    const tags = await app.tags.list({});
    expect(tags.items).toContainEqual(
      expect.objectContaining({
        name_en: "tetrazole",
        controlled: false,
        uses: 1,
      }),
    );
    const found = (await app.library.search({ query: {} })).items;
    expect(found).toHaveLength(5);
    expect(found.every((i) => i.collected)).toBe(true);
    const scan = found.find((i) => i.needs_metadata);
    expect(scan).toBeDefined();

    // Without its bytes a standalone PDF is reported, never guessed.
    await app.importSessions.finish(id);
    // The file never came: its annotations are file-missing, none imported.
    expect(
      (await app.importSessions.report(id, null, 200)).summary.annotations,
    ).toMatchObject({
      imported: 0,
      deferred: 0,
      importable: 0,
      by_reason: { "file-missing": 3, "unsupported-kind": 2 },
    });
    const second = await app.importSessions.create(
      {
        format: "zotero-api",
        source: {
          ...source,
          library_id: `groups/${GROUP}`,
          name: "synthetic-group",
        },
        scope: "Synthetic group",
      },
      actor,
    );
    await app.importSessions.putData(second.batch_id, 0, {
      items: [STANDALONE],
    });
    await app.importSessions.confirm(second.batch_id);
    expect(
      (await app.importSessions.report(second.batch_id, null, 200)).items,
    ).toMatchObject([
      {
        external_id: "SOLO0001",
        disposition: "excluded",
        reason: "standalone-file-missing",
      },
    ]);
  } finally {
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
}, 60000);

it("pairs two standalone PDFs of the same file name by their attachment IDs", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-zotero-pair-"));
  const app = await createApplication(home, {
    indexRefreshIntervalMs: null,
    metadata: { lookup_ports: [], topic_search_ports: [] },
  });
  expect(app.metadata.lookup_selection).toEqual([]);
  expect(app.metadata.topic_selection).toEqual([]);
  const actor = { kind: "local" as const, origin: "web" as const };
  const twin = {
    ...STANDALONE,
    key: "SOLO0002",
    data: { ...STANDALONE.data, key: "SOLO0002" },
  };
  async function* bytes(value: Uint8Array) {
    yield value;
  }
  try {
    const batch = await app.importSessions.create(
      {
        format: "zotero-api",
        source: {
          system: "zotero",
          library_id: `users/${USER}`,
          identity: "global",
          name: "synthetic-user",
        },
        scope: "Two scans",
      },
      actor,
    );
    const id = batch.batch_id;
    await app.importSessions.putData(id, 0, { items: [STANDALONE, twin] });
    for (const [key, title] of [
      ["SOLO0002", "Second synthetic scan about salts"],
      ["SOLO0001", "First synthetic scan about furazans"],
    ] as const)
      await app.importSessions.receiveFileItem(
        id,
        "untitled scan.pdf",
        `storage/${key}/untitled scan.pdf`,
        bytes(recognitionPdf({ info: { title } })),
      );
    await vi.waitFor(
      async () =>
        expect(
          (await app.importSessions.preview(id, { autoAdmit: false }))
            .recognition.state,
        ).toBe("done"),
      { timeout: 20000, interval: 30 },
    );
    const preview = await app.importSessions.preview(id, { autoAdmit: false });
    expect(preview.summary.files.unpaired).toBe(0);
    expect(preview.summary.records.created).toBe(2);
    const items = (await app.importSessions.items(id)).items;
    expect(
      items.filter((i) => i.origin === "file" && !i.unpaired),
    ).toHaveLength(2);
    expect(
      items.some((i) => i.external_id === "SOLO0001" && i.origin === "data"),
    ).toBe(false);
  } finally {
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
}, 60000);

it("leaves out a membership in a collection the batch never received", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-zotero-scope-"));
  const app = await createApplication(home, {
    indexRefreshIntervalMs: null,
    metadata: { lookup_ports: [], topic_search_ports: [] },
  });
  expect(app.metadata.lookup_selection).toEqual([]);
  expect(app.metadata.topic_selection).toEqual([]);
  const actor = { kind: "local" as const, origin: "web" as const };
  try {
    const { links, ...bare } = A;
    void links;
    const batch = await app.importSessions.create(
      {
        format: "zotero-api",
        source: {
          system: "zotero",
          library_id: `users/${USER}`,
          identity: "global",
          name: "synthetic-user",
        },
        scope: "One collection",
      },
      actor,
    );
    // A is in COLL0002 (sent, with its parent) and COLL0003 (not sent).
    await app.importSessions.putData(batch.batch_id, 0, {
      collections: COLLECTIONS.filter((c) => c.key !== "COLL0003"),
      items: [bare],
    });
    await app.importSessions.confirm(batch.batch_id);
    const report = await app.importSessions.report(batch.batch_id, null, 200);
    expect(report.batch.state).toBe("finished");
    expect(report.items).toMatchObject([
      { external_id: "AAAA0001", disposition: "created" },
    ]);
    const folders = (
      (await app.folders.query({ operation: "list", request: {} })) as {
        items: unknown[];
      }
    ).items.map(parseFolderNode);
    expect(folders.map((f) => f.name).sort()).toEqual(
      ["Energetic materials", "Tetrazoles", "synthetic-user"].sort(),
    );
    const tags = await app.tags.list({});
    expect(tags.items).toContainEqual(
      expect.objectContaining({
        name_en: "tetrazole",
        controlled: false,
        uses: 1,
      }),
    );
    expect(folders.find((f) => f.name === "Tetrazoles")!.own_count).toBe(1);
  } finally {
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
}, 60000);

it("selects linked PDFs under the same preferred-attachment rule and merges non-PDF linked files into non-pdf-file", () => {
  const linkedOnA = {
    ...LINKED_B,
    key: "LINKA001",
    data: {
      ...LINKED_B.data,
      key: "LINKA001",
      parentItem: "AAAA0001",
      path: String.raw`C:\Papers\Lin 2024 linked.pdf`,
      dateAdded: "2025-01-01T00:00:00Z",
    },
  };
  const linkedDoc = {
    ...LINKED_B,
    key: "LINKDOC1",
    data: {
      ...LINKED_B.data,
      key: "LINKDOC1",
      parentItem: "AAAA0001",
      contentType: "application/msword",
      path: "attachments:notes.docx",
    },
  };
  // links.attachment pointing to PDFA0001 wins as preferred; linked PDF & doc stay as attachments.
  const storedWins = decode({ items: [A, PDF_A, linkedOnA, linkedDoc] });
  expect(record(storedWins, "AAAA0001").record!.files).toEqual([
    expect.objectContaining({
      external_id: "PDFA0001",
      file_name: "Lin 2024 synthetic.pdf",
      preferred: true,
    }),
    expect.objectContaining({
      external_id: "LINKA001",
      file_name: "Lin 2024 linked.pdf",
      media_type: "application/pdf",
      preferred: false,
    }),
    expect.objectContaining({
      external_id: "LINKDOC1",
      file_name: "notes.docx",
      media_type: "application/msword",
      preferred: false,
    }),
  ]);
  expect(storedWins.excluded).toEqual([]);

  // links.attachment pointing to the linked PDF wins over a stored PDF; stored PDF stays as attachment.
  const preferLinked = {
    ...A,
    links: {
      ...A.links,
      attachment: {
        href: `https://api.zotero.org/users/${USER}/items/LINKA001`,
        type: "application/json",
        attachmentType: "application/pdf",
      },
    },
  };
  const linkedByLink = decode({ items: [preferLinked, PDF_A, linkedOnA] });
  expect(record(linkedByLink, "AAAA0001").record!.files).toEqual([
    {
      external_id: "LINKA001",
      file_name: "Lin 2024 linked.pdf",
      media_type: "application/pdf",
      preferred: true,
      size_bytes: null,
      sha256: null,
      md5: null,
    },
    expect.objectContaining({
      external_id: "PDFA0001",
      file_name: "Lin 2024 synthetic.pdf",
      media_type: "application/pdf",
      preferred: false,
    }),
  ]);
  expect(JSON.stringify(linkedByLink)).not.toContain("Papers");

  // Without links.attachment: earliest dateAdded wins, then ascending key.
  const { links, ...bareA } = A;
  void links;
  expect(
    record(decode({ items: [bareA, PDF_A, linkedOnA] }), "AAAA0001").record!
      .files[0]!.external_id,
  ).toBe("LINKA001");
  const laterLinked = {
    ...linkedOnA,
    data: { ...linkedOnA.data, dateAdded: "2026-06-01T00:00:00Z" },
  };
  expect(
    record(decode({ items: [bareA, PDF_A, laterLinked] }), "AAAA0001").record!
      .files[0]!.external_id,
  ).toBe("PDFA0001");
  const sameDateLinked = {
    ...linkedOnA,
    data: { ...linkedOnA.data, dateAdded: PDF_A.data.dateAdded },
  };
  // LINKA001 < PDFA0001 by ascending key.
  expect(
    record(decode({ items: [bareA, PDF_A, sameDateLinked] }), "AAAA0001")
      .record!.files[0]!.external_id,
  ).toBe("LINKA001");

  // Standalone linked PDF becomes a file_only record; standalone non-PDF linked file is non-pdf-file.
  const { parentItem: _p1, ...linkedNoParent } = LINKED_B.data;
  const { parentItem: _p2, ...docNoParent } = linkedDoc.data;
  void _p1;
  void _p2;
  const standaloneLinked = {
    ...LINKED_B,
    key: "LNKSL001",
    data: {
      ...linkedNoParent,
      key: "LNKSL001",
      path: "/Users/example/Papers/standalone linked.pdf",
    },
  };
  const standaloneNonPdf = {
    ...linkedDoc,
    key: "LNKSL002",
    data: {
      ...docNoParent,
      key: "LNKSL002",
    },
  };
  const standaloneResult = decode({
    items: [PREPRINT, LINKED_B, standaloneLinked, standaloneNonPdf],
  });
  expect(record(standaloneResult, "LNKSL001").record).toMatchObject({
    file_only: true,
    metadata: { title: null, identifiers: [] },
    files: [
      {
        external_id: "LNKSL001",
        file_name: "standalone linked.pdf",
        media_type: "application/pdf",
        preferred: true,
      },
    ],
  });
  expect(standaloneResult.excluded).toEqual([
    { kind: "non-pdf-file", count: 1 },
  ]);
  expect(JSON.stringify(standaloneResult)).not.toContain("/Users/example");
});

it("pairs a standalone linked PDF before preview and excludes it when its bytes are missing", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-zotero-linked-"));
  const app = await createApplication(home, {
    indexRefreshIntervalMs: null,
    metadata: { lookup_ports: [], topic_search_ports: [] },
  });
  const actor = { kind: "local" as const, origin: "web" as const };
  const { parentItem: _parent, ...linkedBaseData } = LINKED_B.data;
  void _parent;
  const standaloneLinked = {
    ...LINKED_B,
    key: "LNKSL001",
    data: {
      ...linkedBaseData,
      key: "LNKSL001",
      path: "attachments:scans/linked scan.pdf",
    },
  };
  const missingLinked = {
    ...LINKED_B,
    key: "LNKSL002",
    data: {
      ...linkedBaseData,
      key: "LNKSL002",
      path: "attachments:scans/missing scan.pdf",
    },
  };
  async function* bytes(value: Uint8Array) {
    yield value;
  }
  try {
    const batch = await app.importSessions.create(
      {
        format: "zotero-api",
        source: {
          system: "zotero",
          library_id: `users/${USER}`,
          identity: "global",
          name: "synthetic-user",
        },
        scope: "Standalone linked PDFs",
      },
      actor,
    );
    const id = batch.batch_id;
    await app.importSessions.putData(id, 0, {
      items: [standaloneLinked, missingLinked],
    });
    await app.importSessions.receiveFileItem(
      id,
      "linked scan.pdf",
      "linked/LNKSL001/linked scan.pdf",
      bytes(recognitionPdf({ info: { title: "Synthetic standalone linked" } })),
    );
    await vi.waitFor(
      async () =>
        expect(
          (await app.importSessions.preview(id, { autoAdmit: false }))
            .recognition.state,
        ).toBe("done"),
      { timeout: 20000, interval: 30 },
    );
    const preview = await app.importSessions.preview(id, { autoAdmit: false });
    expect(preview.summary.files.unpaired).toBe(0);
    await app.importSessions.confirm(id);
    const report = await app.importSessions.report(id, null, 200);
    expect(report.summary.records).toMatchObject({ created: 1, rejected: 0 });
    expect(report.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          external_id: "LNKSL002",
          disposition: "excluded",
          reason: "standalone-file-missing",
        }),
      ]),
    );
  } finally {
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
}, 60000);

it("counts trashed-parent children marked deleted as trashed-item and true orphans as child-without-parent", () => {
  // Mirrors zotero_import.py output when /items omits trashed parent TRSH0001
  // (found via /items/trash) and marks its descendants data.deleted=true, while
  // leaving a child whose parent truly does not exist unmarked.
  const trashedPdfMarked = {
    ...TRASHED_PDF,
    data: { ...TRASHED_PDF.data, deleted: true },
  };
  const baseAnno = annotation(
    "ANNO9001",
    "highlight",
    { pageIndex: 0, rects: [[1, 2, 3, 4]] },
    { annotationText: "on trashed attachment" },
    "TRSHPDF1",
  );
  const trashedAnnoMarked = {
    ...baseAnno,
    data: { ...baseAnno.data, deleted: true },
  };
  const trueOrphanPdf = {
    ...PDF_A,
    key: "ORPH0001",
    data: { ...PDF_A.data, key: "ORPH0001", parentItem: "GHOST999" },
  };
  const result = decode({
    items: [A, trashedPdfMarked, trashedAnnoMarked, trueOrphanPdf],
  });
  expect(result.items.map((i) => i.external_id)).toEqual(["AAAA0001"]);
  expect(
    Object.fromEntries(result.excluded.map((e) => [e.kind, e.count])),
  ).toEqual({
    "trashed-item": 2,
    "child-without-parent": 1,
  });
});

it("converts Zotero note HTML to Markdown per spec 6.4.9 and flags notes over 200,000 characters", () => {
  const html = [
    '<div data-schema-version="9">',
    "<style>.x{color:red}</style><script>alert(1)</script>",
    "<h1>Main Title</h1>",
    "<h3>Sub &amp; Heading</h3>",
    '<p><strong>Bold</strong> <em>Italic</em> <u>Under</u> <del>Old</del> <code>x_1</code> <a href="https://example.org/a">Link</a> <a href="javascript:void(0)">Unsafe</a> <a href="zotero://select/items/1">ZLink</a></p>',
    '<p>Line1<br>Line2 <span class="citation">(Lin, 2024)</span> <span class="highlight">key quote</span> <span class="math">a_1 + b^2</span></p>',
    '<pre class="math">E = mc^2</pre>',
    "<ul><li>One<ul><li>Nested</li></ul></li><li>Two</li></ul>",
    "<ol><li>First</li><li>Second</li></ol>",
    "<blockquote><p>Quoted line</p></blockquote>",
    "<pre><code>const a = 1;\nconst b = 2;</code></pre>",
    "<table><thead><tr><th>Name</th><th>Val</th></tr></thead><tbody><tr><td>A</td><td>1</td></tr></tbody></table>",
    '<table><tr><td colspan="2">Merged</td></tr><tr><td>X</td><td>Y</td></tr></table>',
    '<p><img src="data:image/png;base64,AAAA" alt="fig"></p>',
    "</div>",
  ].join("");
  const converted = zoteroHtmlToMarkdown(html);
  expect(converted.ok).toBe(true);
  if (!converted.ok) throw new Error("expected ok");
  expect(converted.markdown).not.toContain("alert(1)");
  expect(converted.markdown).not.toContain("color:red");
  expect(converted.markdown).toContain("# Main Title");
  expect(converted.markdown).toContain("### Sub & Heading");
  expect(converted.markdown).toContain(
    "**Bold** *Italic* Under ~~Old~~ `x_1` [Link](https://example.org/a) Unsafe ZLink",
  );
  expect(converted.markdown).toContain("Line1\nLine2");
  expect(converted.markdown).toContain("(Lin, 2024)");
  expect(converted.markdown).toContain("key quote");
  expect(converted.markdown).toContain("$a_1 + b^2$");
  expect(converted.markdown).toContain("$$E = mc^2$$");
  expect(converted.markdown).toContain("- One\n  - Nested\n- Two");
  expect(converted.markdown).toContain("1. First\n2. Second");
  expect(converted.markdown).toContain("> Quoted line");
  expect(converted.markdown).toContain("```\nconst a = 1;\nconst b = 2;\n```");
  expect(converted.markdown).toContain(
    "| Name | Val |\n| --- | --- |\n| A | 1 |",
  );
  expect(converted.markdown).toContain("Merged\n\nX；Y");
  expect(converted.markdown).toContain("[图片未导入]");

  const oversized = zoteroHtmlToMarkdown(`<p>${"A".repeat(200_005)}</p>`);
  expect(oversized.ok).toBe(false);
  if (oversized.ok) throw new Error("expected too-long");
  expect(oversized.reason).toBe("note-too-long");
  expect(oversized.preview.length).toBeLessThanOrEqual(100);
});

it("imports Zotero attachments, notes, links, re-import sync (update/keep-local/removed-not-restored), limits and differing PDFs", async () => {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-zotero-attach-"));
  const app = await createApplication(home, {
    indexRefreshIntervalMs: null,
    metadata: { lookup_ports: [], topic_search_ports: [] },
  });
  const actor = { kind: "local" as const, origin: "web" as const };
  const source = {
    system: "zotero",
    library_id: `users/${USER}`,
    identity: "global" as const,
    name: "synthetic-user",
  };
  async function* chunks(value: Uint8Array) {
    yield value;
  }
  const { links: _aLinks, ...bareA } = A;
  void _aLinks;
  const pdfA = {
    ...PDF_A,
    links: { self: PDF_A.links.self, alternate: PDF_A.links.alternate },
  };
  const noteTwo = {
    ...NOTE_A,
    key: "NOTEA004",
    data: { ...NOTE_A.data, key: "NOTEA004", note: "<p>local edit note</p>" },
  };
  const noteRemoved = {
    ...NOTE_A,
    key: "NOTEA005",
    data: { ...NOTE_A.data, key: "NOTEA005", note: "<p>to be removed</p>" },
  };
  const noteTooLong = {
    ...NOTE_A,
    key: "NOTELONG",
    data: {
      ...NOTE_A.data,
      key: "NOTELONG",
      note: `<p>Heading ${"x".repeat(200_050)}</p>`,
    },
  };
  const standaloneNote = {
    ...NOTE_A,
    key: "NOTESOLO",
    data: {
      key: "NOTESOLO",
      version: 120,
      itemType: "note",
      note: "<p>standalone note</p>",
      tags: [],
      relations: {},
    },
  };
  const oversizedAttachment = {
    ...PDF_A2,
    key: "HUGE0001",
    data: {
      ...PDF_A2.data,
      key: "HUGE0001",
      filename: "huge.bin",
      contentType: "application/octet-stream",
    },
    links: {
      ...PDF_A2.links,
      enclosure: {
        type: "application/octet-stream",
        href: "https://api.zotero.org/x",
        length: 200 * 1024 * 1024 + 1,
      },
    },
  };
  const pdfBytes1 = workbenchPdf("10.5555/zotero-primary-1");
  const pdfBytes2 = workbenchPdf("10.5555/zotero-si-2");
  const snapshotBytes = Buffer.from(
    "<html><body>Synthetic snapshot</body></html>",
  );
  try {
    // 1) First import: primary PDF, 2nd PDF, snapshot, link, 3 notes, plus excluded standalone/oversized/too-long/trashed.
    const first = await app.importSessions.create(
      { format: "zotero-api", source, scope: "First full import" },
      actor,
    );
    await app.importSessions.putData(first.batch_id, 0, {
      items: [
        bareA,
        pdfA,
        PDF_A2,
        NOTE_A,
        noteTwo,
        noteRemoved,
        noteTooLong,
        oversizedAttachment,
        standaloneNote,
        REPORT,
        URL_E,
        SNAPSHOT_E,
        TRASHED,
        TRASHED_PDF,
      ],
    });
    await app.importSessions.confirm(first.batch_id);
    const pending1 = (await app.importSessions.missingFiles(first.batch_id))
      .items;
    expect(pending1.map((f) => [f.external_id, f.use]).sort()).toEqual(
      [
        ["PDFA0001", "primary-pdf"],
        ["PDFA0002", "attachment"],
        ["SNAPE001", "attachment"],
      ].sort(),
    );
    for (const f of pending1) {
      const bytes =
        f.external_id === "PDFA0001"
          ? pdfBytes1
          : f.external_id === "PDFA0002"
            ? pdfBytes2
            : snapshotBytes;
      await app.importSessions.upload(first.batch_id, f.file_id, chunks(bytes));
    }
    const report1 = await app.importSessions.report(first.batch_id, null, 200);
    expect(report1.batch.state).toBe("finished");
    expect(report1.summary.excluded).toEqual(
      expect.arrayContaining([
        { kind: "note-without-parent", count: 1 },
        { kind: "note-too-long", count: 1 },
        { kind: "attachment-too-large", count: 1 },
        { kind: "trashed-item", count: 2 },
      ]),
    );
    expect(report1.summary.attachments).toMatchObject({
      files: 2,
      notes: 3,
      links: 1,
      differs_from_primary: 0,
      notes_updated: 0,
      notes_kept_local: 0,
      removed_not_restored: 0,
    });
    expect(report1.summary.attachments?.notes_too_long_items).toHaveLength(1);
    const litA = report1.items.find(
      (i) => i.external_id === "AAAA0001",
    )!.literature_id!;
    const litE = report1.items.find(
      (i) => i.external_id === "EEEE0005",
    )!.literature_id!;

    const listAtt = (literature_id: string) =>
      app.attachments.query({
        operation: "list",
        request: { literature_id },
      }) as Promise<import("@sciretriever/contracts").AttachmentListResult>;
    const readNotes = async (literature_id: string) => {
      const summaries = (
        (await app.notes.query({
          operation: "list",
          request: { literature_id },
        })) as {
          items: import("@sciretriever/contracts").LiteratureNoteSummary[];
        }
      ).items;
      return Promise.all(
        summaries.map(
          (s) =>
            app.notes.query({
              operation: "read",
              request: { note_id: s.note_id },
            }) as Promise<import("@sciretriever/contracts").LiteratureNote>,
        ),
      );
    };
    const attsA = await listAtt(litA);
    expect(attsA.primary_pdf).not.toBeNull();
    expect(attsA.files.map((a) => a.label)).toEqual(["si.pdf"]);
    const attsE = await listAtt(litE);
    expect(attsE.files.map((a) => a.label)).toEqual(["snapshot.html"]);
    expect(attsE.links.map((l) => l.url)).toEqual([
      "https://example.org/report-e",
    ]);
    const notesA = await readNotes(litA);
    expect(notesA).toHaveLength(3);

    // 2) Mutate locally: edit noteTwo, remove noteRemoved, remove si.pdf attachment, remove link on E.
    const n2 = notesA.find((n) => n.body === "local edit note")!;
    await app.notes.manage({
      operation: "update",
      request: {
        note_id: n2.note_id,
        body: "local edit note — revised in SciRetriever",
        expected_revision: n2.revision,
      },
    });
    const nRem = notesA.find((n) => n.body === "to be removed")!;
    await app.notes.manage({
      operation: "remove",
      request: { note_id: nRem.note_id },
    });
    await app.attachments.manage({
      operation: "remove",
      request: {
        attachment: {
          kind: "file",
          attachment_id: attsA.files[0]!.attachment_id,
        },
      },
    });
    await app.attachments.manage({
      operation: "remove",
      request: {
        attachment: { kind: "link", link_id: attsE.links[0]!.link_id },
      },
    });

    // 3) Re-import same Zotero library with updated NOTE_A and updated noteTwo.
    const noteAUpdated = {
      ...NOTE_A,
      data: { ...NOTE_A.data, note: "<p>synthetic note v2</p>" },
    };
    const noteTwoUpdated = {
      ...noteTwo,
      data: { ...noteTwo.data, note: "<p>zotero changed this too</p>" },
    };
    const second = await app.importSessions.create(
      { format: "zotero-api", source, scope: "Re-import sync" },
      actor,
    );
    await app.importSessions.putData(second.batch_id, 0, {
      items: [
        bareA,
        pdfA,
        PDF_A2,
        noteAUpdated,
        noteTwoUpdated,
        noteRemoved,
        REPORT,
        URL_E,
        SNAPSHOT_E,
      ],
    });
    await app.importSessions.confirm(second.batch_id);
    // PDFA0002 was user-removed so it is NOT even listed as pending; only PDFA0001 (hash) and SNAPE001 (upload) remain.
    const pending2 = (await app.importSessions.missingFiles(second.batch_id))
      .items;
    expect(pending2.map((f) => f.external_id).sort()).toEqual([
      "PDFA0001",
      "SNAPE001",
    ]);
    const pPdf = pending2.find((f) => f.external_id === "PDFA0001")!;
    const pSnap = pending2.find((f) => f.external_id === "SNAPE001")!;
    const { createHash } = await import("node:crypto");
    await app.importSessions.reportHash(
      second.batch_id,
      pPdf.file_id,
      createHash("sha256").update(pdfBytes1).digest("hex"),
    );
    await app.importSessions.upload(
      second.batch_id,
      pSnap.file_id,
      chunks(snapshotBytes),
    );
    const report2 = await app.importSessions.report(second.batch_id, null, 200);
    expect(report2.batch.state).toBe("finished");
    expect(report2.summary.attachments).toMatchObject({
      files: 0,
      notes: 0,
      links: 0,
      notes_updated: 1,
      notes_kept_local: 1,
      removed_not_restored: 3, // si.pdf + linkE + noteRemoved
    });
    expect(report2.summary.attachments?.notes_kept_local_items).toEqual([
      expect.objectContaining({
        literature_id: litA,
        note_id: n2.note_id,
      }),
    ]);
    // Verify noteA was updated (revision incremented), noteTwo kept local text, noteRemoved stays removed.
    const notesAfter = await readNotes(litA);
    expect(notesAfter).toHaveLength(2);
    expect(
      notesAfter.find((n) => n.body === "synthetic note v2")?.revision,
    ).toBe(2);
    expect(
      notesAfter.find(
        (n) => n.body === "local edit note — revised in SciRetriever",
      ),
    ).toBeDefined();
    expect((await listAtt(litA)).files).toHaveLength(0);
    expect((await listAtt(litE)).links).toHaveLength(0);
    expect((await listAtt(litE)).files).toHaveLength(1);

    // 4) Another Zotero library mapping to the same paper with a different PDF saves it as attachment.
    const otherLib = await app.importSessions.create(
      {
        format: "zotero-api",
        source: {
          ...source,
          library_id: `groups/${GROUP}`,
          name: "other-group",
        },
        scope: "Other library differing PDF",
      },
      actor,
    );
    await app.importSessions.putData(otherLib.batch_id, 0, {
      items: [bareA, pdfA],
    });
    await app.importSessions.confirm(otherLib.batch_id);
    const [otherPending] = (
      await app.importSessions.missingFiles(otherLib.batch_id)
    ).items;
    const pdfBytes3 = workbenchPdf("10.5555/zotero-other-library-3");
    const sha3 = createHash("sha256").update(pdfBytes3).digest("hex");
    expect(
      await app.importSessions.reportHash(
        otherLib.batch_id,
        otherPending!.file_id,
        sha3,
      ),
    ).toMatchObject({
      status: "pending",
      action: "upload",
      reason: "differs-from-primary",
    });
    expect(
      await app.importSessions.upload(
        otherLib.batch_id,
        otherPending!.file_id,
        chunks(pdfBytes3),
      ),
    ).toMatchObject({ status: "attached", sha256: sha3 });
    const otherReport = await app.importSessions.report(
      otherLib.batch_id,
      null,
      200,
    );
    expect(otherReport.summary.attachments).toMatchObject({
      differs_from_primary: 1,
      differs_from_primary_items: [
        expect.objectContaining({
          literature_id: litA,
          file_name: "Lin 2024 synthetic.pdf",
        }),
      ],
    });
    expect((await listAtt(litA)).files).toEqual([
      expect.objectContaining({
        sha256: sha3,
        label: "Lin 2024 synthetic.pdf",
      }),
    ]);
  } finally {
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
}, 60000);

it("exports computerProgram data.url as a deduplicated link and marks the imported literature as software", async () => {
  const prog = {
    key: "PROG0001",
    data: {
      key: "PROG0001",
      itemType: "computerProgram",
      title: "Synthetic SciRetriever CLI",
      url: "https://github.com/example/sciretriever",
      date: "2026-04-01",
      creators: [
        { creatorType: "programmer", firstName: "Ada", lastName: "Lovelace" },
      ],
      collections: [],
      tags: [],
    },
  };
  const articleWithUrl = {
    key: "ARTU0001",
    data: {
      key: "ARTU0001",
      itemType: "journalArticle",
      title: "Synthetic Article With Url",
      url: "https://example.org/article",
      DOI: "10.5555/article.url.1",
      creators: [],
      collections: [],
      tags: [],
    },
  };
  const decoded = decode({ items: [prog, articleWithUrl] });
  const progRec = record(decoded, "PROG0001").record!;
  expect(progRec.source_type).toBe("computerProgram");
  expect(progRec.links).toEqual([
    {
      external_id: "PROG0001:url",
      url: "https://github.com/example/sciretriever",
      label: null,
    },
  ]);
  expect(record(decoded, "ARTU0001").record!.links ?? []).toEqual([]);

  const home = await mkdtemp(join(tmpdir(), "sciretriever-zotero-prog-"));
  const app = await createApplication(home, {
    indexRefreshIntervalMs: null,
    metadata: { lookup_ports: [], topic_search_ports: [] },
  });
  const source = {
    system: "zotero",
    library_id: "users/local",
    identity: "global" as const,
    name: "local",
  };
  const actor = { kind: "local" as const, origin: "cli" as const };
  try {
    const b1 = await app.importSessions.create(
      { format: "zotero-api", source, scope: "Software import 1" },
      actor,
    );
    await app.importSessions.putData(b1.batch_id, 0, { items: [prog] });
    await app.importSessions.confirm(b1.batch_id);
    const r1 = await app.importSessions.report(b1.batch_id, null, 20);
    const litId = r1.items.find(
      (i) => i.external_id === "PROG0001",
    )!.literature_id!;
    const links1 = (
      (await app.attachments.query({
        operation: "list",
        request: { literature_id: litId },
      })) as import("@sciretriever/contracts").AttachmentListResult
    ).links;
    expect(links1).toHaveLength(1);
    expect(links1[0]).toMatchObject({
      url: "https://github.com/example/sciretriever",
      source_ref: "zotero:users/local:PROG0001:url",
    });
    expect((await app.library.detail(litId)).software).toBe(true);

    // Re-importing the exact same computerProgram must deduplicate by source_ref.
    const b2 = await app.importSessions.create(
      { format: "zotero-api", source, scope: "Software import 2" },
      actor,
    );
    await app.importSessions.putData(b2.batch_id, 0, { items: [prog] });
    await app.importSessions.confirm(b2.batch_id);
    const links2 = (
      (await app.attachments.query({
        operation: "list",
        request: { literature_id: litId },
      })) as import("@sciretriever/contracts").AttachmentListResult
    ).links;
    expect(links2).toHaveLength(1);
  } finally {
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
}, 30000);
