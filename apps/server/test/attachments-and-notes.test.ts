import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  ATTACHMENT_LIMITS,
  parseLiterature,
  type AttachmentFileItem,
  type AttachmentLinkItem,
  type AttachmentListResult,
  type AttachmentSetPrimaryResult,
  type LibraryTrashAttachmentPage,
  type LibraryTrashCount,
  type LiteratureId,
  type LiteratureNote,
  type NoteExportAllPage,
} from "@sciretriever/contracts";
import { describe, expect, it } from "vitest";
import {
  createApplication,
  createQueryApplication,
} from "../src/bootstrap/application.js";
import { executeMaintenance } from "../src/entry/maintenance-operations.js";
import { executeQuery } from "../src/entry/query-operations.js";
import { withActivity } from "../src/logging/activity.js";
import { FIXTURE_LITERATURE } from "../src/workbench/synthetic-fixture.js";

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

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function makeLiterature(title: string, doi?: string) {
  const id = randomUUID();
  return parseLiterature({
    ...FIXTURE_LITERATURE,
    literature_id: id,
    meta_literature_id: randomUUID(),
    metadata: {
      ...FIXTURE_LITERATURE.metadata,
      title,
      identifiers: doi ? [{ namespace: "doi", value: doi }] : [],
    },
  });
}

async function collectPaper(
  app: Awaited<ReturnType<typeof createApplication>>,
  id: LiteratureId,
) {
  await executeMaintenance(app, "library-collect", {
    selector: { kind: "literatures", literature_ids: [id] },
  });
}

async function uploadViaSegments(
  app: Awaited<ReturnType<typeof createApplication>>,
  literatureId: LiteratureId,
  fileName: string,
  bytes: Uint8Array,
  options?: { label?: string; media_type?: string },
): Promise<{
  attachment: AttachmentFileItem | null;
  already_primary?: boolean;
}> {
  const digest = sha256Hex(bytes);
  const begun = (await executeMaintenance(app, "attachments", {
    operation: "upload-begin",
    request: {
      literature_id: literatureId,
      file_name: fileName,
      sha256: digest,
      byte_size: bytes.byteLength,
      ...(options?.media_type ? { media_type: options.media_type } : {}),
    },
  })) as { upload_id: string; max_chunk_bytes: number };
  for (let offset = 0; offset < bytes.byteLength; offset += 65536) {
    const slice = bytes.subarray(offset, offset + 65536);
    await executeMaintenance(app, "attachments", {
      operation: "upload-append",
      request: {
        upload_id: begun.upload_id,
        offset,
        bytes_base64: Buffer.from(slice).toString("base64"),
      },
    });
  }
  return (await executeMaintenance(app, "attachments", {
    operation: "add-file",
    request: {
      upload_id: begun.upload_id,
      ...(options?.label ? { label: options.label } : {}),
    },
  })) as { attachment: AttachmentFileItem | null; already_primary?: boolean };
}

describe("attachments, links, notes, trash, set-primary, marks and merge", () => {
  it("enforces candidate rejection, media-type rules, dedup, manual restore-on-readd, chunk read, and 500-item limit", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-att-ops-"));
    const app = await createApplication(home, { indexRefreshIntervalMs: null });
    const q = await createQueryApplication(home);
    try {
      const candidate = makeLiterature("Candidate Paper", "10.1000/cand-1");
      const paperA = makeLiterature("Collected Paper A", "10.1000/col-a");
      const paperB = makeLiterature("Collected Paper B", "10.1000/col-b");
      await app.database.putLiterature(candidate);
      await app.database.putLiterature(paperA);
      await app.database.putLiterature(paperB);
      await collectPaper(app, paperA.literature_id);
      await collectPaper(app, paperB.literature_id);

      // Candidate paper rejects writes with attachment-requires-collected, but list returns empty lists.
      await expect(
        executeMaintenance(app, "attachments", {
          operation: "add-link",
          request: {
            literature_id: candidate.literature_id,
            url: "https://example.com/cand",
          },
        }),
      ).rejects.toMatchObject({ code: "attachment-requires-collected" });
      await expect(
        executeMaintenance(app, "notes", {
          operation: "create",
          request: { literature_id: candidate.literature_id, body: "hello" },
        }),
      ).rejects.toMatchObject({ code: "attachment-requires-collected" });
      const candList = (await executeQuery(q, "attachments", {
        operation: "list",
        request: { literature_id: candidate.literature_id },
      })) as AttachmentListResult;
      expect(candList).toEqual({
        primary_pdf: null,
        notes: [],
        files: [],
        links: [],
      });

      // Empty and over-200MiB files rejected immediately.
      await expect(
        executeMaintenance(app, "attachments", {
          operation: "upload-begin",
          request: {
            literature_id: paperA.literature_id,
            file_name: "empty.txt",
            sha256: sha256Hex(new Uint8Array(0)),
            byte_size: 0,
          },
        }),
      ).rejects.toMatchObject({ code: "attachment-empty" });
      await expect(
        executeMaintenance(app, "attachments", {
          operation: "upload-begin",
          request: {
            literature_id: paperA.literature_id,
            file_name: "huge.bin",
            sha256: "a".repeat(64),
            byte_size: ATTACHMENT_LIMITS.max_file_bytes + 1,
          },
        }),
      ).rejects.toMatchObject({ code: "attachment-too-large" });

      // Fake PDF (declared application/pdf without %PDF- magic) downgrades to application/octet-stream.
      const fakePdfBytes = new Uint8Array(Buffer.from("not actually a pdf"));
      const fakeRes = await uploadViaSegments(
        app,
        paperA.literature_id,
        "fake.pdf",
        fakePdfBytes,
        { media_type: "application/pdf" },
      );
      expect(fakeRes.attachment?.media_type).toBe("application/octet-stream");
      expect(fakeRes.attachment?.label).toBe("fake.pdf");

      // Same bytes on paper B reuse the exact same asset_id without copying.
      const sharedRes = await uploadViaSegments(
        app,
        paperB.literature_id,
        "copy.bin",
        fakePdfBytes,
      );
      expect(sharedRes.attachment?.asset_id).toBe(fakeRes.attachment?.asset_id);

      // Re-adding same sha256 on paper A returns the existing attachment idempotently.
      const dupRes = await uploadViaSegments(
        app,
        paperA.literature_id,
        "duplicate.bin",
        fakePdfBytes,
      );
      expect(dupRes.attachment?.attachment_id).toBe(
        fakeRes.attachment?.attachment_id,
      );

      // Remove and manually re-add restores the removed row!
      await executeMaintenance(app, "attachments", {
        operation: "remove",
        request: {
          attachment: {
            kind: "file",
            attachment_id: fakeRes.attachment!.attachment_id,
          },
        },
      });
      await expect(
        executeMaintenance(app, "attachments", {
          operation: "rename",
          request: {
            attachment: {
              kind: "file",
              attachment_id: fakeRes.attachment!.attachment_id,
            },
            label: "should-fail",
          },
        }),
      ).rejects.toMatchObject({ code: "attachment-removed" });
      const restoredOnReadd = await uploadViaSegments(
        app,
        paperA.literature_id,
        "fake.pdf",
        fakePdfBytes,
      );
      expect(restoredOnReadd.attachment?.attachment_id).toBe(
        fakeRes.attachment?.attachment_id,
      );
      expect(restoredOnReadd.attachment?.removed_at).toBeNull();

      // read-chunk verifies sha256 and reads bytes cleanly.
      const chunk = (await executeQuery(q, "attachments", {
        operation: "read-chunk",
        request: {
          attachment_id: fakeRes.attachment!.attachment_id,
          expected_sha256: sha256Hex(fakePdfBytes),
          offset: 0,
          max_bytes: 1024,
        },
      })) as { bytes_base64: string; eof: boolean };
      expect(Buffer.from(chunk.bytes_base64, "base64").toString("utf8")).toBe(
        "not actually a pdf",
      );
      expect(chunk.eof).toBe(true);
      await expect(
        executeQuery(q, "attachments", {
          operation: "read-chunk",
          request: {
            attachment_id: fakeRes.attachment!.attachment_id,
            expected_sha256: "f".repeat(64),
            offset: 0,
            max_bytes: 1024,
          },
        }),
      ).rejects.toMatchObject({ code: "attachment-not-found" });

      // Primary PDF sha256 dedup: attaching bytes identical to primary PDF does not add a duplicate row.
      const primaryPdf = makePdf("Primary-A");
      await app.maintenance!.ingestPdf({
        literature_id: paperA.literature_id,
        bytes: primaryPdf,
      });
      const sameAsPrimary = await uploadViaSegments(
        app,
        paperA.literature_id,
        "same.pdf",
        primaryPdf,
      );
      expect(sameAsPrimary.attachment).toBeNull();
      expect(sameAsPrimary.already_primary).toBe(true);

      // Links validation, dedup, rename, update-link, remove/restore.
      for (const bad of [
        "javascript:alert(1)",
        "file:///etc/passwd",
        "https://user:pass@example.com/a",
        "https://example.com/with space",
        `https://example.com/${"a".repeat(2050)}`,
      ]) {
        await expect(
          executeMaintenance(app, "attachments", {
            operation: "add-link",
            request: { literature_id: paperA.literature_id, url: bad },
          }),
        ).rejects.toMatchObject({ code: "link-invalid" });
      }
      const link = (await executeMaintenance(app, "attachments", {
        operation: "add-link",
        request: {
          literature_id: paperA.literature_id,
          url: "https://example.com/data",
          label: "Dataset",
        },
      })) as AttachmentLinkItem;
      expect(link.url).toBe("https://example.com/data");
      expect(link.label).toBe("Dataset");
      const linkDup = (await executeMaintenance(app, "attachments", {
        operation: "add-link",
        request: {
          literature_id: paperA.literature_id,
          url: "https://example.com/data",
        },
      })) as AttachmentLinkItem;
      expect(linkDup.link_id).toBe(link.link_id);
      const renamedLink = (await executeMaintenance(app, "attachments", {
        operation: "rename",
        request: {
          attachment: { kind: "link", link_id: link.link_id },
          label: "Dataset v2",
        },
      })) as AttachmentLinkItem;
      expect(renamedLink.label).toBe("Dataset v2");
      const updatedLink = (await executeMaintenance(app, "attachments", {
        operation: "update-link",
        request: {
          link_id: link.link_id,
          url: "https://example.com/data-v2",
        },
      })) as AttachmentLinkItem;
      expect(updatedLink.url).toBe("https://example.com/data-v2");

      // 500-item active limit shared across files + links + notes.
      // paperB currently has 1 file attachment; seed 499 links directly in DB to hit 500 fast.
      const rawDb = new DatabaseSync(join(home, "catalog.sqlite"));
      try {
        const insert = rawDb.prepare(
          "INSERT INTO literature_links(link_id,literature_id,url,label,source_ref,added_at,removed_at) VALUES(?,?,?,?,NULL,?,NULL)",
        );
        const ts = new Date().toISOString();
        rawDb.exec("BEGIN IMMEDIATE");
        for (let i = 0; i < 499; i++) {
          insert.run(
            randomUUID(),
            paperB.literature_id,
            `https://example.com/item/${i}`,
            `Item ${i}`,
            ts,
          );
        }
        rawDb.exec("COMMIT");
      } finally {
        rawDb.close();
      }
      await expect(
        executeMaintenance(app, "notes", {
          operation: "create",
          request: { literature_id: paperB.literature_id, body: "501st item" },
        }),
      ).rejects.toMatchObject({ code: "attachment-limit" });
      await expect(
        executeMaintenance(app, "attachments", {
          operation: "add-link",
          request: {
            literature_id: paperB.literature_id,
            url: "https://example.com/overflow",
          },
        }),
      ).rejects.toMatchObject({ code: "attachment-limit" });

      // Removing 1 item frees a slot; adding a note succeeds; restoring the removed file then hits attachment-limit.
      await executeMaintenance(app, "attachments", {
        operation: "remove",
        request: {
          attachment: {
            kind: "file",
            attachment_id: sharedRes.attachment!.attachment_id,
          },
        },
      });
      const note500 = (await executeMaintenance(app, "notes", {
        operation: "create",
        request: { literature_id: paperB.literature_id, body: "Fits at 500" },
      })) as LiteratureNote;
      expect(note500.revision).toBe(1);
      await expect(
        executeMaintenance(app, "attachments", {
          operation: "restore",
          request: {
            attachment: {
              kind: "file",
              attachment_id: sharedRes.attachment!.attachment_id,
            },
          },
        }),
      ).rejects.toMatchObject({ code: "attachment-limit" });

      // Audit records never log URLs, labels, or note bodies.
      const auditDb = new DatabaseSync(join(home, "catalog.sqlite"), {
        readOnly: true,
      });
      try {
        const rows = auditDb
          .prepare(
            "SELECT operation,scope_json,result_json FROM operation_records WHERE operation IN ('attachments','notes')",
          )
          .all() as {
          operation: string;
          scope_json: string;
          result_json: string;
        }[];
        expect(rows.length).toBeGreaterThan(0);
        for (const row of rows) {
          expect(row.scope_json).not.toContain("https://example.com");
          expect(row.scope_json).not.toContain("Fits at 500");
          expect(row.scope_json).not.toContain("Dataset v2");
          expect(row.result_json).not.toContain("https://example.com");
          expect(row.result_json).not.toContain("Fits at 500");
        }
      } finally {
        auditDb.close();
      }
    } finally {
      await q.close();
      await app.close();
      await rm(home, { recursive: true, force: true });
    }
  });

  it("supports note revisions, 409 conflicts, exports, trash list-attachments, and whole-paper trash/restore", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-notes-trash-"));
    const app = await createApplication(home, { indexRefreshIntervalMs: null });
    const q = await createQueryApplication(home);
    try {
      const paper = makeLiterature("Notes Paper", "10.1000/notes-1");
      await app.database.putLiterature(paper);
      await collectPaper(app, paper.literature_id);

      // Create note with CRLF and no explicit title -> derives display_title from first non-empty line.
      const created = (await withActivity({ actor: "mcp:claude" }, () =>
        executeMaintenance(app, "notes", {
          operation: "create",
          request: {
            literature_id: paper.literature_id,
            body: "\r\n# Key Findings\r\nSecond line #not-a-tag",
          },
        }),
      )) as LiteratureNote;
      expect(created.revision).toBe(1);
      expect(created.title).toBeNull();
      expect(created.display_title).toBe("Key Findings");
      expect(created.body).toBe("\n# Key Findings\nSecond line #not-a-tag");
      expect(created.created_by_kind).toBe("agent");
      expect(created.updated_by_kind).toBe("agent");

      // Identical update does not bump revision.
      const noop = (await executeMaintenance(app, "notes", {
        operation: "update",
        request: {
          note_id: created.note_id,
          expected_revision: 1,
          body: created.body,
        },
      })) as LiteratureNote;
      expect(noop.revision).toBe(1);

      // Real update bumps revision and records human author kind.
      const updated = (await withActivity({ actor: "web-session:s1" }, () =>
        executeMaintenance(app, "notes", {
          operation: "update",
          request: {
            note_id: created.note_id,
            expected_revision: 1,
            title: "Edited Title",
            body: "Updated content",
          },
        }),
      )) as LiteratureNote;
      expect(updated.revision).toBe(2);
      expect(updated.updated_by_kind).toBe("human");

      // Stale expected_revision throws 409 note-revision-conflict with details.
      await expect(
        executeMaintenance(app, "notes", {
          operation: "update",
          request: {
            note_id: created.note_id,
            expected_revision: 1,
            body: "Stale write",
          },
        }),
      ).rejects.toMatchObject({
        code: "note-revision-conflict",
        details: {
          revision: 2,
          updated_at: updated.updated_at,
          updated_by_kind: "human",
        },
      });

      // Body too long returns note-too-long.
      await expect(
        executeMaintenance(app, "notes", {
          operation: "create",
          request: {
            literature_id: paper.literature_id,
            body: "x".repeat(200_001),
          },
        }),
      ).rejects.toMatchObject({ code: "note-too-long" });

      // Add a link and export single paper (markdown + json) and export-all.
      const link = (await executeMaintenance(app, "attachments", {
        operation: "add-link",
        request: {
          literature_id: paper.literature_id,
          url: "https://example.com/code",
          label: "Code Repo",
        },
      })) as AttachmentLinkItem;

      const mdExport = (await executeQuery(q, "notes", {
        operation: "export",
        request: { literature_id: paper.literature_id, format: "markdown" },
      })) as { format: string; content: string };
      expect(mdExport.format).toBe("markdown");
      expect(mdExport.content).toContain("## Edited Title");
      expect(mdExport.content).toContain("Updated content");
      expect(mdExport.content).toContain(
        "[Code Repo](https://example.com/code)",
      );

      const allExport = (await executeQuery(q, "notes", {
        operation: "export-all",
        request: { cursor: null, limit: 50 },
      })) as NoteExportAllPage;
      expect(allExport.format).toBe("sciretriever-notes");
      expect(allExport.version).toBe(1);
      expect(allExport.literatures).toHaveLength(1);
      expect(allExport.literatures[0]!.notes).toHaveLength(1);
      expect(allExport.literatures[0]!.notes[0]!.body).toBe("Updated content");
      expect(allExport.literatures[0]!.attachments).toEqual([
        { kind: "link", label: "Code Repo", url: "https://example.com/code" },
      ]);

      // Remove note -> appears in library-trash list-attachments & count.attachments_total, excluded from export.
      await executeMaintenance(app, "notes", {
        operation: "remove",
        request: { note_id: created.note_id },
      });
      await expect(
        executeMaintenance(app, "notes", {
          operation: "update",
          request: {
            note_id: created.note_id,
            expected_revision: 2,
            body: "nope",
          },
        }),
      ).rejects.toMatchObject({ code: "note-removed" });

      const trashCount = (await executeQuery(q, "library-trash", {
        operation: "count",
        request: {},
      })) as LibraryTrashCount;
      expect(trashCount).toEqual({ total_count: 0, attachments_total: 1 });

      const trashAtts = (await executeQuery(q, "library-trash", {
        operation: "list-attachments",
        request: { limit: 10, cursor: null },
      })) as LibraryTrashAttachmentPage;
      expect(trashAtts.items).toHaveLength(1);
      expect(trashAtts.items[0]).toMatchObject({
        kind: "note",
        id: created.note_id,
        label: "Edited Title",
      });

      // Whole-paper trash hides both active links and separately removed notes from list-attachments without setting removed_at on link.
      await executeMaintenance(app, "library-trash", {
        operation: "delete",
        selector: {
          kind: "literatures",
          literature_ids: [paper.literature_id],
        },
      });
      expect(
        await executeQuery(q, "library-trash", {
          operation: "count",
          request: {},
        }),
      ).toEqual({ total_count: 1, attachments_total: 0 });
      expect(
        (
          (await executeQuery(q, "library-trash", {
            operation: "list-attachments",
            request: { limit: 10, cursor: null },
          })) as LibraryTrashAttachmentPage
        ).items,
      ).toHaveLength(0);
      // Direct by-ID read still shows active attachments for the deleted paper's reader page,
      // while mutating attachments on a deleted paper stays refused.
      const whileDeleted = (await executeQuery(q, "attachments", {
        operation: "list",
        request: { literature_id: paper.literature_id },
      })) as AttachmentListResult;
      expect(whileDeleted.links.map((l) => l.link_id)).toEqual([link.link_id]);
      await expect(
        executeMaintenance(app, "attachments", {
          operation: "add-link",
          request: {
            literature_id: paper.literature_id,
            url: "https://example.org/refused",
            label: "Refused",
          },
        }),
      ).rejects.toMatchObject({ code: "literature-not-found" });

      // Restore whole paper -> active link returns intact, separately removed note reappears in list-attachments!
      await executeMaintenance(app, "library-trash", {
        operation: "restore",
        selector: {
          kind: "literatures",
          literature_ids: [paper.literature_id],
        },
      });
      const afterPaperRestore = (await executeQuery(q, "attachments", {
        operation: "list",
        request: { literature_id: paper.literature_id },
      })) as AttachmentListResult;
      expect(afterPaperRestore.links.map((l) => l.link_id)).toEqual([
        link.link_id,
      ]);
      expect(afterPaperRestore.notes).toEqual([]);
      expect(
        await executeQuery(q, "library-trash", {
          operation: "count",
          request: {},
        }),
      ).toEqual({ total_count: 0, attachments_total: 1 });

      // Restore the note via notes restore -> back in list and out of trash.
      const restoredNote = (await executeMaintenance(app, "notes", {
        operation: "restore",
        request: { note_id: created.note_id },
      })) as LiteratureNote;
      expect(restoredNote.removed_at).toBeNull();
      expect(
        await executeQuery(q, "library-trash", {
          operation: "count",
          request: {},
        }),
      ).toEqual({ total_count: 0, attachments_total: 0 });
    } finally {
      await q.close();
      await app.close();
      await rm(home, { recursive: true, force: true });
    }
  });

  it("supports set-primary atomic swap, PDF attachment reading marks, and duplicate merge of attachments/links/notes", async () => {
    const home = await mkdtemp(join(tmpdir(), "sciretriever-att-swap-"));
    const app = await createApplication(home, { indexRefreshIntervalMs: null });
    const q = await createQueryApplication(home);
    try {
      const paperA = makeLiterature(
        "Quantum Transport in Graphene",
        "10.1000/swap-a",
      );
      const paperB = makeLiterature("Quantum Transport in Graphene");
      await app.database.putLiterature(paperA);
      await app.database.putLiterature(paperB);
      await collectPaper(app, paperA.literature_id);
      await collectPaper(app, paperB.literature_id);

      const pdf1 = makePdf("Original-Primary-PDF");
      const pdf2 = makePdf("Attachment-PDF-Two");
      const pdf3 = makePdf("PaperB-Primary-PDF");
      const pdf1Sha = sha256Hex(pdf1);
      const pdf2Sha = sha256Hex(pdf2);
      const pdf3Sha = sha256Hex(pdf3);

      await app.maintenance!.ingestPdf({
        literature_id: paperA.literature_id,
        bytes: pdf1,
      });
      await app.maintenance!.ingestPdf({
        literature_id: paperB.literature_id,
        bytes: pdf3,
      });

      const attPdf = (
        await uploadViaSegments(
          app,
          paperA.literature_id,
          "revised.pdf",
          pdf2,
          { media_type: "application/pdf" },
        )
      ).attachment!;
      expect(attPdf.media_type).toBe("application/pdf");

      // Reading mark can anchor on non-removed PDF attachment!
      const attMark = await app.marks.manage({
        operation: "create",
        request: {
          literature_id: paperA.literature_id,
          kind: "highlight",
          color: "yellow",
          quote: "Attachment quote",
          pdf: { sha256: pdf2Sha, page: 1, rects: [[10, 20, 100, 12]] },
        },
      });
      expect(attMark.pdf?.sha256).toBe(pdf2Sha);

      // Removing the attachment rejects new marks on it, while keeping existing marks.
      await executeMaintenance(app, "attachments", {
        operation: "remove",
        request: {
          attachment: { kind: "file", attachment_id: attPdf.attachment_id },
        },
      });
      await expect(
        app.marks.manage({
          operation: "create",
          request: {
            literature_id: paperA.literature_id,
            kind: "highlight",
            color: "blue",
            quote: "Blocked quote",
            pdf: { sha256: pdf2Sha, page: 1, rects: [[10, 40, 100, 12]] },
          },
        }),
      ).rejects.toMatchObject({ code: "mark-anchor-invalid" });
      await executeMaintenance(app, "attachments", {
        operation: "restore",
        request: {
          attachment: { kind: "file", attachment_id: attPdf.attachment_id },
        },
      });

      // Highlight created on original primary PDF BEFORE swap.
      const primaryMark = await app.marks.manage({
        operation: "create",
        request: {
          literature_id: paperA.literature_id,
          kind: "highlight",
          color: "green",
          quote: "Original primary quote",
          pdf: { sha256: pdf1Sha, page: 1, rects: [[12, 24, 90, 12]] },
        },
      });

      // set-primary rejects non-PDF attachments with attachment-pdf-invalid.
      const txtAtt = (
        await uploadViaSegments(
          app,
          paperA.literature_id,
          "readme.txt",
          new Uint8Array(Buffer.from("plain text")),
        )
      ).attachment!;
      await expect(
        executeMaintenance(app, "attachments", {
          operation: "set-primary",
          request: { attachment_id: txtAtt.attachment_id },
        }),
      ).rejects.toMatchObject({ code: "attachment-pdf-invalid" });

      // Wait 5ms so swap timestamp is strictly after primaryMark.created_at.
      await new Promise((r) => setTimeout(r, 10));

      // set-primary swaps atomically and names old primary "原主 PDF".
      const swapped = (await executeMaintenance(app, "attachments", {
        operation: "set-primary",
        request: { attachment_id: attPdf.attachment_id },
      })) as AttachmentSetPrimaryResult;
      expect(swapped.new_primary_asset_id).toBe(attPdf.asset_id);
      expect(swapped.previous_primary_attachment?.label).toBe("原主 PDF");
      expect(swapped.previous_primary_attachment?.sha256).toBe(pdf1Sha);

      const afterSwapDetail = await app.library.detail(paperA.literature_id);
      expect(afterSwapDetail.primary_pdf?.asset.sha256).toBe(pdf2Sha);
      const afterSwapList = (await executeQuery(q, "attachments", {
        operation: "list",
        request: { literature_id: paperA.literature_id },
      })) as AttachmentListResult;
      expect(afterSwapList.primary_pdf?.sha256).toBe(pdf2Sha);
      expect(
        afterSwapList.files.some(
          (f) => f.sha256 === pdf1Sha && f.label === "原主 PDF",
        ),
      ).toBe(true);
      expect(afterSwapList.files.some((f) => f.sha256 === pdf2Sha)).toBe(false);

      // Highlight from the swapped-out old primary PDF can relocate onto the new primary PDF.
      const relocated = await app.marks.manage({
        operation: "place",
        request: {
          mark_id: primaryMark.mark_id,
          target: {
            pdf: { sha256: pdf2Sha, page: 1, rects: [[14, 26, 95, 12]] },
          },
          similarity: 0.95,
          method: "mark-locate-v1",
        },
      });
      expect(relocated.places).toHaveLength(1);

      // Duplicate merge moves attachments, links, notes, and conflicting primary PDF as an attachment.
      const paperBAtt = (
        await uploadViaSegments(
          app,
          paperB.literature_id,
          "supplement.csv",
          new Uint8Array(Buffer.from("a,b\n1,2\n")),
        )
      ).attachment!;
      await executeMaintenance(app, "attachments", {
        operation: "add-link",
        request: {
          literature_id: paperB.literature_id,
          url: "https://example.com/from-b",
          label: "From B",
        },
      });
      await executeMaintenance(app, "notes", {
        operation: "create",
        request: {
          literature_id: paperB.literature_id,
          title: "Note B",
          body: "Carried over on merge",
        },
      });

      const scan = await app.duplicates.scan();
      await app.processingTasks!.run(scan.job_id);
      const pairs = await app.duplicates.query({ cursor: null, limit: 10 });
      expect(pairs.items).toHaveLength(1);
      await executeMaintenance(app, "duplicates-merge", {
        pair_id: pairs.items[0]!.pair_id,
        keep: paperA.literature_id,
      });

      const mergedList = (await executeQuery(q, "attachments", {
        operation: "list",
        request: { literature_id: paperA.literature_id },
      })) as AttachmentListResult;
      expect(mergedList.files.some((f) => f.sha256 === paperBAtt.sha256)).toBe(
        true,
      );
      // paperB's different primary PDF was attached to paperA.
      expect(mergedList.files.some((f) => f.sha256 === pdf3Sha)).toBe(true);
      expect(
        mergedList.links.some((l) => l.url === "https://example.com/from-b"),
      ).toBe(true);
      expect(mergedList.notes.some((n) => n.title === "Note B")).toBe(true);
    } finally {
      await q.close();
      await app.close();
      await rm(home, { recursive: true, force: true });
    }
  });
});
