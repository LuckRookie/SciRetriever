/**
 * The library's 找 ball labels each line as the service's `lookup` adapter
 * reads it (page specs “文献库 → ‘找’球”, technical 03 6.4.12): the same
 * samples through both, the same answers.
 */
import { describe, expect, it } from "vitest";
import { lookupLines } from "../../server/src/literature/lookup-adapter.js";
import {
  foundLabel,
  readLine,
  splitLines,
} from "../src/app/features/library/find-lines.js";

const SAMPLES = [
  "10.1021/jacs.4c09876",
  "doi:10.1038/s41586-020-2649-2",
  "https://doi.org/10.1002/anie.202312345",
  "https://pubs.acs.org/doi/full/10.1021/acs.orglett.3c01234.",
  "10.1016/j.cej.2023‐145678",
  "DOI: 10.1039/D3SC01234A ",
  "arXiv:2401.01234",
  "https://arxiv.org/abs/2401.01234v2",
  "arxiv.org/pdf/cond-mat/0601001",
  "PMID: 31234567",
  "pmid31234567",
  "https://pubmed.ncbi.nlm.nih.gov/31234567/",
  "https://example.org/some/article",
  "http://www.sciencedirect.com/science/article/pii/S0010218023001234",
  "Short one",
  "C–N bond",
  "Machine learning in chemical synthesis: a review",
  "Programmable Piperazine Synthesis via Organic Photoredox Catalysis",
  "含能材料的分子设计与合成路线综述",
  "低感度高能化合物",
  "Synthesis &amp; characterization of an organic&#8211;inorganic hybrid",
  "x".repeat(501),
  `${"a ".repeat(250)}b`,
  "   spaced\tout   title of a paper here   ",
];

describe("the 找 ball's reading of a line", () => {
  it("answers as the service's lookup adapter does, line by line", () => {
    const service = lookupLines(SAMPLES.join("\n"));
    const ours = splitLines(SAMPLES.join("\n"));
    expect(ours).toEqual(service.map((line) => line.text));
    for (const [index, line] of service.entries()) {
      const found = readLine(ours[index]!);
      // A repeat is the service's own count; the ball keeps one such line.
      if (line.reason === "duplicate-line") continue;
      expect({ text: line.text, kind: found.kind }).toEqual({
        text: line.text,
        kind: line.kind,
      });
      expect(found.kind === null ? found.reason : null).toBe(line.reason);
      if (line.identifier && found.kind !== null)
        expect(found.key).toBe(
          `${line.identifier.namespace}:${line.identifier.value}`,
        );
    }
  });
  it("sees the same paper named twice where the service does", () => {
    const text = [
      "10.1021/jacs.4c09876",
      "https://doi.org/10.1021/JACS.4C09876",
      "Machine learning in chemical synthesis: a review",
      "machine learning in chemical synthesis — a review!",
    ].join("\n");
    const service = lookupLines(text).map((line) => line.reason);
    const keys = splitLines(text).map((line) => {
      const found = readLine(line);
      return found.kind ? found.key : null;
    });
    expect(service).toEqual([null, "duplicate-line", null, "duplicate-line"]);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[3]).toBe(keys[2]);
  });
  it("writes what each line was read as", () => {
    const labels = [
      "10.1021/jacs.4c09876",
      "arXiv:2401.01234",
      "PMID: 31234567",
      "A title long enough to be one",
      "https://example.org/x",
      "Too short",
      "y".repeat(501),
    ].map((line) => foundLabel(readLine(line)));
    expect(labels).toEqual([
      "DOI",
      "arXiv",
      "PMID",
      "标题",
      "认不出这个网址",
      "太短，不当作标题",
      "太长，不当作标题",
    ]);
  });
});
