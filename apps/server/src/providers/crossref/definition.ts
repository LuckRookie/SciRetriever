import {
  provider,
  search,
  SECOND,
  service,
  type ProviderRegistration,
} from "../contracts.js";
/**
 * Validate a Crossref polite-pool contact email (mirrors configuration's
 * contact email rule). Returns the trimmed address or null when invalid.
 */
export function validCrossrefMailto(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim();
  if (!email || email.length > 256 || /\s/u.test(email)) return null;
  if (
    [...email].some((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code < 33 || code >= 127;
    })
  )
    return null;
  const [local, domain, extra] = email.split("@");
  if (
    !local ||
    !domain ||
    extra !== undefined ||
    !domain.includes(".") ||
    domain.startsWith(".") ||
    domain.endsWith(".") ||
    domain.includes("..")
  )
    return null;
  return email;
}

export const services = Object.freeze({
  "crossref-rest": service(
    "https://api.crossref.org",
    "crossref/api/rest",
    "Crossref registered works (public pool)",
    "crossref.md: public pool (5 req/s, concurrency 1)",
    {
      maxConcurrency: 1,
      minimumIntervalMs: 200,
      windows: [{ requests: 5, durationMs: SECOND }],
    },
  ),
  "crossref-rest-polite": service(
    "https://api.crossref.org",
    "crossref/api/rest-polite",
    "Crossref registered works (polite pool)",
    "crossref.md: polite pool with valid mailto (10 req/s, concurrency 3)",
    {
      maxConcurrency: 3,
      minimumIntervalMs: 100,
      windows: [{ requests: 10, durationMs: SECOND }],
    },
  ),
});
export const definition = provider({
  displayName: "Crossref",
  configurationFields: [
    {
      field: "mode",
      label: "Mode",
      type: { kind: "enum", values: ["anonymous", "polite"] },
      required: false,
      needed_for: ["topic-search", "lookup"],
      default_value: "anonymous",
    },
    {
      field: "mailto",
      label: "Contact email",
      type: { kind: "string", format: "email" },
      required: false,
      required_when: { field: "mode", equals: "polite" },
      needed_for: ["topic-search", "lookup"],
    },
  ],
  sourceFixture: {
    version: "v1",
    identifiers: [{ namespace: "doi", value: "10.1038/s41586-020-2649-2" }],
    record_id: null,
    evidence:
      "https://doi.org/10.1038/s41586-020-2649-2 ; public OA record, provider notes fixtures",
  },
  metadata: search,
  metadataService: "crossref-rest",
  metadataAuto: true,
  acquisition: "hints",
  credentialFields: [],
});
export const registration: ProviderRegistration = Object.freeze({
  id: "crossref",
  definition,
  services,
  metadataServiceFor: (endpoint: string) => {
    try {
      return validCrossrefMailto(new URL(endpoint).searchParams.get("mailto"))
        ? "crossref-rest-polite"
        : "crossref-rest";
    } catch {
      return "crossref-rest";
    }
  },
});
