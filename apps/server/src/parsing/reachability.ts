import { isQuotaExhaustedError } from "../application/portal-gate.js";
import { ParsingFailure, type RawParserBackend } from "./ports.js";
import {
  createMinerUHealthProbe,
  MinerUHealthError,
} from "./backends/mineru/health.js";

/** Whether the configured parse service is there now, however it answers. */
export interface ParserReachability {
  reachable(signal?: AbortSignal): Promise<boolean>;
  /** How often a task waiting for the service has it asked; a minute by default. */
  readonly ask_every_ms?: number;
}
/**
 * The parse service itself does not answer: nothing was found out about the
 * paper, so nothing is recorded against it, and the task that met this waits
 * for the service (spec 9.11).
 */
export class ParserUnreachableError extends ParsingFailure {
  constructor() {
    super("parser-unavailable");
    this.name = "ParserUnreachableError";
  }
}

/** What kept a paper from being tried at all: nothing is recorded against it. */
export const notThePaper = (error: unknown): boolean =>
  isQuotaExhaustedError(error) || error instanceof ParserUnreachableError;

const HEALTH_WAIT_MS = 5_000;
/** Answers of a service that is there but set up wrongly: waiting changes nothing. */
const ANSWERED: ReadonlySet<string> = new Set([
  "parser-redirect-refused",
  "parser-credential-rejected",
  "parser-release-mismatch",
  "parser-protocol-mismatch",
  "parser-response-invalid",
] satisfies MinerUHealthError["code"][]);
/** The service's own health answer, waited for a few seconds; null without a usable configuration. */
export function createParserReachability(
  options: Parameters<typeof createMinerUHealthProbe>[0],
): ParserReachability | null {
  let probe: ReturnType<typeof createMinerUHealthProbe>;
  try {
    probe = createMinerUHealthProbe(options);
  } catch (error) {
    if (error instanceof ParsingFailure || error instanceof MinerUHealthError)
      return null;
    throw error;
  }
  return {
    reachable: async (signal) => {
      const late = AbortSignal.timeout(HEALTH_WAIT_MS);
      try {
        await probe.health(signal ? AbortSignal.any([signal, late]) : late);
        return true;
      } catch (error) {
        signal?.throwIfAborted();
        return error instanceof MinerUHealthError && ANSWERED.has(error.code);
      }
    },
  };
}

/** A paper the service was lost with this many times is what brings it down. */
const LOSSES_PER_PAPER = 5;
/**
 * Tell a service that is down from a paper it could not parse. One that the
 * service keeps being lost with fails alone, or its task would wait and try
 * it for ever; the times a paper only found the service away do not count.
 * Counted in this process, for every way to a parse.
 */
export function tellUnreachable(
  inner: RawParserBackend,
  service: ParserReachability,
): RawParserBackend {
  const losses = new Map<string, number>();
  return {
    identity: (profile) => inner.identity(profile),
    parseRaw: async (request, profile, signal) => {
      const paper = `${request.source_asset_id}:${profile}`;
      try {
        const output = await inner.parseRaw(request, profile, signal);
        losses.delete(paper);
        return output;
      } catch (error) {
        if (
          !signal?.aborted &&
          error instanceof ParsingFailure &&
          error.code === "parser-unavailable" &&
          !(await service.reachable(signal))
        ) {
          const lost = (losses.get(paper) ?? 0) + (error.taken ? 1 : 0);
          losses.delete(paper);
          if (lost < LOSSES_PER_PAPER) {
            if (lost) losses.set(paper, lost);
            throw new ParserUnreachableError();
          }
        }
        throw error;
      }
    },
  };
}

const ANSWER_KEPT_MS = 30_000;
const ANSWER_WAIT_MS = 1_000;
/**
 * The service's latest answer, for a page that shows it: asked again after
 * half a minute, waited for at most a second. `null` while there is none.
 */
export function latestReachability(
  service: ParserReachability,
): () => Promise<boolean | null> {
  let asked = -Infinity,
    answer: Promise<boolean | null> = Promise.resolve(null);
  return () => {
    if (performance.now() - asked > ANSWER_KEPT_MS) {
      asked = performance.now();
      answer = service.reachable().catch(() => null);
    }
    let timer: ReturnType<typeof setTimeout>;
    return Promise.race([
      answer,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ANSWER_WAIT_MS);
      }),
    ]).finally(() => clearTimeout(timer));
  };
}
