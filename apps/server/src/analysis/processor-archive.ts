import {
  parseEvidenceRef,
  sha256,
  archiveContentVersion,
  draftArchiveContentVersion,
  materialLevelMeets,
  missingMaterialReason,
  ARCHIVE_SECTION_ROLES,
  MAIN_SECTION_ROLES,
  SUPPLEMENTARY_SECTION_ROLES,
  type ArchiveInputPart,
  type ArchiveProcessorInput,
  type DocumentBasis,
  type DocumentRef,
  type DocumentStructureV2,
  type ProcessorInput,
  type ProcessorMaterialLevel,
  type ProcessorReads,
  type SnapshotMember,
} from "@sciretriever/contracts";
import type { ArchiveReader } from "../archive/service.js";
import type { SnapshotService } from "./snapshots.js";
import type { SqliteAnnotationStorage } from "../storage/structure-annotations.js";
import type { DocumentReadService } from "../document/read.js";
import { processorError, type ProcessorSegment } from "./processor.js";

type ArchiveSegment = ProcessorSegment & {
  asset_id: string;
  part: "main" | "supplementary";
};

async function collectPartSegments(
  input: ArchiveProcessorInput,
  part: ArchiveInputPart,
  partIndex: number,
  reads: ProcessorReads,
  roles: ReadonlyMap<string, string> | null,
  version: DocumentRef,
  bytes: Uint8Array,
  structure: DocumentStructureV2<DocumentBasis>,
  result: ArchiveSegment[],
): Promise<void> {
  const decoder = new TextDecoder("utf8", { fatal: true });
  for (const [ordinal, s] of structure.segments.entries()) {
    if (
      reads.roles !== "all" &&
      (!roles || !reads.roles.some((r) => r === roles.get(s.segment_id)))
    )
      continue;
    const text = bytes.subarray(s.start_utf8, s.end_utf8);
    const decoded = decoder.decode(text);
    const paragraphTexts =
      ["text", "list"].includes(s.kind) &&
      !/\$\$|\\\[|```|~~~|\\begin\{/u.test(decoded)
        ? decoded.split(/\n\s*\n/u).filter((t) => t.trim())
        : [decoded];
    const evidence = parseEvidenceRef({
      schema_version: 1,
      target_kind: "document",
      locator_scheme: "utf8-segment-v1",
      document_version_id: version.document_version_id,
      representation_sha256: version.representation_sha256,
      locator: { kind: "segment", segment_id: s.segment_id },
      content_sha256: await sha256(text),
    });
    for (const [paragraph, paragraphText] of paragraphTexts.entries())
      result.push({
        document_title: structure.sections[0]?.title ?? "",
        section_path: structure.sections
          .filter(
            (section) =>
              s.start_utf8 >= section.start_utf8 &&
              s.start_utf8 < section.end_utf8,
          )
          .sort((a, b) => a.level - b.level)
          .flatMap((section) =>
            section.title === null ? [] : [section.title],
          ),
        ...(s.kind === "heading"
          ? {
              heading_level:
                structure.sections.find(
                  (section) => section.start_utf8 === s.start_utf8,
                )?.level ?? 1,
            }
          : {}),
        kind: s.kind,
        page: s.page,
        part_key: part.asset_id,
        segment_id: `d${partIndex}:s${ordinal}${paragraphTexts.length > 1 ? `:p${paragraph}` : ""}`,
        basis: s.basis,
        text: paragraphText,
        asset_id: part.asset_id,
        part: part.part,
        citation: { kind: "document", evidence },
      });
  }
}

export class ProcessorArchiveSource {
  constructor(
    readonly archive: ArchiveReader,
    readonly snapshots: SnapshotService,
    private readonly annotations: SqliteAnnotationStorage,
    private readonly documents: DocumentReadService,
  ) {}
  async unsupportedRoles(
    input: ArchiveProcessorInput,
    reads: ProcessorReads,
    signal: AbortSignal,
  ) {
    const unsupported = new Set<string>();
    if (reads.roles === "all") return unsupported;
    for (const part of input.parts) {
      if (!part.available) continue;
      if (part.structure_annotation_id === null) {
        unsupported.add(part.asset_id);
        continue;
      }
      const annotation = await this.annotations.byId(
        part.structure_annotation_id,
        signal,
      );
      if (
        !annotation ||
        annotation.document_version_id !== part.document_version_id
      )
        processorError("processor-input-changed");
      const supported: readonly string[] =
        annotation.schema_version === 2
          ? ARCHIVE_SECTION_ROLES
          : part.part === "main"
            ? MAIN_SECTION_ROLES
            : SUPPLEMENTARY_SECTION_ROLES;
      if (reads.roles.some((r) => !supported.includes(r)))
        unsupported.add(part.asset_id);
    }
    return unsupported;
  }
  async input(
    literature_id: string,
    reads: ProcessorReads,
    signal: AbortSignal,
    fixed?: SnapshotMember,
    minMaterialLevel: ProcessorMaterialLevel = "proofread",
  ): Promise<ProcessorInput> {
    const state = await this.archive.status(literature_id, signal);
    const fixedMain = fixed?.parts.find(
      (part) => part.part === "main" && part.available,
    );
    const fixedAllowed =
      !fixed ||
      (Boolean(fixedMain) &&
        (minMaterialLevel === "text" ||
          fixedMain!.structure_annotation_id !== null));
    if (
      !materialLevelMeets(state.material_level, minMaterialLevel) ||
      !fixedAllowed
    )
      return {
        kind: "missing",
        input_id: "document",
        literature_id,
        reason: missingMaterialReason(minMaterialLevel),
      };
    const parts = fixed
      ? fixed.parts.map((p) => {
          const allowed =
            p.available &&
            (minMaterialLevel === "text" || p.structure_annotation_id !== null);
          return allowed
            ? p
            : {
                ...p,
                available: false,
                content_version: null,
                document_version_id: null,
                structure_annotation_id: null,
              };
        })
      : state.parts.map((p) => {
          const available =
            p.content_version !== null &&
            (minMaterialLevel === "text" || p.structure_annotation_id !== null);
          return {
            asset_id: p.asset_id,
            asset_sha256: p.asset_sha256,
            part: p.part,
            available,
            content_version: available ? p.content_version : null,
            document_version_id: available ? p.document_version_id : null,
            structure_annotation_id: available
              ? p.structure_annotation_id
              : null,
          };
        });
    return {
      kind: "archive-document",
      input_id: "document",
      literature_id,
      description_version:
        fixed?.description_version ?? state.description_version!,
      parts: parts
        .filter((p) => reads.parts === "all" || p.part === reads.parts)
        .sort((a, b) => a.asset_id.localeCompare(b.asset_id)),
    };
  }
  async admitLiveInput(
    input: ArchiveProcessorInput,
    minMaterialLevel: ProcessorMaterialLevel,
    signal: AbortSignal,
  ): Promise<ProcessorInput> {
    const live = await this.archive.status(input.literature_id, signal);
    const main = input.parts.find((part) => part.part === "main");
    const fixedOk =
      !main ||
      !main.available ||
      minMaterialLevel === "text" ||
      main.structure_annotation_id !== null;
    return materialLevelMeets(live.material_level, minMaterialLevel) && fixedOk
      ? input
      : {
          kind: "missing",
          input_id: input.input_id,
          literature_id: input.literature_id,
          reason: missingMaterialReason(minMaterialLevel),
        };
  }
  async segments(
    input: ArchiveProcessorInput,
    reads: ProcessorReads,
    signal: AbortSignal,
  ): Promise<readonly ArchiveSegment[]> {
    const result: ArchiveSegment[] = [];
    for (const [partIndex, part] of input.parts.entries()) {
      if (reads.parts !== "all" && part.part !== reads.parts)
        processorError("processor-read-outside-scope");
      if (!part.available) continue;
      if (part.structure_annotation_id === null) {
        if (
          (await draftArchiveContentVersion(part.document_version_id!)) !==
          part.content_version
        )
          processorError("processor-input-changed");
        if (reads.roles !== "all") continue;
        await this.documents.withVerifiedTextVersion(
          part.document_version_id!,
          async (version, bytes, structure) => {
            if (
              version.schema_version !== 3 ||
              structure.schema_version !== 2 ||
              version.source_material_ref.asset_id !== part.asset_id ||
              version.source_material_ref.asset_sha256 !== part.asset_sha256 ||
              version.source_material_ref.literature_id !== input.literature_id
            )
              processorError("processor-input-changed");
            await collectPartSegments(
              input,
              part,
              partIndex,
              reads,
              null,
              version,
              bytes,
              structure,
              result,
            );
          },
          signal,
        );
        continue;
      }
      if (
        (await archiveContentVersion(
          part.document_version_id!,
          part.structure_annotation_id,
        )) !== part.content_version
      )
        processorError("processor-input-changed");
      const annotation = await this.annotations.byId(
        part.structure_annotation_id,
        signal,
      );
      if (
        !annotation ||
        annotation.document_version_id !== part.document_version_id
      )
        processorError("processor-input-changed");
      const roles = new Map(
        annotation.segment_roles.map((s) => [s.segment_id, s.role]),
      );
      await this.documents.withVerifiedVersion(
        part.document_version_id!,
        async (version, bytes, structure) => {
          if (
            version.schema_version !== 2 ||
            structure.schema_version !== 2 ||
            version.source_material_ref.asset_id !== part.asset_id ||
            version.source_material_ref.asset_sha256 !== part.asset_sha256 ||
            version.source_material_ref.literature_id !== input.literature_id
          )
            processorError("processor-corrected-required");
          await collectPartSegments(
            input,
            part,
            partIndex,
            reads,
            roles,
            version,
            bytes,
            structure,
            result,
          );
        },
        signal,
      );
    }
    return result;
  }
}
