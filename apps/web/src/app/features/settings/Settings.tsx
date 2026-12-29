import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  parseConfigurationReadiness,
  SHARED_VIEW_SETTINGS_SECTIONS,
} from "@sciretriever/contracts";
import { ErrorNotice, PageHeader, Select } from "../../components/index.js";
import { ApiError } from "../../data/api.js";
import { useApi } from "../../data/query.js";
import { pacedInterval } from "../../data/polling.js";
import { navigate, useUrlState } from "../../data/url.js";
import { useSlide } from "../../motion/templates.js";
import { record, type JsonRecord } from "../../data/wire.js";
import { errorMessage } from "../../strings.js";
import { ApplyConfiguration } from "../sources/ApplyConfiguration.js";
import {
  SECTION_LABELS,
  settingsGroups,
  sharesWithMembers,
  settingsSection,
  type SettingsGroup,
  type SettingsSection,
} from "./sections.js";
import { useAccount } from "../../data/accounts.js";
import { AccountSettings } from "./Account.js";
import { NetworkSettings } from "./Network.js";
import { AgentAccess } from "./Agents.js";
import { useSharedViewPart } from "../../data/shared-view.js";
import { sourceDirectoryKey } from "../sources/SourceDirectory.js";
import { Appearance } from "./Appearance.js";
import { MembersSettings } from "./Members.js";
import { AcquireSettings } from "./Acquire.js";
import { FullTextSettings } from "./FullText.js";
import { ModelSettings } from "./Models.js";
import { SystemSettings, SystemWithoutConfiguration } from "./System.js";
import {
  SettingsConfigurationContext,
  fieldAt,
  withField,
  type FieldChange,
  type SettingsConfiguration,
} from "./configuration.js";
import "./settings.css";

/**
 * The section list down the left (page specs “设置 → 结构”): group names
 * hang at the left edge, quiet and not pressable; the sections are indented
 * under them. The current one is a soft patch that slides to a new choice
 * (滑块). On a narrow screen a menu under the page header takes its place.
 */
function SettingsNavigation({
  groups,
  section,
  onChange,
}: {
  groups: SettingsGroup[];
  section: string;
  onChange: (section: string) => void;
}) {
  const root = useRef<HTMLElement>(null);
  useSlide(root, ".settings-nav-indicator", section);
  return (
    <nav className="settings-navigation" aria-label="设置分区" ref={root}>
      <div className="settings-nav-groups">
        {groups.map((group) => (
          <div
            key={group.label}
            className="settings-nav-group"
            role="group"
            aria-label={group.label}
          >
            <span className="settings-nav-label" aria-hidden="true">
              {group.label}
            </span>
            {group.items.map((item) => (
              <a
                key={item.id}
                className="settings-nav-item"
                href={`?view=set&setting=${item.id}`}
                aria-current={item.id === section ? "page" : undefined}
                onClick={(event) => {
                  if (
                    event.metaKey ||
                    event.ctrlKey ||
                    event.shiftKey ||
                    event.button !== 0
                  )
                    return;
                  event.preventDefault();
                  onChange(item.id);
                }}
              >
                {item.id === section ? (
                  <span className="settings-nav-indicator" aria-hidden="true" />
                ) : null}
                <span className="settings-nav-text">{item.label}</span>
              </a>
            ))}
          </div>
        ))}
      </div>
      <div className="settings-navigation-narrow">
        <Select
          label="设置分区"
          value={section}
          onChange={onChange}
          options={groups.flatMap((group) =>
            group.items.map((item) => ({
              value: item.id,
              label: `${group.label} · ${SECTION_LABELS[item.id]}`,
            })),
          )}
        />
      </div>
    </nav>
  );
}

/**
 * The parts of the running service. Where the parsing service's state is
 * shown it is read again while the page is open: it is the state of now.
 */
function useReadiness(section: SettingsSection) {
  const api = useApi();
  return useQuery({
    queryKey: ["configuration", "status"],
    queryFn: async ({ signal }) =>
      parseConfigurationReadiness(
        (await api.read("/api/configuration/status", signal)).status,
      ),
    enabled: api.kind === "workspace",
    retry: false,
    refetchInterval: (query) =>
      pacedInterval(
        query,
        section === "system" || section === "fulltext" ? 10_000 : false,
      ),
  });
}

/**
 * “设置” (page specs): every setting is saved where it is changed — a menu,
 * switch or number at once, a row's editor with its 保存 — so the page
 * keeps no draft of its own; it holds the saved configuration and what the
 * running service said with it.
 */
export default function Settings() {
  const api = useApi(),
    queries = useQueryClient(),
    route = useUrlState();
  // A service with accounts (page specs “设置 → 账号”): 账号 first; a
  // member changes their own layer only.
  const me = useAccount().data ?? null;
  const member = me?.role === "member";
  const groups = settingsGroups({ workspace: api.kind === "workspace", me });
  const offered = groups.flatMap((group) => group.items.map((item) => item.id));
  // Addresses of the earlier sections (`setting=sources`, `advanced`, …)
  // land on their new homes; 账号 comes first.
  const asked =
    route.parameters.get("setting") ?? route.parameters.get("section");
  const section = settingsSection(asked, offered) as SettingsSection;
  const setSection = (next: string) =>
    navigate({ setting: next }, { replace: true, force: true });
  const [snapshot, setSnapshot] = useState<JsonRecord | null>(null),
    [runtime, setRuntime] = useState<JsonRecord>({}),
    [message, setMessage] = useState("");
  // 共同视野: the section's id only, never a value being filled in.
  useSharedViewPart(
    "settings",
    () =>
      SHARED_VIEW_SETTINGS_SECTIONS.find(
        (id) => id === (section === "system" ? "advanced" : section),
      ) ?? null,
    section,
  );
  const read = useQuery({
    queryKey: ["configuration", "read"],
    queryFn: ({ signal }) => api.read("/api/configuration/read", signal),
    enabled:
      api.kind === "workspace" &&
      section !== "appearance" &&
      section !== "account" &&
      section !== "agents",
    retry: false,
  });
  const readiness = useReadiness(section);
  const accept = (value: JsonRecord) => {
    setSnapshot(record(value.snapshot, "snapshot"));
    setRuntime(value);
  };
  useEffect(() => {
    if (read.data) accept(read.data);
  }, [read.data, read.dataUpdatedAt]);
  /**
   * Saves a few fields at once (page specs “设置 → 保存”): menus, switches
   * and numbers as they change, a row's editor with its 保存. Saves queue
   * one after another, each against the revision the last one left; the
   * rest of the configuration keeps its saved value.
   */
  const latest = useRef(snapshot);
  useLayoutEffect(() => {
    latest.current = snapshot;
  }, [snapshot]);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const saveFields = useCallback(
    (changes: readonly FieldChange[]) => {
      const run = queue.current.then(async () => {
        const base = latest.current;
        if (!base) throw new Error("当前配置尚未读取，请刷新后重试。");
        const sections = [...new Set(changes.map(([name]) => name))];
        const conflict = (error: unknown) =>
          error instanceof ApiError && error.code === "configuration-conflict";
        const publishOn = (snapshot: JsonRecord) => {
          let configuration = structuredClone(
            record(snapshot.configuration, "saved configuration"),
          );
          for (const [name, key, value] of changes)
            configuration = withField(configuration, name, key, value);
          return api.request("/api/configuration/publish-json", {
            configuration,
            baseline: snapshot.revision,
            sections,
          });
        };
        let result: JsonRecord;
        try {
          try {
            result = await publishOn(base);
          } catch (error) {
            if (!conflict(error)) throw error;
            // Saved elsewhere meanwhile (the source directory saves on its
            // own): go on over the newer revision only when none of these
            // fields moved there; otherwise refuse, as before.
            const fresh = record(
                (await api.read("/api/configuration/read")).snapshot,
                "snapshot",
              ),
              before = record(base.configuration, "saved configuration"),
              after = record(fresh.configuration, "saved configuration");
            if (
              changes.some(
                ([name, key]) =>
                  JSON.stringify(fieldAt(before, name, key)) !==
                  JSON.stringify(fieldAt(after, name, key)),
              )
            )
              throw error;
            result = await publishOn(fresh);
          }
        } catch (error) {
          throw new Error(
            conflict(error)
              ? "配置已被其他操作修改，请重新读取配置后再改。"
              : `未保存：${errorMessage(error)}`,
          );
        }
        const saved = record(result.snapshot, "snapshot");
        // A reading that began before would put the values of then back.
        await queries.cancelQueries({ queryKey: ["configuration", "read"] });
        latest.current = saved;
        setSnapshot(saved);
        setRuntime(result);
        void queries.invalidateQueries({ queryKey: sourceDirectoryKey });
        void queries.invalidateQueries({
          queryKey: ["configuration", "status"],
        });
        void queries.invalidateQueries({
          queryKey: ["configuration", "apply"],
        });
      });
      queue.current = run.catch(() => {});
      return run;
    },
    [api, queries],
  );
  const savedConfiguration = snapshot
    ? record(snapshot.configuration, "saved configuration")
    : null;
  const onCredential = (result: JsonRecord) => {
    setRuntime((current) => ({ ...current, ...result }));
    void queries.invalidateQueries({ queryKey: ["configuration"] });
  };
  const refresh = async () => {
    try {
      const response = await read.refetch();
      if (response.error) throw response.error;
      await readiness.refetch();
      setMessage("已重新读取保存的配置。");
    } catch (error) {
      setMessage(`配置读取失败：${errorMessage(error)}`);
    }
  };
  const configuration: SettingsConfiguration | null =
    snapshot && savedConfiguration
      ? {
          saved: savedConfiguration,
          revision:
            typeof snapshot.revision === "string" ? snapshot.revision : "",
          runtime,
          readiness: readiness.data,
          readinessFailed: readiness.isError,
          refetchReadiness: () => void readiness.refetch(),
          saveFields,
          onCredential,
          reread: () => void read.refetch(),
          member,
          sharing: sharesWithMembers(me),
        }
      : null;
  const body = (() => {
    switch (section) {
      case "account":
        return <AccountSettings me={me} />;
      case "appearance":
        return <Appearance />;
      case "agents":
        return <AgentAccess />;
      case "members":
        return me ? (
          <MembersSettings me={me} configured={!!configuration} />
        ) : null;
      default:
        break;
    }
    if (!configuration)
      return read.isError ? (
        section === "system" ? (
          // The index rebuild works without the configuration.
          <SystemWithoutConfiguration
            error={read.error}
            onRetry={() => void refresh()}
          />
        ) : (
          <ErrorNotice message="配置读取失败，请重试。" onRetry={refresh} />
        )
      ) : (
        <p role="status" className="settings-quiet">
          正在读取配置…
        </p>
      );
    switch (section) {
      case "fulltext":
        return <FullTextSettings />;
      case "acquire":
        return <AcquireSettings />;
      case "network":
        return (
          <NetworkSettings
            authentication={
              readiness.data?.network?.proxy_authentication === true
            }
          />
        );
      case "system":
        return (
          <SystemSettings
            reloading={read.isFetching}
            onReload={() => void refresh()}
          />
        );
      default:
        return <ModelSettings />;
    }
  })();
  return (
    <section className="settings-page">
      <PageHeader
        title="设置"
        action={
          // Shown only while something saved waits for a restart; a
          // member's restarts their library alone (technical 10, 10.3).
          api.kind === "workspace" ? <ApplyConfiguration /> : undefined
        }
      />
      <div className="settings-layout">
        <SettingsNavigation
          groups={groups}
          section={section}
          onChange={setSection}
        />
        <div className="settings-content" data-section={section}>
          <SettingsConfigurationContext.Provider value={configuration}>
            {body}
          </SettingsConfigurationContext.Provider>
          {message && section === "system" ? (
            <p role="status" className="settings-quiet">
              {message}
            </p>
          ) : null}
        </div>
      </div>
    </section>
  );
}
