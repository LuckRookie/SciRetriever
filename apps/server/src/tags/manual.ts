import {
  parseAssetId,
  parseLiteratureId,
  tagInteger,
  tagRecord,
  tagText,
  type Tag,
  type TagAssignment,
  type TagAssignmentItem,
  type TagDraft,
  type VocabularyActor,
  type VocabularyChange,
} from "@sciretriever/contracts";
import { TagError, tagNames, validateCompoundName } from "./rules.js";

export type TagUsageTotal = {
  calls: number;
  input_tokens: number | null;
  output_tokens: number | null;
};

export function addTagUsage(
  total: TagUsageTotal,
  delta: {
    calls?: number;
    input_tokens?: number | null;
    output_tokens?: number | null;
  },
) {
  total.calls += delta.calls ?? 0;
  total.input_tokens =
    total.input_tokens === null ||
    delta.input_tokens === null ||
    delta.input_tokens === undefined
      ? null
      : total.input_tokens + delta.input_tokens;
  total.output_tokens =
    total.output_tokens === null ||
    delta.output_tokens === null ||
    delta.output_tokens === undefined
      ? null
      : total.output_tokens + delta.output_tokens;
}

export function attachTagFailureOutput(
  error: unknown,
  usage: TagUsageTotal,
  extra: Record<string, unknown> = {},
) {
  if (!error || typeof error !== "object") return error;
  const existing =
    "output" in error && error.output && typeof error.output === "object"
      ? (error.output as Record<string, unknown>)
      : {};
  const errUsage = existing.usage as
    | {
        calls?: number;
        input_tokens?: number | null;
        output_tokens?: number | null;
      }
    | undefined;
  const combined: TagUsageTotal = { ...usage };
  if (errUsage && typeof errUsage.calls === "number" && errUsage.calls > 0)
    addTagUsage(combined, errUsage);
  if (combined.calls > 0 || Object.keys(extra).length > 0)
    Object.assign(error, {
      output: {
        ...existing,
        ...extra,
        ...(combined.calls > 0 ? { usage: combined } : {}),
      },
    });
  return error;
}

export async function resolveOrCreateControlledTag(
  ops: {
    resolve(
      values: readonly string[],
      children?: boolean,
      signal?: AbortSignal,
    ): Promise<string[]>;
    get(id: string, signal?: AbortSignal): Promise<{ tag: Tag } | null>;
    state(signal?: AbortSignal): Promise<{ version: number }>;
    change(
      value: unknown,
      actor: VocabularyActor,
      signal?: AbortSignal,
    ): Promise<VocabularyChange>;
  },
  draft: TagDraft,
  reason: string,
  signal?: AbortSignal,
): Promise<{ tag: Tag; created: boolean }> {
  for (let retry = 0; retry < 8; retry++) {
    const existing = new Set<string>();
    for (const name of tagNames(draft)) {
      try {
        for (const found of await ops.resolve([name], false, signal))
          existing.add(found);
      } catch (e) {
        if (!(e instanceof TagError) || e.code !== "tag-unavailable") throw e;
      }
    }
    if (existing.size > 1) throw new TagError("tag-name-conflict");
    if (existing.size === 1) {
      const found = (await ops.get([...existing][0]!, signal))!.tag;
      if (found.controlled) return { tag: found, created: false };
      const state = await ops.state(signal);
      try {
        const change = await ops.change(
          {
            mutation: { op: "promote", tag_id: found.tag_id, ...draft },
            expected_version: state.version,
            reason,
          },
          "tagging",
          signal,
        );
        const promoted = (await ops.get(found.tag_id, signal))?.tag;
        if (change.outcome !== "applied" || !promoted?.controlled)
          throw new TagError("tag-unavailable", { tag_id: found.tag_id });
        return { tag: promoted, created: true };
      } catch (e) {
        if (
          !(e instanceof TagError) ||
          !["tag-vocabulary-stale", "tag-name-conflict"].includes(e.code)
        )
          throw e;
        continue;
      }
    }
    const state = await ops.state(signal);
    try {
      const change = await ops.change(
        {
          mutation: { op: "create", tag: draft },
          expected_version: state.version,
          reason,
        },
        "tagging",
        signal,
      );
      return {
        tag: (await ops.get(change.inverse[0]!.tag_id, signal))!.tag,
        created: true,
      };
    } catch (e) {
      if (
        !(e instanceof TagError) ||
        !["tag-vocabulary-stale", "tag-name-conflict"].includes(e.code)
      )
        throw e;
    }
  }
  throw new TagError("tag-vocabulary-busy");
}

interface ManualAddRequest {
  readonly literature_id: string;
  readonly tag_id?: string;
  readonly name?: string;
  readonly expected_revision?: number;
  readonly reason: string;
}

interface ManualRemoveRequest {
  readonly literature_id: string;
  readonly tag_id: string;
  readonly expected_revision?: number;
  readonly reason: string;
}

function objectRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new TagError("tags-invalid");
  return value as Record<string, unknown>;
}

export function parseManualAddRequest(value: unknown): ManualAddRequest {
  const r = objectRecord(value);
  for (const key of Object.keys(r)) {
    if (
      ![
        "literature_id",
        "tag_id",
        "name",
        "expected_revision",
        "reason",
      ].includes(key)
    )
      throw new TagError("tags-invalid");
  }
  const hasId = Object.hasOwn(r, "tag_id") && r.tag_id !== undefined;
  const hasName = Object.hasOwn(r, "name") && r.name !== undefined;
  if (hasId === hasName) throw new TagError("tags-invalid");
  return {
    literature_id: parseLiteratureId(r.literature_id),
    ...(hasId ? { tag_id: parseAssetId(r.tag_id) } : {}),
    ...(hasName ? { name: tagText(r.name, false, 256) } : {}),
    ...(Object.hasOwn(r, "expected_revision") &&
    r.expected_revision !== undefined
      ? { expected_revision: tagInteger(r.expected_revision, 0) }
      : {}),
    reason:
      Object.hasOwn(r, "reason") && r.reason !== undefined
        ? tagText(r.reason, true, 1024)
        : "",
  };
}

export function parseManualRemoveRequest(value: unknown): ManualRemoveRequest {
  const r = objectRecord(value);
  for (const key of Object.keys(r)) {
    if (
      !["literature_id", "tag_id", "expected_revision", "reason"].includes(key)
    )
      throw new TagError("tags-invalid");
  }
  return {
    literature_id: parseLiteratureId(r.literature_id),
    tag_id: parseAssetId(r.tag_id),
    ...(Object.hasOwn(r, "expected_revision") &&
    r.expected_revision !== undefined
      ? { expected_revision: tagInteger(r.expected_revision, 0) }
      : {}),
    reason:
      Object.hasOwn(r, "reason") && r.reason !== undefined
        ? tagText(r.reason, true, 1024)
        : "",
  };
}

/**
 * Merge newly proposed model tag items with existing manual items on a paper:
 * - Manual items (`origin === "manual"`) are preserved verbatim and never dropped.
 * - Suppressed tag IDs (explicitly removed by a person) are excluded from model output.
 * - `maxModel` caps only model items (`origin !== "manual"`); total items are capped at 64.
 */
export function mergeBuildWithManualItems(
  proposedModelItems: readonly TagAssignmentItem[],
  previousItems: readonly TagAssignmentItem[],
  suppressedTagIds: readonly string[],
  maxModel: number,
): readonly TagAssignmentItem[] {
  const manualItems = previousItems.filter((i) => i.origin === "manual");
  const manualIds = new Set(manualItems.map((i) => i.tag_id));
  const suppressed = new Set(suppressedTagIds);
  const pinnedModels = previousItems.filter(
    (i) => i.locked && i.origin !== "manual",
  );
  const fresh: TagAssignmentItem[] = [];
  const seen = new Set<string>(pinnedModels.map((i) => i.tag_id));
  for (const item of proposedModelItems) {
    if (
      suppressed.has(item.tag_id) ||
      manualIds.has(item.tag_id) ||
      seen.has(item.tag_id)
    )
      continue;
    seen.add(item.tag_id);
    fresh.push(item);
  }
  const totalModels = Math.min(maxModel, pinnedModels.length + fresh.length);
  const slots: (TagAssignmentItem | undefined)[] = Array.from({
    length: totalModels,
  });
  const overflowPinned: TagAssignmentItem[] = [];
  for (const item of pinnedModels) {
    const manualBefore = manualItems.filter((m) => m.rank < item.rank).length;
    const idx = item.rank - 1 - manualBefore;
    if (idx >= 0 && idx < slots.length && !slots[idx]) slots[idx] = item;
    else overflowPinned.push(item);
  }
  let nextFresh = 0;
  for (let i = 0; i < slots.length; i++) {
    if (!slots[i] && nextFresh < fresh.length) slots[i] = fresh[nextFresh++];
  }
  const keptModel = [
    ...slots.filter((x): x is TagAssignmentItem => x !== undefined),
    ...overflowPinned,
  ].slice(0, maxModel);
  const combined = [...keptModel, ...manualItems].slice(0, 64);
  return combined.map((item, index) => ({ ...item, rank: index + 1 }));
}

/**
 * Merge backfill decisions with existing items:
 * - Preserves all `origin === "manual"` items verbatim (never dropped or overwritten).
 * - Filters out any `suppressedTagIds` from newly added backfill candidates.
 * - Caps model items at `maxModel` and total items at 64.
 */
function mergeBackfillWithManualItems(
  modelChoices: readonly string[],
  previousItems: readonly TagAssignmentItem[],
  suppressedTagIds: readonly string[],
  maxModel: number,
  buildNewItem: (tagId: string, rank: number) => TagAssignmentItem,
): readonly TagAssignmentItem[] {
  const suppressed = new Set(suppressedTagIds);
  const manualItems = previousItems.filter((i) => i.origin === "manual");
  const manualIds = new Set(manualItems.map((i) => i.tag_id));
  const prevById = new Map(previousItems.map((i) => [i.tag_id, i]));
  const result: TagAssignmentItem[] = [];
  const placed = new Set<string>();
  let modelCount = 0;

  for (const tagId of modelChoices) {
    if (placed.has(tagId)) continue;
    const old = prevById.get(tagId);
    if (old?.origin === "manual") {
      placed.add(tagId);
      result.push(old);
      continue;
    }
    if (manualIds.has(tagId)) continue;
    if (!old && suppressed.has(tagId)) continue;
    if (modelCount >= maxModel) continue;
    placed.add(tagId);
    modelCount++;
    result.push(old ? old : buildNewItem(tagId, result.length + 1));
  }
  for (const manual of manualItems) {
    if (!placed.has(manual.tag_id)) {
      placed.add(manual.tag_id);
      result.push(manual);
    }
  }
  return result
    .slice(0, 64)
    .map((item, index) => ({ ...item, rank: index + 1 }));
}

export async function prepareBackfillDecision(input: {
  readonly raw: unknown;
  readonly ids: readonly string[];
  readonly tags: readonly Tag[];
  readonly materials: readonly {
    readonly literature_id: string;
    readonly metadata_revision: number;
    readonly title: string | null;
    readonly abstract: string | null;
    readonly assignment: TagAssignment | null;
  }[];
  readonly seen: Set<string>;
  readonly maxPerLiterature: number;
  readonly recheckAssigned: boolean;
  readonly loadEvidence: (
    literatureId: string,
  ) => Promise<TagAssignmentItem["evidence"]>;
}) {
  const d = tagRecord(input.raw, ["literature_id", "tag_ids", "reason"]);
  const id = parseLiteratureId(d.literature_id);
  const m = input.materials.find((x) => x.literature_id === id);
  if (!m || input.seen.has(id) || !Array.isArray(d.tag_ids))
    throw new TagError("tags-invalid");
  input.seen.add(id);
  const previous = m.assignment!;
  const choices = d.tag_ids.map((x) => tagText(x));
  if (
    new Set(choices).size !== choices.length ||
    choices.some(
      (t) =>
        !input.ids.includes(t) && !previous.items.some((i) => i.tag_id === t),
    )
  )
    throw new TagError("tags-invalid");
  const manualIds = new Set(
    previous.items.filter((i) => i.origin === "manual").map((i) => i.tag_id),
  );
  const pinned = previous.items.filter(
    (i) => i.locked && i.origin !== "manual",
  );
  const modelChoices = choices
    .filter((t) => !manualIds.has(t))
    .slice(0, input.maxPerLiterature);
  if (
    pinned.some((i) => {
      const manualBefore = previous.items.filter(
        (m) => m.origin === "manual" && m.rank < i.rank,
      ).length;
      return modelChoices.indexOf(i.tag_id) !== i.rank - 1 - manualBefore;
    })
  )
    throw new TagError("tag-assignment-locked");
  if (input.recheckAssigned && !choices.length)
    throw new TagError("tags-empty");
  const suppressed = previous.suppressed_tag_ids ?? [];
  const hasNewModel = modelChoices.some(
    (t) =>
      !previous.items.some((i) => i.tag_id === t) && !suppressed.includes(t),
  );
  const evidence = hasNewModel ? await input.loadEvidence(id) : [];
  const reason = tagText(d.reason);
  const items = choices.length
    ? mergeBackfillWithManualItems(
        choices,
        previous.items,
        suppressed,
        input.maxPerLiterature,
        (t, rank) => {
          const tag = input.tags.find((x) => x.tag_id === t);
          if (tag)
            validateCompoundName(
              tag,
              [m.title, m.abstract].filter(Boolean).join(" "),
            );
          return {
            tag_id: t,
            rank,
            reason,
            evidence,
            origin: "backfill" as const,
            locked: false,
          };
        },
      )
    : [];
  const changed =
    items.length > 0 &&
    (items.length !== previous.items.length ||
      !items.every((item, n) => previous.items[n]?.tag_id === item.tag_id));
  return {
    literature_id: id,
    metadata_revision: m.metadata_revision,
    previous,
    items,
    suppressed,
    reason,
    changed,
  };
}
