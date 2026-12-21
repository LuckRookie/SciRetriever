import {
  isArchiveAlignmentStep,
  isArchiveTranslationStep,
  type ArchiveState,
  type LiteratureStatus,
  type MaterialLevel,
  type MissingStep,
} from "@sciretriever/contracts";

const isUnresolvedReadinessIssue = (i: ArchiveState["issues"][number]) =>
  i.affects_readiness &&
  i.resolution !== "continue" &&
  i.resolution !== "acknowledge" &&
  i.step !== "translate" &&
  !isArchiveTranslationStep(i.step) &&
  i.step !== "align" &&
  !isArchiveAlignmentStep(i.step) &&
  i.step !== "layers";

function deriveMaterialLevel(
  facts: ArchiveState,
  main: ArchiveState["parts"][number],
): MaterialLevel {
  if (facts.text_level === "proofread") return "proofread";
  if (facts.text_level === "draft") return "text";
  if (facts.text_level === undefined && main.document_version_id)
    return main.proofread_complete ? "proofread" : "text";
  return "original";
}

/** Current evidence, never the presence of an old summary, defines readiness. */
export function deriveCurrentState(
  facts: ArchiveState,
  maxTags = 6,
  archiveProfile: "pipeline" | "vlm-engine" = "vlm-engine",
): {
  status: LiteratureStatus;
  missing_step: MissingStep | null;
  material_level: MaterialLevel;
} {
  const main = facts.parts.find((p) => p.part === "main");
  if (!main)
    return {
      status: "UNREVIEWED",
      missing_step: "primary-pdf",
      material_level: "none",
    };
  const material_level = deriveMaterialLevel(facts, main);
  const accepted =
    facts.mode === "full"
      ? [archiveProfile, "vlm-engine-markdown-only"]
      : ["vlm-engine-markdown-only"];
  if (!accepted.some((p) => main.raw_profiles.includes(p))) {
    if (
      !facts.running &&
      facts.issues.some(
        (i) =>
          i.part === "main" &&
          i.step === "parse" &&
          isUnresolvedReadinessIssue(i),
      )
    )
      return {
        status: "ARCHIVE_FAILED",
        missing_step: "raw-parse",
        material_level,
      };
    return { status: "ASSET_READY", missing_step: "raw-parse", material_level };
  }
  if (!facts.started)
    return { status: "ASSET_READY", missing_step: "arrange", material_level };
  const arranged = main.format === "arranged-v2";
  const missing: MissingStep | null =
    arranged &&
    !main.steps.some((s) => s.step === "arrange" && s.status === "done")
      ? "arrange"
      : !main.proofread_complete
        ? "proofread"
        : !main.document_version_id
          ? arranged
            ? "render"
            : "document"
          : !main.structure_satisfied
            ? arranged
              ? "render"
              : "structure"
            : facts.metadata_missing.length
              ? "metadata"
              : facts.tag_count < 1 || facts.tag_count > maxTags
                ? "tags"
                : null;
  if (facts.running)
    return { status: "ARCHIVING", missing_step: missing, material_level };
  if (
    ["correction-or-editorial", "perspective-or-commentary"].includes(
      facts.article_kind ?? "",
    )
  )
    return { status: "EXCLUDED", missing_step: null, material_level };
  // A translation, alignment or reading-layers issue never affects readiness (spec 9.3, 9.9, 10.3).
  const failure = facts.issues.find(isUnresolvedReadinessIssue);
  if (failure) {
    const missingStep: MissingStep =
      failure.step === "parse" ? "raw-parse" : (failure.step as MissingStep);
    return {
      status: "ARCHIVE_FAILED",
      missing_step: missingStep,
      material_level,
    };
  }
  return {
    status: missing ? "ASSET_READY" : "READY",
    missing_step: missing,
    material_level,
  };
}
