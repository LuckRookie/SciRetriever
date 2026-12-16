/** Shared setup for the capture follow-up tests (技术篇 03 网页收藏“收藏之后”). */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect } from "vitest";
import {
  EMPTY_METADATA,
  parseMetadataObservation,
  type Identifier,
  type LiteratureId,
  type MetadataObservation,
} from "@sciretriever/contracts";
import { createApplication } from "../src/bootstrap/application.js";
import type { CaptureOptions } from "../src/entry/capture.js";
import { machineBusinessRoutes } from "../src/bootstrap/machine-routes.js";
import { startWorkbenchHttp } from "../src/workbench/http.js";
import { ProductionWorkbenchSession } from "../src/workbench/production-session.js";
import { workbenchPdf } from "../src/workbench/synthetic-fixture.js";
import { syntheticCaptureRequest } from "./intake-page-fixture.js";
import {
  WORKBENCH_TEST_PASSWORD,
  workbenchTestAccess,
} from "./workbench-auth-fixture.js";
function makeObservation(
  recordId: string,
  title: string,
  identifiers: readonly Identifier[],
): MetadataObservation {
  return parseMetadataObservation({
    observation_id: randomUUID(),
    provenance: {
      provenance_id: randomUUID(),
      source_kind: "metadata-provider",
      source_name: "crossref",
      source_record_id: recordId,
      observed_at: new Date().toISOString(),
      input_sha256: createHash("sha256").update(recordId).digest("hex"),
      parameters_sha256: null,
    },
    metadata: {
      ...EMPTY_METADATA,
      title,
      abstract: "Synthetic abstract",
      identifiers,
    },
    source_type: null,
    source_type_mapping_version: null,
    version_role: null,
    version_links: [],
    declared_keywords: [],
    reference_texts: [],
    reference_count: null,
    cited_by_count: null,
    asset_hints: [],
  });
}

export function readSql(
  home: string,
  query: string,
  ...params: (string | number)[]
) {
  const db = new DatabaseSync(join(home, "catalog.sqlite"), { readOnly: true });
  try {
    return db.prepare(query).all(...params);
  } finally {
    db.close();
  }
}

export function execSql(
  home: string,
  query: string,
  ...params: (string | number)[]
) {
  const db = new DatabaseSync(join(home, "catalog.sqlite"));
  try {
    db.prepare(query).run(...params);
  } finally {
    db.close();
  }
}

export const startEventCount = (home: string, jobId: string) =>
  readSql(
    home,
    "SELECT event_id FROM execution_events WHERE job_id=? AND kind='task-start-requested'",
    jobId,
  ).length;

export async function followUpFixture(options?: {
  readonly existingHome?: string;
  readonly restoreRequestedTasks?: boolean;
  readonly capture?: CaptureOptions;
  readonly delayCompletion?: {
    readonly started: () => void;
    readonly gate: Promise<void>;
  };
}) {
  const home =
    options?.existingHome ??
    (await mkdtemp(join(tmpdir(), "sciretriever-capture-followup-")));
  if (!options?.existingHome) {
    await mkdir(join(home, ".sciretriever"), { mode: 0o700 });
    await writeFile(
      join(home, ".sciretriever", "config.toml"),
      '[sources.acquisition]\nmode = "custom"\nproviders = []\n',
      { mode: 0o600 },
    );
  }
  let lookupCalls = 0;
  const port = {
    provider_name: "crossref" as const,
    open_lookup(key: { readonly identifiers: readonly Identifier[] }) {
      let done = false;
      return {
        async pull_raw_item() {
          if (done) return null;
          done = true;
          lookupCalls += 1;
          if (options?.delayCompletion) {
            options.delayCompletion.started();
            await options.delayCompletion.gate;
          }
          return { raw_item: {}, source_exhausted_after: true };
        },
        convert_raw_item: () => ({
          relations: [],
          observations: [
            makeObservation(
              JSON.stringify(key.identifiers),
              "Follow-up Synthetic Paper",
              key.identifiers,
            ),
          ],
        }),
      };
    },
  };
  const app = await createApplication(home, {
    indexRefreshIntervalMs: null,
    importSessions: { maintain: false },
    ...(options?.restoreRequestedTasks !== undefined
      ? { restoreRequestedTasks: options.restoreRequestedTasks }
      : {}),
    ...(options?.capture ? { capture: options.capture } : {}),
    metadata: { lookup_ports: [port], topic_search_ports: [] },
    acquisitionAssembly: {
      doiLandingSource: {
        source_name: "doi-landing",
        ready: true,
        acquisition_stage: "public-web",
        discover: async () => [],
      },
    },
  });
  const session = new ProductionWorkbenchSession(null, undefined);
  const server = await startWorkbenchHttp({
    session,
    access: workbenchTestAccess,
    assets: new Map([["/", { contentType: "text/html", body: "fixture" }]]),
    machine: { routes: machineBusinessRoutes(app) },
  });
  async function saveRaw(body: Record<string, unknown>) {
    const res = await fetch(`${server.origin}/api/v1/intake/pages/save`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${WORKBENCH_TEST_PASSWORD}`,
        "Content-Type": "application/json",
        "X-Sciretriever-Protocol-Version": "1",
      },
      body: JSON.stringify({ protocol_version: 1, request: body }),
    });
    return { status: res.status, body: await res.json() };
  }
  async function save(body: Record<string, unknown>) {
    const { status, body: json } = await saveRaw(body);
    expect(status).toBe(200);
    return json.result;
  }
  async function waitReplay(
    body: Record<string, unknown>,
    check: (result: Record<string, unknown>) => boolean,
  ) {
    const deadline = Date.now() + 15_000;
    let last: Record<string, unknown> = {};
    while (Date.now() < deadline) {
      last = await save(body);
      if (check(last)) return last;
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error(`waitReplay timed out: ${JSON.stringify(last)}`);
  }
  const jobs = () =>
    readSql(
      home,
      "SELECT j.job_id, j.status, j.selector_json, o.actor FROM execution_jobs j LEFT JOIN job_origins o USING(job_id) ORDER BY j.created_at, j.job_id",
    ) as {
      job_id: string;
      status: string;
      selector_json: string;
      actor: string | null;
    }[];
  const seedDoi = async (doi: string, title: string) => {
    const r = doiReq(doi, title);
    await save(r);
    return (await waitReplay(
      r,
      (x) => (x.metadata as { status: string }).status === "completed",
    )) as { literature_id: LiteratureId; metadata: { job_id: string } };
  };
  const pdfJobs = () =>
    jobs().filter((j) => j.selector_json.includes('"goal":"pdf"'));
  return {
    home,
    app,
    server,
    save,
    saveRaw,
    waitReplay,
    seedDoi,
    jobs,
    pdfJobs,
    lookupCalls: () => lookupCalls,
    async close(keepHome = false) {
      await server.close();
      await app.close();
      if (!keepHome) await rm(home, { recursive: true, force: true });
    },
  };
}

export function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

export async function* pdfChunks(label?: string) {
  yield workbenchPdf(label);
}

export const doiReq = (
  doi: string,
  title: string,
  follow_up?: { readonly acquire_pdf: boolean; readonly archive: boolean },
  extra?: Record<string, unknown>,
) => ({
  ...captureReq(
    {
      request_id: randomUUID(),
      metadata: { title, identifiers: [{ namespace: "doi", value: doi }] },
    },
    follow_up,
  ),
  ...extra,
});

export function captureReq(
  input: Parameters<typeof syntheticCaptureRequest>[0],
  follow_up?: { readonly acquire_pdf: boolean; readonly archive: boolean },
): Record<string, unknown> {
  const base = syntheticCaptureRequest(input) as Record<string, unknown>;
  return follow_up ? { ...base, follow_up } : base;
}

export function seedProofreadDocument(home: string, literatureId: string) {
  const db = new DatabaseSync(join(home, "catalog.sqlite"));
  try {
    db.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
    const asset = db
      .prepare(
        "SELECT a.asset_id, a.sha256, a.size_bytes, a.media_type, a.relative_path FROM literature_assets la JOIN assets a ON a.asset_id=la.asset_id WHERE la.literature_id=? AND la.role='primary-pdf'",
      )
      .get(literatureId) as {
      asset_id: string;
      sha256: string;
      size_bytes: number;
      media_type: string;
      relative_path: string;
    };
    const now = new Date().toISOString();
    const manifestSha = "1".repeat(64),
      mdSha = "2".repeat(64),
      structSha = "3".repeat(64),
      contentSha = "4".repeat(64),
      repSha = "5".repeat(64);
    const manifestPath = `objects/pf-${literatureId}.json`,
      mdPath = `objects/md-${literatureId}.md`,
      structPath = `objects/st-${literatureId}.json`;
    for (const [p, s, m] of [
      [manifestPath, manifestSha, "application/json"],
      [mdPath, mdSha, "text/markdown"],
      [structPath, structSha, "application/json"],
    ] as const)
      db.prepare(
        "INSERT INTO artifact_objects(artifact_id,relative_path,sha256,byte_size,media_type) VALUES(?,?,?,10,?)",
      ).run(randomUUID(), p, s, m);
    const proofreadId = randomUUID();
    db.prepare(
      "INSERT INTO proofread_versions(proofread_id,part_asset_id,part_sha256,content_sha256,status,manifest_reference,manifest_sha256,manifest_size,manifest_media_type,created_at) VALUES(?,?,?,?,'complete',?,?,10,'application/json',?)",
    ).run(
      proofreadId,
      asset.asset_id,
      asset.sha256,
      contentSha,
      manifestPath,
      manifestSha,
      now,
    );
    db.prepare(
      "INSERT INTO proofread_current(part_asset_id,manual_revision,part_sha256,proofread_id,revision) VALUES(?,0,?,?,1)",
    ).run(asset.asset_id, asset.sha256, proofreadId);
    const docVersionId = randomUUID(),
      docId = randomUUID();
    db.prepare(
      "INSERT INTO document_versions(document_version_id,document_id,schema_version,literature_id,source_asset_id,source_sha256,source_byte_size,source_media_type,source_artifact_path,builder_version,locator_scheme,representation_sha256,markdown_artifact_path,markdown_sha256,markdown_byte_size,markdown_media_type,structure_artifact_path,structure_sha256,structure_byte_size,structure_media_type,proofread_id,proofread_content_sha256,created_at) VALUES(?,?,2,?,?,?,?,?,?,'v2','paragraph',?,?,?,10,'text/markdown',?,?,10,'application/json',?,?,?)",
    ).run(
      docVersionId,
      docId,
      literatureId,
      asset.asset_id,
      asset.sha256,
      asset.size_bytes,
      asset.media_type,
      asset.relative_path,
      repSha,
      mdPath,
      mdSha,
      structPath,
      structSha,
      proofreadId,
      contentSha,
      now,
    );
    db.prepare(
      "INSERT INTO document_defaults(document_id,document_version_id,revision) VALUES(?,?,1)",
    ).run(docId, docVersionId);
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}
