import type { ConfigurationProbeSeams } from "../src/configuration/owner.js";

/**
 * Tests never call real providers. Left out, `[sources.metadata]` and
 * `[sources.acquisition]` default to Auto, which reaches the real Crossref,
 * OpenAlex, arXiv and others (post-parse recognition, file intake, PDF
 * acquisition). Append an empty custom selection for each table the text does
 * not set itself; a test that wants a source names a local fake in its own
 * table, which is then kept.
 */
export function withOfflineSources(configuration = ""): string {
  const missing = ["metadata", "acquisition"].filter(
    (table) =>
      !new RegExp(`^\\s*\\[sources\\.${table}\\]`, "mu").test(configuration),
  );
  return [
    configuration,
    ...missing.map(
      (table) => `\n[sources.${table}]\nmode = "custom"\nproviders = []\n`,
    ),
  ].join("");
}

const refuse = async (): Promise<never> => {
  throw new Error("tests never resolve a real provider");
};
/** For a test that saves a real source: the test that follows the save resolves nothing. */
export const offlineProbeSeams: ConfigurationProbeSeams = {
  metadata_assembly: { resolver: refuse },
  acquisition_assembly: { resolver: refuse },
};
