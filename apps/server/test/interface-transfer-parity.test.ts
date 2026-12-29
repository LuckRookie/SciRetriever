import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { parseLiterature } from "@sciretriever/contracts";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli/main.js";
import { createQueryApplication } from "../src/bootstrap/application.js";
import { startQueryOnlyHttp } from "../src/workbench/http.js";
import {
  FIXTURE_LITERATURE,
  workbenchPdf,
} from "../src/workbench/synthetic-fixture.js";
import { coreProcessingFixture } from "./core-processing-fixture.js";

const hash = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

describe("material transfer", () => {
  it("publishes a stream through the shared PDF owner and reads identical bytes via Web and export", async () => {
    const env = await coreProcessingFixture();
    const literature = parseLiterature({
      ...FIXTURE_LITERATURE,
      literature_id: "00000000-0000-0000-0000-000000000081",
      meta_literature_id: "00000000-0000-0000-0000-000000000082",
      metadata: {
        ...FIXTURE_LITERATURE.metadata,
        identifiers: [{ namespace: "doi", value: "10.5555/transfer-parity" }],
      },
    });
    await env.app.database.putLiterature(literature);
    const bytes = Buffer.from(workbenchPdf("10.5555/transfer-parity"));
    const query = await createQueryApplication(env.home);
    const web = await startQueryOnlyHttp({ application: query });
    try {
      const descriptor = {
        literature_id: literature.literature_id,
        sha256: hash(bytes),
        byte_size: bytes.length,
      };
      const send = (sha256: string) =>
        env.app.maintenance!.ingestPdfStream({
          literature_id: descriptor.literature_id,
          size_bytes: descriptor.byte_size,
          sha256,
          chunks: (async function* () {
            yield bytes.subarray(0, 200);
            yield bytes.subarray(200);
          })(),
        });
      // Not what was announced: nothing of it stays.
      await expect(send("a".repeat(64))).rejects.toThrow();
      expect(
        (await env.app.library.detail(literature.literature_id)).primary_pdf,
      ).toBeNull();
      await send(descriptor.sha256);
      const detail = await env.app.library.detail(literature.literature_id);
      expect(detail.primary_pdf?.asset.sha256).toBe(descriptor.sha256);
      expect(detail.primary_pdf?.article_identity_status).toBe("unverified");
      const path = join(env.home, "export.pdf");
      expect(
        (
          await runCli(
            ["export", "pdf", literature.literature_id, "--path", path],
            { home: env.home },
          )
        ).code,
      ).toBe(0);
      expect(await readFile(path)).toEqual(bytes);
      const response = await fetch(web.origin + "/api/v1/query/read", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          protocol_version: 1,
          request: { literature_id: literature.literature_id },
        }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        detail: { primary_pdf: { asset: { sha256: descriptor.sha256 } } },
      });
      const raw = await fetch(web.origin + "/api/v1/query/artifact", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          protocol_version: 1,
          request: {
            literature_id: literature.literature_id,
            kind: "primary-pdf",
          },
        }),
      });
      expect(raw.status).toBe(200);
      expect(Buffer.from(await raw.arrayBuffer())).toEqual(bytes);
      expect(env.parseCalls).toBe(0);
      expect(env.modelCalls).toBe(0);
    } finally {
      await web.close();
      await query.close();
      await env.close();
    }
  }, 30000);
});
