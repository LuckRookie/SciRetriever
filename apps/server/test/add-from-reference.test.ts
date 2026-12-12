import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  EMPTY_METADATA,
  parseIdentifier,
  parseLiterature,
  parseMetadataObservation,
  type MetadataObservation,
} from "@sciretriever/contracts";
import type { MetadataLookupPort } from "../src/metadata/ports.js";
import { parseReferenceCitationMetadata } from "../src/literature/reference-citation.js";
import { executeMaintenance } from "../src/entry/maintenance-operations.js";
import { withActivity } from "../src/logging/activity.js";
import { createMcpServer } from "../src/mcp/server.js";
import { runCli } from "../src/cli/main.js";
import { startWorkbenchHttp } from "../src/workbench/http.js";
import { ProductionWorkbenchSession } from "../src/workbench/production-session.js";
import { processorHttpAdapters } from "../src/bootstrap/workbench.js";
import { machineBusinessRoutes } from "../src/bootstrap/machine-routes.js";
import { createQueryApplication } from "../src/bootstrap/application.js";
import { coreProcessingFixture } from "./core-processing-fixture.js";
import {
  workbenchLogin,
  workbenchTestAccess,
} from "./workbench-auth-fixture.js";

function syntheticObservation(
  title: string,
  doi: string,
  venue = "Synthetic Journal",
  year = 2024,
): MetadataObservation {
  return parseMetadataObservation({
    observation_id: randomUUID(),
    metadata: {
      ...EMPTY_METADATA,
      title,
      publication_year: year,
      venue,
      authors: [
        {
          kind: "person",
          display_name: "Ada Lovelace",
          given_name: "Ada",
          family_name: "Lovelace",
          orcid: null,
          affiliations: [],
        },
      ],
      identifiers: [{ namespace: "doi", value: doi }],
    },
    provenance: {
      provenance_id: randomUUID(),
      source_kind: "metadata-provider",
      source_name: "crossref",
      source_record_id: doi,
      observed_at: "2026-12-01T00:00:00Z",
      input_sha256: "a".repeat(64),
      parameters_sha256: null,
    },
    source_type: null,
    source_type_mapping_version: null,
    version_role: null,
    version_links: [],
    declared_keywords: [],
    reference_texts: [],
    reference_count: null,
    cited_by_count: null,
    asset_hints: [],
  });
}

function fakeLookupPort(
  catalog: ReadonlyMap<string, MetadataObservation>,
  onLookup: (doi: string) => void,
): MetadataLookupPort {
  return {
    provider_name: "crossref",
    open_lookup(key) {
      const doi =
        key.identifiers.find((i) => i.namespace === "doi")?.value ?? "";
      onLookup(doi);
      const found = catalog.get(doi);
      let delivered = false;
      return {
        pull_raw_item() {
          if (delivered || !found) return null;
          delivered = true;
          return { raw_item: found, source_exhausted_after: true };
        },
        convert_raw_item(raw) {
          return {
            observations: [raw as MetadataObservation],
            relations: [],
          };
        },
      };
    },
  };
}

async function referenceFixture(options?: {
  readonly external?: ReadonlyMap<string, MetadataObservation>;
}) {
  const lookups: string[] = [];
  const external = options?.external ?? new Map<string, MetadataObservation>();
  const port = fakeLookupPort(external, (doi) => lookups.push(doi));
  const e = await coreProcessingFixture({
    analysisModel: false,
    offline: true,
    configurationText: '[sources.metadata]\nmode = "custom"\nproviders = []\n',
    metadata: {
      lookup_ports: [port],
      topic_search_ports: [],
    },
  });
  try {
    e.setText(
      [
        "# Introduction",
        "",
        "A synthetic reading paper.",
        "",
        "# References",
        "",
        "[1] Alice Smith, Bob Jones (2021). Already Collected Paper. Journal of Examples, 10(2), 1-12. doi:10.5555/in-library",
        "",
        "[2] Carol Lee (2022). Candidate Paper From Discovery. Discovery Review, 4, 20-30. doi:10.5555/candidate",
        "",
        "[3] David Kim (2023). Remote Resolved Paper. Proceedings of Synthetic Tests. doi:10.5555/remote-known",
        "",
        "[4] Eve Chen, Frank Wu (2020). Fallback Parsed Reference Title. Journal of Fallback Studies, 15(3), 45-60. https://doi.org/10.5555/remote-missing",
        "",
        "[5] Grace Hopper (1985). Reference Without Any DOI. Classic Computing Notes.",
      ].join("\n"),
    );
    await e.app.documentProcessing.parseDocuments(e.rawParseRequest);
    const proof = await e.app.proofreading!.build({
      asset_id: e.asset.asset_id,
    });
    const current = await e.app.database.documentDefault(
      e.rawParseRequest.literature_id,
      e.asset.asset_id,
      e.asset.sha256,
    );
    const published = await e.app.proofreadDocuments.publish({
      literature_id: e.rawParseRequest.literature_id,
      asset_id: e.asset.asset_id,
      proofread_id: proof.version.proofread_id,
      expected_default_revision: current?.revision ?? null,
    });
    expect(published.default_updated).toBe(true);
    const annotation = await e.app.structureAnnotations!.build({
      document_version_id: published.document.document_version_id,
      max_prefix_characters: 64,
    });
    const readingDetail = await e.app.library.detail(
      e.rawParseRequest.literature_id,
    );
    const reading = readingDetail.literature;

    const inLibrary = parseLiterature({
      ...reading,
      literature_id: "00000000-0000-4000-8000-000000007001",
      meta_literature_id: "00000000-0000-4000-8000-000000007002",
      metadata: {
        ...EMPTY_METADATA,
        title: "Already Collected Paper",
        publication_year: 2021,
        identifiers: [{ namespace: "doi", value: "10.5555/in-library" }],
      },
    });
    await e.app.database.putLiterature(inLibrary);
    await e.app.database.collectLiteratures([inLibrary.literature_id]);

    const candidate = parseLiterature({
      ...reading,
      literature_id: "00000000-0000-4000-8000-000000007003",
      meta_literature_id: "00000000-0000-4000-8000-000000007004",
      metadata: {
        ...EMPTY_METADATA,
        title: "Candidate Paper From Discovery",
        publication_year: 2022,
        identifiers: [{ namespace: "doi", value: "10.5555/candidate" }],
      },
    });
    await e.app.database.putLiterature(candidate);
    // Ensure library collection backfill is ready and candidate is NOT collected.
    await e.app.database.refreshLibraryState();
    const uncollectCheck = await e.app.database.uncollectLiteratures({
      selector: {
        kind: "literatures",
        literature_ids: [candidate.literature_id],
      },
      ftsQuery: null,
    });
    expect(uncollectCheck).not.toBe("collection-pending");

    const countBatches = () => {
      const db = new DatabaseSync(join(e.home, "catalog.sqlite"), {
        readOnly: true,
      });
      try {
        return Number(
          db.prepare("SELECT count(*) n FROM intake_batches").get()!.n,
        );
      } finally {
        db.close();
      }
    };
    const needsMetadata = (literatureId: string) => {
      const db = new DatabaseSync(join(e.home, "catalog.sqlite"), {
        readOnly: true,
      });
      try {
        return !!db
          .prepare(
            "SELECT 1 FROM literature_needs_metadata WHERE literature_id=?",
          )
          .get(literatureId);
      } finally {
        db.close();
      }
    };
    const isCollected = (literatureId: string) => {
      const db = new DatabaseSync(join(e.home, "catalog.sqlite"), {
        readOnly: true,
      });
      try {
        return !!db
          .prepare("SELECT 1 FROM library_collected WHERE literature_id=?")
          .get(literatureId);
      } finally {
        db.close();
      }
    };
    const countReferences = () => {
      const db = new DatabaseSync(join(e.home, "catalog.sqlite"), {
        readOnly: true,
      });
      try {
        return Number(
          db.prepare("SELECT count(*) n FROM literature_references").get()!.n,
        );
      } finally {
        db.close();
      }
    };
    const countFolderMembers = (literatureId: string) => {
      const db = new DatabaseSync(join(e.home, "catalog.sqlite"), {
        readOnly: true,
      });
      try {
        return Number(
          db
            .prepare(
              "SELECT count(*) n FROM folder_members WHERE literature_id=?",
            )
            .get(literatureId)!.n,
        );
      } finally {
        db.close();
      }
    };

    return {
      e,
      reading,
      annotation,
      document: published.document,
      inLibrary,
      candidate,
      lookups,
      countBatches,
      needsMetadata,
      isCollected,
      countReferences,
      countFolderMembers,
    };
  } catch (error) {
    await e.close();
    throw error;
  }
}

describe("parseReferenceCitationMetadata", () => {
  it("extracts authors, publication year, title, venue, and preserves DOI", () => {
    const doi = parseIdentifier({
      namespace: "doi",
      value: "10.5555/remote-missing",
    });
    const parsed = parseReferenceCitationMetadata(
      "[4] Eve Chen, Frank Wu (2020). Fallback Parsed Reference Title. Journal of Fallback Studies, 15(3), 45-60. https://doi.org/10.5555/remote-missing",
      doi,
    );
    expect(parsed.title).toBe("Fallback Parsed Reference Title");
    expect(parsed.publication_year).toBe(2020);
    expect(parsed.venue).toBe("Journal of Fallback Studies");
    expect(parsed.authors.map((a) => a.display_name)).toEqual([
      "Eve Chen",
      "Frank Wu",
    ]);
    expect(parsed.identifiers).toEqual([doi]);
  });

  it("handles quoted titles and period-separated citations", () => {
    const doi = parseIdentifier({ namespace: "doi", value: "10.5555/quoted" });
    const parsed = parseReferenceCitationMetadata(
      '12. J. Smith and A. Doe, "Signal Processing in Practice," IEEE Trans. Signal Process., vol. 68, pp. 1-10, 2021. doi:10.5555/quoted',
      doi,
    );
    expect(parsed.title).toBe("Signal Processing in Practice");
    expect(parsed.publication_year).toBe(2021);
    expect(parsed.venue).toBe("IEEE Trans. Signal Process");
    expect(parsed.authors.map((a) => a.display_name)).toEqual([
      "J. Smith",
      "A. Doe",
    ]);
    expect(parsed.identifiers).toEqual([doi]);
  });
});

describe("add-from-reference (spec 6.4.15)", () => {
  it("handles in-library, candidate collection, fake-source addition, fallback needs_metadata, rejections, and batch withdrawal", async () => {
    const remoteObs = syntheticObservation(
      "Remote Resolved Paper From Crossref",
      "10.5555/remote-known",
      "Crossref Proceedings",
      2023,
    );
    const f = await referenceFixture({
      external: new Map([["10.5555/remote-known", remoteObs]]),
    });
    try {
      const batchesBefore = f.countBatches();
      const refsBefore = f.countReferences();

      // 1. Already in library -> outcome "in-library", no batch, no source lookup
      const resInLib = await f.e.app.importSessions.addFromReference(
        { literature_id: f.reading.literature_id, reference_id: "0" },
        "web",
      );
      expect(resInLib).toEqual({
        outcome: "in-library",
        literature_id: f.inLibrary.literature_id,
        batch_id: null,
        title: "Already Collected Paper",
      });
      expect(f.countBatches()).toBe(batchesBefore);
      expect(f.lookups).toEqual([]);

      // 2. Candidate -> collected into library, no batch, no source lookup
      expect(f.isCollected(f.candidate.literature_id)).toBe(false);
      const resCollected = await f.e.app.importSessions.addFromReference(
        {
          literature_id: f.reading.literature_id,
          reference_id: `${f.annotation.annotation_id}:1`,
        },
        "web",
      );
      expect(resCollected).toEqual({
        outcome: "collected",
        literature_id: f.candidate.literature_id,
        batch_id: null,
        title: "Candidate Paper From Discovery",
      });
      expect(f.isCollected(f.candidate.literature_id)).toBe(true);
      expect(f.countBatches()).toBe(batchesBefore);
      expect(f.lookups).toEqual([]);

      // Re-adding the now-collected paper reports "in-library"
      const resNowInLib = await f.e.app.importSessions.addFromReference(
        { literature_id: f.reading.literature_id, reference_id: "1" },
        "web",
      );
      expect(resNowInLib.outcome).toBe("in-library");
      expect(resNowInLib.batch_id).toBeNull();

      // 3. Not in library + fake source returns metadata -> outcome "added", single-item lookup batch
      const resAdded = await f.e.app.importSessions.addFromReference(
        { literature_id: f.reading.literature_id, reference_id: "2" },
        "web",
      );
      expect(resAdded.outcome).toBe("added");
      expect(resAdded.batch_id).not.toBeNull();
      expect(resAdded.title).toBe("Remote Resolved Paper From Crossref");
      expect(f.lookups).toEqual(["10.5555/remote-known"]);
      expect(f.isCollected(resAdded.literature_id)).toBe(true);
      expect(f.needsMetadata(resAdded.literature_id)).toBe(false);
      expect(f.countFolderMembers(resAdded.literature_id)).toBe(0);
      expect(f.countReferences()).toBe(refsBefore);

      const addedDetail = await f.e.app.library.detail(resAdded.literature_id);
      expect(addedDetail.primary_pdf).toBeNull();
      expect(addedDetail.literature.metadata.venue).toBe(
        "Crossref Proceedings",
      );

      const addedReport = await f.e.app.importSessions.report(
        resAdded.batch_id!,
        null,
        10,
      );
      expect(addedReport.batch.kind).toBe("import");
      expect(addedReport.batch.state).toBe("finished");
      expect(addedReport.batch.label).toBe(
        `《${f.reading.metadata.title}》的参考文献`,
      );
      expect(addedReport.batch.request.format).toBe("lookup");
      expect(addedReport.batch.request.source).toEqual({
        kind: "reference",
        literature_id: f.reading.literature_id,
        reference_id: "2",
      });
      expect(addedReport.items).toHaveLength(1);
      expect(addedReport.items[0]?.source).toEqual({
        kind: "reference",
        literature_id: f.reading.literature_id,
        reference_id: "2",
      });

      // 4. Not in library + fake source returns nothing -> admitted with parsed reference metadata + needs_metadata
      const resFallback = await f.e.app.importSessions.addFromReference(
        { literature_id: f.reading.literature_id, reference_id: "3" },
        "web",
      );
      expect(resFallback.outcome).toBe("added");
      expect(resFallback.batch_id).not.toBeNull();
      expect(resFallback.title).toBe("Fallback Parsed Reference Title");
      expect(f.lookups).toEqual([
        "10.5555/remote-known",
        "10.5555/remote-missing",
      ]);
      expect(f.isCollected(resFallback.literature_id)).toBe(true);
      expect(f.needsMetadata(resFallback.literature_id)).toBe(true);

      const fallbackDetail = await f.e.app.library.detail(
        resFallback.literature_id,
      );
      expect(fallbackDetail.literature.metadata.title).toBe(
        "Fallback Parsed Reference Title",
      );
      expect(fallbackDetail.literature.metadata.publication_year).toBe(2020);
      expect(fallbackDetail.literature.metadata.venue).toBe(
        "Journal of Fallback Studies",
      );
      expect(
        fallbackDetail.literature.metadata.authors.map((a) => a.display_name),
      ).toEqual(["Eve Chen", "Frank Wu"]);
      expect(fallbackDetail.literature.metadata.identifiers).toEqual([
        { namespace: "doi", value: "10.5555/remote-missing" },
      ]);

      const fallbackReport = await f.e.app.importSessions.report(
        resFallback.batch_id!,
        null,
        10,
      );
      expect(fallbackReport.batch.counts.needs_metadata).toBe(1);
      expect(fallbackReport.batch.request.source).toEqual({
        kind: "reference",
        literature_id: f.reading.literature_id,
        reference_id: "3",
      });

      // 5. Reference without DOI -> rejected with reference-without-doi
      await expect(
        f.e.app.importSessions.addFromReference(
          { literature_id: f.reading.literature_id, reference_id: "4" },
          "web",
        ),
      ).rejects.toMatchObject({ code: "reference-without-doi" });

      // 5b. Reference with parsed DOI ignores optional request doi
      const resParsedWins = await f.e.app.importSessions.addFromReference(
        {
          literature_id: f.reading.literature_id,
          reference_id: "0",
          doi: "https://doi.org/10.5555/ignored-override",
        },
        "web",
      );
      expect(resParsedWins).toEqual({
        outcome: "in-library",
        literature_id: f.inLibrary.literature_id,
        batch_id: null,
        title: "Already Collected Paper",
      });

      // 5c. Reference without parsed DOI accepts request doi (normalized) and adds paper
      const linkOnlyObs = syntheticObservation(
        "ACS Link Only Paper",
        "10.5555/acs-link-only",
        "J. Phys. Chem. A",
        2025,
      );
      const fLink = await referenceFixture({
        external: new Map([["10.5555/acs-link-only", linkOnlyObs]]),
      });
      try {
        const resFromLinkDoi =
          await fLink.e.app.importSessions.addFromReference(
            {
              literature_id: fLink.reading.literature_id,
              reference_id: "4",
              doi: "https://doi.org/10.5555/ACS-LINK-ONLY",
            },
            "web",
          );
        expect(resFromLinkDoi.outcome).toBe("added");
        expect(resFromLinkDoi.batch_id).not.toBeNull();
        expect(resFromLinkDoi.title).toBe("ACS Link Only Paper");
        expect(fLink.lookups).toEqual(["10.5555/acs-link-only"]);
        const detail = await fLink.e.app.library.detail(
          resFromLinkDoi.literature_id,
        );
        expect(detail.literature.metadata.identifiers).toEqual([
          { namespace: "doi", value: "10.5555/acs-link-only" },
        ]);
      } finally {
        await fLink.e.close();
      }

      // 6. Reference not belonging to literature_id -> rejected with reference-not-found
      await expect(
        f.e.app.importSessions.addFromReference(
          { literature_id: f.reading.literature_id, reference_id: "99" },
          "web",
        ),
      ).rejects.toMatchObject({ code: "reference-not-found" });
      await expect(
        f.e.app.importSessions.addFromReference(
          { literature_id: f.inLibrary.literature_id, reference_id: "0" },
          "web",
        ),
      ).rejects.toMatchObject({ code: "reference-not-found" });
      await expect(
        f.e.app.importSessions.addFromReference(
          {
            literature_id: "00000000-0000-4000-8000-000000009999",
            reference_id: "0",
          },
          "web",
        ),
      ).rejects.toMatchObject({ code: "reference-not-found" });

      // 7. Withdraw the "added" batch via 6.4.11 batch withdrawal
      const preview = await f.e.app.importSessions.withdrawalPreview(
        resAdded.batch_id!,
      );
      expect(preview.withdrawal.remove.literatures).toBe(1);
      const withdrawn = await f.e.app.importSessions.withdraw(
        resAdded.batch_id!,
      );
      expect("state" in withdrawn.batch && withdrawn.batch.state).toBe(
        "withdrawn",
      );
      await expect(
        f.e.app.library.detail(resAdded.literature_id),
      ).rejects.toThrow();

      // Also withdraw the fallback needs_metadata batch cleanly
      const withdrawnFallback = await f.e.app.importSessions.withdraw(
        resFallback.batch_id!,
      );
      expect(
        "state" in withdrawnFallback.batch && withdrawnFallback.batch.state,
      ).toBe("withdrawn");
      await expect(
        f.e.app.library.detail(resFallback.literature_id),
      ).rejects.toThrow();
    } finally {
      await f.e.close();
    }
  });

  it("exposes POST /api/library/add-from-reference with Web auth, 422/404 status mapping, and existing withdrawal/uncollect routes", async () => {
    const remoteObs = syntheticObservation(
      "HTTP Remote Resolved Paper",
      "10.5555/remote-known",
    );
    const f = await referenceFixture({
      external: new Map([["10.5555/remote-known", remoteObs]]),
    });
    const queryApp = await createQueryApplication(f.e.home);
    const screen = new ProductionWorkbenchSession(null, undefined);
    const server = await startWorkbenchHttp({
      session: screen,
      access: workbenchTestAccess,
      assets: new Map([["/", { contentType: "text/html", body: "offline" }]]),
      library: {
        queries: f.e.app.library,
        artifacts: f.e.app.literatureArtifacts,
      },
      query: {
        application: queryApp,
        maintenance: f.e.app.maintenance!,
        ...processorHttpAdapters(f.e.app),
      },
      machine: {
        routes: machineBusinessRoutes(f.e.app),
      },
    });
    try {
      // Unauthenticated call is rejected with 401
      const unauth = await fetch(
        `${server.origin}/api/library/add-from-reference`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            literature_id: f.reading.literature_id,
            reference_id: "0",
          }),
        },
      );
      expect(unauth.status).toBe(401);

      const authCookie = await workbenchLogin(server.origin);
      const indexRes = await fetch(`${server.origin}/`, {
        headers: { Cookie: authCookie },
      });
      expect(indexRes.status).toBe(200);
      const workbenchCookie = indexRes.headers
        .getSetCookie()
        .map((v) => v.split(";")[0]!)
        .join("; ");
      const cookie = [authCookie, workbenchCookie].filter(Boolean).join("; ");
      const clientRes = await fetch(`${server.origin}/api/clients`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
          Origin: server.origin,
          "X-Workbench-Init": "1",
        },
        body: "{}",
      });
      expect(clientRes.status).toBe(201);
      const clientBody = (await clientRes.json()) as {
        client_id: string;
        csrf: string;
      };
      const auth = {
        cookie,
        clientId: clientBody.client_id,
        csrf: clientBody.csrf,
      };
      const postLibrary = (body: unknown) =>
        fetch(
          `${server.origin}/api/library/add-from-reference?client_id=${auth.clientId}`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Cookie: auth.cookie,
              Origin: server.origin,
              "X-Workbench-Csrf": auth.csrf,
            },
            body: JSON.stringify(body),
          },
        );

      // 422 reference-without-doi
      const noDoi = await postLibrary({
        literature_id: f.reading.literature_id,
        reference_id: "4",
      });
      expect(noDoi.status).toBe(422);
      expect(await noDoi.json()).toEqual({ code: "reference-without-doi" });

      // 400 invalid-command when request doi is invalid
      const badDoi = await postLibrary({
        literature_id: f.reading.literature_id,
        reference_id: "4",
        doi: "not-a-valid-doi",
      });
      expect(badDoi.status).toBe(400);
      expect(await badDoi.json()).toEqual({ code: "invalid-command" });

      // 200 added when parsed DOI is absent and request carries valid link DOI
      const fromRequestDoi = await postLibrary({
        literature_id: f.reading.literature_id,
        reference_id: "4",
        doi: "https://doi.org/10.5555/HTTP-LINK-DOI",
      });
      expect(fromRequestDoi.status).toBe(200);
      const fromRequestDoiBody = (await fromRequestDoi.json()) as {
        result: {
          outcome: string;
          literature_id: string;
          batch_id: string | null;
          title: string | null;
        };
      };
      expect(fromRequestDoiBody.result.outcome).toBe("added");
      expect(fromRequestDoiBody.result.batch_id).not.toBeNull();
      expect(f.needsMetadata(fromRequestDoiBody.result.literature_id)).toBe(
        true,
      );
      expect(
        (await f.e.app.library.detail(fromRequestDoiBody.result.literature_id))
          .literature.metadata.identifiers,
      ).toEqual([{ namespace: "doi", value: "10.5555/http-link-doi" }]);

      // 200 parsed DOI wins when both parsed DOI and request doi are present
      const parsedWinsHttp = await postLibrary({
        literature_id: f.reading.literature_id,
        reference_id: "0",
        doi: "10.5555/should-be-ignored",
      });
      expect(parsedWinsHttp.status).toBe(200);
      expect(await parsedWinsHttp.json()).toEqual({
        result: {
          outcome: "in-library",
          literature_id: f.inLibrary.literature_id,
          batch_id: null,
          title: "Already Collected Paper",
        },
      });

      // 404 reference-not-found
      const missing = await postLibrary({
        literature_id: f.reading.literature_id,
        reference_id: "77",
      });
      expect(missing.status).toBe(404);
      expect(await missing.json()).toEqual({ code: "reference-not-found" });

      // 200 in-library
      const inLib = await postLibrary({
        literature_id: f.reading.literature_id,
        reference_id: "0",
      });
      expect(inLib.status).toBe(200);
      expect(await inLib.json()).toEqual({
        result: {
          outcome: "in-library",
          literature_id: f.inLibrary.literature_id,
          batch_id: null,
          title: "Already Collected Paper",
        },
      });

      // 200 collected + uncollect via existing /api/v1/maintenance/library-uncollect
      const collected = await postLibrary({
        literature_id: f.reading.literature_id,
        reference_id: "1",
      });
      expect(collected.status).toBe(200);
      expect(await collected.json()).toEqual({
        result: {
          outcome: "collected",
          literature_id: f.candidate.literature_id,
          batch_id: null,
          title: "Candidate Paper From Discovery",
        },
      });
      const uncollectRes = await fetch(
        `${server.origin}/api/v1/maintenance/library-uncollect?client_id=${auth.clientId}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Sciretriever-Protocol-Version": "1",
            Cookie: auth.cookie,
            Origin: server.origin,
            "X-Workbench-Csrf": auth.csrf,
          },
          body: JSON.stringify({
            protocol_version: 1,
            request: {
              selector: {
                kind: "literatures",
                literature_ids: [f.candidate.literature_id],
              },
            },
          }),
        },
      );
      expect(uncollectRes.status).toBe(200);
      expect(f.isCollected(f.candidate.literature_id)).toBe(false);

      // 200 added + withdraw via existing /api/v1/intake/batches/:batch_id/withdraw
      const added = await postLibrary({
        literature_id: f.reading.literature_id,
        reference_id: "2",
      });
      expect(added.status).toBe(200);
      const addedBody = (await added.json()) as {
        result: {
          outcome: string;
          literature_id: string;
          batch_id: string;
          title: string | null;
        };
      };
      expect(addedBody.result.outcome).toBe("added");
      expect(addedBody.result.title).toBe("HTTP Remote Resolved Paper");
      expect(addedBody.result.batch_id).toBeTruthy();

      const withdrawRes = await fetch(
        `${server.origin}/api/v1/intake/batches/${addedBody.result.batch_id}/withdraw?client_id=${auth.clientId}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Sciretriever-Protocol-Version": "1",
            Cookie: auth.cookie,
            Origin: server.origin,
            "X-Workbench-Csrf": auth.csrf,
          },
          body: JSON.stringify({ protocol_version: 1, request: {} }),
        },
      );
      expect(withdrawRes.status).toBe(200);
      expect(
        ((await withdrawRes.json()) as { result: { batch: { state: string } } })
          .result.batch.state,
      ).toBe("withdrawn");
    } finally {
      await server.close();
      await queryApp.close();
      await f.e.close();
    }
  });

  it("exposes MCP add_literatures from_reference mutually exclusive with text/lines, and CLI literature add --from-reference", async () => {
    const remoteObs = syntheticObservation(
      "MCP Remote Resolved Paper",
      "10.5555/remote-known",
    );
    const f = await referenceFixture({
      external: new Map([["10.5555/remote-known", remoteObs]]),
    });
    const host = createMcpServer({
      home: f.e.home,
      maintenance: true,
      sharedApplications: true,
      applicationFactory: async () => f.e.app,
    });
    const client = new Client({ name: "add-from-ref-test", version: "1.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    try {
      await host.connect(serverTransport);
      await client.connect(clientTransport);

      // Mutual exclusion: text + from_reference rejected
      const both = await client.callTool({
        name: "add_literatures",
        arguments: {
          text: "10.5555/remote-known",
          from_reference: {
            literature_id: f.reading.literature_id,
            reference_id: "2",
          },
        },
      });
      expect(both.isError).toBe(true);

      // MCP add_literatures with from_reference (added via fake source)
      const mcpAdded = await client.callTool({
        name: "add_literatures",
        arguments: {
          from_reference: {
            literature_id: f.reading.literature_id,
            reference_id: "2",
          },
        },
      });
      expect(mcpAdded.isError).not.toBe(true);
      const mcpPayload = mcpAdded.structuredContent as {
        result: {
          outcome: string;
          literature_id: string;
          batch_id: string | null;
          title: string | null;
        };
      };
      expect(mcpPayload.result.outcome).toBe("added");
      expect(mcpPayload.result.batch_id).not.toBeNull();
      expect(mcpPayload.result.title).toBe("MCP Remote Resolved Paper");

      // MCP reference-without-doi error
      const mcpNoDoi = await client.callTool({
        name: "add_literatures",
        arguments: {
          from_reference: {
            literature_id: f.reading.literature_id,
            reference_id: "4",
          },
        },
      });
      expect(mcpNoDoi.isError).toBe(true);
      expect(JSON.stringify(mcpNoDoi.content)).toContain(
        "reference-without-doi",
      );

      // MCP from_reference with optional doi on reference without parsed DOI
      const mcpFromLinkDoi = await client.callTool({
        name: "add_literatures",
        arguments: {
          from_reference: {
            literature_id: f.reading.literature_id,
            reference_id: "4",
            doi: "10.5555/remote-known",
          },
        },
      });
      expect(mcpFromLinkDoi.isError).not.toBe(true);
      expect(
        (mcpFromLinkDoi.structuredContent as { result: { outcome: string } })
          .result.outcome,
      ).toBe("in-library");

      // Also verify executeMaintenance directly matches for linked literature_references UUID
      await f.e.app.archiveReferences.build({
        literature_id: f.reading.literature_id,
        document_version_id: f.document.document_version_id,
        annotation_id: f.annotation.annotation_id,
      });
      const edges = await f.e.app.database.referenceSnapshot();
      const inLibEdge = edges.find(
        (row) =>
          row.reference.target_literature_id === f.inLibrary.literature_id,
      )!;
      expect(inLibEdge).toBeTruthy();
      expect(
        await withActivity({ actor: "web:test" }, () =>
          executeMaintenance(f.e.app, "add-from-reference", {
            literature_id: f.reading.literature_id,
            reference_id: inLibEdge.reference.reference_id,
          }),
        ),
      ).toEqual({
        outcome: "in-library",
        literature_id: f.inLibrary.literature_id,
        batch_id: null,
        title: "Already Collected Paper",
      });
      // Passing another paper's literature_id with this reference_id fails reference-not-found
      await expect(
        withActivity({ actor: "web:test" }, () =>
          executeMaintenance(f.e.app, "add-from-reference", {
            literature_id: f.inLibrary.literature_id,
            reference_id: inLibEdge.reference.reference_id,
          }),
        ),
      ).rejects.toMatchObject({ code: "reference-not-found" });

      await client.close();
      await host.close();

      // Close fixture app before CLI opens catalog cleanly in its own process scope
      const home = f.e.home;
      const readingId = f.reading.literature_id;
      const candidateId = f.candidate.literature_id;
      await f.e.app.close();

      // CLI: candidate -> collected
      let stdout = "";
      let stderr = "";
      const cliCollected = await runCli(
        ["literature", "add", "--from-reference", readingId, "1", "--json"],
        {
          home,
          stdout: (t) => {
            stdout += t;
          },
          stderr: (t) => {
            stderr += t;
          },
        },
      );
      expect(cliCollected.code).toBe(0);
      expect(stderr).toBe("");
      expect(JSON.parse(stdout)).toEqual({
        protocol_version: 1,
        result: {
          outcome: "collected",
          literature_id: candidateId,
          batch_id: null,
          title: "Candidate Paper From Discovery",
        },
      });

      // CLI: no configured sources -> fallback needs_metadata added
      stdout = "";
      stderr = "";
      const cliFallback = await runCli(
        ["literature", "add", "--from-reference", readingId, "3", "--json"],
        {
          home,
          stdout: (t) => {
            stdout += t;
          },
          stderr: (t) => {
            stderr += t;
          },
        },
      );
      expect(cliFallback.code).toBe(0);
      const cliFallbackBody = JSON.parse(stdout) as {
        protocol_version: number;
        result: {
          outcome: string;
          literature_id: string;
          batch_id: string | null;
          title: string | null;
        };
      };
      expect(cliFallbackBody.result.outcome).toBe("added");
      expect(cliFallbackBody.result.batch_id).not.toBeNull();
      expect(cliFallbackBody.result.title).toBe(
        "Fallback Parsed Reference Title",
      );

      // CLI: reference without DOI -> exit 3 with reference-without-doi
      stdout = "";
      stderr = "";
      const cliNoDoi = await runCli(
        ["literature", "add", "--from-reference", readingId, "4", "--json"],
        {
          home,
          stdout: (t) => {
            stdout += t;
          },
          stderr: (t) => {
            stderr += t;
          },
        },
      );
      expect(cliNoDoi.code).toBe(3);
      expect(JSON.parse(stderr)).toMatchObject({
        code: "reference-without-doi",
      });

      // CLI: reference without DOI + valid --doi -> added with normalized DOI
      stdout = "";
      stderr = "";
      const cliWithDoi = await runCli(
        [
          "literature",
          "add",
          "--from-reference",
          readingId,
          "4",
          "--doi",
          "https://doi.org/10.5555/CLI-LINK-DOI",
          "--json",
        ],
        {
          home,
          stdout: (t) => {
            stdout += t;
          },
          stderr: (t) => {
            stderr += t;
          },
        },
      );
      expect(cliWithDoi.code).toBe(0);
      expect(stderr).toBe("");
      const cliWithDoiBody = JSON.parse(stdout) as {
        result: { outcome: string; batch_id: string | null };
      };
      expect(cliWithDoiBody.result.outcome).toBe("added");
      expect(cliWithDoiBody.result.batch_id).not.toBeNull();

      // CLI: invalid --doi -> exit 2
      const cliInvalidDoi = await runCli(
        [
          "literature",
          "add",
          "--from-reference",
          readingId,
          "4",
          "--doi",
          "not-a-doi",
        ],
        {
          home,
          stderr: vi.fn(),
        },
      );
      expect(cliInvalidDoi.code).toBe(2);

      // CLI: invalid arguments -> exit 2
      const cliBadArgs = await runCli(
        ["literature", "add", "--from-reference", readingId],
        {
          home,
          stderr: vi.fn(),
        },
      );
      expect(cliBadArgs.code).toBe(2);
    } finally {
      await client.close().catch(() => undefined);
      await host.close().catch(() => undefined);
      await f.e.close().catch(() => undefined);
    }
  });
});
