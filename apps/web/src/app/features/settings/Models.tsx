import { useState, type ReactNode } from "react";
import { useMutation } from "@tanstack/react-query";
import {
  Button,
  Checkbox,
  ExpandRow,
  FormLine,
  FormNote,
  MenuRow,
  RowForm,
  RowSection,
  Rows,
  SegmentedControl,
  Select,
  Switch,
  TextField,
  useRowSave,
  type RowOption,
} from "../../components/index.js";
import { Reveal, usePresenceList } from "../../motion/templates.js";
import { errorMessage, localTime, shortTime } from "../../strings.js";
import { MODEL_APIS } from "./configuration-data.js";
import {
  field,
  fieldAt,
  useSettingsConfiguration,
  type FieldChange,
} from "./configuration.js";
import {
  address,
  assignmentValue,
  modelName,
  modelPage,
  namedBy,
  reasoningChoices,
  reasoningText,
  remoteOnly,
  usesOf,
  WORKS,
  type ModelEntry,
  type ModelPage,
  type ProviderEntry,
  type WorkSpec,
} from "./models.js";
import { networkOf } from "./Network.js";
import { Probe } from "./Probe.js";
import { SecretField } from "./SecretField.js";

/** The menu's first choice: no model of the work's own. */
const INHERIT = "inherit";

/**
 * One work's row in 模型分配 (page specs “设置 → 模型”): the model it uses
 * on the right, in words that say where it comes from; the menu offers the
 * default first, then the models by source, those that cannot do the work
 * greyed with the reason. Choosing saves at once.
 */
function AssignmentRow({ page, spec }: { page: ModelPage; spec: WorkSpec }) {
  const configuration = useSettingsConfiguration();
  const save = useRowSave();
  const a = page.assignments.get(spec.work);
  const value = assignmentValue(page, spec);
  const fallback = page.assignments.get("default");
  const option = (m: ModelEntry): RowOption => {
    const cannot = spec.image && !m.image;
    const detail = cannot ? "不支持图像输入" : reasoningText(m.reasoning);
    return {
      id: m.reference,
      label: m.model,
      ...(detail ? { detail } : {}),
      ...(cannot ? { disabled: true } : {}),
    };
  };
  const first: RowOption[] =
    spec.work === "browser"
      ? [{ id: INHERIT, label: "不指定" }]
      : spec.work === "default"
        ? page.member
          ? [
              {
                id: INHERIT,
                label: "使用管理员的默认",
                ...(a?.via === "admin-default" && a.model
                  ? { detail: modelName(page, a.model) }
                  : {}),
              },
            ]
          : []
        : [
            {
              id: INHERIT,
              label: "使用默认模型",
              ...(fallback?.model
                ? { detail: modelName(page, fallback.model) }
                : {}),
            },
          ];
  const groups: { title: string; note?: string; models: ModelEntry[] }[] =
    page.member
      ? [
          {
            title: "管理员提供",
            note: "计入本月额度",
            models: page.choices.filter((m) => m.source === "shared"),
          },
          {
            title: "我的服务",
            note: "不计额度",
            models: page.choices.filter((m) => m.source === "own"),
          },
        ]
      : page.providers.map((p) => ({ title: p.name, models: p.models }));
  const options: RowOption[] = [
    ...first,
    ...groups
      .filter((g) => g.models.length)
      .flatMap((g) =>
        g.models.map((m, index) => ({
          ...option(m),
          ...(index === 0
            ? { group: { title: g.title, ...(g.note ? { note: g.note } : {}) } }
            : {}),
        })),
      ),
  ];
  const selected =
    a?.selected ??
    (spec.work === "default" && !page.member ? (a?.model ?? "") : INHERIT);
  const browserOff =
    spec.work === "browser" &&
    field(configuration.saved, "browser", "enabled") !== true;
  return (
    <MenuRow
      name={spec.name}
      item={`assign:${spec.work}`}
      options={options}
      selected={selected}
      save={save.state}
      error={save.error}
      onSelect={(id) =>
        void save.run(() =>
          configuration.saveFields([
            [spec.field[0], spec.field[1], id === INHERIT ? null : id],
          ]),
        )
      }
    >
      {value.kind === "chosen" ? (
        <span className="settings-assignment" data-kind="chosen">
          <strong>{value.model}</strong>
          <span className="settings-assignment-origin">{value.origin}</span>
        </span>
      ) : (
        <span
          className="settings-assignment"
          data-kind={
            value.kind === "unset" && browserOff ? "quiet" : value.kind
          }
        >
          {value.text}
        </span>
      )}
    </MenuRow>
  );
}

/** 模型分配: the default first and a little apart, then each work. */
function Assignments({ page }: { page: ModelPage }) {
  return (
    <RowSection title="模型分配">
      <Rows label="模型分配" className="settings-assignments">
        {WORKS.filter((spec) => !spec.admin || !page.member).map((spec) => (
          <AssignmentRow key={spec.work} page={page} spec={spec} />
        ))}
      </Rows>
    </RowSection>
  );
}

/** A model's last connection test in words, for its dot and its editor. */
function testState(m: ModelEntry) {
  if (!m.lastTest) return { state: "untested", text: "未测试" } as const;
  return m.lastTest.outcome === "passed"
    ? ({ state: "passed", text: "测试通过" } as const)
    : ({ state: "failed", text: "测试未通过" } as const);
}
/** 推理强度 中 · 支持图像 */
function modelTraits(m: ModelEntry) {
  return [reasoningText(m.reasoning), m.image ? "支持图像" : ""]
    .filter(Boolean)
    .join(" · ");
}

interface ModelDraft {
  name: string;
  reasoning: string;
  image: boolean;
  stream: boolean;
}
/**
 * A model's editor, for a new one too: its name, 推理强度 as segments
 * (滑块), and what it can take; 保存 and 测试连接 bottom right, 删除 bottom
 * left. A renamed model keeps its works: the choices naming it follow.
 */
function ModelForm({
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
  const [draft, setDraft] = useState<ModelDraft>({
    name: model?.model ?? "",
    reasoning: model?.reasoning ?? "default",
    image: model?.image ?? false,
    stream: model?.stream ?? true,
  });
  const reference = `${provider.name}/${draft.name.trim()}`;
  const taken =
    draft.name.trim() !== (model?.model ?? "") &&
    provider.models.some((m) => m.model === draft.name.trim());
  const changed =
    !model ||
    draft.name.trim() !== model.model ||
    draft.reasoning !== model.reasoning ||
    draft.image !== model.image ||
    draft.stream !== model.stream;
  const named = model ? namedBy(saved, model.reference) : [];
  const save = useMutation({
    mutationFn: async () => {
      // What else the model's entry holds (向成员提供) stays as it is.
      const kept = model ? fieldAt(saved, "models", [model.reference]) : null;
      const value = {
        ...(kept && typeof kept === "object" ? kept : {}),
        reasoning: draft.reasoning,
        image: draft.image,
        stream: draft.stream,
      };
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
            disabledReason={
              named.length
                ? `${named.map((s) => s.name).join("、")}选了它，先在模型分配中改选其他模型`
                : undefined
            }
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
              !draft.name.trim()
                ? "先填写模型名"
                : /\s/u.test(draft.name.trim())
                  ? "模型名不能含空格"
                  : taken
                    ? "这个服务已有同名模型"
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
      <FormLine label="模型名">
        <TextField
          label={`${label} 的模型名`}
          value={draft.name}
          onChange={(name) => setDraft({ ...draft, name })}
        />
      </FormLine>
      <FormLine label="推理强度">
        <SegmentedControl
          label={`${label} 的推理强度`}
          value={draft.reasoning}
          onChange={(reasoning) => setDraft({ ...draft, reasoning })}
          items={reasoningChoices(draft.reasoning)}
        />
      </FormLine>
      <FormLine label="能力">
        <Checkbox
          label="图像输入"
          isSelected={draft.image}
          onChange={(image) => setDraft({ ...draft, image })}
        />
        <Checkbox
          label="流式输出"
          isSelected={draft.stream}
          onChange={(stream) => setDraft({ ...draft, stream })}
        />
      </FormLine>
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

/** A model the administrator provides, as a member reads it. */
function OfferedDetails({ model }: { model: ModelEntry }) {
  const test = model.lastTest;
  return (
    <RowForm label={`模型 ${model.model}`}>
      <FormLine label="连接测试">
        {test ? (
          <span title={localTime(test.tested_at)}>
            {test.outcome === "passed" ? "通过" : "未通过"}（管理员测试于{" "}
            {shortTime(test.tested_at)}）
          </span>
        ) : (
          <span>管理员尚未测试</span>
        )}
      </FormLine>
      <FormLine label="用量">
        <span>计入本月 Agents 额度</span>
      </FormLine>
    </RowForm>
  );
}

/**
 * One model's row: its test state as a dot with the words beside it for
 * assistive tools, its name, 推理强度 and 支持图像, the works it does now;
 * an administrator's carries 向成员提供, which saves as it flips.
 */
function ModelRow({
  page,
  provider,
  model,
  open,
  onOpenChange,
  presence,
}: {
  page: ModelPage;
  provider: ProviderEntry | null;
  model: ModelEntry;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  presence?: "enter" | "stay" | "leave";
}) {
  const configuration = useSettingsConfiguration();
  const save = useRowSave();
  const [pending, setPending] = useState<boolean | undefined>(undefined);
  const uses = usesOf(page, model.reference);
  const test = testState(model);
  const traits = modelTraits(model);
  return (
    <ExpandRow
      label={model.model}
      item={`model:${model.reference}`}
      presence={presence}
      open={open}
      onOpenChange={onOpenChange}
      save={save.state}
      error={save.error}
      name={
        <span className="settings-model-name">
          <span
            className="settings-model-state"
            data-state={test.state}
            role="img"
            aria-label={test.text}
            title={test.text}
          />
          <span>{model.model}</span>
          {traits ? <small>{traits}</small> : null}
        </span>
      }
      body={
        provider ? (
          <ModelForm
            provider={provider}
            model={model}
            onDone={() => onOpenChange(false)}
          />
        ) : (
          <OfferedDetails model={model} />
        )
      }
    >
      {uses.length ? (
        <span className="settings-model-uses" title={`用于${uses.join("、")}`}>
          用于{uses.join("、")}
        </span>
      ) : null}
      {!page.member && provider ? (
        <Switch
          aria-label={`向成员提供 ${model.model}`}
          isSelected={pending ?? model.shared}
          onChange={(next) => {
            setPending(next);
            void save
              .run(() =>
                configuration.saveFields([
                  ["models", [model.reference, "shared"], next],
                ]),
              )
              .then(() => setPending(undefined));
          }}
        >
          <span className="settings-share-label">向成员提供</span>
        </Switch>
      ) : null}
    </ExpandRow>
  );
}

/**
 * A service's settings, opened from 编辑服务 under its name: the protocol,
 * the address and the key; 删除服务 bottom left once none of its models is
 * chosen anywhere.
 */
function ProviderForm({
  provider,
  page,
  onDone,
}: {
  provider: ProviderEntry;
  page: ModelPage;
  onDone: () => void;
}) {
  const configuration = useSettingsConfiguration();
  const [draft, setDraft] = useState({ api: provider.api, url: provider.url });
  const invalid = page.member ? remoteOnly(draft.url) : undefined;
  const changed =
    draft.api !== provider.api || draft.url.trim() !== provider.url;
  const save = useMutation({
    mutationFn: () =>
      configuration.saveFields([
        [
          "providers",
          [provider.name],
          { api: draft.api, base_url: draft.url.trim() },
        ],
      ]),
  });
  const named = provider.models.flatMap((m) =>
    namedBy(configuration.saved, m.reference),
  );
  const remove = useMutation({
    mutationFn: () =>
      configuration.saveFields([
        ...provider.models.map(
          (m): FieldChange => ["models", [m.reference], undefined],
        ),
        ["providers", [provider.name], undefined],
      ]),
    onSuccess: onDone,
  });
  const keySaved =
    configuration.readiness?.credentials.models.find(
      (item) => item.target.toLowerCase() === provider.name.toLowerCase(),
    )?.present ?? provider.models.some((m) => m.credential === true);
  return (
    <RowForm
      label={`${provider.name} 的服务设置`}
      start={
        <Button
          variant="text"
          className="ui-button-danger"
          aria-label={`删除模型服务 ${provider.name}`}
          isPending={remove.isPending}
          disabledReason={
            named.length
              ? `${[...new Set(named.map((s) => s.name))].join("、")}选了它的模型，先在模型分配中改选其他模型`
              : undefined
          }
          confirm={{
            title: `删除模型服务「${provider.name}」？`,
            description: provider.models.length
              ? `它的 ${provider.models.length} 个模型一并删除。`
              : "删除后不再使用这个服务。",
            confirmLabel: "删除",
          }}
          onPress={() => remove.mutate()}
        >
          删除服务
        </Button>
      }
      end={
        <Button
          variant="primary"
          isPending={save.isPending}
          disabledReason={
            invalid ??
            (!draft.url.trim()
              ? "先填写地址"
              : changed
                ? undefined
                : "尚无改动")
          }
          onPress={() => save.mutate()}
        >
          保存
        </Button>
      }
    >
      <FormLine label="协议">
        <Select
          label={`${provider.name} 的协议`}
          value={draft.api}
          onChange={(api) => setDraft({ ...draft, api })}
          options={MODEL_APIS}
        />
      </FormLine>
      <FormLine label="地址">
        <TextField
          label={`${provider.name} 的地址`}
          width="long"
          value={draft.url}
          {...(invalid ? { errorMessage: invalid } : {})}
          onChange={(url) => setDraft({ ...draft, url })}
        />
      </FormLine>
      <FormLine label="密钥">
        <SecretField
          label={`${provider.name} 的密钥`}
          saved={keySaved}
          namespace="model"
          target={provider.name}
          baseline={configuration.revision}
          onResult={configuration.onCredential}
        />
      </FormLine>
      {save.isError || remove.isError ? (
        <FormNote tone="problem" role="alert">
          {errorMessage(save.error ?? remove.error)}
        </FormNote>
      ) : null}
    </RowForm>
  );
}

/** 添加模型服务: a name, the protocol and the address; the key once it exists. */
function NewProvider({
  page,
  onAdded,
}: {
  page: ModelPage;
  onAdded: (name: string) => void;
}) {
  const configuration = useSettingsConfiguration();
  const [draft, setDraft] = useState({
    name: "",
    api: "openai-chat-completions",
    url: "",
  });
  const name = draft.name.trim();
  const invalid = page.member ? remoteOnly(draft.url) : undefined;
  const save = useMutation({
    mutationFn: () =>
      configuration.saveFields([
        ["providers", [name], { api: draft.api, base_url: draft.url.trim() }],
      ]),
    onSuccess: () => onAdded(name),
  });
  return (
    <RowForm
      label="新的模型服务"
      end={
        <Button
          variant="primary"
          isPending={save.isPending}
          disabledReason={
            !name
              ? "先填写名称"
              : /[\s/."]/u.test(name)
                ? "名称不能含空格、斜杠、点或引号"
                : page.providers.some((p) => p.name === name)
                  ? "已有同名的模型服务"
                  : !draft.url.trim()
                    ? "先填写地址"
                    : invalid
          }
          onPress={() => save.mutate()}
        >
          添加
        </Button>
      }
    >
      <FormLine label="名称">
        <TextField
          label="模型服务名称"
          value={draft.name}
          onChange={(value) => setDraft({ ...draft, name: value })}
        />
      </FormLine>
      <FormLine label="协议">
        <Select
          label="模型服务协议"
          value={draft.api}
          onChange={(api) => setDraft({ ...draft, api })}
          options={MODEL_APIS}
        />
      </FormLine>
      <FormLine label="地址">
        <TextField
          label="模型服务地址"
          width="long"
          value={draft.url}
          {...(invalid ? { errorMessage: invalid } : {})}
          onChange={(url) => setDraft({ ...draft, url })}
        />
      </FormLine>
      {save.isError ? (
        <FormNote tone="problem" role="alert">
          {errorMessage(save.error)}
        </FormNote>
      ) : null}
    </RowForm>
  );
}

/** A group of the service list: its name and address, then its models. */
function ServiceGroup({
  title,
  aside,
  edit,
  editing,
  label,
  children,
}: {
  title: string;
  aside?: ReactNode;
  edit?: { open: boolean; onOpenChange: (open: boolean) => void };
  editing?: ReactNode;
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="settings-service-group" role="group" aria-label={label}>
      <div className="settings-service-head">
        <span className="settings-service-name">{title}</span>
        {aside}
        {edit ? (
          <Button
            variant="text"
            size="compact"
            aria-expanded={edit.open}
            aria-label={`编辑服务 ${title}`}
            onPress={() => edit.onOpenChange(!edit.open)}
          >
            编辑服务
          </Button>
        ) : null}
      </div>
      {edit ? <Reveal open={edit.open}>{editing}</Reveal> : null}
      {children}
    </div>
  );
}

/** One service the reader edits: its models, then 添加模型. */
function ProviderGroup({
  page,
  provider,
  open,
  setOpen,
}: {
  page: ModelPage;
  provider: ProviderEntry;
  open: string | null;
  setOpen: (key: string | null) => void;
}) {
  const configuration = useSettingsConfiguration();
  const rows = usePresenceList(provider.models, (m) => m.reference);
  const proxied = networkOf(configuration.saved).via_proxy.providers.includes(
    provider.name,
  );
  const keySaved =
    configuration.readiness?.credentials.models.find(
      (item) => item.target.toLowerCase() === provider.name.toLowerCase(),
    )?.present ?? null;
  const editKey = `edit:${provider.name}`,
    addKey = `add:${provider.name}`;
  return (
    <ServiceGroup
      title={provider.name}
      label={`模型服务 ${provider.name}`}
      aside={
        <>
          <span className="settings-service-address">
            {address(provider.url)}
          </span>
          {proxied ? <span className="settings-egress">经代理</span> : null}
          {keySaved === false ? (
            <span className="settings-service-problem">未填密钥</span>
          ) : null}
        </>
      }
      edit={{
        open: open === editKey,
        onOpenChange: (next) => setOpen(next ? editKey : null),
      }}
      editing={
        <ProviderForm
          provider={provider}
          page={page}
          onDone={() => setOpen(null)}
        />
      }
    >
      {rows.map(({ key, item: model, state }) => (
        <ModelRow
          key={key}
          page={page}
          provider={provider}
          model={model}
          presence={state}
          open={open === `model:${key}`}
          onOpenChange={(next) => setOpen(next ? `model:${key}` : null)}
        />
      ))}
      <ExpandRow
        add
        name="添加模型"
        label={`为 ${provider.name} 添加模型`}
        item={`add-model:${provider.name}`}
        open={open === addKey}
        onOpenChange={(next) => setOpen(next ? addKey : null)}
        body={<ModelForm provider={provider} onDone={() => setOpen(null)} />}
      />
    </ServiceGroup>
  );
}

/**
 * 模型服务 (page specs “设置 → 模型”): one list, grouped by service. A
 * member's list starts with what the administrator provides, read only,
 * then their own services; the last row adds a service.
 */
function Services({ page }: { page: ModelPage }) {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <RowSection title="模型服务">
      <Rows label="模型服务" className="settings-services">
        {page.member && page.offered.length ? (
          <ServiceGroup
            title="管理员提供"
            label="管理员提供的模型"
            aside={
              <span className="settings-service-address">计入本月额度</span>
            }
          >
            {page.offered.map((model) => (
              <ModelRow
                key={model.reference}
                page={page}
                provider={null}
                model={model}
                open={open === `model:${model.reference}`}
                onOpenChange={(next) =>
                  setOpen(next ? `model:${model.reference}` : null)
                }
              />
            ))}
          </ServiceGroup>
        ) : null}
        {page.providers.map((provider) => (
          <ProviderGroup
            key={provider.name}
            page={page}
            provider={provider}
            open={open}
            setOpen={setOpen}
          />
        ))}
        <div className="settings-service-group" data-add="">
          <ExpandRow
            add
            name={page.member ? "添加我的模型服务" : "添加模型服务"}
            item="add-provider"
            open={open === "add-provider"}
            onOpenChange={(next) => setOpen(next ? "add-provider" : null)}
            body={
              <NewProvider
                page={page}
                onAdded={(name) => setOpen(`edit:${name}`)}
              />
            }
          />
        </div>
      </Rows>
    </RowSection>
  );
}

/** “设置 → 模型”: which model each work uses, and the services they come from. */
export function ModelSettings() {
  const configuration = useSettingsConfiguration();
  const page = modelPage(
    configuration.saved,
    configuration.runtime,
    configuration.member,
  );
  return (
    <>
      <Assignments page={page} />
      <Services page={page} />
    </>
  );
}
