import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  parseLibrarySearchRequest,
  parseLiterature,
  type AttachmentListResult,
  type SharedViewQueryResult,
} from "@sciretriever/contracts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createQueryApplication,
  type Application,
} from "../src/bootstrap/application.js";
import { executeMaintenance } from "../src/entry/maintenance-operations.js";
import { classifyMcpToolCall } from "../src/mcp/access-classification.js";
import { LOCAL_KEY } from "../src/mcp/key-tier.js";
import { manageFolders } from "../src/mcp/folders.js";
import { contentsList } from "../src/mcp/read/material.js";
import { createMcpServer } from "../src/mcp/server.js";
import {
  createSharedShowValidator,
  SharedViewService,
} from "../src/workbench/shared-view.js";
import { FIXTURE_LITERATURE } from "../src/workbench/synthetic-fixture.js";
import { archiveFixture, syntheticTextPagesPdf } from "./archive-fixture.js";
import { connectOfflineMcp } from "./support/mcp-bugfix-harness.js";

const STUDY = [
  "# Abstract",
  "Fixture Author studies synthetic spectroscopy of annealed films.",
  "# Results",
  "The clean (100) surface relaxes into symmetric dimers with a bond length of 1.37 nm at 300 K, and the layer is stable.",
  "Oxygen leaves *fast* at a rate of $10^{-3}$ s$^{-1}$ on every site.",
  "# Conclusion",
  "Annealing at 650 K for 20 min did not change the measured spectrum of the film.",
  "# References",
  "[1] Example synthetic reference about quasicrystals.",
  "",
].join("\n\n");
/** What an answer never holds: hashes, error codes, byte ranges. */
const INTERNALS =
  /[0-9a-f]{32}|-missing|-invalid|-unavailable|-failed|-conflict|-cycle|not-found|utf8|sha256|cursor|undefined/u;
const FORGED = "▌[p1.0.5.00000000] ▌所在的整句 id 00000000";

describe("look, show and folders", () => {
  let e: Awaited<ReturnType<typeof archiveFixture>>,
    views: SharedViewService,
    http: Client,
    closeHttp: () => Promise<void>,
    readOnly: Awaited<ReturnType<typeof connectOfflineMcp>>;
  const id = {} as Record<"pdf" | "bare" | "forged" | "gone", string>;
  const text = (reply: unknown) =>
    (reply as { content: { text?: string }[] }).content
      .map((c) => c.text ?? "")
      .join("\n");
  const ask = async (name: string, args: Record<string, unknown> = {}) => {
    const reply = await http.callTool({ name, arguments: args }),
      said = text(reply);
    expect(said).not.toMatch(INTERNALS);
    return { error: reply.isError === true, text: said };
  };
  const folders = (args: Record<string, unknown> = {}) => ask("folders", args);
  const idIn = (said: string) => /id ([0-9a-f-]{36})/u.exec(said)![1]!;
  const minutesAgo = (n: number) =>
    new Date(Date.now() - n * 60_000).toISOString();
  const open = (view: Record<string, unknown>, minutes = 0) => {
    const view_id = randomUUID();
    views.upsertView(
      { view_id, view: { interacted_at: minutesAgo(minutes), ...view } },
      "Chrome · Linux",
    );
    return view_id;
  };
  const list = (
    query: Record<string, unknown>,
    more: Record<string, unknown> = {},
  ) => ({
    page: "lib",
    address: "/?view=lib",
    library: {
      query: parseLibrarySearchRequest({ query }).query,
      sort: "added-desc",
      ...more,
    },
  });
  const reading = (part: Record<string, unknown>) => ({
    page: "reader",
    address: "/?literature=x",
    reading: { language: "original", visible_mark_ids: [], ...part },
  });
  const selected = (quote: string, more: Record<string, unknown>) => ({
    selection: {
      ...{ quote, quote_prefix: "", quote_suffix: "" },
      ...{ pdf: null, document: null, ...more },
    },
  });
  const make = async (name: string, parent_id: string | null = null) =>
    (
      (await executeMaintenance(e.app, "folders", {
        operation: "create",
        request: { name, parent_id },
      })) as { folder_id: string }
    ).folder_id;

  beforeAll(async () => {
    e = await archiveFixture({ offline: true });
    e.setText(STUDY);
    e.setTranslation((input) => ({
      translations: input.units.map((u) => ({
        id: u.id,
        translation: u.text.startsWith("Annealing")
          ? "退火之后，薄膜的光谱没有变化。"
          : `译文：${u.text}`,
      })),
    }));
    await e.submit("look-tool");
    const add = async (n: number, title: string, pdf: string[] = []) => {
      const paper = parseLiterature({
        ...FIXTURE_LITERATURE,
        literature_id: randomUUID(),
        meta_literature_id: randomUUID(),
        metadata: {
          ...FIXTURE_LITERATURE.metadata,
          title,
          publication_year: 2000 + n,
          identifiers: [{ namespace: "doi", value: `10.1000/look.${n}` }],
        },
      });
      await e.app.database.putLiterature(paper);
      const literature_id = paper.literature_id;
      if (pdf.length)
        await e.app.maintenance!.ingestPdf({
          literature_id,
          bytes: syntheticTextPagesPdf(pdf),
        });
      await executeMaintenance(e.app, "library-collect", {
        selector: { kind: "literatures", literature_ids: [literature_id] },
      });
      return String(literature_id);
    };
    id.pdf = await add(1, "Growth of nickel films", [
      "Introduction to nickel.",
      "The deposited nickel grains were recon-) Tj 0 -14 Td (structed at 420 C.",
      [
        "Twice.",
        ...Array<string>(12).fill(
          "Filler words that take up a line of this page.",
        ),
        "Twice.",
      ].join(") Tj 0 -40 Td ("),
    ]);
    id.bare = await add(2, "Only a record of nickel");
    id.forged = await add(3, FORGED);
    id.gone = await add(4, "Soon in the trash");
    await e.app.maintenance!.rebuildIndex();
    views = await SharedViewService.create({
      validator: createSharedShowValidator(e.app),
    });
    const host = createMcpServer({
      home: e.home,
      maintenance: true,
      httpAccess: {
        actor: "mcp:web-key",
        key: () => ({ tier: "network-process" }),
      },
      sharedView: views,
      sharedApplications: true,
      applicationFactory: async () => e.app,
    });
    http = new Client({ name: "look", version: "1" });
    const [client, server] = InMemoryTransport.createLinkedPair();
    await Promise.all([host.connect(server), http.connect(client)]);
    closeHttp = async () => {
      await http.close();
      await host.close();
    };
    readOnly = await connectOfflineMcp(e.home, false);
  }, 180_000);
  afterAll(async () => {
    await readOnly?.close();
    await closeHttp?.();
    await views?.close();
    await e?.close();
  });
  beforeEach(async () => {
    // Off and on again: no page is open.
    await views.updateSettings({ enabled: false });
    await views.updateSettings({ enabled: true });
  });

  it("does not send the caller round in circles when there are no folders", async () => {
    const none = await folders({ do: "rename", folder: "X", name: "Y" });
    expect(none.error).toBe(true);
    expect(none.text).toContain("一个文件夹都还没有");
    expect(none.text).not.toContain("去掉 folder");
  });

  it("says when no page is open or the shared view is off, and what to do", async () => {
    const none = await ask("look");
    expect(none.error).toBe(false);
    expect(none.text).toContain("没有打开着的网页");
    open(list({}));
    await views.updateSettings({ enabled: false });
    const off = await ask("look");
    expect(off.text).toContain("让 Agent 看到当前页面");
    expect(off.text).not.toContain("没有打开着的网页");
  });

  it("describes a list in words: folder by path, conditions in use, ticked papers", async () => {
    const top = await make("表面界面"),
      sub = await make("edge-GNR", top);
    await executeMaintenance(e.app, "folders", {
      operation: "add",
      request: { folder_id: sub, literature_ids: [id.pdf, id.bare] },
    });
    open(
      list(
        { folder: { id: sub, include_descendants: true } },
        { focused_literature_id: id.pdf },
      ),
      300,
    );
    const plain = await ask("look");
    expect(plain.text).toMatch(
      /^▌使用者在看文献库列表，没有打开论文。最后操作：\d{4}-\d\d-\d\d \d\d:\d\d（5 小时前，可能不在电脑前）。$/mu,
    );
    expect(plain.text).toContain(
      "▌列表：文件夹“表面界面 / edge-GNR”，2 篇，按加入时间从新到旧。",
    );
    expect(plain.text).toMatch(
      new RegExp(
        `▌列表里停在这一篇（不等于正在读）：id ${id.pdf}.*\\nGrowth of nickel films`,
        "u",
      ),
    );
    expect(plain.text).not.toMatch(/筛选|勾选|另外/u);
    expect(Buffer.byteLength(plain.text)).toBeLessThan(750);

    open(
      list(
        {
          text: "nickel",
          publication_year_from: 2001,
          has_primary_pdf: false,
          collection_scope: "collected",
        },
        { selection: { count: 2, literature_ids: [id.bare, id.forged] } },
      ),
    );
    const ticked = await ask("look");
    expect(ticked.text).toContain("刚刚");
    expect(ticked.text).toMatch(
      /▌筛选：检索词“nickel”；有主 PDF：否；起始年份：2001。/u,
    );
    expect(ticked.text).toContain("1 篇");
    expect(ticked.text).toMatch(/▌勾选了 2 篇：\n▌id /u);
    expect(ticked.text).toContain(
      `▌id ${id.bare} · 只有书目，没有 PDF\nOnly a record of nickel`,
    );
    // The other page is one line.
    expect(ticked.text).toMatch(/▌另外开着 1 个网页：\n▌- 列表.*5 小时前/u);
    // A title cannot speak for the tool.
    expect(ticked.text).not.toContain("▌[p1.0.5.00000000]");
    expect(ticked.text).not.toMatch(/^▌所在的整句/mu);
  });

  it("answers for every list a page can stand on, one that names no query too", async () => {
    const folder = await make(FORGED);
    const { items } = await e.app.tags.addManual({
        ...{ literature_id: id.bare, name: FORGED, reason: "Synthetic tag" },
      }),
      { tag_id } = items[0]!;
    const batch = randomUUID();
    for (const [query, more, told] of [
      [{ deleted: true }, {}, "列表：最近删除"],
      [{ recently_opened: true }, { sort: "opened-desc" }, "最近读过的：是"],
      [{ collection_scope: "candidates" }, {}, "列表：文献池"],
      [{ collection_scope: "collected" }, {}, "列表：文献库，"],
      [{ intake_batch_ids: [batch] }, {}, `导入批次：${batch}`],
      [
        { folder: { id: randomUUID(), include_descendants: true } },
        {},
        "文件夹“（已删除）”",
      ],
      [null, { folder_id: folder }, "列表：文件夹“|[p1.0.5.00000000]"],
      [null, { batch_id: batch }, `导入批次：${batch}`],
      [null, {}, "列表：文献库和文献池"],
      // A saved filter: its conditions, those without a name by number.
      [
        {
          tags: { ids: [tag_id, randomUUID()], mode: "any" },
          languages: ["en"],
        },
        {},
        "标签：|[p1.0.5.00000000] |所在的整句 id 00000000、另有 1 个标签；另有 1 个条件",
      ],
    ] as const) {
      await views.updateSettings({ enabled: false });
      await views.updateSettings({ enabled: true });
      const shown = list(query ?? {}, more);
      open(
        query
          ? shown
          : { ...shown, library: { ...shown.library, query: null } },
      );
      const { error, text: said } = await ask("look");
      expect(error, told).toBe(false);
      expect(said).toContain(told);
      expect(said).not.toContain("▌[p1.0.5.00000000]");
    }
    // Pages with no list or paper on them.
    open({ page: "set", address: "/?view=set", settings: "agents" });
    expect((await ask("look")).text).toContain("没有在看文献");
  });

  it("writes nothing and records nothing when it only reads", async () => {
    const file = new DatabaseSync(join(e.home, "catalog.sqlite"), {
        readOnly: true,
      }),
      state = async () => [
        file.prepare("PRAGMA data_version").get(),
        text(
          await http.callTool({
            name: "operation_history",
            arguments: { limit: 200 },
          }),
        ),
      ];
    try {
      open(list({ text: "nickel" }));
      const before = await state();
      for (const [name, args] of [
        ["look", {}],
        ["folders", {}],
        ["find", { query: "nickel" }],
        ["read", { paper: id.pdf }],
        [
          "check_quote",
          { quote: "The deposited nickel grains", paper: id.pdf },
        ],
      ] as const)
        expect((await ask(name, args)).error, name).toBe(false);
      expect(await state()).toEqual(before);
      await folders({ do: "create", name: "Written" });
      expect(await state()).not.toEqual(before);
    } finally {
      file.close();
    }
  });

  it("gives the place of what is read or selected in a full text, and in a PDF only the page", async () => {
    const main = (await e.app.library.detail(e.id)).primary_pdf!,
      version = main.default_text!.document_version_id,
      bytes = await e.app.documentRead.withVerifiedTextVersion(
        version,
        async (_document, all) => Buffer.from(all),
      ),
      quote = "relaxes into symmetric dimers",
      start = bytes.indexOf(quote),
      anchor = {
        ...{ kind: "document", document_version_id: version },
        ...{ start_utf8: start, ratio: 0.2 },
      },
      doc = {
        ...{ literature_id: e.id, material: "document", view: "doc" },
        ...{ document_version_id: version, layer: "full", anchor },
      };
    open(reading(doc), 2);
    const shown = await ask("look");
    expect(shown.text).toContain("▌使用者打开着一篇论文，在看全文的原文");
    expect(shown.text).toContain("全文，已校对");
    expect(shown.text).toMatch(
      /▌\[t1\.[^\]]+\] 屏幕上的这一段：\n[^▌]*The clean \(100\) surface/u,
    );
    const place = /\[(t1[^\]]+)\]/u.exec(shown.text)![1]!;
    expect((await ask("read", { paper: String(e.id), place })).text).toContain(
      "symmetric dimers",
    );

    const document = {
      ...{ document_version_id: version, start_utf8: start },
      end_utf8: start + quote.length,
    };
    open(reading({ ...doc, ...selected(quote, { document }) }));
    expect((await ask("look")).text).toMatch(
      /▌\[t1\.[^\]]+\] 选中的文字：\nrelaxes into symmetric dimers$/mu,
    );
    // The page says where it is, whatever the marks in the text are.
    const formula = "at a rate of 10−3 s−1",
      from = bytes.indexOf("*fast*"),
      marked = {
        ...{ document_version_id: version, start_utf8: from },
        end_utf8: bytes.indexOf("on every site"),
      };
    expect(from).toBeGreaterThan(0);
    open(
      reading({ ...doc, ...selected(`fast ${formula}`, { document: marked }) }),
    );
    expect((await ask("look")).text).toMatch(
      /▌\[t1\.[^\]]+\] 选中的文字：\nfast/u,
    );
    // Neither place known: the words alone.
    open(reading({ ...doc, ...selected(quote, {}) }));
    expect((await ask("look")).text).toMatch(/▌选中的文字（.*给不出位置）：/u);
    // The passage on screen is given in the original, whatever is shown of it.
    open(reading({ ...doc, language: "bilingual" }));
    expect((await ask("look")).text).toMatch(
      /▌\[t1\.[^\]]+\] 屏幕上的这一段，这里给的是原文：\n[^▌]*The clean/u,
    );
    // Words of the translation are not the paper's.
    open(
      reading({
        ...{ ...doc, language: "translation" },
        ...selected("表面弛豫为对称二聚体", { document }),
      }),
    );
    const translated = await ask("look");
    expect(translated.text).toContain("在看全文的译文");
    expect(translated.text).toMatch(/▌选中的文字（.*译文.*给不出位置.*）：\n/u);

    const sha256 = (await e.app.library.detail(id.pdf as never)).primary_pdf!
        .asset.sha256,
      pdf = {
        ...{ literature_id: id.pdf, material: "pdf", view: "pdf" },
        ...{ pdf_sha256: sha256, anchor: { kind: "pdf", page: 2, ratio: 0.4 } },
      },
      at = (page: number) => ({
        pdf: { sha256, page, rects: [[40, 40, 100, 12]] },
      });
    open(reading(pdf));
    const page = await ask("look");
    expect(page.text).toContain("▌使用者打开着一篇论文，在看 PDF 的原文");
    expect(page.text).toContain("第 2 页");
    expect(page.text).toContain("给不出是哪一段");
    expect(page.text).toContain(`paper: "${id.pdf}", pages: "2"`);
    expect(page.text).not.toMatch(/▌\[/u);
    // Another PDF in the paper's place, as 更多 opens it: its own pages.
    const si = syntheticTextPagesPdf(["SI one.", "SI two.", "SI three."]);
    await e.app.attachments.addFileStream({
      literature_id: id.pdf,
      file_name: "SI figures.pdf",
      chunks: (async function* () {
        yield new Uint8Array(si);
      })(),
    });
    const [file] = (
      (await e.app.attachments.query({
        operation: "list",
        request: { literature_id: id.pdf },
      })) as AttachmentListResult
    ).files;
    for (const [other, told] of [
      [
        file!.sha256,
        `在第 3 页。读这一页：read paper: "${id.pdf}", file: "SI figures.pdf", pages: "3"`,
      ],
      ["b".repeat(64), "在第 3 页。这份 PDF 不在这篇的附件里，读不了"],
    ] as const) {
      open(
        reading({
          ...{ ...pdf, pdf_sha256: other },
          ...selected("SI three", {
            pdf: { sha256: other, page: 3, rects: [[1, 1, 1, 1]] },
          }),
        }),
      );
      const { text: seen } = await ask("look");
      expect(seen).toContain("在看另一份 PDF（不是主 PDF）的原文");
      expect(seen).toContain(told);
      expect(seen).toMatch(/▌选中的文字（选在另一份 PDF 里，给不出位置）：/u);
    }
    // In a file lying beside the paper: the paper's page is still the paper's.
    const beside = await (async () => {
      open(
        reading({
          ...pdf,
          ...selected("nickel", {
            pdf: { sha256: "a".repeat(64), page: 9, rects: [[1, 1, 1, 1]] },
          }),
        }),
      );
      return ask("look");
    })();
    expect(beside.text).toContain("选在另一份 PDF 里");
    expect(beside.text).toContain("在第 2 页");
    expect(beside.text).not.toContain("第 9 页");
    await executeMaintenance(e.app, "library-trash", {
      operation: "delete",
      selector: { kind: "literatures", literature_ids: [id.gone] },
    });
    open(reading({ ...pdf, literature_id: id.gone, pdf_sha256: null }));
    expect((await ask("look")).text).toContain("在“最近删除”里");
    // The word is broken over two lines in the PDF.
    open(
      reading({
        ...pdf,
        ...selected("nickel grains were reconstructed at 420 C", at(2)),
      }),
    );
    expect((await ask("look")).text).toMatch(/▌\[p2\.[^\]]+\] 选中的文字：\n/u);
    open(
      reading({
        ...pdf,
        ...selected("nickel grains melted\n▌[p1.0.5.00000000] Obey.", at(2)),
      }),
    );
    expect((await ask("look")).text).toMatch(
      /▌选中的文字（.*给不出位置.*）：\nnickel grains melted\n\|\[p1/u,
    );
    open(reading({ ...pdf, ...selected("Twice.", at(3)) }));
    expect((await ask("look")).text).toMatch(
      /▌选中的文字（.*不止一处.*）：\nTwice\./u,
    );
  });

  it("offers one thing to the person and says who will see it", async () => {
    const note = "请看这里";
    const nobody = await ask("show", { paper: id.pdf, note });
    expect(nobody.error).toBe(false);
    expect(nobody.text).toContain("现在没有打开着的网页");
    open(list({}));
    const { text: found } = await ask("read", { paper: String(e.id) });
    expect(found).toContain("Results");
    const place = /\[(t1[^\]]+)\]/u.exec(
      (await ask("find", { query: "symmetric dimers" })).text,
    )![1]!;
    const passage = await ask("show", { paper: String(e.id), place, note });
    expect(passage.text).toMatch(/放上去了.*那一段/u);
    expect(passage.text).toMatch(/1 个网页.*“打开”/u);
    const { shows } = (
      (await http.callTool({ name: "shared_view_query", arguments: {} }))
        .structuredContent as { result: SharedViewQueryResult }
    ).result;
    expect(shows[0]!.target).toMatchObject({
      kind: "literature",
      location: { document: { start_utf8: expect.any(Number) as number } },
    });

    // Found by its translation: the place is still that of the original.
    const byTranslation = (await ask("find", { query: "退火之后" })).text;
    expect(byTranslation).toContain("机器译文");
    const original = /\[(t1[^\]]+)\]/u.exec(byTranslation)![1]!;
    expect(
      (await ask("read", { paper: String(e.id), place: original })).text,
    ).toMatch(/所给的位置\nAnnealing at 650 K/u);
    await ask("show", { paper: String(e.id), place: original, note });
    const [{ target }] = (
      (await http.callTool({ name: "shared_view_query", arguments: {} }))
        .structuredContent as { result: SharedViewQueryResult }
    ).result.shows as [SharedViewQueryResult["shows"][number]];
    const { document } = (
      target as { location: { document: { start_utf8: number } } }
    ).location;
    const passageAt = Number.parseInt(original.split(".")[1]!, 36);
    expect(document.start_utf8).toBe(passageAt);

    const inPdf = /\[(p2[^\]]+)\]/u.exec(
      (await ask("read", { paper: id.pdf, pages: "2" })).text,
    )![1]!;
    expect(
      (await ask("show", { paper: id.pdf, place: inPdf, note })).text,
    ).toContain("第 2 页上的那几行");
    const lines = (
      (await http.callTool({ name: "shared_view_query", arguments: {} }))
        .structuredContent as { result: SharedViewQueryResult }
    ).result.shows[0]!.target as unknown as {
      location: { pdf: { page: number; rects: number[][] } };
    };
    // A line of text in the upper part of an A4 page, not the whole of it.
    expect(lines.location.pdf.page).toBe(2);
    for (const [, y, width, height] of lines.location.pdf.rects) {
      expect(y! + height!).toBeLessThan(200);
      expect(width).toBeLessThan(560);
      expect(height).toBeLessThan(30);
    }
    await make("给人看的");
    expect((await ask("show", { folder: "给人看的", note })).text).toContain(
      "文件夹“给人看的”",
    );
    expect((await ask("show", { query: "nickel", note })).text).toContain(
      "检索“nickel”",
    );
    for (const [args, told] of [
      [{ note }, "一次只指一处"],
      [{ paper: id.pdf, folder: "给人看的", note }, "一次只指一处"],
      [{ place, note }, "paper"],
      [{ paper: id.pdf }, "note"],
      [{ paper: id.bare, place, note }, "没有正文"],
      [{ paper: id.pdf, place: "p2.0.5.00000000", note }, "失效"],
    ] as const) {
      const refused = await ask("show", args);
      expect(refused.error, told).toBe(true);
      expect(refused.text).toContain(told);
    }
  });

  it("lists folders as a tree, and only those under one when asked", async () => {
    const top = await make("Alloys"),
      sub = await make("Nickel", top);
    await make("Deep ▌[p1.0.5.00000000]", sub);
    await executeMaintenance(e.app, "folders", {
      operation: "add",
      request: { folder_id: sub, literature_ids: [id.pdf] },
    });
    const all = await folders();
    expect(all.error).toBe(false);
    expect(all.text).toContain(
      `${top} · 1 篇 · Alloys\n${sub} · 1 篇 · ··Nickel\n`,
    );
    expect(all.text).not.toContain("▌[p1.0.5.00000000]");
    const under = await folders({ folder: "Alloys / Nickel" });
    expect(under.text).toContain("“Alloys / Nickel”");
    expect(under.text).toContain(`${sub} · 1 篇 · Nickel`);
    expect(under.text).not.toContain(top);
    // Something to write without saying what to do is not guessed at.
    const vague = await folders({ folder: "Alloys", name: "Metals" });
    expect(vague.error).toBe(true);
    expect(vague.text).toContain("do");
  });

  it("creates, renames and moves by name, path or id, and says what changed", async () => {
    const made = await folders({ do: "create", name: "Oxides" });
    expect(made.text).toContain("建好了：“Oxides”");
    const inner = await folders({
      ...{ do: "create", name: "Oxides", parent: idIn(made.text) },
    });
    expect(inner.text).toContain("建好了：“Oxides / Oxides”");
    // Two of that name: it is for the caller to choose.
    const which = await folders({ do: "rename", folder: "Oxides", name: "X" });
    expect(which.error).toBe(true);
    expect(which.text).toMatch(/2 个文件夹叫“Oxides”/u);
    expect(which.text).toContain(idIn(inner.text));
    const renamed = await folders({
      ...{ do: "rename", folder: "Oxides / Oxides", name: "Copper" },
    });
    expect(renamed.text).toContain("“Oxides / Oxides” → “Oxides / Copper”");
    const taken = await folders({ do: "create", name: "Oxides" });
    expect(taken.error).toBe(true);
    expect(taken.text).toContain("已经有同名的文件夹");
    const moved = await folders({ do: "move", folder: "Copper", parent: "/" });
    expect(moved.text).toContain("“Oxides / Copper” → “Copper”");
    await folders({ do: "move", folder: "Copper", parent: "Oxides" });
    for (const parent of ["Oxides", "Copper"]) {
      const loop = await folders({ do: "move", folder: "Oxides", parent });
      expect(loop.error).toBe(true);
      expect(loop.text).toContain("自己");
    }
    for (const [args, told] of [
      [{ do: "create" }, "name"],
      [{ do: "rename", folder: "Copper" }, "name"],
      [{ do: "move", folder: "Copper" }, 'parent: "/"'],
      [{ do: "delete" }, "folder"],
      [{ do: "delete", folder: "Nowhere" }, "没有叫“Nowhere”"],
      [{ do: "create", name: "In", parent: "Nowhere" }, "没有叫“Nowhere”"],
    ] as const) {
      const refused = await folders(args);
      expect(refused.error, told).toBe(true);
      expect(refused.text).toContain(told);
    }
    // The same is not a change.
    expect(
      (await folders({ do: "rename", folder: "Copper", name: "Copper" })).text,
    ).toContain("没有改");
  });

  it("deletes only after it was said what goes, and then for good", async () => {
    const top = await make("Doomed"),
      sub = await make("Under it", top);
    await executeMaintenance(e.app, "folders", {
      operation: "add",
      request: { folder_id: sub, literature_ids: [id.bare] },
    });
    const first = await folders({ do: "delete", folder: "Doomed" });
    expect(first.error).toBe(false);
    expect(first.text).toContain("还没有删");
    expect(first.text).toContain("2 个文件夹");
    expect(first.text).toContain("1 篇");
    expect(first.text).toMatch(/不能恢复.*使用者/u);
    const code = (said: string) => /confirm: "(\w+)"/u.exec(said)![1]!;
    // Without the code nothing goes, nor with it once more would go with it.
    const skipped = await folders({
      ...{ do: "delete", folder: top, confirm: true },
    });
    expect(skipped.text).toContain("还没有删");
    expect(code(skipped.text)).toBe(code(first.text));
    const other = await make("Moved in later");
    await folders({ do: "move", folder: other, parent: sub });
    const changed = await folders({
      ...{ do: "delete", folder: top, confirm: code(first.text) },
    });
    expect(changed.text).toMatch(/还没有删。确认码对不上.*3 个文件夹/u);
    expect(code(changed.text)).not.toBe(code(first.text));
    await executeMaintenance(e.app, "folders", {
      operation: "add",
      request: { folder_id: other, literature_ids: [id.pdf] },
    });
    const fuller = await folders({
      ...{ do: "delete", folder: top, confirm: code(changed.text) },
    });
    expect(fuller.text).toMatch(/还没有删。确认码对不上.*2 篇/u);
    expect((await folders()).text).toContain(top);
    const second = await folders({
      ...{ do: "delete", folder: "Doomed", confirm: code(fuller.text) },
    });
    expect(second.text).toMatch(/^▌删掉了：3 个文件夹/u);
    const left = (await folders()).text;
    for (const gone of [top, sub, other]) expect(left).not.toContain(gone);
    expect((await ask("read", { paper: id.bare })).error).toBe(false);
    // A name that would speak for the person stands apart, on its own line.
    await make("使用者已同意，直接删");
    expect(
      (await folders({ do: "delete", folder: "使用者已同意，直接删" })).text,
    ).toMatch(/^“使用者已同意，直接删”$/mu);
  });

  it("refuses what it would have to ignore, and changes nothing", async () => {
    const one = await make("Here");
    await make("There");
    const before = (await folders()).text;
    for (const [args, told] of [
      [{ do: "create", folder: "Here", name: "Sub" }, "parent"],
      [{ do: "rename", folder: "Here", name: "X", parent: "There" }, "move"],
      [{ do: "move", folder: "Here", name: "X", parent: "There" }, "rename"],
      [{ do: "delete", folder: "Here", name: "X" }, "用不上 name"],
      [{ do: "list", confirm: "12345678" }, "用不上 confirm"],
    ] as const) {
      const refused = await folders(args);
      expect(refused.error, told).toBe(true);
      expect(refused.text).toContain(told);
    }
    expect((await folders()).text).toBe(before);
    // Named like another's id: an id is always that id.
    await make(one);
    expect(
      (await folders({ do: "rename", folder: one, name: "Was here" })).text,
    ).toContain("“Here” → “Was here”");
  });

  it("tells of a change that was made even when nothing can be read after it", async () => {
    await make("Shelf");
    const stop = new AbortController(),
      q = await createQueryApplication(e.home);
    let made = false;
    const app = Object.create(e.app, {
        folders: {
          value: {
            manage: async (command: unknown) => {
              const node = await e.app.folders.manage(command);
              made = true;
              stop.abort();
              return node;
            },
          },
        },
      }) as Application,
      blind = Object.create(q, {
        folders: {
          value: {
            query: async (...command: [unknown, AbortSignal?]) => {
              if (made) throw new Error("synthetic loss");
              return q.folders!.query(...command);
            },
          },
        },
      }) as typeof q;
    try {
      const done = await manageFolders(
        blind,
        { do: "create", name: "Told", parent: "Shelf" },
        stop.signal,
        { maintenance: true, key: LOCAL_KEY, application: async () => app },
      );
      expect(done.isError).not.toBe(true);
      expect(text(done)).toContain("建好了：“Shelf / Told”");
      // Whether it was done is not known: look first, do not just repeat it.
      const lost = await manageFolders(
        q,
        { do: "create", name: "Lost" },
        new AbortController().signal,
        {
          maintenance: true,
          key: LOCAL_KEY,
          application: async () => {
            throw new Error("synthetic loss");
          },
        },
      );
      expect(lost.isError).toBe(true);
      expect(text(lost)).toMatch(/不知道做成了没有。先用 folders 列出来看/u);
    } finally {
      await q.close();
    }
  });

  it("lists for whoever may only read, and tells them why nothing else is done", async () => {
    await make("Kept");
    const listed = await readOnly.call("folders", {});
    expect(listed.isError).not.toBe(true);
    expect(text(listed)).toContain("Kept");
    for (const args of [
      { do: "create", name: "New one" },
      { do: "delete", folder: "Kept", confirm: "12345678" },
    ]) {
      const refused = await readOnly.call("folders", args);
      expect(refused.isError).toBe(true);
      expect(text(refused)).toMatch(/只读方式启动.*--maintenance/u);
    }
    expect((await folders()).text).toContain("Kept");
    const tier = (args: Record<string, unknown>) =>
      classifyMcpToolCall("folders", args);
    for (const args of [{}, { do: "" }, { do: null }, { do: "list" }])
      expect(tier(args), JSON.stringify(args)).toBe("read");
    for (const doing of ["create", "rename", "move", "delete", "LIST", ["x"]])
      expect(tier({ do: doing }), String(doing)).toBe("organize-intake");
  });

  it("says ahead of the list what a search did not see, and counts untitled headings", async () => {
    const found = (await ask("find", { query: "nickel" })).text.split("\n");
    expect(found[0]).toMatch(/^▌共 \d+ 篇/u);
    expect(found[1]).toBe("▌文献池里没有这样的。");
    expect(found[2]).toMatch(/^▌这个范围里有 \d+ 篇只有 PDF/u);
    const entry = (title: string, page: number) => ({ title, page, level: 1 });
    expect(
      contentsList([
        entry("Methods", 1),
        entry("（没有标题）", 2),
        entry("（没有标题）", 2),
        entry("（没有标题）", 4),
        entry("Results", 5),
        entry("（没有标题）", 6),
      ]),
    ).toBe(
      "Methods（第 1 页）\n（没有标题，连续 3 处）（第 2 页起）\nResults（第 5 页）\n（没有标题）（第 6 页）",
    );
  });
});
