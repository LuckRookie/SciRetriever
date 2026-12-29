import type { Browser, Page } from "playwright";
import type {
  TaskAttention,
  TaskAttentionItem,
  TaskPaper,
  TaskPaperProcess,
  TaskSummary,
  WorkbenchActionRecord,
} from "@sciretriever/contracts";

/**
 * The task list and the task page over their reads (technical 02, 10.4):
 * every answer is stated here, so a test shows any state without a model, a
 * browser or a network.
 */
export const uuid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const HOUR = 3_600_000;
export const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

export function task(
  n: number,
  over: Partial<TaskSummary> & {
    papers?: number | null;
    title?: string | null;
  } = {},
): TaskSummary {
  const { papers = 1, title = null, ...rest } = over;
  const done = !["queued", "running", "paused"].includes(
    rest.status ?? "completed",
  );
  return {
    job_id: uuid(n),
    kind: "acquire-pdf",
    status: "completed",
    created_at: ago(n * HOUR + 83_000),
    finished_at: done ? ago(n * HOUR) : null,
    run_started_at: null,
    subject: { papers, first_title: title, query: null, name: null },
    initiator: { kind: "agent", name: "Antigravity" },
    result: { type: "pdf", obtained: 0, not_found: 0, skipped: 0, failed: 0 },
    failure: null,
    ...rest,
  };
}
export const paper = (
  n: number,
  title: string,
  over: Partial<TaskPaper> = {},
): TaskPaper => ({
  target_id: `target-${n}`,
  literature_id: uuid(7000 + n),
  title,
  state: "done",
  skipped: false,
  via: null,
  cause: null,
  unfinished: null,
  started_at: ago(HOUR),
  finished_at: ago(HOUR - 20_000),
  elapsed_ms: 20_000,
  ...over,
});

let batchNumber = 0;
/** An import as the list has it among the tasks. */
export function batch(
  label: string,
  at: string,
  over: Record<string, unknown> = {},
  sending_stopped = false,
) {
  const ended = !("state" in over) || over.state === "finished";
  return {
    at,
    sending_stopped,
    batch: {
      batch_id: uuid(5000 + ++batchNumber),
      kind: "import",
      label,
      default_label: label,
      renamed: false,
      origin: "web",
      initiated_by: "local:web",
      request: { format: "bibtex", file_name: null },
      state: "finished",
      result: ended ? "completed" : null,
      created_at: at,
      confirmed_at: at,
      finished_at: ended ? at : null,
      folder_ids: [],
      confirmation: null,
      counts: {
        hits: 12,
        created: 12,
        matched: 0,
        enriched: 0,
        rejected: 0,
        conflicts: 0,
        possible_duplicates: 0,
        restored: 0,
        pending_decision: 0,
        needs_metadata: 0,
      },
      discovery_run_id: null,
      source_failures: 0,
      recognition: null,
      progress: null,
      file_items: 0,
      pdf: { has_pdf: 3, pending: 9, unavailable: 0 },
      source: null,
      ...over,
    },
  };
}

interface Detail {
  /** What the plain detail adds: failures, targets, results. */
  readonly detail?: Record<string, unknown>;
  readonly papers?: readonly TaskPaper[];
  readonly processes?: Readonly<Record<string, Partial<TaskPaperProcess>>>;
  readonly sources?: readonly unknown[];
  /** Its row of `task-run`, by target. */
  readonly run?: Readonly<Record<string, unknown>>;
  /** `active` of `task-run`: the papers at work now. */
  readonly active?: unknown;
  /** What the whole task used of the models. */
  readonly usage?: unknown;
}
export interface TaskScene {
  current?: readonly TaskSummary[];
  past?: readonly TaskSummary[];
  currentBatches?: readonly ReturnType<typeof batch>[];
  pastBatches?: readonly ReturnType<typeof batch>[];
  attention?: readonly TaskAttentionItem[];
  incomplete?: number;
  /** Beside each task of the list: progress, why it is paused. */
  jobs?: Readonly<Record<string, Record<string, unknown>>>;
  details?: Readonly<Record<string, Detail>>;
  /** What the Agent saw, by the number in its address. */
  frames?: readonly Buffer[];
  issues?: readonly Record<string, unknown>[];
  sessions?: readonly Record<string, unknown>[];
}
const frameUrl = (n: number) =>
  `/api/v1/query/browser-frames/browser-session-1/frame-${n}`;

const jobOf = (scene: TaskScene, summary: TaskSummary) => ({
  job_id: summary.job_id,
  status: summary.status,
  created_at: summary.created_at,
  finished_at: summary.finished_at,
  start_requested: true,
  selector: { goal: "pdf", selector: { kind: "all-pending" } },
  ...scene.jobs?.[summary.job_id],
});
const processOf = (
  summary: TaskSummary,
  one: TaskPaper,
  over: Partial<TaskPaperProcess> = {},
): TaskPaperProcess => ({
  job_id: summary.job_id,
  paper: one,
  cause: null,
  sources: [],
  unused_sources: [],
  browser: { record: "none", sessions: [], steps: [] },
  steps: [],
  usage: { calls: 0, input_tokens: null, output_tokens: null },
  ...over,
});

/** Answers every read of both pages from the scene, which may change later. */
export async function serveTasks(page: Page, scene: TaskScene) {
  const asked: string[] = [],
    sent: { path: string; body: unknown }[] = [];
  const all = () => [...(scene.current ?? []), ...(scene.past ?? [])];
  const list = (params: URLSearchParams) => {
    const part = params.get("status_group");
    const has = (name: string, value: string) => {
      const wanted = params.get(name);
      return !wanted || wanted.split(",").includes(value);
    };
    const q = params.get("q")?.toLowerCase() ?? "";
    const from = Number(params.get("cursor") ?? 0),
      limit = Number(params.get("limit"));
    const tasks = (part === "past" ? scene.past : scene.current) ?? [];
    const batches =
      (part === "past" ? scene.pastBatches : scene.currentBatches) ?? [];
    const found = tasks.filter(
      ({ kind, status, initiator, subject }) =>
        has("kind", kind) &&
        has("status", status) &&
        has(
          "initiator",
          initiator.name
            ? `${initiator.kind}:${initiator.name}`
            : initiator.kind,
        ) &&
        (!q ||
          (params.get("name_kind") ?? "").split(",").includes(kind) ||
          `${subject.first_title} ${subject.query}`.toLowerCase().includes(q)),
    );
    return {
      tasks: found.slice(from, from + limit).map((summary) => ({
        ...jobOf(scene, summary),
        summary,
      })),
      batches:
        from || q || params.get("kind") || params.get("status") ? [] : batches,
      ...(from
        ? {}
        : { initiators: ["agent:Antigravity", "agent:Codex", "person"] }),
      next_cursor: found.length > from + limit ? String(from + limit) : null,
    };
  };
  await page.route(/\/api\/tasks(\?|\/|$)/u, (route) => {
    const url = new URL(route.request().url()),
      [, , , id, part, target] = url.pathname.split("/");
    url.searchParams.delete("client_id");
    asked.push(`${url.pathname}${url.search}`);
    if (route.request().method() === "POST") {
      sent.push({
        path: url.pathname,
        body: route.request().postDataJSON() as unknown,
      });
      return route.fulfill({ json: { task: { job_id: id ?? uuid(900) } } });
    }
    if (!id)
      return route.fulfill({
        json:
          url.searchParams.get("view") === "page"
            ? list(url.searchParams)
            : {
                tasks: (scene.current ?? []).map((one) => jobOf(scene, one)),
                next_cursor: null,
              },
      });
    const summary = all().find(({ job_id }) => job_id === id),
      detail = scene.details?.[id];
    if (!summary) return route.fulfill({ status: 404, json: { code: "x" } });
    const papers = detail?.papers ?? [];
    if (part === "papers" && target) {
      const one = papers.find(({ target_id }) => target_id === target);
      return one
        ? route.fulfill({
            json: {
              process: processOf(summary, one, detail?.processes?.[target]),
            },
          })
        : route.fulfill({ status: 404, json: { code: "x" } });
    }
    if (part === "papers") {
      const from = Number(url.searchParams.get("cursor") ?? 0),
        limit = Number(url.searchParams.get("limit") ?? 50);
      const undone = papers.filter(({ state }) => state === "unsuccessful"),
        via = url.searchParams.get("via"),
        wanted = url.searchParams.get("unsuccessful")
          ? undone
          : papers.filter((one) => !via || one.via?.source === via);
      const times = papers
        .filter(({ state }) => state === "done" || state === "unsuccessful")
        .flatMap(({ elapsed_ms }) => elapsed_ms ?? []);
      return route.fulfill({
        json: {
          items: wanted.slice(from, from + limit),
          total: papers.length,
          unsuccessful: undone.length,
          elapsed:
            from || times.length < 2
              ? null
              : {
                  average_ms: Math.round(
                    times.reduce((sum, ms) => sum + ms, 0) / times.length,
                  ),
                  longest_ms: Math.max(...times),
                },
          next_cursor:
            wanted.length > from + limit ? String(from + limit) : null,
        },
      });
    }
    const { progress, ...job } = jobOf(scene, summary) as Record<
      string,
      unknown
    >;
    return route.fulfill({
      json: {
        task: {
          job,
          start_requested: true,
          ...(progress ? { progress } : {}),
          targets: papers.map(({ target_id, literature_id, state }, n) => ({
            target_id,
            literature_id,
            ordinal: n,
            stage:
              state === "running"
                ? summary.kind === "full-text"
                  ? "parsing"
                  : "acquisition"
                : state === "unsuccessful"
                  ? "skipped"
                  : "completed",
          })),
          results: [],
          skipped: [],
          failures: papers
            .filter(({ state }) => state === "unsuccessful")
            .map(({ target_id }) => ({
              target_id,
              failure: { code: "pdf-unavailable" },
            })),
          events: [],
          ...detail?.detail,
          summary,
          discovery_sources: detail?.sources ?? [],
        },
      },
    });
  });
  await page.route(/\/api\/task-attention/u, (route) => {
    if (route.request().method() === "POST") {
      sent.push({
        path: new URL(route.request().url()).pathname,
        body: route.request().postDataJSON() as unknown,
      });
      scene.attention = [];
      return route.fulfill({ json: { ignored: 1 } });
    }
    const items = scene.attention ?? [];
    return route.fulfill({
      json: {
        count: items.length,
        items,
        incomplete: { count: scene.incomplete ?? 0 },
        truncated: false,
      } satisfies TaskAttention,
    });
  });
  await page.route(/\/api\/v1\/query\/browser-frames\//u, (route) => {
    asked.push(new URL(route.request().url()).pathname);
    const headers = route.request().headers();
    const n = Number(/frame-(\d+)$/u.exec(route.request().url())?.[1]);
    const body = scene.frames?.[n];
    return headers["x-sciretriever-client-id"] && body
      ? route.fulfill({ contentType: "image/jpeg", body })
      : route.fulfill({ status: 404, json: { code: "not-found" } });
  });
  // The sidebar counts the open imports by their own list.
  await page.route(/\/api\/v1\/intake\/batches\/list/u, (route) => {
    const { states } = (
      route.request().postDataJSON() as { request: { states: string[] } }
    ).request;
    return route.fulfill({
      json: {
        protocol_version: 1,
        result: {
          items: (scene.currentBatches ?? [])
            .map((row) => row.batch)
            .filter((one) => states.includes(one.state))
            .map((one) => ({
              ...one,
              full_text: { total: 0, obtained: 0, missing: 0, exhausted: 0 },
              estimates: { acquire_pdf: 0, parse: 0 },
            })),
          next_cursor: null,
        },
      },
    });
  });
  const answer = (name: string, reply: (request: never) => unknown) =>
    page.route(new RegExp(`/api/v1/query/${name}(\\?|$)`, "u"), (route) => {
      const { request } = route.request().postDataJSON() as { request: never };
      const result = reply(request);
      asked.push(name);
      return result === undefined
        ? route.fallback()
        : route.fulfill({ json: { protocol_version: 1, result } });
    });
  await answer("task-run", (request: Record<string, string>) => {
    const detail = scene.details?.[request.job_id!];
    const row = request.target_id && detail?.run?.[request.target_id];
    return {
      job: { job_id: request.job_id, status: "running" },
      items: row ? [row] : [],
      active: detail?.active ?? null,
      usage: detail?.usage ?? null,
      next_offset: null,
    };
  });
  await answer(
    "archive",
    ({ operation }: { operation: string; request: unknown }) => {
      if (operation !== "issues") return undefined;
      const items = scene.issues ?? [];
      return {
        items,
        groups: [...new Set(items.map(({ reason }) => reason))].map(
          (reason) => ({
            reason,
            count: items.filter((one) => one.reason === reason).length,
          }),
        ),
        total_count: items.length,
        next_offset: null,
      };
    },
  );
  if (scene.sessions)
    await answer(
      "agent-sessions",
      ({
        operation,
        request,
      }: {
        operation: string;
        request: { before?: number; limit: number };
      }) => {
        if (operation !== "list") return undefined;
        const from = request.before ?? 0,
          to = from + request.limit;
        return {
          items: scene.sessions!.slice(from, to),
          next_before: scene.sessions!.length > to ? to : null,
        };
      },
    );
  return { asked, sent };
}

const ratio = (numerator: number, denominator: number) => ({
  numerator,
  denominator,
  ratio: denominator ? numerator / denominator : null,
});
const problem = (display: string) => ({
  display,
  technical_details: { diagnostics: [] },
});
/** `source_results` of a PDF task over these papers: what each source gave is theirs. */
export function pdfSources(
  papers: readonly TaskPaper[],
  tried: Readonly<
    Record<
      string,
      readonly [stage: string, papers: number, errors?: number, why?: string]
    >
  >,
) {
  const over = papers.filter(({ state }) => state !== "queued"),
    from = (source: string) =>
      over.filter(({ via }) => via?.source === source).length;
  const sources = Object.entries(tried).map(
    ([source, [stage, asked, errors = 0, why]]) => {
      const attempted = Math.max(asked, from(source));
      return {
        ...{ source, stage, attempted, errors, requests: attempted },
        obtained: from(source),
        obtained_without_request: 0,
        attempt_rate: ratio(attempted, over.length),
        hit_rate: ratio(from(source), attempted),
        error_rate: ratio(errors, attempted),
        problems: errors ? [problem(why ?? "error")] : [],
        technical_details: { diagnostics: [] },
      };
    },
  );
  const obtained = sources.reduce((sum, one) => sum + one.obtained, 0),
    not_obtained = over.filter(({ state }) => state === "unsuccessful").length;
  return {
    schema_version: 1,
    availability: "recorded",
    metadata: null,
    pdf: {
      ...{ documents: over.length, obtained, not_obtained, sources },
      unknown: over.length - obtained - not_obtained,
    },
  };
}
/** `source_results` of a search: returned, found, new and errors of each source. */
export function searchSources(
  merged: number,
  tried: Readonly<
    Record<
      string,
      readonly [returned: number, found: number, fresh: number, why?: string]
    >
  >,
) {
  const rows = Object.entries(tried);
  const sum = (at: 0 | 1 | 2) =>
    rows.reduce((total, [, row]) => total + row[at], 0);
  return {
    schema_version: 1,
    availability: "recorded",
    pdf: null,
    metadata: {
      ...{ returned: sum(0), merged, new_literatures: sum(2) },
      ...{ matched_literatures: merged - sum(2), rejected: 3 },
      sources: rows.map(([source, [returned, included, fresh, why]]) => ({
        ...{ source, purpose: "topic-search", returned, included },
        ...{ new_literatures: fresh, requests: 4, attempted_units: 1 },
        ...{ hit_units: included ? 1 : 0, errors: why ? 1 : 0 },
        coverage: ratio(included, merged),
        problems: why ? [problem(why)] : [],
        technical_details: { diagnostics: [] },
      })),
      ...{ records: [], record_count: 0, records_truncated: false },
    },
  };
}

/** Steps an Agent made, ten seconds apart, each with the picture it saw. */
export const browserSteps = (
  start: string,
  steps: readonly (Partial<WorkbenchActionRecord> &
    Pick<WorkbenchActionRecord, "kind"> & { frame?: number })[],
): TaskPaperProcess["browser"]["steps"] =>
  steps.map(({ frame, ...action }, n) => ({
    session_id: "browser-session-1",
    frame_url: frame === undefined ? null : frameUrl(frame),
    action: {
      seq: n + 1,
      at: new Date(Date.parse(start) + n * 6000).toISOString(),
      actor: "agent",
      ...(frame === undefined
        ? {}
        : {
            viewport: VIEWPORT,
            frame_seq: n + 1,
            observation_revision: n + 1,
            page_id: "page-1",
            document_generation: 1,
          }),
      ...action,
    },
  }));
const VIEWPORT = { width: 1280, height: 800 };

const page = (title: string, body: string, style = "") =>
  `<!doctype html><title>${title}</title><style>*{box-sizing:border-box}body{margin:0;font:15px/1.55 "Noto Sans","Liberation Sans",sans-serif;color:#222;background:#fff}a{color:#0b5cad;text-decoration:none}${style}</style>${body}`;
const ARTICLE = {
  journal: "Organic Letters",
  title:
    "Conformation as a Protecting Group: A Regioselective Aromatic Bromination En Route to Complex π-Electron Systems",
};
const article = (extra = "") =>
  page(
    ARTICLE.title,
    `<header><b>Publications</b><span>Search text, DOI, authors, etc.</span><i>My Activity</i><i>Access through your institution</i></header>
<nav>${ARTICLE.journal} &nbsp;›&nbsp; Vol 10 / Issue 19 &nbsp;›&nbsp; Article</nav>
<main><section><small>LETTER &nbsp;|&nbsp; September 5, 2008</small><h1>${ARTICLE.title}</h1>
<p class=au>Jason E. Field, Thomas J. Hill, and D. Venkataraman*</p>
<div class=bar><a class=pdf>PDF</a><a class=open>Open PDF</a><a>Supporting Information (1) »</a></div>
<h2>Abstract</h2><div class=fig><svg width=520 height=150><g fill=none stroke=#333 stroke-width=2>${[0, 1, 2, 3].map((n) => `<path d="M${60 + n * 120} 40l26 15v30l-26 15l-26-15v-30z M${60 + n * 120} 48l19 11 M${60 + n * 120} 92l-19-11M${86 + n * 120} 85l68 -30"/>`).join("")}</g></svg></div>
<p>We report a regioselective aromatic bromination in which the conformation of the molecule acts as a protecting group. The sterically hindered positions are left unreacted, and the products are used for the synthesis of extended π-electron systems.</p></section>
<aside><h3>Article Views</h3><p>1,204</p><h3>Citations</h3><p>27</p><h3>Recommended</h3><p><a>Synthesis of Triphenylamine-Based Helicenes</a></p><p><a>Regioselective Bromination of Fused Heterocycles</a></p></aside></main>${extra}`,
    `header{display:flex;gap:28px;align-items:center;padding:14px 40px;background:#1c3c66;color:#fff}header b{font-size:20px}header span{flex:1;background:#fff;color:#777;padding:7px 14px;border-radius:3px}header i{font-style:normal;font-size:13px}nav{padding:10px 40px;background:#eef2f6;font-size:13px;color:#456}main{display:grid;grid-template-columns:1fr 260px;gap:48px;padding:26px 40px}h1{font:600 27px/1.3 "Noto Serif",serif;margin:8px 0}h2{font-size:18px;margin:22px 0 8px}h3{font-size:14px;margin:18px 0 4px}.au{color:#0b5cad;margin:4px 0 14px}.bar{display:flex;gap:10px;align-items:center;border-block:1px solid #ddd;padding:10px 0}.bar .pdf{background:#0b5cad;color:#fff;padding:7px 18px;border-radius:3px}.bar .open{border:1px solid #0b5cad;padding:6px 16px;border-radius:3px}.fig{border:1px solid #ddd;padding:10px;text-align:center}small{color:#666}`,
  );
/** What the pictures of a run show, as pages that were really drawn. */
const PAGES = [
  // 0: asked whether a person is there.
  page(
    "Just a moment...",
    `<main><h1>pubs.acs.org</h1><h2>Verifying you are human. This may take a few seconds.</h2><div class=box><i></i><b>Verify you are human</b></div><p>pubs.acs.org needs to review the security of your connection before proceeding.</p></main><footer>Ray ID: 9b2f0c7e6d1a4f55 &nbsp;·&nbsp; Performance &amp; security</footer>`,
    `body{height:100vh}main{padding:150px 220px}h1{font-size:34px;margin:0 0 10px}h2{font-weight:500;font-size:21px}.box{display:flex;align-items:center;gap:14px;width:330px;margin:26px 0;padding:20px;border:1px solid #ccc;background:#fafafa}.box i{width:26px;height:26px;border:2px solid #777;border-radius:3px;background:#fff}.box b{font-weight:400}footer{position:absolute;bottom:20px;width:100%;text-align:center;border-top:1px solid #ddd;padding-top:14px;font-size:13px;color:#555}`,
  ),
  // 1: the article.
  article(),
  // 2: the DOI is not known.
  page(
    "Error: DOI Not Found",
    `<header>DOI<b>FOUNDATION</b></header><main><h1>DOI Not Found</h1><p class=d>10.1021/jo9006943.s004</p><h2>This DOI cannot be found in the DOI System. Possible reasons are:</h2><ul><li>The DOI is incorrect in your source. Search for the item by name, title, or other metadata using a search engine.</li><li>The DOI was copied incorrectly. Check to see that the string includes all the characters before and after the slash and no sentence punctuation marks.</li><li>The DOI has not been activated yet. Please try again later, and report the problem if the error continues.</li></ul><h2>You may report this error to the responsible DOI Registration Agency.</h2></main>`,
    `header{padding:22px 60px;border-bottom:4px solid #f5b800;font-size:26px;color:#444}header b{margin-left:8px;font-weight:400;color:#999;font-size:16px}main{padding:34px 60px;max-width:1040px}h1{font-size:32px}.d{font-size:19px}h2{font-size:17px;margin-top:26px}li{margin:8px 0}`,
  ),
];
/** The same page while its PDF opens. */
export async function drawFrames(browser: Browser): Promise<Buffer[]> {
  const context = await browser.newContext({ viewport: VIEWPORT });
  try {
    const tab = await context.newPage(),
      frames: Buffer[] = [];
    for (const html of PAGES) {
      await tab.setContent(html);
      frames.push(await tab.screenshot({ type: "jpeg", quality: 82 }));
    }
    return frames;
  } finally {
    await context.close();
  }
}
