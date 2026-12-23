import type { IncomingMessage, ServerResponse } from "node:http";
import {
  INTAKE_HTTP_ENDPOINTS,
  INTAKE_PAGE_MAX_REQUEST_BYTES,
  INTAKE_ERROR_STATUSES,
  IntakeItemEmptyError,
  intakeAccountResult,
  parseIntakeAccountRequest,
  type AgentKeyTier,
} from "@sciretriever/contracts";
import { CaptureError, type CaptureService } from "../entry/capture.js";
import { importHttpBody, importHttpFailure } from "./import-http.js";
import { type MachineRoute } from "./machine-http.js";
import { intakeKeyTier, pageSaveTier, refusedKeyTier } from "./key-tier.js";
import { activityContext, withActivity } from "../logging/activity.js";
import {
  EXTENSION_VERSION_HEADER,
  resolveExtensionVersionInfo,
} from "./extension-connect.js";
export function captureHttpRoutes(service: CaptureService): MachineRoute[] {
  return INTAKE_HTTP_ENDPOINTS.filter(
    (e) =>
      e[2] === "page-preview" || e[2] === "page-save" || e[2] === "account",
  ).map(([method, path, operation]) => {
    const execute = async (
      req: IncomingMessage,
      res: ServerResponse,
      tier: AgentKeyTier | null,
    ) => {
      try {
        if (!tier) {
          res.writeHead(403, {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
          });
          res.end(
            JSON.stringify({
              protocol_version: 1,
              code: "intake-key-required",
            }),
          );
          return;
        }
        if (operation === "account") {
          // A single library has no accounts; on a service with accounts
          // the portal answers before the library (technical 10 §9.4).
          parseIntakeAccountRequest(await importHttpBody(req, 4096));
          res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          });
          res.end(
            JSON.stringify({
              protocol_version: 1,
              result: intakeAccountResult(
                null,
                resolveExtensionVersionInfo(
                  req.headers[EXTENSION_VERSION_HEADER],
                ),
                tier,
              ),
            }),
          );
          return;
        }
        const request = await importHttpBody(
          req,
          INTAKE_PAGE_MAX_REQUEST_BYTES,
        );
        if (
          operation === "page-save" &&
          refusedKeyTier(res, tier, pageSaveTier(request))
        )
          return;
        const actor = activityContext().actor.startsWith("account:")
          ? activityContext().actor
          : "web-key";
        const result =
          operation === "page-preview"
            ? await service.lookup(request)
            : await withActivity({ actor }, () => service.save(request));
        if (!res.destroyed) {
          res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          });
          res.end(JSON.stringify({ protocol_version: 1, result }));
        }
      } catch (error) {
        if (
          error instanceof CaptureError ||
          error instanceof IntakeItemEmptyError
        ) {
          const code = Object.hasOwn(INTAKE_ERROR_STATUSES, error.code)
            ? error.code
            : "intake-unavailable";
          if (!res.destroyed && !res.headersSent) {
            res.writeHead(
              INTAKE_ERROR_STATUSES[code as keyof typeof INTAKE_ERROR_STATUSES],
              {
                "Content-Type": "application/json",
                "Cache-Control": "no-store",
              },
            );
            res.end(JSON.stringify({ protocol_version: 1, code }));
          } else res.destroy();
        } else importHttpFailure(res, error);
      }
    };
    return {
      method,
      path,
      keyTier: intakeKeyTier(operation),
      handleKey: (req, res, _parameters, tier) => execute(req, res, tier),
      handleWeb: (req, res) => execute(req, res, null),
    };
  });
}
