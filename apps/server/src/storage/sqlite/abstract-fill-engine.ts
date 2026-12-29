import type { DatabaseSync } from "node:sqlite";
import type {
  AbstractFillOperationRequest,
  AbstractFillProgress,
  AbstractFillScope,
  Identifier,
  LiteratureId,
} from "@sciretriever/contracts";
import type { ExecutionJobStatus } from "./worker.js";
const { visibleLiteratureSql }: typeof import("./intake-visibility.js") =
  await import(
    new URL(
      import.meta.url.endsWith(".ts")
        ? "./intake-visibility.ts"
        : "./intake-visibility.js",
      import.meta.url,
    ).href
  );

/** A paper without an abstract, and what a source can be asked by. */
export interface AbstractPaper {
  readonly literature_id: LiteratureId;
  /** When it came here: a task is only about papers that were here before it. */
  readonly intake_at: string;
  readonly identifiers: readonly Identifier[];
  /** Its OpenAlex number, looked up only when it has no DOI. */
  readonly openalex: string | null;
}
/** A task that asked for abstracts before, with how far it came. */
export interface AbstractRun {
  readonly job_id: string;
  readonly status: ExecutionJobStatus;
  readonly created_at: string;
  readonly request: AbstractFillOperationRequest;
  readonly progress: AbstractFillProgress | null;
}
export type AbstractFillRead =
  | {
      readonly op: "page";
      readonly scope: AbstractFillScope;
      readonly after: string | null;
      readonly through: string | null;
      readonly limit: number;
    }
  | { readonly op: "runs" }
  | { readonly op: "progress"; readonly job_id: string };
export interface AbstractFillCommand {
  readonly kind: "abstract_fill";
  readonly request: AbstractFillRead;
}

/** The latest of a task's saved states; each is whole by itself. */
export function abstractFillProgress(
  db: DatabaseSync,
  jobId: string,
): AbstractFillProgress | null {
  const row = db
    .prepare(
      `SELECT json_extract(payload_json,'$.progress') AS progress
       FROM execution_events INDEXED BY task_event_target
       WHERE job_id=? AND json_extract(payload_json,'$.target_id')=? AND kind='abstract-fill-progress'
       ORDER BY sequence DESC LIMIT 1`,
    )
    .get(jobId, `${jobId}:0`) as { progress: string } | undefined;
  return row ? (JSON.parse(row.progress) as AbstractFillProgress) : null;
}

/** In the order of ids, so that a place in it says all that was gone through. */
function page(
  db: DatabaseSync,
  r: Extract<AbstractFillRead, { op: "page" }>,
): readonly AbstractPaper[] {
  const named = r.scope.kind === "literatures",
    identifier = (namespace: string) =>
      `SELECT 1 FROM literature_metadata_identifiers i WHERE i.literature_id=m.literature_id AND i.namespace='${namespace}'`;
  return db
    .prepare(
      `SELECT m.literature_id,
         COALESCE((SELECT intake_at FROM literature_intake n WHERE n.literature_id=m.literature_id),'') AS intake_at,
         (SELECT json_group_array(json_object('namespace',i.namespace,'value',i.value))
            FROM literature_metadata_identifiers i WHERE i.literature_id=m.literature_id) AS identifiers,
         CASE WHEN EXISTS(${identifier("doi")}) THEN NULL ELSE (
           SELECT p.source_record_id FROM literature_metadata_observations l
             JOIN metadata_observations o ON o.observation_id=l.observation_id
             JOIN provenances p ON p.provenance_id=o.provenance_id
             WHERE l.literature_id=m.literature_id AND p.source_name='openalex'
             AND p.source_record_id IS NOT NULL LIMIT 1) END AS openalex
       FROM literature_metadata m
       WHERE m.abstract IS NULL AND m.literature_id>?
         ${r.through === null ? "" : "AND m.literature_id<=?"}
         ${named ? "AND m.literature_id IN (SELECT value FROM json_each(?))" : "AND NOT EXISTS(SELECT 1 FROM library_collected c WHERE c.literature_id=m.literature_id)"}
         AND ${visibleLiteratureSql("m.literature_id")}
       ORDER BY m.literature_id LIMIT ?`,
    )
    .all(
      r.after ?? "",
      ...(r.through === null ? [] : [r.through]),
      ...(r.scope.kind === "literatures"
        ? [JSON.stringify(r.scope.literature_ids)]
        : []),
      r.limit,
    )
    .map((row) => ({
      literature_id: row.literature_id as LiteratureId,
      intake_at: String(row.intake_at),
      identifiers: JSON.parse(String(row.identifiers)) as Identifier[],
      openalex: row.openalex as string | null,
    }));
}

const runs = (db: DatabaseSync): readonly AbstractRun[] =>
  db
    .prepare(
      `SELECT job_id,status,created_at,json_extract(selector_json,'$.request.operations[0].request') AS request
       FROM execution_jobs
       WHERE json_extract(selector_json,'$.request.operations[0].operation')='fill-abstracts'
       ORDER BY created_at,job_id`,
    )
    .all()
    .map((row) => ({
      job_id: String(row.job_id),
      status: row.status as ExecutionJobStatus,
      created_at: String(row.created_at),
      request: JSON.parse(String(row.request)) as AbstractFillOperationRequest,
      progress: abstractFillProgress(db, String(row.job_id)),
    }));

export function readAbstractFill(db: DatabaseSync, r: AbstractFillRead) {
  return r.op === "page"
    ? page(db, r)
    : r.op === "runs"
      ? runs(db)
      : abstractFillProgress(db, r.job_id);
}
