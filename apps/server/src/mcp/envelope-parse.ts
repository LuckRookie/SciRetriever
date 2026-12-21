import {
  ContractValidationError,
  parseSchema,
  type Schema,
} from "@sciretriever/contracts";

/** Errors whose field paths already start at the tool's arguments (not at `request`). */
const WHOLE_ARGUMENT_ERRORS = new WeakSet<ContractValidationError>();

/**
 * Parse a tool's whole arguments with its contract schema, so an unknown
 * `operation` or `kind` is reported by the same parser as everything else.
 */
export function parseWholeArguments(
  schema: Schema<unknown>,
  args: Record<string, unknown>,
): void {
  try {
    parseSchema(schema, args);
  } catch (error) {
    if (error instanceof ContractValidationError)
      WHOLE_ARGUMENT_ERRORS.add(error);
    throw error;
  }
}

/** True when the error's paths need no `request.` prefix. */
export const isWholeArgumentError = (error: ContractValidationError): boolean =>
  WHOLE_ARGUMENT_ERRORS.has(error);
