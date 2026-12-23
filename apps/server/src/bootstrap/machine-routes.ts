import {
  ARTIFACT_DIRECTORY,
  MachineRouteRegistry,
  intakeArtifactRoutes,
  type MachineRoute,
} from "../workbench/machine-http.js";
import { McpHttpService, type McpHttpOptions } from "../mcp/http.js";
import type { Application, QueryApplication } from "./application.js";
import { importHttpRoutes } from "../workbench/import-http.js";
import { captureHttpRoutes } from "../workbench/capture-http.js";
import { attachmentHttpRoutes } from "../workbench/attachment-http.js";
import { versionIn } from "../workbench/extension-connect.js";

/**
 * Single registration table for intake HTTP and HTTP MCP.
 * Only routes explicitly registered with handleKey accept Bearer Web-key auth;
 * no existing Web/query/maintenance endpoint is implicitly exposed.
 */
export function machineBusinessRoutes(
  application: Application,
  query?: QueryApplication,
  artifactDirectory = ARTIFACT_DIRECTORY,
  mcpOptions?: McpHttpOptions,
): MachineRouteRegistry {
  const mcp = new McpHttpService(application, query, {
    skillVersion: () =>
      versionIn(new URL("skill.version.json", artifactDirectory)),
    ...mcpOptions,
  });
  const routes: MachineRoute[] = [
    ...importHttpRoutes(application.importSessions),
    ...attachmentHttpRoutes(application.attachments, application.database),
    ...captureHttpRoutes(application.capture),
    ...intakeArtifactRoutes(artifactDirectory),
    ...mcp.routes(),
  ];
  return new MachineRouteRegistry(routes, () => mcp.close());
}
