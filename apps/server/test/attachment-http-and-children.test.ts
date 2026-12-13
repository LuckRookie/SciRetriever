import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  parseLiterature,
  type AttachmentFileItem,
  type LiteratureId,
} from "@sciretriever/contracts";
import { describe, expect, it } from "vitest";
import {
  createApplication,
  createQueryApplication,
} from "../src/bootstrap/application.js";
import { machineBusinessRoutes } from "../src/bootstrap/machine-routes.js";
import { executeMaintenance } from "../src/entry/maintenance-operations.js";
import { createMcpServer } from "../src/mcp/server.js";
import { sendAttachmentBytes } from "../src/workbench/attachment-bytes.js";
import { startWorkbenchHttp } from "../src/workbench/http.js";
import { ProductionWorkbenchSession } from "../src/workbench/production-session.js";
import { FIXTURE_LITERATURE } from "../src/workbench/synthetic-fixture.js";
import { runConditionalBytesMatrix } from "./conditional-bytes-matrix-fixture.js";
import {
  WORKBENCH_TEST_PASSWORD,
  workbenchLogin,
  workbenchTestAccess,
} from "./workbench-auth-fixture.js";

function makePdf(marker: string): Uint8Array {
  const content = `BT /F1 12 Tf 72 720 Td (${marker}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
  ];
  let body = "%PDF-1.4\n";
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(body, "utf8"));
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(body, "utf8");
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1))
    body += `${String(offset).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(body, "utf8"));
}

function makeLiterature(title: string, doi?: string) {
  return parseLiterature({
    ...FIXTURE_LITERATURE,
    literature_id: randomUUID(),
    meta_literature_id: randomUUID(),
    metadata: {
      ...FIXTURE_LITERATURE.metadata,
      title,
      identifiers: doi ? [{ namespace: "doi", value: doi }] : [],
    },
  });
}

describe("attachment HTTP byte serving, upload route, has_children, MCP and CLI", () => {
  it("serves /attachment-bytes with spec 5.6.7 security headers and PDF Range, accepts Web login & Web key raw uploads, and computes has_children", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-att-http-"));
    const app = await createApplication(home, { indexRefreshIntervalMs: null });
    const q = await createQueryApplication(home);
    const screen = new ProductionWorkbenchSession(null, undefined);
    const web = await startWorkbenchHttp({
      session: screen,
      access: workbenchTestAccess,
      assets: new Map([["/", { contentType: "text/html", body: "Synthetic" }]]),
      query: {
        application: q,
        maintenance: app.maintenance!,
        archiveOperation: (op, value, signal) =>
          executeMaintenance(app, op, value, signal),
      },
      machine: {
        routes: machineBusinessRoutes(app, q),
      },
    });
    const mcpServer = createMcpServer({ home, maintenance: true });
    const mcpClient = new Client({ name: "att-test", version: "1" });
    try {
      const paper1 = makeLiterature("Paper With Attachments", "10.1000/http-1");
      const paper2 = makeLiterature("Empty Paper", "10.1000/http-2");
      await app.database.putLiterature(paper1);
      await app.database.putLiterature(paper2);
      await executeMaintenance(app, "library-collect", {
        selector: {
          kind: "literatures",
          literature_ids: [paper1.literature_id, paper2.literature_id],
        },
      });

      // Initially both papers have has_children === false.
      const beforePage = await q.query!.search({ query: {} });
      const byId = (page: typeof beforePage, id: LiteratureId) =>
        page.items.find((i) => i.literature.literature_id === id);
      expect(byId(beforePage, paper1.literature_id)?.has_children).toBe(false);
      expect(byId(beforePage, paper2.literature_id)?.has_children).toBe(false);

      // Web login + client grant.
      const loginCookie = await workbenchLogin(web.origin);
      const landing = await fetch(web.origin, {
        headers: { Cookie: loginCookie },
      });
      const cookies = `${loginCookie}; ${landing.headers.get("set-cookie")!.split(";")[0]!}`;
      const clientRes = await fetch(`${web.origin}/api/clients`, {
        method: "POST",
        headers: {
          Cookie: cookies,
          Origin: web.origin,
          "Content-Type": "application/json",
          "X-Workbench-Init": "1",
        },
        body: "{}",
      });
      expect(clientRes.status).toBe(201);
      const { client_id, csrf } = (await clientRes.json()) as {
        client_id: string;
        csrf: string;
      };
      const webHeaders = {
        Cookie: cookies,
        Origin: web.origin,
        "X-Workbench-Csrf": csrf,
        "X-Sciretriever-Client-Id": client_id,
      };

      const uploadRaw = async (
        litId: string,
        fileName: string,
        bytes: Uint8Array,
        auth: "web" | "key",
        contentType:
          | "application/pdf"
          | "application/octet-stream" = "application/octet-stream",
      ) => {
        const suffix =
          auth === "web" ? `?client_id=${encodeURIComponent(client_id)}` : "";
        const res = await fetch(
          `${web.origin}/api/v1/intake/literatures/${litId}/attachments${suffix}`,
          {
            method: "POST",
            headers: {
              ...(auth === "web"
                ? { ...webHeaders }
                : { Authorization: `Bearer ${WORKBENCH_TEST_PASSWORD}` }),
              "Content-Type": contentType,
              "X-Sciretriever-Protocol-Version": "1",
              "X-Sciretriever-File-Name": encodeURIComponent(fileName),
            },
            body: Buffer.from(bytes),
          },
        );
        return {
          status: res.status,
          body: (await res.json()) as {
            code?: string;
            result?: { attachment: AttachmentFileItem };
          },
        };
      };

      // Upload PDF via Web key, PNG & HTML & SVG via Web login.
      const pdfBytes = makePdf("Range-PDF-Attachment");
      const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
      const htmlBytes = new Uint8Array(
        Buffer.from("<html><body><h1>Snapshot</h1></body></html>"),
      );
      const svgBytes = new Uint8Array(
        Buffer.from(
          "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>",
        ),
      );

      const upPdf = await uploadRaw(
        paper1.literature_id,
        "extra.pdf",
        pdfBytes,
        "key",
        "application/pdf",
      );
      expect(upPdf.status).toBe(200);
      const pdfAtt = upPdf.body.result!.attachment;
      expect(pdfAtt.media_type).toBe("application/pdf");

      const upPng = await uploadRaw(
        paper1.literature_id,
        "figure.png",
        pngBytes,
        "web",
      );
      expect(upPng.status).toBe(200);
      const pngAtt = upPng.body.result!.attachment;
      expect(pngAtt.media_type).toBe("image/png");

      const upHtml = await uploadRaw(
        paper1.literature_id,
        "page.html",
        htmlBytes,
        "web",
      );
      expect(upHtml.status).toBe(200);
      const htmlAtt = upHtml.body.result!.attachment;
      expect(htmlAtt.media_type).toBe("text/html");

      const upSvg = await uploadRaw(
        paper1.literature_id,
        "diagram.svg",
        svgBytes,
        "key",
      );
      expect(upSvg.status).toBe(200);
      const svgAtt = upSvg.body.result!.attachment;
      expect(svgAtt.media_type).toBe("image/svg+xml");

      // Empty upload returns 400 attachment-empty.
      const upEmpty = await uploadRaw(
        paper1.literature_id,
        "zero.bin",
        new Uint8Array(0),
        "key",
      );
      expect(upEmpty.status).toBe(400);
      expect(upEmpty.body.code).toBe("attachment-empty");

      // No intake batches were created by direct attachment uploads.
      const batches = await q.query!.intakeBatches({
        operation: "list",
        request: { limit: 10, cursor: null },
      });
      expect("items" in batches).toBe(true);
      if ("items" in batches) {
        expect(batches.items).toHaveLength(0);
      }

      // Verify /attachment-bytes headers for PDF (inline + Range), PNG (nosniff + CSP), HTML (sandbox CSP), SVG (attachment octet-stream).
      const getBytes = (
        att: AttachmentFileItem,
        extraHeaders: Record<string, string> = {},
      ) =>
        fetch(
          `${web.origin}/api/v1/query/attachment-bytes/${att.attachment_id}/${att.sha256}`,
          {
            headers: {
              Cookie: cookies,
              "X-Sciretriever-Client-Id": client_id,
              ...extraHeaders,
            },
          },
        );

      const pdfFull = await getBytes(pdfAtt);
      expect(pdfFull.status).toBe(200);
      expect(pdfFull.headers.get("content-type")).toBe("application/pdf");
      expect(pdfFull.headers.get("content-disposition")).toMatch(/^inline;/);
      expect(pdfFull.headers.get("accept-ranges")).toBe("bytes");
      expect(pdfFull.headers.get("x-content-type-options")).toBe("nosniff");
      expect(new Uint8Array(await pdfFull.arrayBuffer())).toEqual(pdfBytes);

      const pdfRange = await getBytes(pdfAtt, { Range: "bytes=0-15" });
      expect(pdfRange.status).toBe(206);
      expect(pdfRange.headers.get("content-range")).toBe(
        `bytes 0-15/${pdfBytes.byteLength}`,
      );
      expect(new Uint8Array(await pdfRange.arrayBuffer())).toEqual(
        pdfBytes.subarray(0, 16),
      );

      const pdfBadRange = await getBytes(pdfAtt, {
        Range: `bytes=${pdfBytes.byteLength + 10}-${pdfBytes.byteLength + 20}`,
      });
      expect(pdfBadRange.status).toBe(416);

      const pdf304 = await getBytes(pdfAtt, {
        "If-None-Match": `"${pdfAtt.sha256}"`,
      });
      expect(pdf304.status).toBe(304);

      const pngRes = await getBytes(pngAtt);
      expect(pngRes.status).toBe(200);
      expect(pngRes.headers.get("content-type")).toBe("image/png");
      expect(pngRes.headers.get("content-disposition")).toMatch(/^inline;/);
      expect(pngRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(pngRes.headers.get("content-security-policy")).toBe(
        "default-src 'none'",
      );

      const htmlRes = await getBytes(htmlAtt);
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get("content-type")).toContain("text/html");
      expect(htmlRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(htmlRes.headers.get("content-security-policy")).toBe(
        "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:",
      );

      const svgRes = await getBytes(svgAtt);
      expect(svgRes.status).toBe(200);
      expect(svgRes.headers.get("content-type")).toBe(
        "application/octet-stream",
      );
      expect(svgRes.headers.get("content-disposition")).toMatch(
        /^attachment; filename="diagram\.svg"/,
      );
      expect(svgRes.headers.get("x-content-type-options")).toBe("nosniff");

      // Shared conditional-GET & Range matrix against attachment-bytes (PDF + non-PDF + empty file).
      await runConditionalBytesMatrix({
        url: `${web.origin}/api/v1/query/attachment-bytes/${pdfAtt.attachment_id}/${pdfAtt.sha256}`,
        bytes: pdfBytes,
        sha256: pdfAtt.sha256,
        headers: {
          Cookie: cookies,
          "X-Sciretriever-Client-Id": client_id,
        },
        serveEmpty: async (request, response, emptySha) => {
          const controller = new AbortController();
          await sendAttachmentBytes(
            request,
            response,
            {
              withAttachmentFile: async (_id, _sha, consume) =>
                consume(
                  {
                    attachment_id: pdfAtt.attachment_id,
                    literature_id: paper1.literature_id,
                    asset_id: randomUUID(),
                    label: "empty.pdf",
                    media_type: "application/pdf",
                    asset_media_type: "application/pdf",
                    sha256: emptySha,
                    byte_size: 0,
                    relative_path: "attachments/empty.pdf",
                  },
                  async function* () {},
                ),
            },
            { attachment_id: pdfAtt.attachment_id, asset_sha256: emptySha },
            controller.signal,
          );
        },
        nonPdf: {
          url: `${web.origin}/api/v1/query/attachment-bytes/${svgAtt.attachment_id}/${svgAtt.sha256}`,
          bytes: svgBytes,
          sha256: svgAtt.sha256,
          contentType: "application/octet-stream",
          contentDispositionPattern: /^attachment; filename="diagram\.svg"/,
        },
      });

      // HTTP notes maintenance + 409 note-revision-conflict details.
      const postJson = async (path: string, request: unknown) => {
        const res = await fetch(
          `${web.origin}${path}?client_id=${encodeURIComponent(client_id)}`,
          {
            method: "POST",
            headers: {
              ...webHeaders,
              "Content-Type": "application/json",
              "X-Sciretriever-Protocol-Version": "1",
            },
            body: JSON.stringify({ protocol_version: 1, request }),
          },
        );
        return {
          status: res.status,
          body: (await res.json()) as Record<string, unknown>,
        };
      };
      const createdNote = await postJson("/api/v1/maintenance/notes", {
        operation: "create",
        request: {
          literature_id: paper2.literature_id,
          title: "HTTP Note",
          body: "v1",
        },
      });
      expect(createdNote.status).toBe(200);
      const noteId = (createdNote.body.result as { note_id: string }).note_id;

      const updatedNote = await postJson("/api/v1/maintenance/notes", {
        operation: "update",
        request: { note_id: noteId, expected_revision: 1, body: "v2" },
      });
      expect(updatedNote.status).toBe(200);

      const conflictNote = await postJson("/api/v1/maintenance/notes", {
        operation: "update",
        request: { note_id: noteId, expected_revision: 1, body: "stale" },
      });
      expect(conflictNote.status).toBe(409);
      expect(conflictNote.body).toMatchObject({
        code: "note-revision-conflict",
        revision: 2,
        updated_by_kind: "human",
      });

      // has_children reflects active attachments & notes, and flips back to false when removed.
      const midPage = await q.query!.search({ query: {} });
      expect(byId(midPage, paper1.literature_id)?.has_children).toBe(true);
      expect(byId(midPage, paper2.literature_id)?.has_children).toBe(true);

      await postJson("/api/v1/maintenance/notes", {
        operation: "remove",
        request: { note_id: noteId },
      });
      const removedPage = await q.query!.search({ query: {} });
      expect(byId(removedPage, paper2.literature_id)?.has_children).toBe(false);

      // Restore note -> has_children true again.
      await postJson("/api/v1/maintenance/notes", {
        operation: "restore",
        request: { note_id: noteId },
      });
      const restoredPage = await q.query!.search({ query: {} });
      expect(byId(restoredPage, paper2.literature_id)?.has_children).toBe(true);

      // MCP organize tools: attachments_query, attachments_manage, notes_query, notes_manage.
      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
      await Promise.all([
        mcpServer.server.connect(serverTransport),
        mcpClient.connect(clientTransport),
      ]);
      const mcpLink = await mcpClient.callTool({
        name: "attachments_manage",
        arguments: {
          operation: "add-link",
          request: {
            literature_id: paper2.literature_id,
            url: "https://example.com/mcp-link",
            label: "MCP Link",
          },
        },
      });
      expect(mcpLink.isError).not.toBe(true);
      const mcpList = await mcpClient.callTool({
        name: "attachments_query",
        arguments: {
          operation: "list",
          request: { literature_id: paper2.literature_id },
        },
      });
      expect(mcpList.isError).not.toBe(true);
      const mcpListJson = JSON.parse(
        (mcpList.content as { type: string; text: string }[])[0]!.text,
      ) as { result: { links: { url: string }[] } };
      expect(mcpListJson.result.links.map((l) => l.url)).toEqual([
        "https://example.com/mcp-link",
      ]);

      // MCP smoke check: attachments upload + add-file & notes list.
      const csvBytes = Buffer.from("x,y\n3,4\n");
      const csvSha = createHash("sha256").update(csvBytes).digest("hex");
      const begun = await mcpClient.callTool({
        name: "attachments_manage",
        arguments: {
          operation: "upload-begin",
          request: {
            literature_id: paper2.literature_id,
            file_name: "mcp-data.csv",
            sha256: csvSha,
            byte_size: csvBytes.length,
            media_type: "text/csv",
          },
        },
      });
      expect(begun.isError, JSON.stringify(begun)).not.toBe(true);
      const { upload_id } = (
        begun.structuredContent as { result: { upload_id: string } }
      ).result;
      const appended = await mcpClient.callTool({
        name: "attachments_manage",
        arguments: {
          operation: "upload-append",
          request: {
            upload_id,
            offset: 0,
            bytes_base64: csvBytes.toString("base64"),
          },
        },
      });
      expect(appended.isError, JSON.stringify(appended)).not.toBe(true);
      const mcpAdd = await mcpClient.callTool({
        name: "attachments_manage",
        arguments: {
          operation: "add-file",
          request: {
            upload_id,
          },
        },
      });
      expect(mcpAdd.isError, JSON.stringify(mcpAdd)).not.toBe(true);
      expect(
        (
          mcpAdd.structuredContent as {
            result: { attachment: AttachmentFileItem };
          }
        ).result.attachment.sha256,
      ).toBe(csvSha);
      const mcpNotes = await mcpClient.callTool({
        name: "notes_query",
        arguments: {
          operation: "list",
          request: { literature_id: paper2.literature_id },
        },
      });
      expect(mcpNotes.isError, JSON.stringify(mcpNotes)).not.toBe(true);
      expect(
        (mcpNotes.structuredContent as { result: { items: unknown[] } }).result
          .items,
      ).toHaveLength(1);
    } finally {
      await mcpClient.close().catch(() => undefined);
      await mcpServer.close().catch(() => undefined);
      await web.close();
      await q.close();
      await app.close();
      await rm(home, { recursive: true, force: true });
    }
  });
});
