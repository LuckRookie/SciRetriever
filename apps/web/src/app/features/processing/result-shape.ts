import {
  parseAssetId,
  parseProcessorValueChecks,
  type ProcessorValueCheck,
  parseProcessorCitation,
  processorJson,
  type ProcessorJson,
  type ProcessorRecord,
} from "@sciretriever/contracts";
import { record, listField, stringField } from "../../data/wire.js";
export type ResultRow = ProcessorRecord & {
  result_id: string;
  value_checks: readonly ProcessorValueCheck[];
};
/**
 * A field value in words, never as JSON (2-B16); result details and
 * knowledge hits share it. A measured value reads “值 单位”, a list is
 * joined, any other object reads “键：值” pairs; empty is “缺”, with the
 * reason the operator gave.
 */
export function fieldValue(
  value: ProcessorJson,
  missing: string | null = null,
  depth = 0,
): string {
  if (value === null) return missing ? `缺（${missing}）` : "缺";
  if (typeof value === "boolean") return value ? "是" : "否";
  if (typeof value !== "object") return String(value);
  if (Array.isArray(value))
    return value.length
      ? value.map((entry) => fieldValue(entry, null, depth + 1)).join("；")
      : "无";
  const measured = measuredValue(value);
  if (measured !== undefined) return measured;
  if (depth >= 4) return "…";
  const entries = Object.entries(value);
  return entries.length
    ? entries
        .map(
          ([name, entry]) => `${name}：${fieldValue(entry, null, depth + 1)}`,
        )
        .join("；")
    : "无";
}
/**
 * “值 单位” for an object holding only `value`, `raw` and `unit` (the
 * written form first, then the number); undefined for any other object.
 */
function measuredValue(value: { [key: string]: ProcessorJson }) {
  const keys = Object.keys(value),
    { value: number, raw, unit } = value;
  if (
    !keys.some((key) => key === "value" || key === "raw") ||
    keys.some((key) => key !== "value" && key !== "raw" && key !== "unit") ||
    !(number === undefined || number === null || typeof number === "number") ||
    !(raw === undefined || raw === null || typeof raw === "string") ||
    !(unit === undefined || unit === null || typeof unit === "string")
  )
    return undefined;
  const base =
    (typeof raw === "string" && raw.trim()) ||
    (typeof number === "number" ? String(number) : "");
  if (!base) return "缺";
  const suffix = unit?.trim() ?? "";
  return suffix && !base.endsWith(suffix) ? `${base} ${suffix}` : base;
}
/** A cell or evidence value; null keeps its own meaning there. */
export function display(value: ProcessorJson): string {
  if (value === null) return "无法判断 / 未报告";
  const text = fieldValue(value);
  return text.length > 800 ? `${text.slice(0, 800)}…` : text;
}
export const rowKey = (row: ResultRow) =>
  JSON.stringify([row.result_id, row.record_id]);
export const pointerFor = (field: string) =>
  field.startsWith("/")
    ? field
    : `/${field.replace(/~/g, "~0").replace(/\//g, "~1")}`;
export function parseRow(value: unknown): ResultRow {
  const row = record(value, "result row");
  const missing = record(row.missing, "missing fields");
  if (Object.values(missing).some((v) => typeof v !== "string"))
    throw new Error("缺失字段说明无效");
  const parsed = {
    result_id: String(parseAssetId(row.result_id)),
    record_id: stringField(row, "record_id"),
    payload: processorJson(row.payload, 8 * 1024 * 1024),
    missing: missing as Record<string, string>,
    evidence: listField(row, "evidence").map((value) => {
      const source = record(value, "field evidence");
      return {
        pointer: stringField(source, "pointer"),
        sources: listField(source, "sources").map(parseProcessorCitation),
      };
    }),
  };
  return {
    ...parsed,
    value_checks: parseProcessorValueChecks(row.value_checks, {
      kind: "records",
      schema: {},
      records: [parsed],
    }),
  };
}
export function schemaFor(
  schema: Record<string, unknown>,
  field: string,
): Record<string, unknown> {
  const keys = field.startsWith("/")
    ? field
        .slice(1)
        .split("/")
        .map((k) => k.replace(/~1/g, "/").replace(/~0/g, "~"))
    : [field];
  let current = schema;
  for (const key of keys) {
    const variants = [
      current,
      ...(Array.isArray(current.anyOf) ? current.anyOf : []),
    ];
    let next: Record<string, unknown> | null = null;
    for (const variant of variants) {
      if (!variant || typeof variant !== "object" || Array.isArray(variant))
        continue;
      const properties = (variant as Record<string, unknown>).properties;
      if (
        !properties ||
        typeof properties !== "object" ||
        Array.isArray(properties)
      )
        continue;
      const value = (properties as Record<string, unknown>)[key];
      if (value && typeof value === "object" && !Array.isArray(value))
        next = value as Record<string, unknown>;
    }
    if (!next) return {};
    current = next;
  }
  return current;
}
export function fieldType(schema: Record<string, unknown>): string {
  const values = [schema, ...(Array.isArray(schema.anyOf) ? schema.anyOf : [])];
  for (const raw of values) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const type = (raw as Record<string, unknown>).type;
    const types = Array.isArray(type) ? type : [type];
    for (const t of [
      "number",
      "integer",
      "boolean",
      "string",
      "object",
      "array",
    ])
      if (types.includes(t)) return t;
  }
  return "string";
}
