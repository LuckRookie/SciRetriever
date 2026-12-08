import { expect, it } from "vitest";
import {
  ARCHIVE_LANE_1_STEPS,
  ARCHIVE_LANE_2_STEPS,
  ARCHIVE_STEPS,
} from "@sciretriever/contracts";
import {
  archiveStepForced,
  archiveTranslationForced,
} from "../src/archive/input-key.js";

// Spec 6.5 (two lanes, revising ADR 0074 section 5): lane 1 publishes full text,
// metadata, references and tags; lane 2 runs layers, translate and align.
it("orders archive steps by lane 1 then lane 2, align last", () => {
  expect(ARCHIVE_LANE_1_STEPS).toEqual([
    "arrange",
    "proofread",
    "render",
    "metadata",
    "references",
    "tags",
  ]);
  expect(ARCHIVE_LANE_2_STEPS).toEqual(["layers", "translate", "align"]);
  expect(ARCHIVE_STEPS).toEqual([
    "arrange",
    "proofread",
    "render",
    "metadata",
    "references",
    "tags",
    "layers",
    "translate",
    "align",
  ]);
});

// Spec 9.3 and 10.3: a from_step forces what rests on it, not every later step.
it("forces the steps a from_step's step feeds, and leaves metadata alone after translate or layers", () => {
  // Normal resume forces nothing.
  expect(archiveStepForced("layers", null)).toBe(false);
  expect(archiveStepForced("translate", null)).toBe(false);
  expect(archiveStepForced("metadata", null)).toBe(false);
  expect(archiveTranslationForced(null)).toEqual({
    text: false,
    layers: false,
  });
  // Redoing the layers redoes them and the translate step's layers part only.
  expect(archiveStepForced("layers", "layers")).toBe(true);
  expect(archiveStepForced("translate", "layers")).toBe(true);
  expect(archiveTranslationForced("layers")).toEqual({
    text: false,
    layers: true,
  });
  for (const later of ["metadata", "references", "tags"] as const)
    expect(archiveStepForced(later, "layers")).toBe(false);
  // Redoing the translation: the full text and the layers part, not the layers.
  expect(archiveStepForced("translate", "translate")).toBe(true);
  expect(archiveTranslationForced("translate")).toEqual({
    text: true,
    layers: true,
  });
  expect(archiveStepForced("layers", "translate")).toBe(false);
  for (const later of ["metadata", "references", "tags"] as const)
    expect(archiveStepForced(later, "translate")).toBe(false);
  // An earlier from_step forces every later text step.
  expect(archiveStepForced("render", "proofread")).toBe(true);
  expect(archiveStepForced("metadata", "proofread")).toBe(true);
  expect(archiveStepForced("tags", "metadata")).toBe(true);
  expect(archiveStepForced("arrange", "proofread")).toBe(false);
  // Translation, layers and align are forced only when named.
  expect(archiveStepForced("align", "align")).toBe(true);
  expect(archiveStepForced("translate", "align")).toBe(false);
  expect(archiveStepForced("layers", "align")).toBe(false);
  for (const later of ["metadata", "references", "tags"] as const)
    expect(archiveStepForced(later, "align")).toBe(false);
  for (const from of [
    "arrange",
    "proofread",
    "render",
    "metadata",
    "tags",
    "translate",
  ] as const) {
    expect(archiveStepForced("align", from)).toBe(false);
  }
  for (const from of [
    "arrange",
    "proofread",
    "render",
    "metadata",
    "tags",
  ] as const) {
    expect(archiveStepForced("translate", from)).toBe(false);
    expect(archiveStepForced("layers", from)).toBe(false);
    expect(archiveTranslationForced(from)).toEqual({
      text: false,
      layers: false,
    });
  }
});
