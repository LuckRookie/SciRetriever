import { exactRecord, type ExactRecordIssue } from "./exact-keys.js";
import { ContractValidationError, parseLiteratureId } from "./index.js";
import type {
  MaterialContextRequest,
  MaterialContextScope,
  MaterialContextVersions,
} from "./retrieval-context.js";

const utf8 = new TextEncoder();
const hashPattern = /^[0-9a-f]{64}$/;

export const DEFAULT_CONTEXT_BUDGET = Object.freeze({
  max_items: 20,
  max_bytes: 32768,
  token_limit: null,
});

function fail(issues: readonly ExactRecordIssue[] = []): never {
  throw new ContractValidationError(
    issues.map((i) => i.path),
    issues,
  );
}
function failField(path: string, reason: string): never {
  fail([{ path, reason }]);
}
const exact = (value: unknown, keys: readonly string[], prefix = "") =>
  exactRecord(value, keys, (issues) => fail(issues ?? []), prefix);

function integer(
  value: unknown,
  min: number,
  max: number,
  path: string,
): number {
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < min ||
    (value as number) > max
  )
    failField(path, `must be an integer between ${min} and ${max}`);
  return value as number;
}
function sha(value: unknown, path: string): string {
  if (typeof value !== "string" || !hashPattern.test(value))
    failField(path, "must be a 64-char hex sha256");
  return value;
}
function uuid(value: unknown, path: string): string {
  if (
    typeof value !== "string" ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value)
  )
    failField(path, "must be a valid uuid");
  return value;
}
function continuation(value: unknown, path: string): string | null {
  if (value === null) return null;
  if (
    typeof value !== "string" ||
    value.length > 1024 ||
    !/^[A-Za-z0-9_-]+$/.test(value)
  )
    failField(path, "must be a valid continuation token or null");
  return value;
}

function parseContextScope(value: unknown): MaterialContextScope {
  if (!value || typeof value !== "object" || Array.isArray(value))
    failField("scope", "must be an object");
  const rawScope = value as Record<string, unknown>;
  if (rawScope.kind === "library") {
    const keys = Object.hasOwn(rawScope, "collection_scope")
      ? ["kind", "collection_scope"]
      : ["kind"];
    const s = exact(rawScope, keys, "scope");
    if (
      Object.hasOwn(s, "collection_scope") &&
      s.collection_scope !== "collected" &&
      s.collection_scope !== "all"
    )
      failField("scope.collection_scope", "must be 'collected' or 'all'");
    return Object.freeze({
      kind: "library" as const,
      ...(Object.hasOwn(s, "collection_scope")
        ? { collection_scope: s.collection_scope as "collected" | "all" }
        : {}),
    });
  }
  if (rawScope.kind === "literatures") {
    const s = exact(rawScope, ["kind", "literature_ids"], "scope");
    if (
      !Array.isArray(s.literature_ids) ||
      s.literature_ids.length < 1 ||
      s.literature_ids.length > 1000
    )
      failField(
        "scope.literature_ids",
        "must be an array of 1 to 1000 literature ids",
      );
    const ids = s.literature_ids.map((id, i) => {
      try {
        return String(parseLiteratureId(id));
      } catch {
        failField(`scope.literature_ids[${i}]`, "must be a valid uuid");
      }
    });
    if (new Set(ids).size !== ids.length)
      failField("scope.literature_ids", "must not contain duplicate ids");
    return Object.freeze({
      kind: "literatures",
      literature_ids: Object.freeze(ids),
    });
  }
  failField("scope.kind", "must be 'library' or 'literatures'");
}

function parseContextVersions(
  value: unknown,
  scope: MaterialContextScope,
): MaterialContextVersions {
  if (!value || typeof value !== "object" || Array.isArray(value))
    failField("versions", "must be an object");
  const rawVersions = value as Record<string, unknown>;
  if (rawVersions.kind === "default") {
    exact(rawVersions, ["kind"], "versions");
    return Object.freeze({ kind: "default" });
  }
  if (rawVersions.kind === "explicit") {
    const v = exact(rawVersions, ["kind", "documents"], "versions");
    if (
      !Array.isArray(v.documents) ||
      v.documents.length < 1 ||
      v.documents.length > 1000
    )
      failField(
        "versions.documents",
        "must be an array of 1 to 1000 document descriptors",
      );
    const documents = v.documents.map((item, i) => {
      const prefix = `versions.documents[${i}]`;
      const d = exact(
        item,
        ["literature_id", "document_version_id", "representation_sha256"],
        prefix,
      );
      let literature_id: string;
      try {
        literature_id = String(parseLiteratureId(d.literature_id));
      } catch {
        failField(`${prefix}.literature_id`, "must be a valid uuid");
      }
      return Object.freeze({
        literature_id,
        document_version_id: uuid(
          d.document_version_id,
          `${prefix}.document_version_id`,
        ),
        representation_sha256: sha(
          d.representation_sha256,
          `${prefix}.representation_sha256`,
        ),
      });
    });
    if (
      new Set(documents.map((d) => d.document_version_id)).size !==
      documents.length
    )
      failField(
        "versions.documents",
        "must not contain duplicate document_version_id values",
      );
    if (
      scope.kind === "literatures" &&
      documents.some((d) => !scope.literature_ids.includes(d.literature_id))
    )
      failField(
        "versions.documents",
        "every document literature_id must be included in scope.literature_ids",
      );
    return Object.freeze({
      kind: "explicit",
      documents: Object.freeze(documents),
    });
  }
  failField("versions.kind", "must be 'default' or 'explicit'");
}

export function parseMaterialContextRequest(
  value: unknown,
): MaterialContextRequest {
  if (!value || typeof value !== "object" || Array.isArray(value))
    failField("$", "must be an object");
  const raw = value as Record<string, unknown>;
  const r = exact(
    {
      scope: { kind: "library", collection_scope: "collected" },
      kinds: ["document", "metadata"],
      versions: { kind: "default" },
      budget: DEFAULT_CONTEXT_BUDGET,
      continuation: null,
      ...raw,
    },
    ["query", "scope", "kinds", "versions", "budget", "continuation"],
  );
  if (typeof r.query !== "string") failField("query", "must be a string");
  const query = r.query.trim();
  if (!query || utf8.encode(query).length > 512)
    failField("query", "must be non-empty and at most 512 UTF-8 bytes");
  const scope = parseContextScope(r.scope);
  if (
    !Array.isArray(r.kinds) ||
    r.kinds.length < 1 ||
    r.kinds.length > 2 ||
    r.kinds.some((kind) => kind !== "metadata" && kind !== "document") ||
    new Set(r.kinds).size !== r.kinds.length
  )
    failField(
      "kinds",
      "must be a unique non-empty subset of ['document', 'metadata']",
    );
  const kinds = Object.freeze([...r.kinds]) as readonly (
    | "metadata"
    | "document"
  )[];
  const versions = parseContextVersions(r.versions, scope);
  if (!r.budget || typeof r.budget !== "object" || Array.isArray(r.budget))
    failField("budget", "must be an object");
  const b = exact(
    { ...DEFAULT_CONTEXT_BUDGET, ...(r.budget as Record<string, unknown>) },
    ["max_items", "max_bytes", "token_limit"],
    "budget",
  );
  const max_items = integer(b.max_items, 1, 20, "budget.max_items");
  const max_bytes = integer(b.max_bytes, 1024, 262144, "budget.max_bytes");
  let token_limit: MaterialContextRequest["budget"]["token_limit"] = null;
  if (b.token_limit !== null) {
    const t = exact(
      b.token_limit,
      ["tokenizer", "max_tokens"],
      "budget.token_limit",
    );
    if (
      typeof t.tokenizer !== "string" ||
      !/^[a-z][a-z0-9._-]{0,63}$/.test(t.tokenizer)
    )
      failField(
        "budget.token_limit.tokenizer",
        "must match ^[a-z][a-z0-9._-]{0,63}$",
      );
    token_limit = Object.freeze({
      tokenizer: t.tokenizer,
      max_tokens: integer(
        t.max_tokens,
        1,
        1000000,
        "budget.token_limit.max_tokens",
      ),
    });
  }
  return Object.freeze({
    query,
    scope,
    kinds,
    versions,
    budget: Object.freeze({ max_items, max_bytes, token_limit }),
    continuation: continuation(r.continuation, "continuation"),
  });
}
