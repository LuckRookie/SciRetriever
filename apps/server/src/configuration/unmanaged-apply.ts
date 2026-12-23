import type { ConfigurationApplyState } from "@sciretriever/contracts";

/** The apply state where nothing supervises the service, and the start of one that is. */
export const unmanagedApply = (): ConfigurationApplyState => ({
  managed: false,
  runtime_id: null,
  generation: null,
  state: "unmanaged",
  request_id: null,
  target_binding_revision: null,
  current_binding_revision: null,
  can_cancel: false,
  updated_at: new Date().toISOString(),
  problem: null,
  reason: null,
  blockers: {
    queued: 0,
    running: 0,
    foreground: 0,
    probes: 0,
    browser_transfers: 0,
  },
});
