import { probeReason } from "../../strings.js";
import {
  lazy,
  Suspense,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  parseConfigurationReadiness,
  SHARED_VIEW_SETTINGS_SECTIONS,
} from "@sciretriever/contracts";
import {
  Button,
  Checkbox,
  Definition,
  Definitions,
  Dialog,
  ErrorNotice,
  Icon,
  IconButton,
  PageHeader,
  PageNote,
  Radio,
  RadioGroup,
  Section,
  Select,
  Switch,
  Tabs,
  TechDetails,
  TextField,
  NumberField,
} from "../../components/index.js";
import { ApiError } from "../../data/api.js";
import { useApi } from "../../data/query.js";
import { useUrlState, registerNavigationGuard } from "../../data/url.js";
import { preferences } from "../../data/preferences.js";
import { ThemePicker, ThemeTimeSelect } from "./ThemePicker.js";
import { useShell } from "../../shell/context.js";
import { useMotionPreference } from "../../motion/index.js";
import { readingFont } from "../reader/input/reading-font.js";
import {
  MEASURE_LABELS,
  readingLayout,
  type Measure,
} from "../reader/input/reading-layout.js";
import { TEXT_SCALE } from "../reader/input/scale.js";
import { record, type JsonRecord } from "../../data/wire.js";
import { copyText, randomId } from "../../../browser-platform.js";
import {
  errorMessage,
  fullTextStrings,
  translationLanguageName,
} from "../../strings.js";
import {
  MODEL_APIS,
  MODEL_REASONING,
  runtimeStatus,
} from "./configuration-data.js";
import { ApplyConfiguration } from "../sources/ApplyConfiguration.js";
import {
  ACCOUNT_SECTION,
  SETTINGS_SECTIONS,
  settingsSection,
} from "./sections.js";
import { useAccount } from "../../data/accounts.js";
import { AccountSettings } from "./Account.js";
import { LOCKED_NOTE, LOCKED_SECTIONS, SettingsLocked } from "./locked.js";
import { SecretField } from "./SecretField.js";
import { NetworkSettings, networkOf } from "./Network.js";
import { AgentsAndExtension } from "./Agents.js";
import { SignedInBrowsers } from "./Browsers.js";
import { useSharedViewPart } from "../../data/shared-view.js";
import {
  SourceDirectoryPanel,
  sourceDirectoryKey,
} from "../sources/SourceDirectory.js";
import "./settings.css";

const Maintenance = lazy(() => import("../maintenance/Maintenance.js"));
/**
 * Runtime settings saved field by field: each group is one block with its own
 * save, and a save publishes only that block's fields (page specs “设置”).
 */
const GROUPS = {
  roles: [
    ["analyze", "model"],
    ["proofread", "model"],
    ["tags", "model"],
    ["tags", "consolidation_model"],
    ["tags", "backfill_model"],
    ["browser", "model"],
  ],
  // A member's own Agents services (technical 10, 10.1): the browser keeps
  // the system's model, so a member binds the rest only.
  memberRoles: [
    ["analyze", "model"],
    ["proofread", "model"],
    ["tags", "model"],
    ["tags", "consolidation_model"],
    ["tags", "backfill_model"],
  ],
  browser: [
    ["browser", "enabled"],
    ["browser", "profile"],
    ["browser", "model"],
  ],
  parser: [
    ["parsing", "base_url"],
    ["parsing", "connection_mode"],
    ["parsing", "model_identity"],
  ],
  params: [
    ["tags", "max_per_literature"],
    ["tags", "candidate_k"],
    ["tags", "backfill_batch"],
  ],
} as const satisfies Record<string, readonly (readonly [string, string])[]>;
type Group = keyof typeof GROUPS;
const RUNTIME_SECTIONS = ["browser", "parsing", "analyze", "tags", "proofread"];
const str = (value: unknown) => (typeof value === "string" ? value : "");
/** The two kinds a member may bring their own of (technical 10, 10.1). */
type ServiceCategory = "agents" | "parsing";
/** A member's own service is remote only (page specs “设置”). */
const REMOTE_ONLY = "只能使用 https 的远程服务";
const remoteOnly = (url: string) =>
  url.trim() && !/^https:\/\//iu.test(url.trim())
    ? { errorMessage: REMOTE_ONLY }
    : {};
/**
 * Choice at the top of 模型服务 and 解析服务 for a member: the unified
 * configuration, or their own service.
 */
function ServiceChoice({
  label,
  own,
  onChange,
}: {
  label: string;
  own: boolean;
  onChange: (own: boolean) => void;
}) {
  return (
    <div className="settings-service-choice">
      <RadioGroup
        label={label}
        segmented
        value={own ? "own" : "system"}
        onChange={(value) => onChange(value === "own")}
      >
        <Radio value="system">使用统一配置（管理员提供）</Radio>
        <Radio value="own">使用我自己的服务</Radio>
      </RadioGroup>
    </div>
  );
}
/**
 * A part of a section a member reads without changing: its controls are
 * disabled, as a locked section's are. Always a fieldset, so switching
 * between the unified configuration and one's own keeps the fields' state.
 */
function MemberLock({
  locked,
  children,
}: {
  locked: boolean;
  children: ReactNode;
}) {
  return (
    <SettingsLocked.Provider value={locked}>
      <fieldset
        className="settings-locked"
        disabled={locked}
        data-locked={locked ? "" : undefined}
      >
        {children}
      </fieldset>
    </SettingsLocked.Provider>
  );
}
/** The network section saves its two halves separately; each has its own mark. */
const networkMarks = { proxy: "network-proxy", via_proxy: "network-routes" };
interface ProviderRow {
  id: string;
  name: string;
  api: string;
  url: string;
}
interface ModelRow {
  id: string;
  provider: string;
  name: string;
  reasoning: string;
  image: boolean;
  stream: boolean;
}
function registry(config: JsonRecord) {
  return {
    providers: Object.entries(record(config.providers, "providers")).map(
      ([name, value]) => {
        const provider = record(value, "provider");
        return {
          id: randomId(),
          name,
          api: str(provider.api),
          url: str(provider.base_url),
        };
      },
    ),
    models: Object.entries(record(config.models, "models")).map(
      ([ref, value]) => {
        const model = record(value, "model"),
          slash = ref.indexOf("/");
        return {
          id: randomId(),
          provider: ref.slice(0, slash),
          name: ref.slice(slash + 1),
          reasoning: str(model.reasoning) || "default",
          image: model.image === true,
          stream: model.stream === true,
        };
      },
    ),
  };
}
export default function Settings() {
  const api = useApi(),
    shell = useShell(),
    queries = useQueryClient(),
    route = useUrlState();
  // A service with accounts (page specs “设置 → 账号”): 账号 first; a
  // member reads the configuration without changing it.
  const me = useAccount().data ?? null;
  const member = me?.role === "member";
  const sectionTabs =
    api.kind === "workspace"
      ? [...(me ? [ACCOUNT_SECTION] : []), ...SETTINGS_SECTIONS]
      : SETTINGS_SECTIONS.filter(
          (tab) =>
            tab.id === "appearance" ||
            (api.kind === "maintenance" && tab.id === "advanced"),
        );
  // Addresses of the earlier sections (`setting=sources`, `cred`, …) land on
  // their new homes; the first section, 外观, is the default.
  const [section, setSection] = useState(() =>
      settingsSection(
        route.parameters.get("setting") ?? route.parameters.get("section"),
        sectionTabs.map((tab) => tab.id),
      ),
    ),
    [draft, setDraft] = useState<JsonRecord | null>(null),
    [snapshot, setSnapshot] = useState<JsonRecord | null>(null),
    [runtime, setRuntime] = useState<JsonRecord>({}),
    [providers, setProviders] = useState<ProviderRow[]>([]),
    [models, setModels] = useState<ModelRow[]>([]),
    [dirty, setDirty] = useState(new Set<string>()),
    [message, setMessage] = useState(""),
    [refreshConfirm, setRefreshConfirm] = useState(false);
  // The account is read after the first render: an address that asked for
  // 账号 opens it once it is known to be there.
  const asked =
    route.parameters.get("setting") ?? route.parameters.get("section");
  useEffect(() => {
    if (me && asked === ACCOUNT_SECTION.id) setSection(ACCOUNT_SECTION.id);
  }, [me, asked]);
  // 模型服务 and 解析全文 are locked block by block: a member may bring their
  // own Agents or parsing service (technical 10, 10.4).
  const locked =
    member &&
    LOCKED_SECTIONS.has(section) &&
    section !== "models" &&
    section !== "fulltext";
  /** A member's choice not yet saved; otherwise the saved configuration's. */
  const [ownChoice, setOwnChoice] = useState<
      Partial<Record<ServiceCategory, boolean>>
    >({}),
    [resetAsk, setResetAsk] = useState<ServiceCategory | null>(null);
  const [leaveConfirm, setLeaveConfirm] = useState(false);
  // 共同视野: the section's id only, never a value being filled in.
  useSharedViewPart(
    "settings",
    () => SHARED_VIEW_SETTINGS_SECTIONS.find((id) => id === section) ?? null,
    section,
  );
  const dirtyNow = useRef(dirty);
  dirtyNow.current = dirty;
  const savedNow = snapshot
    ? record(snapshot.configuration, "saved configuration")
    : null;
  /** A runtime group differs from what is saved: its block has unsaved edits. */
  const groupDirty = (group: Group) =>
    !!draft &&
    !!savedNow &&
    GROUPS[group].some(
      ([name, key]) =>
        JSON.stringify(record(draft[name], name)[key] ?? null) !==
        JSON.stringify(record(savedNow[name], name)[key] ?? null),
    );
  // Runtime sections are judged by their groups, so a saved group never
  // leaves a stale mark; the other sections by their marks.
  const unsaved =
    [...dirty].some((name) => !RUNTIME_SECTIONS.includes(name)) ||
    (Object.keys(GROUPS) as Group[]).some(groupDirty);
  const leaveDecision = useRef<((allow: boolean) => void) | null>(null);
  useEffect(() => {
    if (!unsaved) return;
    return registerNavigationGuard(
      () =>
        new Promise<boolean>((resolve) => {
          leaveDecision.current = resolve;
          setLeaveConfirm(true);
        }),
    );
  }, [unsaved]);
  const decideLeave = (allow: boolean) => {
    setLeaveConfirm(false);
    leaveDecision.current?.(allow);
    leaveDecision.current = null;
  };
  const read = useQuery({
    queryKey: ["configuration", "read"],
    queryFn: ({ signal }) => api.read("/api/configuration/read", signal),
    enabled: api.kind === "workspace" && section !== "appearance",
    retry: false,
  });
  const readiness = useQuery({
    queryKey: ["configuration", "status"],
    queryFn: async ({ signal }) =>
      parseConfigurationReadiness(
        (await api.read("/api/configuration/status", signal)).status,
      ),
    enabled: api.kind === "workspace",
    retry: false,
  });
  const accept = (value: JsonRecord) => {
    const saved = record(value.snapshot, "snapshot"),
      config = record(saved.configuration, "configuration"),
      rows = registry(config);
    setSnapshot(saved);
    setDraft(structuredClone(config));
    setProviders(rows.providers);
    setModels(rows.models);
    setDirty(new Set());
    setRuntime(value);
  };
  // The source directory saves on its own and re-reads the configuration. Adopt
  // that newer revision and keep only what was edited here; a section edited
  // here and changed elsewhere keeps the old baseline, so saving reports it.
  const rebase = (value: JsonRecord) => {
    const saved = record(value.snapshot, "snapshot"),
      next = record(saved.configuration, "configuration"),
      before = record(snapshot!.configuration, "configuration");
    if (!dirty.size) return accept(value);
    const moved = Object.keys(next).filter(
      (k) => JSON.stringify(next[k]) !== JSON.stringify(before[k]),
    );
    if (moved.some((k) => dirty.has(k) && k !== "sources")) return;
    setSnapshot(saved);
    setDraft((current) => {
      if (!current) return structuredClone(next);
      const merged: JsonRecord = {};
      for (const k of Object.keys(next)) {
        if (!dirty.has(k)) merged[k] = structuredClone(next[k]);
        else if (k !== "sources") merged[k] = current[k];
        else {
          // This page edits only the result limit; the directory owns the rest.
          const sources = record(next.sources, "sources");
          merged.sources = {
            ...structuredClone(sources),
            metadata: {
              ...record(sources.metadata, "metadata"),
              limit: record(
                record(current.sources, "sources").metadata,
                "metadata",
              ).limit,
            },
          };
        }
      }
      return merged;
    });
    const rows = registry(next);
    if (!dirty.has("providers")) setProviders(rows.providers);
    if (!dirty.has("models")) setModels(rows.models);
    setRuntime(value);
  };
  // Only a fresh read counts: after this page publishes, the cached read is older.
  const onRead = useRef<(value: JsonRecord) => void>(() => {});
  onRead.current = (value) => {
    if (!snapshot) accept(value);
    else if (record(value.snapshot, "snapshot").revision !== snapshot.revision)
      rebase(value);
  };
  useEffect(() => {
    if (read.data) onRead.current(read.data);
  }, [read.data, read.dataUpdatedAt]);
  useEffect(() => {
    if (!unsaved) return;
    const before = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", before);
    return () => window.removeEventListener("beforeunload", before);
  }, [unsaved]);
  const mark = (name: string) => setDirty((value) => new Set([...value, name]));
  const edit = (name: string, key: string, value: unknown) => {
    setDraft((current) =>
      current
        ? {
            ...current,
            [name]: { ...record(current[name], name), [key]: value },
          }
        : current,
    );
    mark(name);
  };
  const guard = useRef(false);
  const publish = useMutation({
    mutationFn: async ({
      sections,
      configuration,
    }: {
      sections: string[];
      configuration: JsonRecord;
      /** Draft marks this save settles; the sections themselves by default. */
      marks?: string[];
      /** A group save: only these fields were published; the rest keep the draft. */
      fields?: readonly (readonly [string, string])[];
      /** The block whose save this is (its button's label): only it shows 保存中. */
      block?: string;
    }) => {
      if (!snapshot) throw new Error("当前配置尚未读取，请刷新后重试。");
      return api.request("/api/configuration/publish-json", {
        configuration,
        baseline: snapshot.revision,
        sections,
      });
    },
    onSuccess: async (result, variables) => {
      const saved = record(result.snapshot, "snapshot"),
        config = record(saved.configuration, "configuration");
      setSnapshot(saved);
      setRuntime(result);
      // A group save settles no section mark: its blocks compare with the save.
      const marks = variables.fields
        ? []
        : (variables.marks ?? variables.sections);
      setDraft((current) => {
        const next = { ...(current ?? config) };
        for (const name of variables.sections)
          next[name] =
            variables.fields && current
              ? {
                  ...record(current[name], name),
                  ...Object.fromEntries(
                    variables.fields
                      .filter(([section]) => section === name)
                      .map(([, key]) => [
                        key,
                        structuredClone(record(config[name], name)[key]),
                      ]),
                  ),
                }
              : structuredClone(config[name]);
        // The half of the network section that was not saved keeps its draft.
        if (current && variables.sections.includes("network"))
          for (const [field, part] of Object.entries(networkMarks))
            if (!marks.includes(part) && dirtyNow.current.has(part))
              next.network = {
                ...record(next.network, "network"),
                [field]: record(current.network, "network")[field],
              };
        return next;
      });
      if (variables.sections.includes("providers")) {
        const rows = registry(config);
        setProviders(rows.providers);
        setModels(rows.models);
      }
      setDirty((current) => {
        const left = new Set(
          [...current].filter((name) => !marks.includes(name)),
        );
        if (!Object.values(networkMarks).some((part) => left.has(part)))
          left.delete("network");
        return left;
      });
      const text = variables.sections.includes("paths")
        ? "文献库位置已保存。当前服务仍使用启动时的数据库，重启服务后生效；已有数据未移动。"
        : `${variables.sections.includes("sources") ? "来源配置" : variables.sections.includes("providers") ? "模型服务" : variables.sections.includes("network") ? "网络设置" : "运行配置"}已保存并重新读取。${result.application_restart_required === true ? "当前服务需重启后应用新配置。" : ""}`;
      setMessage(text);
      shell.notify(text);
      // The source directory saves against the newest revision too.
      void queries.invalidateQueries({ queryKey: sourceDirectoryKey });
      try {
        await queries.fetchQuery({
          queryKey: ["configuration", "status"],
          queryFn: async ({ signal }) =>
            parseConfigurationReadiness(
              (await api.read("/api/configuration/status", signal)).status,
            ),
          staleTime: 0,
        });
      } catch {
        setMessage(`保存已完成，但${text}状态读取失败，请刷新状态后重试。`);
      }
    },
    onError: (error) =>
      setMessage(
        error instanceof Error &&
          "code" in error &&
          error.code === "configuration-conflict"
          ? "保存冲突：配置已被其他操作修改，草稿仍保留。请重新读取配置后再修改。"
          : `保存结果未确认：${errorMessage(error)}。草稿仍保留，请核对后重试。`,
      ),
    onSettled: () => {
      guard.current = false;
    },
  });
  /** The save button being pressed, while its save starts. */
  const pressed = useRef<string | null>(null);
  const save = (
    sections: string[],
    configuration = draft,
    marks?: string[],
  ) => {
    if (!configuration || guard.current) return;
    guard.current = true;
    setMessage("正在校验并保存…");
    publish.mutate({
      sections,
      configuration,
      ...(marks ? { marks } : {}),
      ...(pressed.current ? { block: pressed.current } : {}),
    });
  };
  const savedConfiguration = snapshot
    ? record(snapshot.configuration, "saved configuration")
    : null;
  /** Whose service of this kind the saved configuration uses (technical 10, 10.2). */
  const savedOwn = (category: ServiceCategory) =>
    !!snapshot?.services &&
    record(snapshot.services, "services")[category] === "account";
  /** What the running library uses until 应用配置 restarts it. */
  const runningOwn = (category: ServiceCategory) =>
    !!runtime.runtime_services &&
    record(runtime.runtime_services, "runtime services")[category] ===
      "account";
  const own = (category: ServiceCategory) =>
    member && (ownChoice[category] ?? savedOwn(category));
  const ownAgents = own("agents"),
    ownParsing = own("parsing");
  /** Bindings a member's own Agents services set; the browser keeps the system's. */
  const ownBindings = (from: JsonRecord | null) => ({
    analyze: { ...record(from?.analyze ?? {}, "analyze"), model: null },
    proofread: { ...record(from?.proofread ?? {}, "proofread"), model: null },
    tags: {
      ...record(from?.tags ?? {}, "tags"),
      model: null,
      consolidation_model: null,
      backfill_model: null,
    },
  });
  /**
   * 使用我自己的服务 on a kind still served by the unified configuration: an
   * empty block to fill in (the unified services and their keys are not
   * copied). Back to the unified one before saving: its values again.
   */
  const chooseOwn = (category: ServiceCategory, next: boolean) => {
    if (!next && savedOwn(category)) {
      setResetAsk(category);
      return;
    }
    setOwnChoice((current) => ({ ...current, [category]: next }));
    if (!savedNow) return;
    if (category === "agents") {
      const rows = registry(savedNow);
      setProviders(next ? [] : rows.providers);
      setModels(next ? [] : rows.models);
      setDraft((current) =>
        current
          ? {
              ...current,
              ...(next
                ? { ...ownBindings(current), providers: {}, models: {} }
                : {
                    providers: structuredClone(savedNow.providers),
                    models: structuredClone(savedNow.models),
                    analyze: structuredClone(savedNow.analyze),
                    proofread: structuredClone(savedNow.proofread),
                    tags: structuredClone(savedNow.tags),
                  }),
            }
          : current,
      );
      setDirty((current) => {
        const left = new Set(current);
        for (const name of ["providers", "models"])
          if (next) left.add(name);
          else left.delete(name);
        return left;
      });
    } else
      setDraft((current) =>
        current
          ? {
              ...current,
              parsing: next
                ? {
                    ...record(current.parsing, "parsing"),
                    base_url: null,
                    connection_mode: "remote",
                    model_identity: null,
                  }
                : structuredClone(savedNow.parsing),
            }
          : current,
      );
  };
  /** 切回统一配置, asked first: the member's own services of this kind go, keys too. */
  const resetOwn = useMutation({
    mutationFn: async (category: ServiceCategory) => {
      if (!snapshot) throw new Error("当前配置尚未读取，请刷新后重试。");
      return api.request("/api/configuration/account-service/reset", {
        category,
        baseline: snapshot.revision,
      });
    },
    onSuccess: async (result, category) => {
      accept(result);
      setOwnChoice((current) => {
        const next = { ...current };
        delete next[category];
        return next;
      });
      setResetAsk(null);
      const text = `已切回统一配置，你自己的${category === "agents" ? "模型服务" : "解析服务"}已删除。`;
      setMessage(text);
      shell.notify(text);
      void queries.invalidateQueries({ queryKey: sourceDirectoryKey });
      await readiness.refetch();
    },
    onError: (error) =>
      setMessage(`切回统一配置未完成：${errorMessage(error)}`),
  });
  /** Saves one half of the network section; the other keeps its saved value. */
  const saveNetwork = (field: keyof typeof networkMarks) => {
    if (!draft || !savedConfiguration) return;
    const current = networkOf(draft),
      next = { ...networkOf(savedConfiguration), [field]: current[field] };
    if (typeof next.proxy === "string") next.proxy = next.proxy.trim() || null;
    save(["network"], { ...draft, network: next }, [networkMarks[field]]);
  };
  /** A half edited back to its saved value is no longer an unsaved change. */
  const editNetwork = (field: keyof typeof networkMarks, value: unknown) => {
    setDraft((current) =>
      current
        ? { ...current, network: { ...networkOf(current), [field]: value } }
        : current,
    );
    // Lists compare as sets: unticking and ticking again restores the saved value.
    const canonical = (v: unknown) =>
      JSON.stringify(v, (_, x: unknown) =>
        Array.isArray(x) ? [...(x as string[])].sort() : x,
      );
    const same =
      canonical(value) === canonical(networkOf(savedConfiguration)[field]);
    setDirty((current) => {
      const next = new Set(current);
      if (same) next.delete(networkMarks[field]);
      else next.add(networkMarks[field]);
      if (Object.values(networkMarks).some((part) => next.has(part)))
        next.add("network");
      else next.delete("network");
      return next;
    });
  };
  const proxied = networkOf(savedConfiguration).via_proxy;
  const refresh = async () => {
    setRefreshConfirm(false);
    try {
      const response = await read.refetch();
      if (response.error) throw response.error;
      if (response.data) accept(response.data);
      await readiness.refetch();
      setMessage("已重新读取保存的配置。");
    } catch (error) {
      setMessage(`配置读取失败：${errorMessage(error)}`);
    }
  };
  const value = (name: string, key: string) =>
    draft ? record(draft[name], name)[key] : null;
  const modelOptions = [
    { value: "", label: "未选择" },
    ...Object.keys(draft ? record(draft.models, "models") : {}).map(
      (value) => ({ value, label: value }),
    ),
  ];
  const runtimeNote = runtimeStatus(runtime);
  const saveModels = () => {
    if (!draft) return;
    try {
      const nextProviders: JsonRecord = {},
        nextModels: JsonRecord = {};
      for (const row of providers) {
        if (!row.name.trim() || !row.api || !row.url.trim())
          throw new Error("每个模型服务都需要名称、协议和服务地址。");
        if (Object.hasOwn(nextProviders, row.name.trim()))
          throw new Error("模型服务名称重复。");
        nextProviders[row.name.trim()] = {
          api: row.api,
          base_url: row.url.trim(),
        };
      }
      for (const row of models) {
        if (
          !row.provider ||
          !row.name.trim() ||
          !Object.hasOwn(nextProviders, row.provider)
        )
          throw new Error("每个模型需要已登记的模型服务和远程名称。");
        const ref = `${row.provider}/${row.name.trim()}`;
        if (Object.hasOwn(nextModels, ref)) throw new Error("模型名称重复。");
        nextModels[ref] = {
          reasoning: row.reasoning,
          image: row.image,
          stream: row.stream,
        };
      }
      // A member's own services: https only, and the browser keeps the
      // system's model; before the first save, the saved bindings are the
      // unified configuration's and are replaced with these.
      if (member && providers.some((row) => remoteOnly(row.url).errorMessage))
        throw new Error(`模型服务地址${REMOTE_ONLY}。`);
      for (const role of member ? ["analyze"] : ["analyze", "browser"]) {
        const savedConfig =
            snapshot && (!member || savedOwn("agents"))
              ? record(snapshot.configuration, "saved configuration")
              : null,
          savedRef = savedConfig ? record(savedConfig[role], role).model : null;
        if (savedRef && !Object.hasOwn(nextModels, String(savedRef)))
          throw new Error(
            `已保存的${role === "browser" ? "浏览器" : "分析"}配置仍引用该模型，请调整并保存角色绑定。`,
          );
        const ref = value(role, "model");
        if (ref && !Object.hasOwn(nextModels, String(ref)))
          throw new Error(
            `模型仍绑定于${role === "browser" ? "浏览器" : "分析"}角色，请保存新的角色绑定。`,
          );
        if (
          role === "browser" &&
          ref &&
          record(nextModels[String(ref)], "model").image !== true
        )
          throw new Error("浏览器绑定需要支持图像的模型，请先调整绑定。");
      }
      save(["providers", "models"], {
        ...draft,
        providers: nextProviders,
        models: nextModels,
      });
    } catch (error) {
      setMessage(errorMessage(error));
    }
  };
  const changed = (...names: string[]) => names.some((name) => dirty.has(name));
  /**
   * A block's last row (page specs “设置”): its save at the bottom right, with
   * “有未保存的改动” beside it while there is something to save.
   */
  /**
   * Each block's save is its own (page specs “设置”): only the block being
   * saved shows 保存中. Saves go one at a time, each against the revision
   * the last one left (the configuration's compare-and-set), so while one
   * runs another block with changes waits, saying why.
   */
  const saveFooter = (
    isDirty: boolean,
    label: string,
    onPress: () => void,
    /** A member's own service: they save it; otherwise a member saves nothing. */
    ownService = false,
    /** Why this block cannot be saved yet, though it has changes. */
    blocked?: string,
  ) => {
    if (member && !ownService) return null;
    const saving = publish.isPending && publish.variables?.block === label,
      waiting = isDirty && publish.isPending && !saving;
    return (
      <>
        {isDirty ? (
          <span className="ui-block-footer-note">有未保存的改动</span>
        ) : null}
        <Button
          variant={isDirty ? "primary" : "secondary"}
          isPending={saving}
          disabledReason={
            !isDirty
              ? "尚无改动"
              : waiting
                ? "另一块正在保存，完成后再保存这一块"
                : blocked
          }
          onPress={() => {
            pressed.current = label;
            try {
              onPress();
            } finally {
              pressed.current = null;
            }
          }}
        >
          {label}
        </Button>
      </>
    );
  };
  const saveButton = (
    names: string[],
    label: string,
    onPress: () => void = () => save(names),
    ownService = false,
  ) => saveFooter(changed(...names), label, onPress, ownService);
  /** Publishes only one group's fields; everything else keeps its saved value. */
  const saveGroup = (group: Group) => {
    if (!draft || !savedNow) return;
    const configuration = structuredClone(savedNow);
    for (const [name, key] of GROUPS[group])
      configuration[name] = {
        ...record(configuration[name], name),
        [key]: record(draft[name], name)[key] ?? null,
      };
    const sections = [...new Set(GROUPS[group].map(([name]) => name))];
    if (guard.current) return;
    guard.current = true;
    setMessage("正在校验并保存…");
    publish.mutate({
      sections,
      configuration,
      fields: GROUPS[group],
      ...(pressed.current ? { block: pressed.current } : {}),
    });
  };
  const groupFooter = (
    group: Group,
    label: string,
    ownService = false,
    blocked?: string,
  ) =>
    saveFooter(
      groupDirty(group),
      label,
      () => saveGroup(group),
      ownService,
      blocked,
    );
  const pathValue = (path: string | null | undefined, label: string) =>
    path ? (
      <span className="settings-path">
        <code title={path}>{path}</code>
        <IconButton
          size="inline"
          variant="text"
          aria-label={`复制${label}`}
          icon={<Icon name="copy" />}
          onPress={() =>
            void copyText(path).then(() => shell.notify(`${label}已复制`))
          }
        />
      </span>
    ) : (
      "当前进程未提供"
    );
  const credentials = readiness.data?.credentials;
  /** Whether a key is saved for this service; the value itself never comes back. */
  const keySaved = (name: string) =>
    credentials?.models.some(
      (item) => item.target.toLowerCase() === name.trim().toLowerCase(),
    ) === true &&
    credentials.models.find(
      (item) => item.target.toLowerCase() === name.trim().toLowerCase(),
    )!.present;
  const savedProviders = savedNow
    ? record(savedNow.providers, "providers")
    : {};
  const onCredential = (result: JsonRecord) => {
    setRuntime(result);
    void readiness.refetch();
  };
  const updateModel = (id: string, patch: Partial<ModelRow>) => {
    setModels(
      models.map((item) => (item.id === id ? { ...item, ...patch } : item)),
    );
    mark("models");
  };
  const providerBlock = (row: ProviderRow, index: number) => {
    const own = models
      .map((model, position) => ({ model, position }))
      .filter(({ model }) => model.provider === row.name);
    const stored =
      !!row.name.trim() &&
      Object.hasOwn(savedProviders, row.name.trim()) &&
      !changed("providers");
    return (
      <div
        className="settings-provider"
        key={row.id}
        role="group"
        aria-label={`模型服务 ${index + 1}`}
      >
        <h3>
          {row.name.trim() || `模型服务 ${index + 1}`}
          {proxied.providers.includes(row.name) ? (
            <span className="settings-egress">经代理</span>
          ) : null}
        </h3>
        <Definitions>
          <Definition
            term="名称"
            description="模型选择与角色绑定中以此名称指代该服务。"
          >
            <TextField
              label={`模型服务 ${index + 1} 名称`}
              value={row.name}
              onChange={(name) => {
                setProviders(
                  providers.map((item) =>
                    item.id === row.id ? { ...item, name } : item,
                  ),
                );
                // The service's models follow its new name.
                if (row.name)
                  setModels(
                    models.map((model) =>
                      model.provider === row.name
                        ? { ...model, provider: name }
                        : model,
                    ),
                  );
                mark("providers");
                mark("models");
              }}
            />
          </Definition>
          <Definition
            term="协议"
            description="服务使用的接口协议，须与服务一致。"
          >
            <Select
              label={`模型服务 ${index + 1} 协议`}
              value={row.api}
              onChange={(api) => {
                setProviders(
                  providers.map((item) =>
                    item.id === row.id ? { ...item, api } : item,
                  ),
                );
                mark("providers");
              }}
              options={MODEL_APIS}
            />
          </Definition>
          <Definition
            term="地址"
            description="服务的 Base URL。密钥仅发送至此地址。"
          >
            <TextField
              label={`模型服务 ${index + 1} 服务地址`}
              width="long"
              {...(ownAgents ? remoteOnly(row.url) : {})}
              value={row.url}
              onChange={(url) => {
                setProviders(
                  providers.map((item) =>
                    item.id === row.id ? { ...item, url } : item,
                  ),
                );
                mark("providers");
              }}
            />
          </Definition>
          <Definition term="密钥" description="保存后只显示“已保存”，不回显。">
            <SecretField
              label={`${row.name.trim() || `模型服务 ${index + 1}`} 的密钥`}
              saved={keySaved(row.name)}
              namespace="model"
              target={row.name.trim()}
              baseline={str(snapshot?.revision)}
              disabledReason={stored ? undefined : "保存模型服务后可填写密钥。"}
              onResult={onCredential}
            />
          </Definition>
          <Definition
            term="模型"
            description="该服务提供的模型：远程名称、推理强度与能力。"
          >
            <div className="settings-models">
              {own.map(({ model, position }) => (
                <div className="settings-model" key={model.id}>
                  <div className="settings-grid">
                    <TextField
                      label={`模型 ${position + 1} 远程名称`}
                      value={model.name}
                      onChange={(name) => updateModel(model.id, { name })}
                    />
                    <Select
                      label={`模型 ${position + 1} 推理强度`}
                      value={model.reasoning}
                      onChange={(reasoning) =>
                        updateModel(model.id, { reasoning })
                      }
                      options={MODEL_REASONING.map((value) => ({
                        value,
                        label: value,
                      }))}
                    />
                    <div className="settings-choices">
                      <Checkbox
                        label={`模型 ${position + 1} 支持图像`}
                        isSelected={model.image}
                        onChange={(image) => updateModel(model.id, { image })}
                      />
                      <Checkbox
                        label={`模型 ${position + 1} 流式输出`}
                        isSelected={model.stream}
                        onChange={(stream) => updateModel(model.id, { stream })}
                      />
                    </div>
                  </div>
                  <div className="settings-record-actions">
                    {member && !savedOwn("agents") ? null : (
                      <Probe
                        owner="model"
                        target={`${model.provider}/${model.name}`}
                        image={model.image}
                      />
                    )}
                    <Button
                      variant="text"
                      onPress={() => {
                        const ref = `${model.provider}/${model.name}`;
                        if (
                          value("browser", "model") === ref ||
                          value("analyze", "model") === ref
                        ) {
                          setMessage(
                            "该模型仍有角色绑定，请调整并保存角色绑定后再移除。",
                          );
                          return;
                        }
                        setModels(
                          models.filter((item) => item.id !== model.id),
                        );
                        mark("models");
                      }}
                    >
                      移除模型
                    </Button>
                  </div>
                </div>
              ))}
              {member && !ownAgents ? null : (
                <Button
                  size="compact"
                  isDisabled={!row.name.trim()}
                  onPress={() => {
                    setModels([
                      ...models,
                      {
                        id: randomId(),
                        provider: row.name,
                        name: "",
                        reasoning: "default",
                        image: false,
                        stream: true,
                      },
                    ]);
                    mark("models");
                  }}
                >
                  添加模型
                </Button>
              )}
            </div>
          </Definition>
        </Definitions>
        <Button
          variant="text"
          onPress={() => {
            if (models.some((model) => model.provider === row.name)) {
              setMessage("该模型服务下仍有模型，请移除或调整模型后再操作。");
              return;
            }
            setProviders(providers.filter((item) => item.id !== row.id));
            mark("providers");
          }}
        >
          移除模型服务
        </Button>
      </div>
    );
  };
  const rolesSection = (
    <Section
      title="角色绑定"
      description="为每类工作指定所用的模型。"
      footer={
        member
          ? groupFooter(
              "memberRoles",
              "保存角色绑定",
              ownAgents,
              savedOwn("agents") ? undefined : "先保存你自己的模型服务",
            )
          : groupFooter("roles", "保存角色绑定")
      }
    >
      <MemberLock locked={member && !ownAgents}>
        <Definitions>
          <Definition
            term="分析模型"
            description="用于单篇总结、补全书目与判断章节；标签任务未单独指定时同样使用。"
          >
            <Select
              label="分析模型"
              value={str(value("analyze", "model"))}
              onChange={(value) => edit("analyze", "model", value || null)}
              options={modelOptions}
            />
          </Definition>
          <Definition
            term="校订矫正模型"
            description="用于逐页校订全文，须支持图像与工具；未选择时使用分析模型。"
          >
            <Select
              label="校订矫正模型"
              value={str(value("proofread", "model"))}
              onChange={(v) => edit("proofread", "model", v || null)}
              options={modelOptions}
            />
          </Definition>
          {[
            [
              "model",
              "文献标签模型",
              "为每篇文献添加标签；未选择时使用分析模型。",
            ],
            ["consolidation_model", "词表整理模型", "合并、整理标签词表。"],
            ["backfill_model", "标签回溯模型", "为已有文献补充新增的标签。"],
          ].map(([key, label, description]) => (
            <Definition key={key} term={label!} description={description!}>
              <Select
                label={label!}
                value={str(value("tags", key!))}
                onChange={(v) => edit("tags", key!, v || null)}
                options={modelOptions}
              />
            </Definition>
          ))}
          {ownAgents ? null : (
            <Definition
              term="浏览器模型"
              description="Browser Agent 浏览网页、查找 PDF 时使用，须支持图像。"
            >
              <Select
                label="浏览器模型"
                value={str(value("browser", "model"))}
                onChange={(value) => edit("browser", "model", value || null)}
                options={modelOptions.map((option) => ({
                  ...option,
                  disabled:
                    !!option.value &&
                    record(
                      record(draft?.models, "models")[option.value],
                      "model",
                    ).image !== true,
                }))}
              />
            </Definition>
          )}
        </Definitions>
      </MemberLock>
    </Section>
  );
  return (
    <section className="settings-page">
      <PageHeader
        title="设置"
        action={
          // A member applies only their own services, once they have
          // changed them; it restarts their library alone (technical 10, 10.3).
          api.kind === "workspace" &&
          (!member ||
            (["agents", "parsing"] as const).some(
              (category) => savedOwn(category) || runningOwn(category),
            )) ? (
            <ApplyConfiguration />
          ) : undefined
        }
      />
      <div className="settings-layout">
        <nav className="settings-navigation" aria-label="设置分区导航">
          <Tabs
            label="设置分区"
            orientation="vertical"
            value={section}
            onChange={setSection}
            items={[...sectionTabs]}
          />
          <div className="settings-navigation-narrow">
            <Select
              label="设置分区"
              value={section}
              onChange={setSection}
              options={sectionTabs.map((tab) => ({
                value: tab.id,
                label: tab.label,
              }))}
            />
          </div>
        </nav>
        <div className="settings-content" data-section={section}>
          <SettingsLocked.Provider value={locked}>
            <fieldset
              className="settings-locked"
              disabled={locked}
              data-locked={locked ? "" : undefined}
            >
              {section === ACCOUNT_SECTION.id && me ? (
                <AccountSettings me={me} />
              ) : section === "appearance" ? (
                <Appearance />
              ) : section === "agents" ? (
                <AgentsAndExtension accounts={!!me} />
              ) : section === "advanced" ? (
                <>
                  {api.kind === "workspace" ? (
                    <Section title="配置">
                      <Definitions>
                        <Definition
                          term="重新读取配置"
                          description="从配置文件重新读取已保存的值；本页未保存的改动将被替换。"
                        >
                          <Button
                            isDisabled={publish.isPending}
                            onPress={() =>
                              unsaved ? setRefreshConfirm(true) : void refresh()
                            }
                          >
                            重新读取配置
                          </Button>
                        </Definition>
                      </Definitions>
                    </Section>
                  ) : null}
                  {member ? null : (
                    <Suspense fallback={<p role="status">正在打开高级工具…</p>}>
                      <Maintenance embedded />
                    </Suspense>
                  )}
                </>
              ) : read.isPending ? (
                <p role="status">正在读取配置…</p>
              ) : read.isError ? (
                <ErrorNotice
                  message="配置读取失败，请重试。"
                  onRetry={refresh}
                />
              ) : (
                draft && (
                  <>
                    {section === "models" && (
                      <>
                        <Section
                          title="模型服务"
                          description="每个服务一组，含地址、密钥、模型与连接测试。"
                          note={member && !ownAgents ? LOCKED_NOTE : undefined}
                          footer={saveButton(
                            ["providers", "models"],
                            "保存模型服务",
                            saveModels,
                            ownAgents,
                          )}
                        >
                          {member ? (
                            <ServiceChoice
                              label="模型服务来源"
                              own={ownAgents}
                              onChange={(next) => chooseOwn("agents", next)}
                            />
                          ) : null}
                          <MemberLock locked={member && !ownAgents}>
                            {providers.length ? null : (
                              <p className="settings-empty">尚无模型服务。</p>
                            )}
                            {providers.map(providerBlock)}
                          </MemberLock>
                          <div
                            className="settings-provider-add"
                            hidden={member && !ownAgents}
                          >
                            <Button
                              onPress={() => {
                                setProviders([
                                  ...providers,
                                  {
                                    id: randomId(),
                                    name: "",
                                    api: "openai-responses",
                                    url: "",
                                  },
                                ]);
                                mark("providers");
                              }}
                            >
                              添加模型服务
                            </Button>
                          </div>
                        </Section>
                        {rolesSection}
                      </>
                    )}
                    {section === "acquire" && (
                      <>
                        <Section
                          title="文献来源"
                          note={locked ? LOCKED_NOTE : undefined}
                        >
                          <SourceDirectoryPanel />
                        </Section>
                        <Section
                          title="主题检索"
                          footer={saveButton(
                            ["sources"],
                            "保存来源配置",
                            () => {
                              const limit = Number(
                                record(
                                  record(draft.sources, "sources").metadata,
                                  "metadata",
                                ).limit,
                              );
                              if (!Number.isSafeInteger(limit) || limit < 1)
                                setMessage("结果上限需为正整数。");
                              else save(["sources"]);
                            },
                          )}
                        >
                          <Definitions>
                            <Definition
                              term="书目结果上限"
                              description="每个来源每次检索最多读取的条数。调大则结果更全，但耗时更长、占用的来源配额更多。"
                            >
                              <TextField
                                label="书目结果上限"
                                width="short"
                                value={String(
                                  record(
                                    record(draft.sources, "sources").metadata,
                                    "metadata",
                                  ).limit ?? 500,
                                )}
                                onChange={(limit) => {
                                  const sources = record(
                                    draft.sources,
                                    "sources",
                                  );
                                  setDraft({
                                    ...draft,
                                    sources: {
                                      ...sources,
                                      metadata: {
                                        ...record(sources.metadata, "metadata"),
                                        limit: Number(limit),
                                      },
                                    },
                                  });
                                  mark("sources");
                                }}
                              />
                            </Definition>
                          </Definitions>
                        </Section>
                        <Section
                          title="受控浏览器"
                          description="自动途径未能获取 PDF 时，Browser Agent 使用它打开出版社页面。"
                          footer={groupFooter("browser", "保存浏览器设置")}
                        >
                          <Definitions>
                            <Definition
                              term="启用浏览器"
                              description="关闭后仅通过 API 与公开网站获取 PDF，不打开浏览器。"
                            >
                              <Switch
                                isSelected={
                                  value("browser", "enabled") === true
                                }
                                onChange={(value) =>
                                  edit("browser", "enabled", value)
                                }
                              >
                                启用浏览器
                              </Switch>
                            </Definition>
                            <Definition
                              term="浏览器个人资料"
                              description="浏览器保存登录状态与 Cookie 的目录；使用已登录机构账号的个人资料可获取更多全文。"
                            >
                              <TextField
                                label="浏览器个人资料"
                                width="long"
                                value={str(value("browser", "profile"))}
                                onChange={(value) =>
                                  edit("browser", "profile", value || null)
                                }
                              />
                            </Definition>
                            <Definition
                              term="浏览器模型"
                              description="与“模型服务”中的角色绑定为同一项，须支持图像。"
                            >
                              <Select
                                label="浏览器模型"
                                value={str(value("browser", "model"))}
                                onChange={(value) =>
                                  edit("browser", "model", value || null)
                                }
                                options={modelOptions}
                              />
                            </Definition>
                            {member ? null : (
                              <Definition
                                term="连接测试"
                                description="使用已保存的配置和密钥测试一次，可能消耗模型额度。"
                              >
                                <Probe owner="browser-model" image />
                              </Definition>
                            )}
                          </Definitions>
                        </Section>
                      </>
                    )}
                    {section === "fulltext" && (
                      <>
                        <Section
                          title="解析服务"
                          description="MinerU 将 PDF 识别为版面与文字，是解析全文的第一步。"
                          note={member && !ownParsing ? LOCKED_NOTE : undefined}
                          footer={groupFooter(
                            "parser",
                            "保存解析服务",
                            ownParsing,
                            ownParsing &&
                              remoteOnly(str(value("parsing", "base_url")))
                                .errorMessage
                              ? `服务地址${REMOTE_ONLY}`
                              : undefined,
                          )}
                        >
                          {member ? (
                            <ServiceChoice
                              label="解析服务来源"
                              own={ownParsing}
                              onChange={(next) => chooseOwn("parsing", next)}
                            />
                          ) : null}
                          <MemberLock locked={member && !ownParsing}>
                            <Definitions>
                              <Definition
                                term="地址"
                                description="MinerU 服务的地址。"
                              >
                                <TextField
                                  label="MinerU 服务地址"
                                  width="long"
                                  {...(ownParsing
                                    ? remoteOnly(
                                        str(value("parsing", "base_url")),
                                      )
                                    : {})}
                                  value={str(value("parsing", "base_url"))}
                                  onChange={(value) =>
                                    edit("parsing", "base_url", value || null)
                                  }
                                />
                              </Definition>
                              <Definition
                                term="连接方式"
                                description={
                                  ownParsing
                                    ? "你自己的解析服务只能是远程服务：须使用 HTTPS 并填写访问令牌。"
                                    : "本机服务使用 loopback；远程服务须使用 HTTPS 并填写访问令牌。"
                                }
                              >
                                <Select
                                  label="MinerU 连接模式"
                                  value={str(
                                    value("parsing", "connection_mode"),
                                  )}
                                  onChange={(value) =>
                                    edit(
                                      "parsing",
                                      "connection_mode",
                                      value || null,
                                    )
                                  }
                                  options={
                                    ownParsing
                                      ? [
                                          {
                                            value: "remote",
                                            label: "远程 HTTPS",
                                          },
                                        ]
                                      : [
                                          { value: "", label: "未配置" },
                                          {
                                            value: "loopback",
                                            label: "本机 loopback",
                                          },
                                          {
                                            value: "remote",
                                            label: "远程 HTTPS",
                                          },
                                        ]
                                  }
                                />
                              </Definition>
                              <Definition
                                term="模型"
                                description="MinerU 使用的解析模型名称。"
                              >
                                <TextField
                                  label="MinerU 模型"
                                  value={str(
                                    value("parsing", "model_identity"),
                                  )}
                                  onChange={(value) =>
                                    edit(
                                      "parsing",
                                      "model_identity",
                                      value || null,
                                    )
                                  }
                                />
                              </Definition>
                              <Definition
                                term="访问令牌"
                                description="远程 MinerU 要求时填写；保存后只显示“已保存”，不回显。"
                              >
                                <SecretField
                                  label="MinerU 访问令牌"
                                  saved={credentials?.mineru === true}
                                  namespace="mineru"
                                  target="mineru"
                                  baseline={str(snapshot?.revision)}
                                  onResult={onCredential}
                                />
                              </Definition>
                              {member && !savedOwn("parsing") ? null : (
                                <Definition
                                  term="连接测试"
                                  description="用已保存的配置访问解析服务。"
                                >
                                  <Probe owner="parse" />
                                </Definition>
                              )}
                            </Definitions>
                          </MemberLock>
                        </Section>
                        <MemberLock locked={member}>
                          <Section
                            title="参数"
                            note={
                              member && ownParsing ? LOCKED_NOTE : undefined
                            }
                            footer={groupFooter("params", "保存解析全文的设置")}
                          >
                            {readiness.data?.diagnostics?.some(
                              (d) => d.code === "configuration-option-removed",
                            ) ? (
                              <PageNote>
                                配置文件中仍有已删除的“每篇矫正调用上限”（
                                <code>proofread.max_calls_per_document</code>
                                ）。该项已不再生效：整理与校订在同一校验错误连续出现
                                3 次，或连续 8
                                次调用无进展时停止。可从配置文件中删除该行。
                              </PageNote>
                            ) : null}
                            <Definitions>
                              {(
                                [
                                  [
                                    "max_per_literature",
                                    "每篇标签上限",
                                    1,
                                    32,
                                    "每篇文献最多添加的标签数。调大则标签更细，但也更杂。",
                                  ],
                                  [
                                    "candidate_k",
                                    "候选检索数量",
                                    1,
                                    64,
                                    "添加标签前从词表中筛选出的候选数量。调大则不易遗漏，但每次调用更长、费用更高。",
                                  ],
                                  [
                                    "backfill_batch",
                                    "回溯批量",
                                    1,
                                    64,
                                    "补充新标签时每批处理的文献篇数。调大则完成更快，但单次失败影响的篇数也更多。",
                                  ],
                                ] as const
                              ).map(([key, label, min, max, description]) => (
                                <Definition
                                  key={key}
                                  term={label}
                                  description={`${description}（${min}–${max}）`}
                                >
                                  <NumberField
                                    live
                                    label={label}
                                    minValue={min}
                                    maxValue={max}
                                    value={Number(value("tags", key) ?? min)}
                                    onChange={(v) => edit("tags", key, v)}
                                  />
                                </Definition>
                              ))}
                              <Definition
                                term="解析方式"
                                description="部署时选定的解析流程，只读。"
                              >
                                <span className="settings-readonly">
                                  {str(value("parsing", "archive_profile")) ||
                                    "vlm-engine"}
                                </span>
                              </Definition>
                            </Definitions>
                          </Section>
                        </MemberLock>
                        {/* Reading-experience 9: the language archiving translates
                        into; set in the configuration file only. */}
                        <Section
                          title={fullTextStrings.settingsTitle}
                          description={fullTextStrings.settingsDescription}
                        >
                          <Definitions>
                            <Definition
                              term={fullTextStrings.settingsLanguage}
                              description={fullTextStrings.settingsLanguageHelp}
                            >
                              <span className="settings-readonly">
                                {translationLanguageName(
                                  str(
                                    draft.translation &&
                                      typeof draft.translation === "object"
                                      ? value("translation", "target_language")
                                      : null,
                                  ) || "zh-Hans",
                                )}
                              </span>
                            </Definition>
                          </Definitions>
                        </Section>
                      </>
                    )}
                    {section === "paths" && (
                      <Section
                        title="文献库文件"
                        description="改动须重启服务后生效；已有文件不会移动。"
                        note={locked ? LOCKED_NOTE : undefined}
                        footer={saveButton(["paths"], "保存文献库位置")}
                      >
                        <Definitions>
                          <Definition
                            term="文献库文件"
                            description="保存书目、文件夹与任务记录的数据库文件。"
                            value={pathValue(
                              api.workspace.catalog,
                              "数据库路径",
                            )}
                          >
                            <TextField
                              label="文献库文件"
                              width="long"
                              value={str(value("paths", "catalog_path"))}
                              onChange={(value) =>
                                edit("paths", "catalog_path", value || null)
                              }
                            />
                          </Definition>
                          <Definition
                            term="文件存放位置"
                            description="PDF、解析材料与全文存放的目录。"
                            value={pathValue(
                              api.workspace.artifacts,
                              "文件存放位置",
                            )}
                          >
                            <TextField
                              label="文件存放位置"
                              width="long"
                              value={str(value("paths", "artifact_root"))}
                              onChange={(value) =>
                                edit("paths", "artifact_root", value || null)
                              }
                            />
                          </Definition>
                        </Definitions>
                      </Section>
                    )}
                    {section === "network" && savedConfiguration && (
                      <NetworkSettings
                        configuration={draft}
                        saved={savedConfiguration}
                        authentication={
                          readiness.data?.network?.proxy_authentication === true
                        }
                        baseline={str(snapshot?.revision)}
                        proxyAction={saveButton(
                          [networkMarks.proxy],
                          "保存代理",
                          () => saveNetwork("proxy"),
                        )}
                        routesAction={saveButton(
                          [networkMarks.via_proxy],
                          "保存代理范围",
                          () => saveNetwork("via_proxy"),
                        )}
                        onProxy={(proxy) => editNetwork("proxy", proxy)}
                        onRoutes={(routes) => editNetwork("via_proxy", routes)}
                        onCredential={onCredential}
                      />
                    )}
                    {section === "status" && (
                      <Section
                        title="运行状态"
                        action={
                          <Button onPress={() => void readiness.refetch()}>
                            刷新状态
                          </Button>
                        }
                      >
                        <p
                          className="settings-runtime"
                          data-state={runtimeNote.state}
                        >
                          {runtimeNote.message}
                        </p>
                        {readiness.isError ? (
                          <ErrorNotice
                            message="状态读取失败，已保存配置保持不变。"
                            onRetry={() => void readiness.refetch()}
                          />
                        ) : (
                          <Definitions>
                            {readiness.data?.items.map((item) => (
                              <Definition
                                key={`${item.owner}/${item.target}`}
                                term={`${item.owner} / ${item.target}`}
                                description={item.next_action}
                              >
                                <span className="settings-readonly">
                                  {item.state}
                                </span>
                              </Definition>
                            ))}
                          </Definitions>
                        )}
                      </Section>
                    )}
                  </>
                )
              )}
            </fieldset>
          </SettingsLocked.Provider>
          <p role={publish.isError ? "alert" : "status"}>{message}</p>
          {snapshot &&
          section !== "appearance" &&
          section !== ACCOUNT_SECTION.id ? (
            <TechDetails>
              <p>
                配置版本：<code>{str(snapshot.revision)}</code>
              </p>
            </TechDetails>
          ) : null}
          {api.kind === "workspace" ? (
            // The signed-in browsers belong to no section: the page's last part.
            <SignedInBrowsers />
          ) : null}
        </div>
      </div>
      <Dialog
        title="保留未保存的修改？"
        isOpen={leaveConfirm}
        onOpenChange={(open) => {
          if (!open) decideLeave(false);
        }}
        footer={
          <>
            <Button onPress={() => decideLeave(false)}>继续编辑</Button>
            <Button variant="danger" onPress={() => decideLeave(true)}>
              放弃并离开
            </Button>
          </>
        }
      >
        <p>当前设置中有未保存的修改。切换到其他页面将丢弃上述修改。</p>
      </Dialog>
      <Dialog
        title="重新读取配置"
        isOpen={refreshConfirm}
        onOpenChange={setRefreshConfirm}
        footer={
          <>
            <Button onPress={() => setRefreshConfirm(false)}>保留草稿</Button>
            <Button variant="primary" onPress={() => void refresh()}>
              读取保存值
            </Button>
          </>
        }
      >
        <p>当前未保存的修改将被保存值替换。</p>
      </Dialog>
      <Dialog
        title="切回统一配置？"
        isOpen={resetAsk !== null}
        onOpenChange={(open) => {
          if (!open && !resetOwn.isPending) setResetAsk(null);
        }}
        footer={
          <>
            <Button onPress={() => setResetAsk(null)}>取消</Button>
            <Button
              variant="danger"
              isPending={resetOwn.isPending}
              onPress={() => {
                if (resetAsk) resetOwn.mutate(resetAsk);
              }}
            >
              切回统一配置
            </Button>
          </>
        }
      >
        <p>将删除你自己的这一类服务，含密钥。</p>
        {resetOwn.isError ? (
          <ErrorNotice
            message={
              resetOwn.error instanceof ApiError &&
              resetOwn.error.code === "configuration-apply-busy"
                ? "正在应用配置，完成后再切回统一配置。"
                : `切回统一配置未完成：${errorMessage(resetOwn.error)}`
            }
          />
        ) : null}
      </Dialog>
    </section>
  );
}
function Appearance() {
  const shell = useShell(),
    motion = useMotionPreference();
  // The same one value as the reader's scale (reading-experience 4.5).
  const font = String(
      useSyncExternalStore(
        readingFont.subscribe,
        readingFont.get,
        readingFont.get,
      ),
    ),
    // The same one line length as the reader's “排版 → 行宽” (plan 25 block 30).
    lines = useSyncExternalStore(
      readingLayout.subscribe,
      readingLayout.get,
      readingLayout.get,
    );
  return (
    <Section
      title="外观与阅读"
      description="偏好保存在当前浏览器，不会更改文献库内容。"
    >
      <Definitions>
        <Definition term="主题">
          <ThemePicker />
        </Definition>
        {shell.theme === "system" ? (
          <>
            <Definition term="日间" description="系统为浅色时。">
              <ThemeTimeSelect time="day" />
            </Definition>
            <Definition term="夜间" description="系统为深色时。">
              <ThemeTimeSelect time="night" />
            </Definition>
          </>
        ) : null}
        <Definition term="默认阅读字号" description="阅读页可临时调整。">
          <Select
            label="默认阅读字号"
            value={font}
            onChange={(value) => readingFont.set(Number(value), "now")}
            options={Array.from(
              { length: TEXT_SCALE.max - TEXT_SCALE.min + 1 },
              (_, index) => TEXT_SCALE.min + index,
            ).map((value) => ({
              value: String(value),
              label: `${value} px`,
            }))}
          />
        </Definition>
        <Definition term="阅读行宽">
          <Select
            label="阅读行宽"
            value={lines.measure}
            onChange={(value) =>
              readingLayout.set({ measure: value as Measure })
            }
            options={(Object.keys(MEASURE_LABELS) as Measure[]).map(
              (value) => ({ value, label: MEASURE_LABELS[value] }),
            )}
          />
        </Definition>
        <Definition term="动效" description="系统的“减少动效”设置同样生效。">
          <Select
            label="动效"
            value={motion.preference}
            onChange={(value) => {
              const choice =
                value === "reduced"
                  ? "reduced"
                  : value === "full"
                    ? "full"
                    : "system";
              motion.setPreference(choice);
              preferences.write("sciretriever:motion:v1", choice);
            }}
            options={[
              { value: "system", label: "跟随系统" },
              { value: "reduced", label: "减少动效" },
              { value: "full", label: "完整动效" },
            ]}
          />
        </Definition>
      </Definitions>
    </Section>
  );
}
function Probe({
  owner,
  target = null,
  image = false,
}: {
  owner: string;
  target?: string | null;
  image?: boolean;
}) {
  const api = useApi();
  const probe = useMutation({
    mutationFn: () =>
      api.request("/api/configuration/probe", { owner, target, image }),
  });
  return (
    <div className="configuration-probe">
      <Button
        variant="process"
        confirm={{
          title: "测试连接",
          description:
            "会使用当前已保存的配置和凭据访问外部服务，可能消耗模型额度。尚未保存的草稿不会参与测试。",
          confirmLabel: "测试",
        }}
        isPending={probe.isPending}
        onPress={() => probe.mutate()}
      >
        测试 {target ?? (owner === "parse" ? "解析服务" : "浏览器模型")}
      </Button>
      {probe.isError && (
        <p role="alert">
          测试未完成：{errorMessage(probe.error)}。配置未改变。
        </p>
      )}
      {probe.data && <ProbeResult value={probe.data.result} />}
    </div>
  );
}
function ProbeResult({ value }: { value: unknown }) {
  const result = record(value, "probe"),
    outcome = str(result.outcome),
    reason = str(result.reason);
  return (
    <p role="status" data-outcome={outcome}>
      {outcome === "passed"
        ? result.egress === "proxy"
          ? "测试通过，经代理连接正常。"
          : "测试通过，连接正常。"
        : `测试结果：${probeOutcomes[outcome] ?? outcome}。${reason ? probeReason(reason) : ""}`}
    </p>
  );
}
const probeOutcomes: Readonly<Record<string, string>> = {
  failed: "失败",
  blocked: "未执行",
  skipped: "已跳过",
  unavailable: "不可用",
};
