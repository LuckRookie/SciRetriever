import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseLiterature, type MaterialLevel } from "@sciretriever/contracts";
import { createApplication } from "../src/bootstrap/application.js";
import { StoredLibraryState } from "../src/storage/sqlite/library-state.js";
import { FIXTURE_LITERATURE } from "../src/workbench/synthetic-fixture.js";
import {
  factId,
  proofreadFactsFixture,
} from "./draft-proofread-facts-fixture.js";

const settings = { max_tags: 6, archive_profile: "vlm-engine" } as const;

export function drainLibraryState(catalogPath: string) {
  const db = new DatabaseSync(catalogPath);
  try {
    db.exec("PRAGMA busy_timeout=20000");
    const state = new StoredLibraryState(db, settings);
    let loops = 0;
    let more = true;
    while (more && ++loops < 50) {
      db.exec("BEGIN IMMEDIATE");
      try {
        more = state.refreshBatch().more;
        db.exec("COMMIT");
      } catch (err) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw err;
      }
    }
  } finally {
    db.close();
  }
}

export async function fourTierMaterialFixture(titlePrefix: string) {
  const f = await proofreadFactsFixture();
  const home = f.f.e.home;
  const catalogPath = join(home, "catalog.sqlite");
  const app = await createApplication(home);
  const litNone = factId(801);
  const litOrig = factId(802);
  const litDraft = factId(803);
  const litProof = factId(804);
  for (const [n, lit] of [
    [801, litNone],
    [802, litOrig],
    [803, litDraft],
    [804, litProof],
  ] as const) {
    await app.database.putLiterature(
      parseLiterature({
        ...FIXTURE_LITERATURE,
        literature_id: lit,
        meta_literature_id: factId(n + 2000),
        metadata: {
          ...FIXTURE_LITERATURE.metadata,
          title: `${titlePrefix} ${n}`,
          identifiers: [],
        },
      }),
    );
  }
  const baseDraftLit = f.f.e.parseRequest.literature_id;
  f.part(litOrig, 902, "missing");
  f.part(litDraft, 903, "draft");
  f.part(litProof, 904, "proofread");

  const drain = () => drainLibraryState(catalogPath);
  const readLevels = () => {
    const db = new DatabaseSync(catalogPath, { readOnly: true });
    try {
      return new Map(
        (
          db
            .prepare(
              "SELECT literature_id, material_level FROM library_literature_states",
            )
            .all() as { literature_id: string; material_level: MaterialLevel }[]
        ).map((r) => [r.literature_id, r.material_level]),
      );
    } finally {
      db.close();
    }
  };
  drain();
  return {
    f,
    home,
    catalogPath,
    app,
    litNone,
    litOrig,
    litDraft,
    litProof,
    baseDraftLit,
    drain,
    readLevels,
  };
}
