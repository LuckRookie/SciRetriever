import { DatabaseSync } from "node:sqlite";
import { initializeCurrentCatalog } from "../src/storage/sqlite/catalog-layout.js";

/** Minutes after eight, on the day the fixtures happen. */
export const at = (minute: number) =>
  new Date(
    Date.parse("2026-12-20T08:00:00.000Z") + minute * 60_000,
  ).toISOString();
export const NOW = at(24 * 60);

const operation = (name: string, request: unknown = {}) => ({
  schema_version: 3,
  request: { operations: [{ operation: name, request }] },
});
export const SELECTORS = {
  pdf: { schema_version: 2, goal: "pdf" },
  parse: { schema_version: 2, goal: "parser" },
  archive: operation("build-archive"),
  topic: (query: string) =>
    operation("acquire-metadata", { kind: "topic", query }),
  duplicates: operation("duplicate-scan"),
};

interface TargetSeed {
  readonly literature?: string;
  readonly disposition?: string;
  readonly stage?: string;
  readonly failure?: string;
  readonly minutes?: number;
}
interface JobSeed {
  readonly selector: unknown;
  readonly status?: string;
  readonly created: number;
  readonly finished?: number;
  readonly actor?: string;
  readonly targets?: readonly TargetSeed[];
}
/**
 * The rows the reads of the task page go through. Foreign keys are off: what
 * the rows point to is only there where a test asks for it.
 */
export function taskPageCatalog(path = ":memory:") {
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: false });
  if (path === ":memory:") initializeCurrentCatalog(db);
  let sequence = 0,
    file = 0;
  const event = (
    job: string,
    kind: string,
    payload: Record<string, unknown>,
    minute = 0,
  ) =>
    db
      .prepare("INSERT INTO execution_events VALUES(?,?,?,?,?,?)")
      .run(
        `event-${++sequence}`,
        job,
        sequence,
        kind,
        JSON.stringify(payload),
        at(minute),
      );
  return {
    db,
    event,
    paper(id: string, title: string, options: { library?: boolean } = {}) {
      db.prepare("INSERT INTO literatures VALUES(?,?,'published')").run(
        id,
        `meta-${id}`,
      );
      db.prepare(
        "INSERT INTO literature_metadata(literature_id,metadata_revision,metadata_sha256,title) VALUES(?,1,?,?)",
      ).run(id, "0".repeat(64), title);
      if (options.library !== false)
        db.prepare("INSERT INTO library_collected VALUES(?,NULL)").run(id);
    },
    pdf(literature: string, asset = `pdf-${literature}`) {
      const sha = (++file).toString(16).padStart(64, "0");
      db.prepare("INSERT INTO assets VALUES(?,?,?,?,?)").run(
        asset,
        sha,
        file,
        "application/pdf",
        `fixture/${asset}`,
      );
      db.prepare(
        "INSERT INTO literature_assets VALUES(?,?,?,'primary-pdf','source',NULL)",
      ).run(`link-${asset}`, literature, asset);
      return asset;
    },
    /** A readable text of the paper's main PDF. */
    text(literature: string, asset = `pdf-${literature}`) {
      const sha = String(
        db.prepare("SELECT sha256 FROM assets WHERE asset_id=?").get(asset)!
          .sha256,
      );
      const values: Record<string, string | number | null> = {
        document_version_id: `version-${literature}`,
        document_id: `document-${literature}`,
        schema_version: 2,
        literature_id: literature,
        source_asset_id: asset,
        source_sha256: sha,
        source_byte_size: 1,
        source_media_type: "application/pdf",
        source_artifact_path: "a",
        builder_version: "1",
        locator_scheme: "1",
        representation_sha256: sha,
        markdown_artifact_path: "b",
        markdown_sha256: sha,
        markdown_byte_size: 1,
        markdown_media_type: "text/markdown",
        structure_artifact_path: "c",
        structure_sha256: sha,
        structure_byte_size: 1,
        structure_media_type: "application/json",
        proofread_id: "p",
        proofread_content_sha256: sha,
        created_at: at(0),
      };
      const keys = Object.keys(values);
      db.prepare(
        `INSERT INTO document_versions(${keys.join(",")}) VALUES(${keys.map(() => "?").join(",")})`,
      ).run(...Object.values(values));
      db.prepare("INSERT INTO document_defaults VALUES(?,?,1)").run(
        `document-${literature}`,
        `version-${literature}`,
      );
    },
    issue(literature: string, step: string, reason: string, minute = 0) {
      db.prepare(
        "INSERT INTO archive_issues VALUES(?,?,?,?,?,'{}',NULL,?)",
      ).run(
        `issue-${literature}-${step}`,
        literature,
        `pdf-${literature}`,
        step,
        reason,
        at(minute),
      );
    },
    job(id: string, seed: JobSeed) {
      const status = seed.status ?? "completed";
      db.prepare("INSERT INTO execution_jobs VALUES(?,?,?,?,?,?,?,?)").run(
        id,
        "literature",
        JSON.stringify(seed.selector),
        "1",
        status,
        id,
        at(seed.created),
        seed.finished === undefined ? null : at(seed.finished),
      );
      db.prepare("INSERT INTO job_origins VALUES(?,?,'fixture',?)").run(
        id,
        seed.actor ?? "local:web",
        at(seed.created),
      );
      (seed.targets ?? []).forEach((target, ordinal) => {
        const target_id =
          target.literature === undefined
            ? `${id}:${ordinal}`
            : `${id}-${ordinal}`;
        const disposition = target.disposition ?? "completed";
        db.prepare(
          "INSERT INTO execution_targets(target_id,job_id,ordinal,literature_id,stage,disposition) VALUES(?,?,?,?,?,?)",
        ).run(
          target_id,
          id,
          ordinal,
          target.literature ?? null,
          target.stage ?? (disposition === "pending" ? "queued" : disposition),
          disposition,
        );
        if (disposition !== "pending" || target.stage)
          db.prepare(
            "INSERT INTO execution_attempts(attempt_id,target_id,stage,status,started_at,finished_at,failure_code) VALUES(?,?,'acquisition',?,?,?,?)",
          ).run(
            `${target_id}-attempt`,
            target_id,
            disposition === "failed"
              ? "failed"
              : disposition === "pending"
                ? "running"
                : disposition === "interrupted"
                  ? "interrupted"
                  : "completed",
            at(seed.created),
            disposition === "pending"
              ? null
              : at(seed.created + (target.minutes ?? 1)),
            target.failure ?? null,
          );
      });
    },
    attempt(
      job: string,
      ordinal: number,
      source: string,
      result: string,
      more: Record<string, unknown> = {},
      minute = 0,
    ) {
      event(job, "acquisition-attempt", {
        target_id: `${job}-${ordinal}`,
        attempt_id: `${job}-${ordinal}-attempt`,
        attempt: {
          stage: "public-web",
          source,
          result,
          requested: true,
          started_at: at(minute),
          finished_at: at(minute + 1),
          ...more,
        },
      });
    },
    batch(
      id: string,
      seed: {
        readonly created: number;
        readonly finished?: number;
        readonly state?: string;
        readonly result?: string;
        readonly label?: string;
        readonly by?: string;
        readonly papers?: readonly string[];
        /** When a file or row was last sent. */
        readonly sent?: number;
      },
    ) {
      const state = seed.state ?? "finished";
      db.prepare(
        "INSERT INTO intake_batches(batch_id,kind,default_label,label,origin,created_at,finished_at,state,result,initiated_by,request_json) VALUES(?,'import',?,NULL,'web',?,?,?,?,?,'{}')",
      ).run(
        id,
        seed.label ?? "文件导入",
        at(seed.created),
        seed.finished === undefined ? null : at(seed.finished),
        state,
        state === "finished" ? (seed.result ?? "completed") : null,
        seed.by ?? "local:web",
      );
      for (const paper of seed.papers ?? [])
        db.prepare(
          "INSERT INTO intake_batch_members VALUES(?,?,'created')",
        ).run(id, paper);
      if (seed.sent !== undefined)
        db.prepare(
          "INSERT INTO import_sessions(batch_id,library_key,library_json,format,scope,import_user_tags,active,created_at,updated_at) VALUES(?,?,?,'bibtex','all',0,1,?,?)",
        ).run(
          id,
          `library-${id}`,
          JSON.stringify({
            system: "bibtex",
            library_id: "",
            identity: "adhoc",
            name: "",
          }),
          at(seed.created),
          at(seed.sent),
        );
    },
  };
}
