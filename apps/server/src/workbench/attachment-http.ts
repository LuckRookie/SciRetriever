import type { IncomingMessage, ServerResponse } from "node:http";
import {
  ATTACHMENT_LIMITS,
  ContractValidationError,
  parseAttachmentLabel,
  parseIntakeFileName,
  parseLiteratureId,
} from "@sciretriever/contracts";
import { recordOperation } from "../application/operations.js";
import {
  AttachmentError,
  type AttachmentService,
} from "../literature/attachments.js";
import { catalogCorruption } from "../storage/sqlite/errors.js";
import type { SqliteWorker } from "../storage/sqlite/worker.js";
import { WriteAdmissionError } from "../storage/write-admission.js";
import { importHttpBytes } from "./import-http.js";
import { RequestContentTypeError, type MachineRoute } from "./machine-http.js";

function json(res: ServerResponse, status: number, body: unknown) {
  const bytes = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": bytes.byteLength,
  });
  res.end(bytes);
}

export function attachmentErrorStatus(code: string): number {
  switch (code) {
    case "link-invalid":
    case "note-too-long":
    case "attachment-empty":
    case "invalid-request":
    case "attachment-read-operation-invalid":
    case "attachment-write-operation-invalid":
    case "note-read-operation-invalid":
    case "note-write-operation-invalid":
    case "upload-offset":
    case "upload-integrity":
      return 400;
    case "literature-not-found":
    case "attachment-not-found":
    case "note-not-found":
      return 404;
    case "attachment-limit":
    case "attachment-requires-collected":
    case "attachment-removed":
    case "attachment-busy":
    case "note-removed":
    case "note-revision-conflict":
    case "upload-budget":
      return 409;
    case "attachment-too-large":
      return 413;
    case "attachment-pdf-invalid":
      return 422;
    case "content-type-unsupported":
      return 415;
    case "storage-space-low":
    case "upload-unavailable":
    case "attachment-unavailable":
      return 503;
    default:
      return 500;
  }
}

function sendError(res: ServerResponse, error: unknown) {
  if (res.headersSent || res.destroyed) {
    res.destroy();
    return;
  }
  const corruption = catalogCorruption(error);
  if (corruption) {
    json(res, 503, {
      protocol_version: 1,
      code: corruption.code,
      maintenance_hint: corruption.maintenance_hint,
      technical_details: { sqlite_code: corruption.sqlite_code },
    });
    return;
  }
  if (error instanceof RequestContentTypeError) {
    json(res, 415, { protocol_version: 1, code: error.code });
    return;
  }
  if (error instanceof ContractValidationError) {
    json(res, 400, { protocol_version: 1, code: "invalid-request" });
    return;
  }
  if (error instanceof WriteAdmissionError) {
    json(res, 503, { protocol_version: 1, code: error.code });
    return;
  }
  if (error instanceof AttachmentError) {
    const status = attachmentErrorStatus(error.code);
    if (status === 413) res.setHeader("Connection", "close");
    json(res, status, { protocol_version: 1, code: error.code });
    return;
  }
  json(res, 500, { protocol_version: 1, code: "attachment-unavailable" });
}

function decodeHeader(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name];
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") throw new ContractValidationError();
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new ContractValidationError();
  }
}

/**
 * Direct raw-byte attachment upload route (`POST /api/v1/intake/literatures/:literature_id/attachments`).
 * Accepts both Web login and Bearer Web-key auth; does not create an intake batch.
 */
export function attachmentHttpRoutes(
  attachments: AttachmentService,
  database: SqliteWorker,
): readonly MachineRoute[] {
  const handle = async (
    req: IncomingMessage,
    res: ServerResponse,
    parameters: Record<string, string>,
  ) => {
    try {
      const literatureId = parseLiteratureId(parameters.literature_id);
      const fileName = decodeHeader(req, "x-sciretriever-file-name");
      if (!fileName) throw new ContractValidationError();
      parseIntakeFileName(fileName);
      const rawLabel = decodeHeader(req, "x-sciretriever-attachment-label");
      const label =
        rawLabel !== undefined ? parseAttachmentLabel(rawLabel) : null;
      const contentLength = Number(req.headers["content-length"] ?? NaN);
      if (
        Number.isFinite(contentLength) &&
        contentLength > ATTACHMENT_LIMITS.max_file_bytes
      ) {
        req.resume();
        throw new AttachmentError("attachment-too-large");
      }
      const result = await recordOperation(
        database,
        "attachments",
        {
          operation: "add-file",
          request: { literature_id: literatureId },
        },
        () =>
          importHttpBytes(req, res, (chunks, signal) =>
            attachments.addFileStream({
              literature_id: literatureId,
              file_name: fileName,
              label,
              media_type: null,
              chunks,
              signal,
            }),
          ),
      );
      if (!res.headersSent && !res.destroyed)
        json(res, 200, { protocol_version: 1, result });
    } catch (error) {
      sendError(res, error);
    }
  };
  return [
    {
      method: "POST",
      path: "/api/v1/intake/literatures/:literature_id/attachments",
      handleWeb: async (req, res, parameters) => handle(req, res, parameters),
      keyTier: "organize-intake",
      handleKey: async (req, res, parameters) => handle(req, res, parameters),
    },
  ];
}
