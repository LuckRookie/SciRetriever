import { useMemo, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import {
  effectiveReasoningLevels,
  type ModelReasoningLevel,
  type ProviderModelEntry,
} from "@sciretriever/contracts";
import {
  Button,
  Checkbox,
  ComboField,
  FormLine,
  FormNote,
  RowForm,
  SegmentedControl,
} from "../../components/index.js";
import { errorMessage, localTime, shortTime } from "../../strings.js";
import {
  fieldAt,
  useSettingsConfiguration,
  type FieldChange,
} from "./configuration.js";
import {
  namedBy,
  reasoningChoices,
  reasoningLabel,
  testState,
  type ModelEntry,
  type ProviderEntry,
} from "./models.js";
import { Probe } from "./Probe.js";
import {
  listFailure,
  modelOption,
  useProviderModels,
} from "./provider-models.js";

interface ModelDraft {
  name: string;
  reasoning: string;
  image: boolean;
  stream: boolean;
  /** Declared levels; none means the protocol's defaults. */
  levels: readonly ModelReasoningLevel[] | undefined;
  adaptive: boolean;
  /** Image input or adaptive thinking set by hand: a late list leaves them. */
  touched: boolean;
}
/** A saved level the model does not have (an older configuration). */
const stale = (reasoning: string, levels: readonly string[]) =>
  reasoning !== "default" && !levels.includes(reasoning);

/**
 * A new name: a listed model fills in what the service says of it (image
 * input, levels, adaptive thinking), and what it does not say goes back to
 * the saved model's (a new one's: off, the protocol's levels); leaving a
 * listed name for a typed one takes them back the same way. A level the new
 * set lacks goes back to 默认.
 */
function renamed(
  draft: ModelDraft,
  name: string,
  listed: readonly ProviderModelEntry[],
  model: ModelEntry | undefined,
  api: string,
): ModelDraft {
  const entry = listed.find((m) => m.id === name.trim());
  if (!entry && !listed.some((m) => m.id === draft.name.trim()))
    return { ...draft, name };
  const levels = entry?.reasoning_levels ?? model?.levels;
  const reasoning = stale(
    draft.reasoning,
    effectiveReasoningLevels(api, levels),
  )
    ? "default"
    : draft.reasoning;
  return {
    ...draft,
    name,
    reasoning,
    levels,
    image: entry?.image ?? model?.image ?? false,
    adaptive: entry?.adaptive_thinking ?? model?.adaptive ?? false,
  };
}

/**
 * The model's entry as saved: what else it holds (向成员提供) stays; the
 * levels only when declared, adaptive thinking only when on.
 */
function entryValue(kept: unknown, draft: ModelDraft, anthropic: boolean) {
  return {
    ...Object.fromEntries(
      Object.entries(kept && typeof kept === "object" ? kept : {}).filter(
        ([key]) => key !== "reasoning_levels" && key !== "adaptive_thinking",
      ),
    ),
    reasoning: draft.reasoning,
    image: draft.image,
    stream: draft.stream,
    ...(draft.levels ? { reasoning_levels: [...draft.levels] } : {}),
    ...(anthropic && draft.adaptive ? { adaptive_thinking: true } : {}),
  };
}

/** 模型名: typed, or picked from what the service lists; why the list did not come. */
function NameLine({
  label,
  value,
  onChange,
  listing,
  fresh,
}: {
  label: string;
  value: string;
  onChange: (name: string) => void;
  listing: ReturnType<typeof useProviderModels>;
  /** A new model: the list can be asked for again, and why it did not come. */
  fresh: boolean;
}) {
  const options = useMemo(
    () => (listing.data?.models ?? []).map(modelOption),
    [listing.data],
  );
  return (
    <>
      <FormLine label="模型名">
        <ComboField
          label={`${label} 的模型名`}
          width="long"
          value={value}
          onChange={onChange}
          options={options}
        />
        {fresh ? (
          <Button
            variant="text"
            size="compact"
            isPending={listing.isFetching}
            onPress={() => void listing.refetch()}
          >
            {listing.data || listing.isError ? "重新获取" : "获取模型列表"}
          </Button>
        ) : null}
      </FormLine>
      {!fresh ? null : listing.isError ? (
        <FormNote role="status">{listFailure(listing.error)}</FormNote>
      ) : listing.data?.truncated ? (
        <FormNote>列表未列全，没有列出的模型可直接输入</FormNote>
      ) : null}
    </>
  );
}

/** Why a model cannot go: the works that chose it. */
const namedReason = (named: readonly { name: string }[]) =>
  named.length
    ? `${named.map((s) => s.name).join("、")}选了它，先在模型分配中改选其他模型`
    : undefined;

/** The draft says something the saved model does not. */
const differs = (model: ModelEntry, draft: ModelDraft, anthropic: boolean) =>
  draft.name !== model.model ||
  draft.reasoning !== model.reasoning ||
  draft.image !== model.image ||
  draft.stream !== model.stream ||
  JSON.stringify(draft.levels) !== JSON.stringify(model.levels) ||
  (anthropic && draft.adaptive !== model.adaptive);

/** 能力: image input, streaming, and adaptive thinking on Anthropic's protocol. */
function Capabilities({
  draft,
  anthropic,
  onChange,
}: {
  draft: ModelDraft;
  anthropic: boolean;
  onChange: (change: (draft: ModelDraft) => ModelDraft) => void;
}) {
  return (
    <FormLine label="能力">
      <Checkbox
        label="图像输入"
        isSelected={draft.image}
        onChange={(image) => onChange((d) => ({ ...d, image, touched: true }))}
      />
      <Checkbox
        label="流式输出"
        isSelected={draft.stream}
        onChange={(stream) => onChange((d) => ({ ...d, stream }))}
      />
      {anthropic ? (
        <Checkbox
          label="自适应思考"
          isSelected={draft.adaptive}
          onChange={(adaptive) =>
            onChange((d) => ({ ...d, adaptive, touched: true }))
          }
        />
      ) : null}
    </FormLine>
  );
}

/** 推理强度: 默认 and the model's levels as segments, or why there are none. */
function Reasoning({
  label,
  draft,
  levels,
  onChange,
}: {
  label: string;
  draft: ModelDraft;
  levels: readonly ModelReasoningLevel[];
  onChange: (reasoning: string) => void;
}) {
  return (
    <>
      <FormLine label="推理强度">
        {levels.length ? (
          <SegmentedControl
            label={`${label} 的推理强度`}
            value={draft.reasoning}
            onChange={onChange}
            items={reasoningChoices(draft.reasoning, levels).map((item) =>
              item.id === "default"
                ? { ...item, label: <span title="由服务商决定">默认</span> }
                : item,
            )}
          />
        ) : (
          <span className="settings-quiet">这个模型不调推理强度</span>
        )}
      </FormLine>
      {stale(draft.reasoning, levels) ? (
        <FormNote tone="problem">
          这个模型没有“{reasoningLabel(draft.reasoning)}”一档，请改选
        </FormNote>
      ) : null}
    </>
  );
}

/**
 * A model's editor, for a new one too: its name (typed, or picked from what
 * the service lists), 推理强度 as segments (滑块), and what it can take;
 * 保存 and 测试连接 bottom right, 删除 bottom left. A renamed model keeps its
 * works: the choices naming it follow.
 */
export function ModelForm({
  provider,
  model,
  onDone,
}: {
  provider: ProviderEntry;
  model?: ModelEntry;
  onDone: () => void;
}) {
  const configuration = useSettingsConfiguration();
  const saved = configuration.saved;
  const keySaved =
    configuration.readiness?.credentials.models.find(
      (item) => item.target.toLowerCase() === provider.name.toLowerCase(),
    )?.present === true;
  // A new model asks the service once; an edited one uses what came.
  const listing = useProviderModels(provider, !model && keySaved);
  const listed = listing.data?.models ?? [];
  const [draft, setDraft] = useState<ModelDraft>({
    name: model?.model ?? "",
    reasoning: model?.reasoning ?? "default",
    image: model?.image ?? false,
    stream: model?.stream ?? true,
    levels: model?.levels,
    adaptive: model?.adaptive ?? false,
    touched: false,
  });
  // A name typed before the list came is filled in once it comes.
  const [arrived, setArrived] = useState(false);
  if (!model && !arrived && listing.data) {
    setArrived(true);
    if (!draft.touched)
      setDraft((d) => renamed(d, d.name, listed, model, provider.api));
  }
  const anthropic = provider.api === "anthropic-messages";
  const levels = effectiveReasoningLevels(provider.api, draft.levels);
  const reasoning = levels.length ? draft.reasoning : "default";
  const name = draft.name.trim();
  const reference = `${provider.name}/${name}`;
  const taken =
    name !== (model?.model ?? "") &&
    provider.models.some((m) => m.model === name);
  const changed =
    !model || differs(model, { ...draft, name, reasoning }, anthropic);
  const named = model ? namedBy(saved, model.reference) : [];
  const save = useMutation({
    mutationFn: async () => {
      // What else the model's entry holds (向成员提供) stays as it is.
      const kept = model ? fieldAt(saved, "models", [model.reference]) : null;
      const value = entryValue(kept, { ...draft, reasoning }, anthropic);
      const changes: FieldChange[] = [];
      if (model && model.reference !== reference) {
        changes.push(["models", [model.reference], undefined]);
        for (const spec of named)
          changes.push([spec.field[0], spec.field[1], reference]);
      }
      changes.push(["models", [reference], value]);
      await configuration.saveFields(changes);
    },
    onSuccess: () => {
      if (!model) onDone();
    },
  });
  const remove = useMutation({
    mutationFn: () =>
      configuration.saveFields([["models", [model!.reference], undefined]]),
    onSuccess: onDone,
  });
  const label = model ? `模型 ${model.model}` : `${provider.name} 的新模型`;
  return (
    <RowForm
      label={label}
      start={
        model ? (
          <Button
            variant="text"
            className="ui-button-danger"
            aria-label={`删除模型 ${model.model}`}
            isPending={remove.isPending}
            disabledReason={namedReason(named)}
            confirm={{
              title: `删除模型「${model.model}」？`,
              description: "删除后，它的连接测试结果一并移除。",
              confirmLabel: "删除",
            }}
            onPress={() => remove.mutate()}
          >
            删除
          </Button>
        ) : null
      }
      end={
        <>
          {model ? (
            <Probe
              owner="model"
              target={model.reference}
              image={model.image}
              name={model.model}
              onDone={configuration.reread}
            />
          ) : null}
          <Button
            variant="primary"
            isPending={save.isPending}
            disabledReason={
              !name
                ? "先填写模型名"
                : /\s/u.test(name)
                  ? "模型名不能含空格"
                  : taken
                    ? "这个服务已有同名模型"
                    : stale(reasoning, levels)
                      ? "先改选推理强度"
                      : changed
                        ? undefined
                        : "尚无改动"
            }
            onPress={() => save.mutate()}
          >
            {model ? "保存" : "添加"}
          </Button>
        </>
      }
    >
      <NameLine
        label={label}
        value={draft.name}
        onChange={(next) =>
          setDraft((d) => renamed(d, next, listed, model, provider.api))
        }
        listing={listing}
        fresh={!model}
      />
      <Reasoning
        label={label}
        draft={{ ...draft, reasoning }}
        levels={levels}
        onChange={(next) => setDraft((d) => ({ ...d, reasoning: next }))}
      />
      <Capabilities draft={draft} anthropic={anthropic} onChange={setDraft} />
      {model?.lastTest ? (
        <FormLine label="上次测试">
          <span title={localTime(model.lastTest.tested_at)}>
            {testState(model).text} · {shortTime(model.lastTest.tested_at)}
          </span>
        </FormLine>
      ) : null}
      {save.isError || remove.isError ? (
        <FormNote tone="problem" role="alert">
          {errorMessage(save.error ?? remove.error)}
        </FormNote>
      ) : null}
    </RowForm>
  );
}
