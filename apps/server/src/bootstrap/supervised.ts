import type { ConfigurationLifecycle } from "../configuration/apply.js";
import type { WorkbenchHttpServer } from "../workbench/http.js";
import type { Application } from "./application.js";

/** Tells the lifecycle what a restart would cut off that no task or admission counts. */
export function supervised<
  T extends WorkbenchHttpServer & { readonly application: Application },
>(
  { lifecycle }: { readonly lifecycle?: ConfigurationLifecycle },
  workbench: T,
): T {
  if (lifecycle)
    lifecycle.serving = () => {
      const transport = workbench.transportBusy?.();
      return (
        (transport
          ? transport.activeReads +
            transport.activeWrites +
            transport.webSockets
          : 0) +
        Number(workbench.application.importSessions?.hasRunningWork() ?? false)
      );
    };
  return workbench;
}
