import type { Application } from "../bootstrap/application.js";
import { executeMaintenance } from "../entry/maintenance-operations.js";

/**
 * `maintenance fill-abstracts [--limit N] [--preview]`, seen through to its
 * end like the other local commands. Null when it was written wrongly.
 */
export function fillAbstractsCommand(
  args: readonly string[],
  signal?: AbortSignal,
) {
  const at = args.indexOf("--limit"),
    limit = at < 0 ? null : Number(args[at + 1] ?? NaN),
    preview = args.includes("--preview"),
    rest = args.filter(
      (arg, n) => arg !== "--preview" && (at < 0 || (n !== at && n !== at + 1)),
    );
  if (rest.length || (limit !== null && !(limit > 0))) return null;
  return async (app: Application) => {
    const begun = (await executeMaintenance(
      app,
      "abstract-fill",
      { scope: { kind: "candidates" }, limit, preview },
      signal,
    )) as Awaited<ReturnType<Application["abstracts"]["submit"]>>;
    if (!begun.job_id) return begun;
    const tasks = app.processingTasks!;
    if (["paused", "interrupted"].includes(begun.status!))
      await tasks.control(begun.job_id, "resume");
    else if (begun.status === "failed")
      await tasks.control(begun.job_id, "retry");
    await tasks.run(begun.job_id, signal);
    const { job, progress, abstracts, failures } = await tasks.read(
      begun.job_id,
    );
    return {
      ...{ job_id: job.job_id, status: job.status, progress },
      ...{ abstracts, failures },
    };
  };
}
