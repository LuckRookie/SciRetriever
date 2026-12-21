import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/mcp/server.js";
import { createQueryApplication } from "../src/bootstrap/application.js";
import { executeQuery } from "../src/entry/query-operations.js";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { parseLiterature, type SnapshotMember } from "@sciretriever/contracts";
import {
  archiveFixture,
  moveIntroductionToMethods,
} from "./archive-fixture.js";
// Reached 2.8 s under Full (36/12) load, too close to the 5 s default.
it("freezes ready members, reports exclusions and separates content from description differences", async () => {
  const e = await archiveFixture();
  try {
    await e.app.documentProcessing.parseDocuments(e.rawParseRequest);
    await e.submit("ready");
    const missing = randomUUID(),
      other = randomUUID(),
      current = (await e.app.library.detail(e.id)).literature;
    await e.app.database.putLiterature(
      parseLiterature({
        ...current,
        literature_id: other,
        meta_literature_id: randomUUID(),
        metadata: { ...current.metadata, identifiers: [] },
      }),
    );
    const first = await e.app.snapshots.create({
      kind: "literatures",
      literature_ids: [missing, other, e.id],
    });
    expect(first).toMatchObject({ member_count: 1, excluded_count: 2 });
    expect(first.excluded.map((x) => x.reason).sort()).toEqual([
      "needs-proofread",
      "not-found",
    ]);
    const before = await e.app.snapshots.all(first.snapshot_id);
    expect(before.members[0]!.parts[0]!.content_version).toMatch(
      /^[a-f0-9]{64}$/,
    );
    const meta = await e.app.metadataFields.read(e.id);
    await e.app.metadataFields.edit({
      literature_id: e.id,
      expected_revision: meta.metadata_revision,
      set: [{ field: "title", value: "An updated synthetic title" }],
      unlock: [],
    });
    const second = await e.app.snapshots.create({
      kind: "literatures",
      literature_ids: [e.id],
    });
    expect(
      await e.app.snapshots.diff({
        before: first.snapshot_id,
        after: second.snapshot_id,
      }),
    ).toEqual({
      added: [],
      removed: [],
      content_changed: [],
      description_changed: [e.id],
    });
    expect((await e.app.snapshots.all(first.snapshot_id)).members).toEqual(
      before.members,
    );
    // Flow X (06ca0af) derives section roles from the arrangement; the v1
    // annotation role edit is retired, so move the introduction text there.
    await moveIntroductionToMethods(e, "snapshot-fixture");
    const third = await e.app.snapshots.create({
      kind: "literatures",
      literature_ids: [e.id],
    });
    expect(
      await e.app.snapshots.diff({
        before: second.snapshot_id,
        after: third.snapshot_id,
      }),
    ).toMatchObject({ content_changed: [e.id], description_changed: [] });
    expect(
      (
        await e.app.snapshots.read({
          snapshot_id: first.snapshot_id,
          offset: 0,
          limit: 1,
          max_bytes: 262144,
        })
      ).next_offset,
    ).toBeNull();
    expect(
      (await e.app.snapshots.list({ after: null, limit: 2 })).items,
    ).toHaveLength(2);
  } finally {
    await e.close();
  }
}, 30_000);
// Reached 2.2 s under Full (36/12) load, too close to the 5 s default.
it("rejects a changed publication input and leaves no partial snapshot", async () => {
  const e = await archiveFixture();
  try {
    await e.app.documentProcessing.parseDocuments(e.rawParseRequest);
    await e.submit("ready");
    const captured = await e.app.database.snapshot<{
      members: SnapshotMember[];
    }>("capture", { ids: [e.id] });
    const meta = await e.app.metadataFields.read(e.id);
    await e.app.metadataFields.edit({
      literature_id: e.id,
      expected_revision: meta.metadata_revision,
      set: [{ field: "title", value: "A newer title" }],
      unlock: [],
    });
    await expect(
      e.app.database.snapshot("publish", {
        snapshot_id: randomUUID(),
        definition: { kind: "literatures", literature_ids: [e.id] },
        created_at: new Date().toISOString(),
        members: captured.members,
        content_sha256: "0".repeat(64),
        excluded_count: 0,
      }),
    ).rejects.toMatchObject({ code: "snapshot-input-changed" });
    expect(
      (await e.app.snapshots.list({ after: null, limit: 10 })).items,
    ).toHaveLength(0);
  } finally {
    vi.restoreAllMocks();
    await e.close();
  }
}, 30_000);

it("serves bounded pages through the shared query boundary and MCP without models", async () => {
  const e = await archiveFixture();
  try {
    await e.app.documentProcessing.parseDocuments(e.rawParseRequest);
    await e.submit("ready");
    const snapshot = await e.app.snapshots.create({
        kind: "literatures",
        literature_ids: [e.id],
      }),
      calls = e.modelCalls;
    const q = await createQueryApplication(e.home);
    try {
      expect(
        await executeQuery(q, "snapshots", {
          operation: "read",
          request: {
            snapshot_id: snapshot.snapshot_id,
            offset: 0,
            limit: 1,
            max_bytes: 262144,
          },
        }),
      ).toMatchObject({
        snapshot_id: snapshot.snapshot_id,
        member_count: 1,
        next_offset: null,
      });
    } finally {
      await q.close();
    }
    const server = createMcpServer({ home: e.home }),
      client = new Client({ name: "snapshots-test", version: "1" }),
      [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(a);
      await client.connect(b);
      const reply = await client.callTool({
        name: "snapshots_query",
        arguments: {
          operation: "read",
          request: {
            snapshot_id: snapshot.snapshot_id,
            offset: 0,
            limit: 1,
            max_bytes: 262144,
          },
        },
      });
      expect(reply.isError).not.toBe(true);
      expect(
        (reply.structuredContent as { result: { members: unknown[] } }).result
          .members,
      ).toHaveLength(1);
    } finally {
      await client.close();
      await server.close();
    }
    expect(e.modelCalls).toBe(calls);
    await expect(
      e.app.snapshots.read({
        snapshot_id: snapshot.snapshot_id,
        offset: 0,
        limit: 1,
        max_bytes: 1024,
      }),
    ).rejects.toMatchObject({ code: "snapshot-member-budget" });
  } finally {
    await e.close();
  }
}, 0);

it("reads frozen v14 snapshot bytes and hashes after empty intake/subject defaults are introduced", async () => {
  const e = await archiveFixture();
  try {
    await e.app.documentProcessing.parseDocuments(e.rawParseRequest);
    await e.submit("ready");
    const { DatabaseSync } = await import("node:sqlite"),
      { join } = await import("node:path"),
      { canonicalJsonBytes, parseLibrarySearchRequest, sha256 } = await import(
        "@sciretriever/contracts"
      );
    const s = await e.app.snapshots.create({
      kind: "query",
      query: parseLibrarySearchRequest({ query: { statuses: ["READY"] } })
        .query,
    });
    const raw = new DatabaseSync(join(e.home, "catalog.sqlite"));
    try {
      const m = raw
        .prepare("SELECT * FROM snapshot_members WHERE snapshot_id=?")
        .get(s.snapshot_id)!;
      const body = JSON.parse(String(m.member_json));
      expect(body.metadata.subject_terms).toBeUndefined();
      expect(await sha256(canonicalJsonBytes(body))).toBe(m.member_sha256);
      const h = raw
        .prepare("SELECT * FROM snapshots WHERE snapshot_id=?")
        .get(s.snapshot_id)!;
      const definition = JSON.parse(String(h.definition_json));
      expect(definition.query.subject_terms).toBeUndefined();
      expect(definition.query.intake_batch_ids).toBeUndefined();
      expect(
        await sha256(
          canonicalJsonBytes({
            definition,
            members: [{ literature_id: e.id, sha256: m.member_sha256 }],
          }),
        ),
      ).toBe(h.content_sha256);
      expect(
        (await e.app.snapshots.all(s.snapshot_id)).members[0]?.metadata
          .subject_terms,
      ).toEqual([]);
      body.metadata.subject_terms = ["unverified alteration"];
      raw
        .prepare(
          "UPDATE snapshot_members SET member_json=? WHERE snapshot_id=?",
        )
        .run(JSON.stringify(body), s.snapshot_id);
      await expect(e.app.snapshots.all(s.snapshot_id)).rejects.toMatchObject({
        code: "snapshot-integrity",
      });
    } finally {
      raw.close();
    }
  } finally {
    await e.close();
  }
});
