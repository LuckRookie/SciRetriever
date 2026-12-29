import { vi } from "vitest";
import { LiteratureIdentityService } from "../../src/literature/identity.js";

type Observe = LiteratureIdentityService["observe"];
/**
 * Stands in for `observe` of every identity service: a citation search has one
 * of its own, not `app.identity`.
 */
export function spyObserve(
  stand: (
    observe: Observe,
    ...given: Parameters<Observe>
  ) => ReturnType<Observe>,
) {
  const service = LiteratureIdentityService.prototype,
    { observe } = service;
  return vi.spyOn(service, "observe").mockImplementation(function (
    this: LiteratureIdentityService,
    ...given
  ) {
    return stand(observe.bind(this), ...given);
  });
}
