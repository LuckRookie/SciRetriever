import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import {
  INTAKE_BIBLIOGRAPHY_FORMATS,
  parseImportData,
} from "@sciretriever/contracts";
import {
  bibliographyAdapter,
  importAdapters,
} from "../src/literature/import-adapters.js";
import { decodeBibliography } from "../src/literature/bibliography-import.js";
import { ImportSessionService } from "../src/entry/import-sessions.js";
import { MAINTENANCE_TOOLS, QUERY_TOOLS } from "../src/mcp/tools.js";
import { IMPORT_FORMATS } from "../../web/src/app/data/imports.js";
import { INTAKE_TABS } from "../../web/src/app/features/intake/Intake.js";

it("registers the server-side original web-page adapter without interpreting a PDF page as bibliography", () => {
  const page = {
    url: "https://synthetic.invalid/article",
    title: "Page title",
    meta: [],
    json_ld: [],
    is_pdf: false,
  };
  expect(
    importAdapters().get("web-page")!.decode(page, 0).items[0]!.record!.metadata
      .title,
  ).toBe("Page title");
  expect(
    importAdapters()
      .get("web-page")!
      .decode({ ...page, is_pdf: true }, 0).items[0],
  ).toMatchObject({ record: null, reason: "file-required" });
});

it.each(["bibtex", "biblatex", "ris", "csl-json"] as const)(
  "requires original %s text and rejects the retired predecoded object shape",
  (format) => {
    expect(() =>
      bibliographyAdapter(format).decode({ legacy_decoded: [] }, 0),
    ).toThrow();
  },
);

it.each([
  {
    format: "bibtex" as const,
    key: "citation-key",
    source:
      "@article{citation-key,title={Synthetic title},doi={10.5555/adapter}}",
  },
  {
    format: "biblatex" as const,
    key: "citation-key",
    source:
      "@article{citation-key,title={Synthetic title},doi={10.5555/adapter}}",
  },
  {
    format: "ris" as const,
    key: "ris-local-id",
    source:
      "TY  - JOUR\nID  - ris-local-id\nTI  - Synthetic title\nDO  - 10.5555/adapter\nER  -\n",
  },
  {
    format: "csl-json" as const,
    key: "0",
    source:
      '[{"id":0,"type":"article-journal","title":"Synthetic title","DOI":"10.5555/adapter"}]',
  },
])(
  "converts $format deterministically with the existing codec and a separate source-local key",
  ({ format, key, source }) => {
    const adapter = bibliographyAdapter(format),
      first = adapter.decode(source, 7),
      second = adapter.decode(source, 7);
    expect(first).toEqual(second);
    expect(first.items[0]!.record!.external_id).toBe(key);
    const original = decodeBibliography(Buffer.from(source), format).items[0]!
      .observation!;
    expect(first.items[0]!.record!.metadata).toEqual(original.metadata);
    expect(first.items[0]!.record!.metadata.identifiers).toEqual([
      { namespace: "doi", value: "10.5555/adapter" },
    ]);
  },
);

it("preserves per-record rejection and stable fallback keys without installing a second format registry", () => {
  const source =
    '[{"title":"No source ID"},"invalid",{"id":"third","title":"Third"}]';
  const result = importAdapters().get("csl-json")!.decode(source, 3);
  expect(result.items.map((i) => i.record?.external_id ?? null)).toEqual([
    "3:0",
    null,
    "third",
  ]);
  expect(result.items[1]!.reason).toBe(
    decodeBibliography(Buffer.from(source), "csl-json").items[1]!.reason,
  );
  expect(result.groups).toEqual([]);
  expect(result.excluded).toEqual([]);
});

it.each(["bibtex", "biblatex"] as const)(
  "reads Zotero %s attachments, marks the first PDF preferred and keeps the rest as attachments",
  (format) => {
    const source = String.raw`@article{one,
      title = {Attachments},
      file = {Snapshot:files/123/page.html:text/html;Full Text PDF:files/123/Smith 2020.pdf:application/pdf;Another PDF:files/123/other.PDF:PDF}
    }`;
    const adapter = bibliographyAdapter(format),
      result = adapter.decode(source, 0),
      record = result.items[0]!.record!;
    expect(record.files).toEqual([
      {
        external_id: "files/123/page.html",
        file_name: "page.html",
        media_type: "text/html",
        preferred: false,
        size_bytes: null,
        sha256: null,
      },
      {
        external_id: "files/123/Smith 2020.pdf",
        file_name: "Smith 2020.pdf",
        media_type: "application/pdf",
        preferred: true,
        size_bytes: null,
        sha256: null,
      },
      {
        external_id: "files/123/other.PDF",
        file_name: "other.PDF",
        media_type: "application/pdf",
        preferred: false,
        size_bytes: null,
        sha256: null,
      },
    ]);
    expect(result.excluded).toEqual([]);
    expect(parseImportData({ records: [record] }).records[0]).toEqual(record);
    expect(adapter.decode(source, 0)).toEqual(result);
  },
);

it.each([
  { field: ":Smith2020.pdf:PDF", name: "Smith2020.pdf", id: "Smith2020.pdf" },
  { field: ":/Users/x/Documents/a.pdf:pdf", name: "a.pdf" },
  {
    field: String.raw`Full Text PDF:C\:\\Users\\Example\\a.pdf:application/pdf`,
    name: "a.pdf",
  },
  {
    field: String.raw`:C:\\Users\\Example\\a.pdf:PDF`,
    name: "a.pdf",
  },
  {
    field: String.raw`:\\\\server\\share\\a.pdf:PDF`,
    name: "a.pdf",
  },
  {
    field: String.raw`Full\: Text:files\\123\\A\; B\:C.pdf:application/pdf`,
    name: "A; B:C.pdf",
    id: "files/123/A; B:C.pdf",
  },
  {
    field: "Full Text PDF:files/123/byte-data:application/pdf",
    name: "byte-data",
    id: "files/123/byte-data",
  },
  {
    field: "Mismatch:files/123/a.PDF:text/html",
    name: "a.PDF",
    id: "files/123/a.PDF",
  },
])(
  "handles escaped BibTeX and JabRef/Mendeley files: $field",
  ({ field, name, id }) => {
    for (const format of ["bibtex", "biblatex"] as const) {
      const result = bibliographyAdapter(format).decode(
        `@article{one,title={Attached paper},file={${field}}}`,
        7,
      );
      expect(result.items[0]!.record!.files).toEqual([
        {
          external_id: id ?? `local-file:7:0:0:${name}`,
          file_name: name,
          media_type: "application/pdf",
          preferred: true,
          size_bytes: null,
          sha256: null,
        },
      ]);
      expect(result.excluded).toEqual([]);
    }
  },
);

it("uses each RIS L1 as a path and hides EndNote and absolute directories", () => {
  const source = [
    "TY  - JOUR",
    "ID  - endnote-paper",
    "TI  - EndNote attachment",
    "L1  - internal-pdf://123-private/EndNote%20Paper.pdf",
    "L1  - files/123/another.pdf",
    "L1  - files/123/note.txt",
    "ER  -",
    "TY  - JOUR",
    "TI  - Zotero attachment",
    "L1  - ../private/invalid.pdf",
    "L1  - files/456/a.pdf",
    "ER  -",
    "TY  - JOUR",
    "TI  - Windows attachment",
    String.raw`L1  - C:\Users\Example\EndNote Paper.pdf`,
    "ER  -",
    "TY  - JOUR",
    "TI  - File URI attachment",
    "L1  - file:///Users/Example/EndNote%20Paper.pdf",
    "ER  -",
  ].join("\n");
  const result = bibliographyAdapter("ris").decode(source, 2);
  expect(
    result.items.map((item) => item.record!.files[0]!.external_id),
  ).toEqual([
    "local-file:2:0:0:EndNote Paper.pdf",
    "files/456/a.pdf",
    "local-file:2:2:0:EndNote Paper.pdf",
    "local-file:2:3:0:EndNote Paper.pdf",
  ]);
  expect(result.items[0]!.record!.files).toEqual([
    {
      external_id: "local-file:2:0:0:EndNote Paper.pdf",
      file_name: "EndNote Paper.pdf",
      media_type: "application/pdf",
      preferred: true,
      size_bytes: null,
      sha256: null,
    },
    {
      external_id: "files/123/another.pdf",
      file_name: "another.pdf",
      media_type: "application/pdf",
      preferred: false,
      size_bytes: null,
      sha256: null,
    },
    {
      external_id: "files/123/note.txt",
      file_name: "note.txt",
      media_type: "text/plain",
      preferred: false,
      size_bytes: null,
      sha256: null,
    },
  ]);
  expect(result.items[0]!.record!.external_id).toBe("endnote-paper");
  expect(result.excluded).toEqual([
    { kind: "invalid-file-reference", count: 1 },
  ]);
  expect(JSON.stringify(result)).not.toMatch(/Users|Example|123-private/u);
  expect(
    parseImportData({ records: result.items.map((i) => i.record) }).records,
  ).toHaveLength(4);
});

it.each([
  "../private/escape.pdf",
  "files/../escape.pdf",
  "./escape.pdf",
  "internal-pdf://private/%2e%2e/escape.pdf",
  "internal-pdf://private/escape.pdf?credential=synthetic",
  "internal-pdf://private/escape.pdf%3fcredential=synthetic",
  "internal-pdf://private/%zz.pdf",
  "https://example.invalid/escape.pdf",
  "files/bad\u0000name.pdf",
  "files/bad\tname.pdf",
  "x".repeat(1025) + ".pdf",
  "files/",
])("counts an invalid attachment without losing the record: %j", (path) => {
  const result = bibliographyAdapter("bibtex").decode(
    `@article{one,title={Good metadata},file={Bad:${path}:application/pdf;Good:files/good.pdf:PDF}}`,
    0,
  );
  expect(result.items[0]!.reason).toBeNull();
  expect(result.items[0]!.record!.metadata.title).toBe("Good metadata");
  expect(result.items[0]!.record!.files[0]!.external_id).toBe("files/good.pdf");
  expect(result.excluded).toEqual([
    { kind: "invalid-file-reference", count: 1 },
  ]);
});

it("does not interpret nonstandard CSL JSON file or attachment fields", () => {
  const result = bibliographyAdapter("csl-json").decode(
    JSON.stringify({
      id: "one",
      title: "No standard attachment",
      file: "files/a.pdf",
      attachments: [{ path: "/Users/Example/a.pdf" }],
    }),
    0,
  );
  expect(result.items[0]!.record!.files).toEqual([]);
  expect(result.excluded).toEqual([]);
});

it("aligns every intake pathway across Web, Agent (MCP or skill script) and skills/sciretriever", () => {
  const repo = resolve(import.meta.dirname, "../../..");
  const read = (p: string) => readFileSync(join(repo, p), "utf8");
  const skillDoc = (f: string) => read(`skills/sciretriever/${f}`);
  const mcp = new Map(
    [...QUERY_TOOLS, ...MAINTENANCE_TOOLS].map((t) => [t.name, t]),
  );
  const webTabs = new Set<string>(INTAKE_TABS.map((t) => t.id));
  const webFormats = new Set<string>(IMPORT_FORMATS.map((f) => f.value));
  const adapters = importAdapters();
  const svcFormats = ImportSessionService.prototype.formats.call({ adapters });

  // Design exemptions (reason + source); new pathways must not enter without review.
  const EXEMPT: Record<string, { web?: string; agent?: string }> = {
    "zotero-api": { web: "Agent-owned import (Intake.tsx omits Zotero tab)" },
    "web-page": { agent: "Extension only (SKILL.md forbids emulation)" },
    records: {
      web: "Neutral HTTP batch protocol (not a Web tab)",
      agent: "Neutral HTTP batch protocol (import.md -> instructions)",
    },
  };

  // 1. Bibliography formats: adapter, Web IMPORT_FORMATS, MCP enum, and import.md.
  const bibProps = mcp.get("import_bibliography")!.inputSchema.properties;
  const bibEnum = new Set(
    (bibProps as { format: { enum: readonly string[] } }).format.enum,
  );
  const importMd = skillDoc("import.md");
  expect(webTabs.has("files")).toBe(true);
  expect(importMd).toContain("`file_text`");
  for (const f of INTAKE_BIBLIOGRAPHY_FORMATS) {
    expect(adapters.has(f), `adapter:${f}`).toBe(true);
    expect(webFormats.has(f), `web:${f}`).toBe(true);
    expect(bibEnum.has(f), `mcp:${f}`).toBe(true);
    expect(importMd, `skill:${f}`).toContain(f);
  }

  // 2. Remaining adapter/service formats + the 4 non-adapter pathways.
  // [web (tab id or file:<rel>:<tok>), agent (py:<script> or <tool[.field],...>), skill (<md>:<tok>)]
  const rows: Record<string, [string | null, string | null, string]> = {
    lookup: ["lookup", "add.lines", "import.md:`add`"],
    file: ["files", "py:import_files.py", "import.md:import_files.py"],
    "zotero-api": [
      null,
      "py:zotero_import.py",
      "source-zotero.md:zotero_import.py",
    ],
    "web-page": [
      "file:settings/Extension.tsx:/api/v1/intake/extension",
      null,
      "SKILL.md:浏览器扩展",
    ],
    records: [null, null, "import.md:/api/v1/intake/instructions"],
    topic: ["search", "discover_metadata", "use.md:discover_metadata"],
    citation: ["search", "discover_citations", "use.md:discover_citations"],
    from_reference: [
      "file:reader/pdf-link-services.ts:/api/library/add-from-reference",
      // An Agent lists the references, then adds them by their DOIs.
      "read.part,add.lines",
      "import.md:参考文献里加",
    ],
    supplement: [
      "file:library/OperationDialog.tsx:supplementPdf",
      "begin_pdf_upload,append_pdf_upload,supplement_pdf_upload,discard_pdf_upload",
      "import.md:supplement_pdf_upload",
    ],
  };
  const bibSet = new Set<string>(INTAKE_BIBLIOGRAPHY_FORMATS);
  const nonAdapter = ["topic", "citation", "from_reference", "supplement"];
  const all = new Set([
    ...[...adapters.keys(), ...svcFormats].filter((f) => !bibSet.has(f)),
    ...nonAdapter,
  ]);
  const coveredTabs = new Set(["files"]);
  for (const name of all) {
    const row = rows[name];
    expect(row, `unregistered pathway:${name}`).toBeDefined();
    const [web, agent, skill] = row!;
    if (!web) expect(EXEMPT[name]?.web, `web exempt:${name}`).toBeTruthy();
    else if (web.startsWith("file:")) {
      const [, rel, tok] = web.split(":");
      expect(read(`apps/web/src/app/features/${rel}`), `web:${name}`).toContain(
        tok,
      );
    } else {
      expect(webTabs.has(web), `web tab:${name}`).toBe(true);
      coveredTabs.add(web);
    }
    if (!agent)
      expect(EXEMPT[name]?.agent, `agent exempt:${name}`).toBeTruthy();
    else if (agent.startsWith("py:")) {
      const p = join(repo, `skills/sciretriever/scripts/${agent.slice(3)}`);
      expect(existsSync(p), `script:${name}`).toBe(true);
    } else {
      for (const spec of agent.split(",")) {
        const [tool, field] = spec.split(".");
        const def = mcp.get(tool!);
        expect(def, `mcp:${tool}`).toBeDefined();
        if (field)
          expect(def!.inputSchema.properties, `field:${spec}`).toHaveProperty(
            field,
          );
      }
    }
    const [md, tok] = skill.split(":");
    expect(skillDoc(md!), `skill:${name}`).toContain(tok);
  }
  for (const tab of INTAKE_TABS)
    expect(coveredTabs.has(tab.id), `unmapped tab:${tab.id}`).toBe(true);
});
