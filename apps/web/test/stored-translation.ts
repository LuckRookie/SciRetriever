import type { Page, Route } from "playwright";
import type { DocumentTranslationState } from "@sciretriever/contracts";

/** Segment kinds archiving translates (technical 04 §9.2); the rest stay as they are. */
const TRANSLATABLE = new Set([
  "heading",
  "text",
  "caption",
  "list",
  "footnote",
]);
interface Segment {
  segment_id: string;
  kind: string;
}
/**
 * The service's own answer, read whole. Null when the page closed meanwhile,
 * while the request was held or its answer read: nobody waits for it then.
 */
const answerOf = (route: Route, options?: Parameters<Route["fetch"]>[0]) =>
  route
    .fetch(options)
    .then(async (response) => ({
      response,
      value: response.ok() ? await response.json() : {},
    }))
    .catch(() => null);
/**
 * The reader's stored translation on served replies (ADR 0068), the way
 * `draft-doubts.ts` makes a draft doubtful: `describe` says the state asked
 * for, `document-translation` gives every translatable segment its own unit —
 * the text unit `missing` left untranslated in a partial one — and `slice`
 * with `text` rebuilds the original's text with a mark of its reading. The
 * PDF's 对照翻译 replies carry the same state. Change `state` and reload to
 * read another case.
 */
export async function storedTranslation(
  page: Page,
  options: {
    state: DocumentTranslationState;
    missing?: number;
    /** What the paragraphs say, in their order; the fixture's own past them. */
    words?: readonly string[];
  } = {
    state: "partial",
  },
) {
  const fake = {
    /**
     * Being translated right now (ADR 0089): the first `done` of `units`
     * paragraphs are; null once it is not.
     */
    live: null as { done: number; units: number } | null,
    /** The text level it was translated from, on servers that say it. */
    from: null as "draft" | "proofread" | null,
    state: options.state,
    language: "zh-Hans" as const,
    /** The `text` of each translated `slice` asked for. */
    slices: [] as string[],
  };
  const segments: Segment[] = [];
  let reading: unknown = null;
  const units = () => {
    let texts = 0;
    return segments
      .filter((s) => TRANSLATABLE.has(s.kind))
      .map((s, i) => {
        const text = s.kind === "text" ? texts++ : -1;
        const missing = fake.live
          ? i >= fake.live.done
          : fake.state === "partial" && text === (options.missing ?? 1);
        return {
          unit_id: s.segment_id,
          segment_ids: [s.segment_id],
          translation:
            fake.state === "same-language" || missing
              ? null
              : (options.words?.[i] ??
                (s.kind === "heading"
                  ? `标题译文 ${i}`
                  : `段落译文 ${i}：在给定条件下测得的数值及其不确定度。`)),
        };
      });
  };
  /** The marks a reply carries besides its state (technical 04 §9.11). */
  const origin = () => ({
    ...(fake.live ? { in_progress: true } : {}),
    ...(fake.from && fake.state !== "none" && fake.state !== "stale"
      ? { source_level: fake.from }
      : {}),
  });
  const listed = () =>
    fake.state === "none" || fake.state === "stale" ? [] : units();
  await page.route(
    (url) => url.pathname === "/api/v1/query/document-segments",
    async (route) => {
      const answer = await answerOf(route);
      if (!answer) return;
      const { response, value } = answer;
      for (const s of value.result.segments as Segment[])
        if (!segments.some((x) => x.segment_id === s.segment_id))
          segments.push({ segment_id: s.segment_id, kind: s.kind });
      await route.fulfill({ response, json: value });
    },
  );
  await page.route(
    (url) => url.pathname === "/api/v1/query/document-describe",
    async (route) => {
      const answer = await answerOf(route);
      if (!answer) return;
      const { response, value } = answer;
      reading = value.result.document;
      const all = units();
      // ADR 0072: the language asked for; this paper has only `fake.language`.
      const asked =
        (
          route.request().postDataJSON() as {
            request: { target_language?: string };
          }
        ).request.target_language ?? fake.language;
      const has = asked === fake.language;
      value.result.translation = {
        target_language: asked,
        state: has ? fake.state : "none",
        units: fake.live?.units ?? all.length,
        translated: !has
          ? 0
          : (fake.live?.done ??
            listed().filter((u) => u.translation !== null).length),
        ...(has ? origin() : {}),
      };
      if ("translation_languages" in value.result)
        value.result.translation_languages =
          fake.state === "complete" ||
          fake.state === "partial" ||
          fake.state === "same-language"
            ? [fake.language]
            : [];
      await route.fulfill({ response, json: value });
    },
  );
  await page.route(
    (url) => url.pathname === "/api/v1/query/document-translation",
    async (route) => {
      const asked =
        (
          route.request().postDataJSON() as {
            request: { target_language?: string };
          }
        ).request.target_language ?? fake.language;
      const has = asked === fake.language;
      const list = has
        ? listed()
        : units().map((u) => ({ ...u, translation: null }));
      await route.fulfill({
        json: {
          protocol_version: 1,
          result: {
            document: reading,
            machine_translation: true,
            target_language: asked,
            state: has ? fake.state : "none",
            ...(has ? origin() : {}),
            units: list,
            total: list.length,
            next_cursor: null,
          },
        },
      });
    },
  );
  await page.route(
    (url) => url.pathname === "/api/v1/query/document-slice",
    async (route) => {
      const body = route.request().postDataJSON() as {
        request: { text?: string };
      };
      const text = body.request.text;
      if (!text || text === "original") return route.continue();
      fake.slices.push(text);
      delete body.request.text;
      const answer = await answerOf(route, { postData: JSON.stringify(body) });
      if (!answer) return;
      const { response, value } = answer;
      const original = value.result.text as string;
      value.result.text =
        text === "translation"
          ? `机器译文\n\n${original}`
          : `${original}\n\n机器译文对照`;
      value.result.machine_translation = true;
      value.result.target_language = fake.language;
      value.result.untranslated_units = 1;
      // Machine translation is never evidence (technical 04 §9.6).
      value.result.evidence = [];
      await route.fulfill({ response, json: value });
    },
  );
  // The PDF's pages: the service's own reply where it has the page's
  // blocks; otherwise one block over the page's title line.
  const block = {
    leaf_id: "fixture-title",
    type: "title",
    role: "title",
    region: [60, 60, 700, 110],
    placement: "region",
    source: "Synthetic literature workbench",
    translation: "合成文献工作台",
  };
  await page.route(
    (url) => url.pathname === "/api/translation/fulltext",
    async (route) => {
      const answer = await answerOf(route);
      if (!answer) return;
      const { value } = answer;
      const summary = value.summary?.pages?.some(
        (p: { blocks: number }) => p.blocks,
      )
        ? value.summary
        : {
            literature_id: new URL(route.request().url()).searchParams.get(
              "literature_id",
            ),
            target_language: fake.language,
            page_count: 1,
            pages: [{ page_index: 0, blocks: 1, saved: true }],
          };
      Object.assign(summary, { state: fake.state }, origin());
      await route.fulfill({
        json: { summary, pages: await pagesOf(page, route, summary) },
      });
    },
  );
  await page.route(
    (url) => url.pathname === "/api/translation/fulltext/page",
    async (route) => {
      const request = route.request().postDataJSON() as {
        literature_id: string;
        page_index: number;
      };
      const answer = await answerOf(route);
      if (!answer) return;
      const { value } = answer;
      const blocks = (value.page?.blocks ?? []) as {
        source: string;
        translation: string | null;
      }[];
      for (const b of blocks) b.translation = `译文：${b.source.slice(0, 24)}`;
      await route.fulfill({
        json: {
          page: {
            literature_id: request.literature_id,
            page_index: request.page_index,
            target_language: fake.language,
            model: null,
            saved: true,
            blocks: blocks.length ? blocks : [block],
            state: fake.state,
          },
        },
      });
    },
  );
  return fake;
}

/**
 * The pages of a summary, as `/api/translation/fulltext` gives them with it:
 * each as the page's `fulltext/page` route answers, whichever test set it.
 */
export function pagesOf(
  page: Page,
  route: Route,
  summary: {
    literature_id: string | null;
    pages: readonly { page_index: number; blocks: number }[];
  },
): Promise<unknown[]> {
  const { authorization, ...headers } = route.request().headers();
  return page.evaluate(
    async ({ bodies, headers }) =>
      Promise.all(
        bodies.map(async (body) => {
          const response = await fetch("/api/translation/fulltext/page", {
            method: "POST",
            headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify(body),
          });
          return (await response.json()).page as unknown;
        }),
      ),
    {
      headers: {
        ...Object.fromEntries(
          Object.entries(headers).filter(([name]) => name.startsWith("x-")),
        ),
        ...(authorization ? { authorization } : {}),
      },
      bodies: summary.pages
        .filter((p) => p.blocks)
        .map((p) => ({
          literature_id: summary.literature_id,
          page_index: p.page_index,
          target_language: "zh-Hans",
          model: null,
          force: false,
        })),
    },
  );
}

/** `/api/translation/fulltext` for a paper of `count` pages, all with text; the pages as `pagesOf` reads them. */
export function serveWhole(
  page: Page,
  literature_id: string,
  count: number,
  more: () => object = () => ({ state: "complete" }),
) {
  return page.route(
    (url) => url.pathname === "/api/translation/fulltext",
    async (route) => {
      const summary = {
        literature_id,
        target_language: "zh-Hans",
        page_count: count,
        pages: Array.from({ length: count }, (_, page_index) => ({
          page_index,
          blocks: 1,
          saved: true,
        })),
        ...more(),
      };
      await route.fulfill({
        json: { summary, pages: await pagesOf(page, route, summary) },
      });
    },
  );
}

/** A link annotation: its rectangle in PDF units (origin bottom left), a web address or a place on the page. */
export interface PdfAnnotation {
  rect: [number, number, number, number];
  uri?: string;
  /** The point (PDF units) on the same page an internal link goes to. */
  to?: [number, number];
}
/** US-letter pages, each of the given content lines, in Times Roman (F1). */
export function pagesPdf(pages: readonly string[][]): Buffer {
  const n = pages.length;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(" ")}] /Count ${n} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman >>",
    ...pages.flatMap((lines, i) => {
      const content = lines.join("\n");
      return [
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`,
        `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
      ];
    }),
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const [i, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(body));
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(body);
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets
    .map((o) => `${String(o).padStart(10, "0")} 00000 n `)
    .join(
      "\n",
    )}\ntrailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body);
}
/**
 * A US-letter page of the given content lines, in Times Roman (F1) and
 * Times Italic (F2), with link annotations when given.
 */
export function onePagePdf(
  lines: string[],
  links: readonly PdfAnnotation[] = [],
): Buffer {
  const content = lines.join("\n");
  const annots = links.map((l, i) => `${7 + i} 0 R`).join(" ");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R${links.length ? ` /Annots [${annots}]` : ""} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Times-Italic >>",
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
    ...links.map(
      (l) =>
        `<< /Type /Annot /Subtype /Link /Rect [${l.rect.join(" ")}] /Border [0 0 0] ${
          l.uri
            ? `/A << /S /URI /URI (${l.uri}) >>`
            : `/Dest [3 0 R /XYZ ${l.to?.[0] ?? 0} ${l.to?.[1] ?? 792} 0]`
        } >>`,
    ),
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const [i, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(body));
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(body);
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets
    .map((o) => `${String(o).padStart(10, "0")} 00000 n `)
    .join(
      "\n",
    )}\ntrailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body);
}
type Box = [number, number, number, number];
/** An item of a translated page's layout (spec 9.10), its lines in page points. */
export function layoutItem(
  leaf: string,
  lines: Box[],
  more: Partial<{
    first_x: number;
    hang_x: number;
    right_x: number;
    align: "justify" | "left" | "center" | "right";
    font_size: number;
    bold: boolean;
    italic: boolean;
    serif: boolean;
    color: string;
    line_pitch: number;
    trailing: { text: string; right: number; leader: boolean } | null;
    color_runs: { text: string; color: string }[];
    continues: string | null;
    translation: string | null;
    marker: string | null;
    marker_color: string | null;
    marker_ink: { width: number; height: number } | null;
  }> = {},
) {
  const x0 = Math.min(...lines.map((l) => l[0])),
    x1 = Math.max(...lines.map((l) => l[2]));
  return {
    leaf_id: leaf,
    lines,
    first_x: lines[0]![0],
    hang_x: lines[1]?.[0] ?? x0,
    right_x: x1,
    align: "left" as const,
    font_size: 10,
    bold: false,
    italic: false,
    color: "#000000",
    line_pitch: 12,
    trailing: null,
    ...more,
  };
}
/** A page of a translated layout: `ok` with its groups, or another status. */
export function layoutPage(
  page: number,
  groups: {
    box: Box;
    obstacles?: Box[];
    items: ReturnType<typeof layoutItem>[];
  }[],
  more: Partial<{
    status: "ok" | "no-text-layer" | "verify-failed";
    reason: string | null;
    unplaced: string[];
  }> = {},
) {
  return {
    page,
    status: "ok" as const,
    reason: null,
    size: [612, 792],
    body_font_size: 10,
    groups,
    unplaced: [],
    ...more,
  };
}
/** A layout key: the server's is a sha256. */
export const LAYOUT_KEY = "ab".repeat(32);
/**
 * The translated pages' layout and clean pages (ADR 0083, spec 9.10 “接口”)
 * as served replies: `/api/translation/fulltext/layout?pages=a-b` gives the
 * pages of `pages` in that range (or fails with `fail`), and
 * `/api/translation/fulltext/clean-pdf?page=n` gives page n's clean page,
 * `clean` (a blank page when none is given; a function for one per page).
 * The requests made are recorded; `delay` holds each layout reply.
 */
export async function translatedLayout(
  page: Page,
  options: {
    pages:
      | ReturnType<typeof layoutPage>[]
      | (() => ReturnType<typeof layoutPage>[]);
    /** The key as it stands: a translation being made has another one as it grows. */
    key?: () => string;
    /** Holds each clean page's reply. */
    held?: () => Promise<void>;
    clean?: Buffer | ((page: number) => Buffer);
    fail?: { status: number; reason: string };
    delay?: number;
  },
) {
  const asked = { layout: [] as URL[], clean: [] as URL[] };
  await page.route(
    (url) => url.pathname === "/api/translation/fulltext/layout",
    async (route) => {
      const url = new URL(route.request().url());
      asked.layout.push(url);
      if (options.delay)
        await new Promise((done) => setTimeout(done, options.delay));
      if (options.fail)
        return route.fulfill({
          status: options.fail.status,
          json: {
            code: "translated-page-unavailable",
            reason: options.fail.reason,
          },
        });
      const [from, to] = (url.searchParams.get("pages") ?? "1-99999")
        .split("-")
        .map(Number);
      await route.fulfill({
        json: {
          key: options.key?.() ?? LAYOUT_KEY,
          rule_version: "translated-page-v7",
          pages: (typeof options.pages === "function"
            ? options.pages()
            : options.pages
          ).filter((p) => p.page >= from! && p.page <= to!),
        },
      });
    },
  );
  await page.route(
    (url) => url.pathname === "/api/translation/fulltext/clean-pdf",
    async (route) => {
      const url = new URL(route.request().url());
      asked.clean.push(url);
      const n = Number(url.searchParams.get("page") ?? 1);
      await options.held?.();
      const clean =
        typeof options.clean === "function"
          ? options.clean(n)
          : (options.clean ?? onePagePdf([]));
      await route.fulfill({
        body: clean,
        headers: {
          "content-type": "application/pdf",
          etag: `${LAYOUT_KEY}-p${n}`,
        },
      });
    },
  );
  return asked;
}
/**
 * A box of 0–1000 page coordinates as page points of a US-letter page:
 * the lines of a layout item where a test found its words.
 */
export const letterPoints = ([x0, y0, x1, y1]: readonly number[]): Box => [
  (x0! * 612) / 1000,
  (y0! * 792) / 1000,
  (x1! * 612) / 1000,
  (y1! * 792) / 1000,
];
