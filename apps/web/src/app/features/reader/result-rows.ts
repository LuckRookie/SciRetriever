import type { ProcessorResultRef } from "@sciretriever/contracts";
import { shortTime } from "../../strings.js";

const QUESTION_LENGTH = 24;

/**
 * What a summary was asked to do (reading-experience 1.3 “加工结果”), from its stored spec:
 * “概览”, “详细分析”, or the question itself, shortened. Null for a spec
 * that names none of them.
 */
export function summaryAngle(spec: unknown): string | null {
  if (typeof spec !== "object" || spec === null) return null;
  const purpose = "purpose" in spec ? spec.purpose : undefined,
    question = "question" in spec ? spec.question : undefined;
  if (purpose === "overview") return "概览";
  if (purpose === "detailed") return "详细分析";
  if (purpose !== "question" || typeof question !== "string") return null;
  const text = question.replace(/\s+/gu, " ").trim();
  if (!text) return null;
  const letters = [...text];
  return letters.length > QUESTION_LENGTH
    ? `${letters.slice(0, QUESTION_LENGTH).join("")}…`
    : text;
}

/**
 * A row's time, as the site writes it (design core rule 6). A row from an
 * earlier year is written as a date only; when another row ran that same
 * day, its clock is added so the two can be told apart.
 */
export function resultTime(
  created: unknown,
  others: readonly unknown[],
  now: Date = new Date(),
): string {
  const text = shortTime(created, now),
    date = new Date(String(created));
  if (Number.isNaN(date.getTime()) || date.getFullYear() === now.getFullYear())
    return text;
  const day = date.toDateString();
  const sameDay = others.filter(
    (other) => new Date(String(other)).toDateString() === day,
  ).length;
  if (sameDay < 2) return text;
  const clock = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  return `${text} ${clock}`;
}

/** The address of one fixed result, as the summary and the result page read it. */
export function resultAddress(ref: ProcessorResultRef): {
  result: string;
  resultHash: string;
} {
  return { result: ref.result_id, resultHash: ref.content_sha256 };
}
