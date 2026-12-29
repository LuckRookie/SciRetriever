import type {
  TaskAttentionItem,
  TaskPaper,
  TaskPaperProcess,
  TaskSummary,
} from "@sciretriever/contracts";
import {
  ago,
  batch,
  browserSteps,
  paper,
  pdfSources,
  searchSources,
  task,
  uuid,
  type TaskScene,
} from "./task-page-fixture.js";

/** The states of both pages as people meet them, for tests and samples. */
const MINUTE = 60_000,
  HOUR = 60 * MINUTE,
  DAY = 24 * HOUR;
const TITLES = [
  "Polysubstituted Pyridazinones from Sequential Nucleophilic Substitution Reactions of Tetrafluoropyridazine",
  "Conformation as a Protecting Group: A Regioselective Aromatic Bromination En Route to Complex π-Electron Systems",
  "Protecting Group-Controlled Regioselective Synthesis for Unsymmetrical 3,5-Disubstituted Pyridones",
  "Protecting Group-Controlled Remote Regioselective Electrophilic Aromatic Halogenation Reactions",
  "Metal-Free Protodeboronation of Electron-Rich Arene Boronic Acids and Its Application to <i>ortho</i>-Functionalization",
  "Perhalogenated pyrimidine scaffolds. Reactions of 5-chloro-2,4,6-trifluoropyrimidine with nitrogen centred nucleophiles",
] as const;
const DOI = "10.1021/jo9006943.s004";

export const RUNNING = 1,
  PDF = 20,
  FULL_TEXT = 21,
  DISCOVERY = 22,
  EXPIRED = 23,
  MANY = 24,
  PARSING = 25;

const began = ago(9 * HOUR);
const at = (seconds: number) =>
  new Date(Date.parse(began) + seconds * 1000).toISOString();
const source = (
  name: string,
  stage: TaskPaperProcess["sources"][number]["stage"],
  from: number,
  took: number,
  result: TaskPaperProcess["sources"][number]["result"],
  code: string | null = null,
  http_status: number | null = null,
): TaskPaperProcess["sources"][number] => ({
  source: name,
  stage,
  run: 1,
  started_at: at(from),
  finished_at: at(from + took),
  elapsed_ms: took * 1000,
  result,
  code,
  http_status,
});
const unused: TaskPaperProcess["unused_sources"] = [
  ["elsevier", "publisher-api", "not-applicable"],
  ["wiley", "publisher-api", "not-applicable"],
  ["springer", "publisher-api", "not-configured"],
  ["core", "general-api", "cooling-down"],
].map(([name, stage, reason]) => ({
  source: name!,
  stage: stage as "publisher-api",
  reason: reason as "not-applicable",
  code: null,
}));

const gotByAgent = (live: boolean): Partial<TaskPaperProcess> => ({
  sources: [
    source("direct", "direct", 0, 1, "failed", "http-response-failed", 403),
    source("unpaywall", "general-api", 0, 2, "miss"),
    source("sci-hub", "public-web", 1, 42, "failed", "network-failed"),
  ],
  unused_sources: unused,
  browser: {
    record: "recorded",
    sessions: [
      {
        session_id: "browser-session-1",
        status: live ? "running" : "completed",
        started_at: at(46),
        finished_at: live ? null : at(82),
      },
    ],
    steps: browserSteps(at(47), [
      {
        kind: "navigation",
        actor: "platform",
        label: "Just a moment...",
        url: "https://pubs.acs.org/doi/10.1021/ol801500x",
      },
      { kind: "wait-for-change", frame: 0 },
      { kind: "click-point", frame: 0, point: { x: 253, y: 335 } },
      {
        kind: "navigation",
        actor: "platform",
        label: "Conformation as a Protecting Group | Organic Letters",
        url: "https://pubs.acs.org/doi/10.1021/ol801500x",
      },
      {
        kind: "click-element",
        label: "Open PDF",
        frame: 1,
        point: { x: 166, y: 308 },
      },
      ...(live
        ? []
        : ([
            { kind: "download-started", actor: "platform" },
            { kind: "validation-passed", actor: "platform" },
            { kind: "flow-stopped", actor: "platform", label: "published" },
          ] as const)),
    ]),
  },
  usage: { calls: 4, input_tokens: 18_400, output_tokens: 620 },
});
const notFound: Partial<TaskPaperProcess> = {
  cause: {
    code: "doi-unknown",
    detail: "doi-not-found",
    step: null,
    source: "browser",
    doi: DOI,
    actions: ["edit-doi", "upload-pdf"],
  },
  sources: [source("sci-hub", "public-web", 2, 2, "rejected", "non-pdf-file")],
  unused_sources: unused,
  browser: {
    record: "recorded",
    sessions: [
      {
        session_id: "browser-session-1",
        status: "completed",
        started_at: at(8),
        finished_at: at(25),
      },
    ],
    steps: browserSteps(at(9), [
      {
        kind: "navigation",
        actor: "platform",
        label: "Error: DOI Not Found",
        url: `https://doi.org/${DOI}`,
      },
      { kind: "go-back", frame: 2 },
      {
        kind: "flow-stopped",
        label: "doi.org 上没有这个编号，也没有其他入口。",
      },
    ]),
  },
  usage: { calls: 3, input_tokens: 9_100, output_tokens: 300 },
};

const sixPapers = (live: boolean): TaskPaper[] => {
  const done = [
    paper(3, TITLES[2], {
      via: { source: "wiley", stage: "publisher-api" },
      elapsed_ms: 6000,
    }),
    paper(4, TITLES[3], {
      via: { source: "sci-hub", stage: "public-web" },
      elapsed_ms: 4000,
    }),
    paper(5, TITLES[4], {
      via: { source: "sci-hub", stage: "public-web" },
      elapsed_ms: 8000,
    }),
  ];
  const last = paper(6, TITLES[5], {
    via: { source: "direct", stage: "direct" },
    elapsed_ms: 3000,
  });
  return live
    ? [
        paper(2, TITLES[1], { state: "running", elapsed_ms: 48_000 }),
        paper(1, TITLES[0], { state: "running", elapsed_ms: 20_000 }),
        ...done,
        { ...last, state: "queued", via: null, elapsed_ms: 0 },
      ]
    : [
        paper(1, TITLES[0], {
          state: "unsuccessful",
          cause: "doi-unknown",
          elapsed_ms: 22_000,
        }),
        paper(2, TITLES[1], {
          via: { source: "browser", stage: "browser" },
          elapsed_ms: 78_000,
        }),
        ...done,
        last,
      ];
};

const steps = (
  rows: readonly [
    string,
    number,
    TaskPaperProcess["steps"][number]["numbers"],
    Partial<TaskPaperProcess["steps"][number]>?,
  ][],
): TaskPaperProcess["steps"] =>
  rows.map(([step, seconds, numbers, over]) => ({
    asset_id: uuid(8001),
    step,
    status: "done",
    reason: null,
    reused: false,
    started_at: at(0),
    finished_at: at(seconds),
    elapsed_ms: seconds * 1000,
    numbers,
    ...over,
  }));
const DIAMOND = "A theoretical analysis of a diamond (100)-(2×1) dimer bond";
const FULL_STEPS = steps([
  ["parse", 49, { pages: 7 }],
  ["arrange", 21, { pages: 7, removed_blocks: 44 }],
  ["proofread", 71, { pages: 7, accepted_pages: 7, corrections: 62 }],
  ["render", 0.4, null],
  ["metadata", 13, { fields: 3 }],
  ["references", 0.6, { references: 29, linked_references: 0 }],
  ["tags", 47, { tags: 6 }],
  ["layers", 56, { sections: 5, points: 23 }],
  ["translate-zh-CN", 113, { paragraphs: 37, translated_paragraphs: 37 }],
  ["align-zh-CN", 55, { paragraphs: 46, aligned_paragraphs: 46 }],
]);

const pdfResult = (
  obtained: number,
  not_found: number,
): TaskSummary["result"] => ({
  type: "pdf",
  obtained,
  not_found,
  skipped: 0,
  failed: 0,
});
const textResult = (
  parsed: number,
  translated: number | null,
  failed = 0,
): TaskSummary["result"] => ({
  type: "full-text",
  parsed,
  translated,
  skipped: 0,
  unfinished: { papers: 0, steps: [] },
  failed,
});
const ME = { kind: "person", name: null } as const,
  CLAUDE = { kind: "agent", name: "Claude Code" } as const,
  CODEX = { kind: "agent", name: "Codex" } as const;

const search = (n: number, query: string, found: number, over = {}) =>
  task(n, {
    kind: "topic-discovery",
    subject: { papers: null, first_title: null, query, name: null },
    result: {
      type: "discovery",
      found: found * 2,
      new: found,
      batch_id: found ? uuid(6000 + n) : null,
      incomplete_sources: 1,
    },
    ...over,
  });
const ended = (when: number, took: number) => ({
  created_at: ago(when + took),
  finished_at: ago(when),
});

const WAYS = (
  [
    ["elsevier", "publisher-api"],
    ["wiley", "publisher-api"],
    ["elsevier", "publisher-api"],
    ["sci-hub", "public-web"],
    ["browser", "browser"],
    ["elsevier", "publisher-api"],
    ["direct", "direct"],
    ["unpaywall", "general-api"],
    ["elsevier", "publisher-api"],
    ["sci-hub", "public-web"],
    ["sci-hub", "public-web"],
  ] as const
).map(([source, stage]) => ({ source, stage }));
const MANY_PAPERS = Array.from({ length: 300 }, (_, n) =>
  paper(100 + n, `${TITLES[n % 6]} (${n + 1})`, {
    ...(n < 12
      ? { state: "unsuccessful", cause: "not-found" }
      : { via: WAYS[(n * n) % WAYS.length]! }),
    elapsed_ms: 2000 + n * 100,
  }),
);
const FAILED_FORTY = Array.from({ length: 4 }, (_, n) =>
  task(40 + n, {
    kind: "full-text",
    status: "failed",
    papers: 10,
    title: TITLES[n]!,
    initiator: ME,
    result: textResult(0, 0, 10),
    failure: { code: "model-failed", step: "arrange" },
    ...ended(3 * HOUR + n * MINUTE, 4 * MINUTE),
  }),
);
const UNREADABLE: TaskAttentionItem = {
  kind: "unreadable",
  count: 2,
  reasons: [
    { reason: "parser-cancelled", count: 1 },
    { reason: "parser-unavailable", count: 1 },
  ],
  papers: [
    {
      literature_id: uuid(7601),
      title: "Scalable emulation of protein equilibrium ensembles",
      reason: "parser-cancelled",
      issue_id: null,
    },
    {
      literature_id: uuid(7602),
      title: "Nonequilibrium Equality for Free Energy Differences",
      reason: "parser-unavailable",
      issue_id: null,
    },
  ],
};

const PAST = [
  task(PDF, {
    papers: 6,
    title: TITLES[2],
    result: pdfResult(5, 1),
    ...ended(9 * HOUR, 83_000),
  }),
  task(30, {
    kind: "duplicate-scan",
    initiator: ME,
    result: { type: "duplicates", papers: 3604, pairs: 12 },
    ...ended(DAY + HOUR, 9000),
  }),
  task(31, {
    kind: "full-text",
    status: "failed",
    title: "Scalable emulation of protein equilibrium ensembles",
    initiator: ME,
    result: textResult(0, 0, 1),
    failure: { code: "parser-unavailable", step: "parse" },
    ...ended(DAY + 1.1 * HOUR, 4000),
  }),
  task(FULL_TEXT, {
    kind: "full-text",
    title: DIAMOND,
    initiator: { kind: "agent", name: null },
    result: textResult(1, 1),
    ...ended(DAY + 2 * HOUR, 376_000),
  }),
  ...[
    "regioselective SNAr of polyhalogenated azines",
    "nitrogen nucleophiles perhalogenated heteroarenes",
    "directing group arene halogenation",
  ].map((query, n) =>
    search(
      32 + n,
      query,
      90 + n * 7,
      ended(DAY + 5 * HOUR + n * 4 * MINUTE, 30_000),
    ),
  ),
  search(
    DISCOVERY,
    "sequential nucleophilic aromatic substitution",
    241,
    ended(DAY + 5 * HOUR + 12 * MINUTE, 38_000),
  ),
  task(35, {
    kind: "fill-abstracts",
    papers: 1000,
    initiator: CLAUDE,
    result: { type: "abstracts", filled: 804, none: 196 },
    ...ended(2 * DAY, 400_000),
  }),
  task(EXPIRED, {
    title: TITLES[1],
    result: pdfResult(1, 0),
    ...ended(9 * DAY, 80_000),
  }),
  task(MANY, {
    papers: 300,
    title: `${TITLES[0]} (1)`,
    initiator: CLAUDE,
    result: pdfResult(288, 12),
    ...ended(10 * DAY, 40 * MINUTE),
  }),
];

export const taskScene = (
  busy: boolean,
  frames: readonly Buffer[],
): TaskScene => {
  const running = [
    task(RUNNING, {
      status: "running",
      papers: 6,
      title: TITLES[0],
      created_at: ago(70_000),
    }),
    task(2, {
      kind: "fill-abstracts",
      status: "running",
      papers: 1000,
      initiator: CLAUDE,
      result: { type: "abstracts", filled: 0, none: 0 },
      created_at: ago(400_000),
    }),
    task(PARSING, {
      kind: "full-text",
      status: "running",
      title: "Thermodynamic Metrics and Optimal Paths",
      initiator: ME,
      result: textResult(0, 0),
      created_at: ago(260_000),
    }),
    search(4, "energetic materials", 0, {
      status: "running",
      initiator: CODEX,
      result: {
        type: "discovery",
        found: null,
        new: null,
        batch_id: null,
        incomplete_sources: 0,
      },
      created_at: ago(38_000),
      finished_at: null,
    }),
    ...Array.from({ length: 7 }, (_, n) =>
      task(10 + n, {
        kind: "full-text",
        status: "queued",
        title: TITLES[n % 6]!,
        initiator: ME,
        result: textResult(0, 0),
        created_at: ago((20 + n) * MINUTE),
      }),
    ),
  ];
  const [pdfPapers, livePapers] = [sixPapers(false), sixPapers(true)];
  const one = paper(41, DIAMOND, { elapsed_ms: 376_000 }),
    parsing = paper(42, "Thermodynamic Metrics and Optimal Paths", {
      state: "running",
      elapsed_ms: 258_000,
      finished_at: null,
    }),
    old = paper(43, TITLES[1], {
      via: { source: "browser", stage: "browser" },
      elapsed_ms: 80_000,
    });
  const live = steps([
    ["parse", 49, { pages: 18 }],
    ["arrange", 57, { pages: 18, removed_blocks: 31 }],
    [
      "proofread",
      130,
      null,
      { status: "running", started_at: ago(130_000), finished_at: null },
    ],
  ]);
  return {
    frames,
    incomplete: 7,
    current: busy ? running : [],
    past: busy ? [...FAILED_FORTY, ...PAST] : PAST,
    currentBatches: busy
      ? [
          batch("library.bib", ago(65_000), {
            state: "running",
            result: null,
            finished_at: null,
            progress: {
              phase: "metadata",
              processed_items: 31,
              total_items: 118,
              files: { uploaded: 0, existing: 0, conflicts: 0, pending: 0 },
            },
          }),
        ]
      : [],
    pastBatches: [
      batch("自由能预测.ris", ago(DAY + 4 * HOUR), {
        initiated_by: "local:mcp",
        first_title: TITLES[2],
      }),
    ],
    attention: busy
      ? [
          {
            kind: "service",
            service: "parser",
            tasks: 2,
            papers: 40,
            job_ids: [uuid(10), uuid(11)],
          },
          {
            kind: "key",
            service: "model",
            provider: "deepseek",
            code: "agent-auth",
            at: ago(HOUR),
            tasks: 4,
            papers: 40,
            job_ids: FAILED_FORTY.map(({ job_id }) => job_id),
          },
          UNREADABLE,
        ]
      : [UNREADABLE],
    jobs: {
      [uuid(RUNNING)]: { progress: { done: 3, total: 6 } },
      [uuid(2)]: { progress: { done: 412, total: 1000 } },
      [uuid(PARSING)]: { progress: { done: 0, total: 1 } },
    },
    details: {
      [uuid(RUNNING)]: {
        papers: livePapers,
        detail: {
          source_results: pdfSources(livePapers, {
            direct: ["direct", 5],
            wiley: ["publisher-api", 1],
            unpaywall: ["general-api", 4],
            "sci-hub": ["public-web", 4, 1],
          }),
        },
        usage: { calls: 4, input_tokens: 18_400, output_tokens: 620 },
        processes: { "target-2": gotByAgent(true) },
      },
      [uuid(PDF)]: {
        papers: pdfPapers,
        detail: {
          source_results: pdfSources(pdfPapers, {
            direct: ["direct", 6],
            wiley: ["publisher-api", 1],
            unpaywall: ["general-api", 4],
            "sci-hub": ["public-web", 4, 1],
            browser: ["browser", 2],
          }),
        },
        usage: { calls: 7, input_tokens: 27_500, output_tokens: 920 },
        processes: {
          "target-1": notFound,
          "target-2": gotByAgent(false),
          "target-3": {
            sources: [source("wiley", "publisher-api", 1, 6, "hit")],
          },
        },
      },
      [uuid(FULL_TEXT)]: {
        papers: [one],
        processes: {
          "target-41": {
            steps: FULL_STEPS,
            usage: { calls: 41, input_tokens: 331_000, output_tokens: 31_200 },
          },
        },
      },
      [uuid(PARSING)]: {
        papers: [parsing],
        processes: {
          "target-42": {
            steps: live,
            usage: { calls: 9, input_tokens: 82_000, output_tokens: 6100 },
          },
        },
        active: {
          count: 1,
          items: [
            {
              target_id: "target-42",
              title: parsing.title,
              started_at: ago(130_000),
              steps: [
                { step: "proofread", pages: { accepted: 4, required: 18 } },
              ],
            },
          ],
        },
        run: {
          "target-42": {
            target_id: "target-42",
            status: "running",
            literatures: [],
            sessions: [],
            steps: live.map((step) => ({ ...step, updated_at: ago(130_000) })),
            archive: {
              steps: [
                {
                  asset_id: uuid(8001),
                  step: "proofread",
                  status: "running",
                  pages: { accepted: 4, required: 18 },
                },
              ],
            },
          },
        },
      },
      [uuid(DISCOVERY)]: {
        papers: [paper(50, "", { literature_id: null, title: null })],
        detail: {
          results: [{ result: { intake_batch_id: uuid(5900) } }],
          source_results: searchSources(421, {
            openalex: [400, 312, 168],
            "semantic-scholar": [152, 140, 52],
            crossref: [96, 96, 21],
            "web-of-science": [0, 0, 0, "credential-invalid"],
          }),
        },
        sources: [
          {
            source: "openalex",
            found: 312,
            new: 168,
            incomplete: { reason: "scan-limit", code: null },
          },
          { source: "semantic-scholar", found: 140, new: 52, incomplete: null },
          { source: "crossref", found: 96, new: 21, incomplete: null },
          {
            source: "web-of-science",
            found: 0,
            new: 0,
            incomplete: {
              reason: "failed",
              code: "metadata-provider-authentication",
            },
          },
        ],
      },
      [uuid(EXPIRED)]: {
        papers: [old],
        processes: {
          "target-43": {
            sources: [
              source(
                "direct",
                "direct",
                0,
                1,
                "failed",
                "http-response-failed",
                403,
              ),
              source("browser", "browser", 4, 72, "hit"),
            ],
            unused_sources: unused,
            browser: { record: "expired", sessions: [], steps: [] },
          },
        },
      },
      [uuid(MANY)]: {
        papers: MANY_PAPERS,
        detail: {
          source_results: pdfSources(MANY_PAPERS, {
            direct: ["direct", 300, 21],
            elsevier: ["publisher-api", 141, 2],
            wiley: ["publisher-api", 61, 14, "no-fulltext-permission"],
            springer: ["publisher-api", 9],
            core: ["general-api", 168],
            "europe-pmc": ["general-api", 168],
            unpaywall: ["general-api", 168],
            "sci-hub": ["public-web", 142, 6],
            browser: ["browser", 39],
          }),
        },
        usage: { calls: 212, input_tokens: 1_840_000, output_tokens: 61_000 },
        processes: {
          "target-100": {
            cause: {
              code: "not-found",
              detail: null,
              step: null,
              source: null,
              doi: null,
              actions: ["open-page", "upload-pdf"],
            },
            sources: [
              source("unpaywall", "general-api", 0, 1, "miss"),
              source("sci-hub", "public-web", 1, 3, "miss"),
            ],
            unused_sources: unused,
          },
        },
      },
    },
  };
};

/** The busy scene, its first paper the one a workbench's Agent has open. */
export const watchedScene = (
  article: string,
  frames: readonly Buffer[] = [],
): TaskScene => {
  const scene = taskScene(true, frames),
    running = scene.details![uuid(RUNNING)]!;
  return {
    ...scene,
    details: {
      ...scene.details,
      [uuid(RUNNING)]: {
        ...running,
        papers: running.papers!.map((one, n) =>
          n ? one : { ...one, literature_id: article },
        ),
      },
    },
  };
};
