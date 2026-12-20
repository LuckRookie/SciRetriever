export const TASK_READ_SCHEMA = {
  type: "object" as const,
  properties: {
    job_id: { type: "string" },
    event_cursor: {
      anyOf: [{ type: "integer", minimum: 0 }, { type: "null" }],
    },
    event_limit: { type: "integer", minimum: 0, maximum: 500 },
    target_cursor: {
      anyOf: [{ type: "integer", minimum: 0 }, { type: "null" }],
    },
    target_limit: { type: "integer", minimum: 1, maximum: 1000 },
  },
  required: ["job_id"],
  additionalProperties: false,
};

export function validationFailureMessage(
  isRequest: boolean,
  fieldSummary: string,
): string {
  if (isRequest)
    return fieldSummary
      ? `Invalid tool arguments${fieldSummary}. Check the reported fields and schema, then retry.`
      : "Invalid tool arguments. Check the tool schema and retry.";
  return fieldSummary
    ? `Request contract validation failed${fieldSummary}. Fix the reported fields and retry.`
    : "Request contract validation failed. Check required fields and value types, then retry.";
}
