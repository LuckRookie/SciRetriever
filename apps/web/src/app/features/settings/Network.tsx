import { useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { LITERATURE_SOURCE_IDS } from "@sciretriever/contracts";
import {
  Button,
  ExpandRow,
  FormLine,
  FormNote,
  Row,
  RowForm,
  RowSection,
  Rows,
  Switch,
  TextField,
  useRowSave,
} from "../../components/index.js";
import { useApi } from "../../data/query.js";
import { record, type JsonRecord } from "../../data/wire.js";
import { sourceName } from "../../data/acquisition-wording.js";
import {
  readSourceDirectory,
  sourceDirectoryKey,
} from "../sources/SourceDirectory.js";
import { errorMessage, probeReason } from "../../strings.js";
import { useSettingsConfiguration } from "./configuration.js";

export interface NetworkRoutes {
  sources: string[];
  doi_resolution: boolean;
  providers: string[];
  mineru: boolean;
  browser: boolean;
}
export const noRoutes: NetworkRoutes = {
  sources: [],
  doi_resolution: false,
  providers: [],
  mineru: false,
  browser: false,
};
/** The network part of a configuration, with the defaults the owner applies. */
export function networkOf(configuration: JsonRecord | null | undefined) {
  const network = configuration?.network
      ? record(configuration.network, "network")
      : {},
    routes = network.via_proxy ? record(network.via_proxy, "via_proxy") : {};
  return {
    proxy: typeof network.proxy === "string" ? network.proxy : null,
    via_proxy: {
      ...noRoutes,
      ...(routes as Partial<NetworkRoutes>),
    },
  };
}
/**
 * Services on this machine or the local network always connect directly, so
 * they are not offered. Hostnames that only resolve to a private address are
 * caught when the configuration is saved.
 */
export function isLocalService(url: unknown) {
  if (typeof url !== "string" || !url) return true;
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  } catch {
    return true;
  }
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host === "::1" ||
    /^(127|10)\./u.test(host) ||
    /^192\.168\./u.test(host) ||
    /^169\.254\./u.test(host) ||
    /^172\.(1[6-9]|2[0-9]|3[01])\./u.test(host) ||
    /^f[cd][0-9a-f]{2}:/u.test(host) ||
    /^fe80:/u.test(host)
  );
}
const PROXY_FORM = /^http:\/\/[^\s/:@]+:\d{1,5}\/?$/u;

/** 代理地址, opened in place: the address and 保存 (or 清除). */
function ProxyAddress({ saved }: { saved: string | null }) {
  const configuration = useSettingsConfiguration();
  const [open, setOpen] = useState(false),
    [value, setValue] = useState(saved ?? "");
  const save = useMutation({
    mutationFn: (proxy: string | null) =>
      configuration.saveFields([["network", "proxy", proxy]]),
    onSuccess: () => setOpen(false),
  });
  const typed = value.trim();
  const valid = PROXY_FORM.test(typed);
  return (
    <ExpandRow
      name="代理地址"
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setValue(saved ?? "");
        save.reset();
      }}
      body={
        <RowForm
          label="代理地址"
          start={
            saved ? (
              <Button
                variant="text"
                isPending={save.isPending && save.variables === null}
                confirm={{
                  title: "清除代理地址？",
                  description: "清除后所有服务直接连接。",
                  confirmLabel: "清除",
                }}
                onPress={() => save.mutate(null)}
              >
                清除
              </Button>
            ) : null
          }
          end={
            <Button
              variant="primary"
              isPending={save.isPending && save.variables !== null}
              disabledReason={
                !valid
                  ? "填写 http://主机:端口"
                  : typed === saved
                    ? "尚无改动"
                    : undefined
              }
              onPress={() => save.mutate(typed)}
            >
              保存
            </Button>
          }
        >
          <FormLine label="地址">
            <TextField
              label="代理地址"
              width="long"
              placeholder="http://127.0.0.1:7890"
              value={value}
              onChange={setValue}
              {...(typed && !valid
                ? { errorMessage: "只接受 http://主机:端口" }
                : {})}
            />
          </FormLine>
          {save.isError ? (
            <FormNote tone="problem" role="alert">
              {errorMessage(save.error)}
            </FormNote>
          ) : null}
        </RowForm>
      }
    >
      {saved ? (
        <code className="settings-mono">
          <bdi>{saved}</bdi>
        </code>
      ) : (
        "未填写"
      )}
    </ExpandRow>
  );
}

/** 测试代理: the saved address only, no question first; the result beside it. */
function ProxyTest({ configured }: { configured: boolean }) {
  const api = useApi();
  const probe = useMutation({
    mutationFn: () =>
      api.request("/api/configuration/probe", {
        owner: "proxy",
        target: null,
        image: false,
      }),
  });
  const result = probe.data ? record(probe.data.result, "probe") : null,
    execution = result?.execution
      ? record(result.execution, "execution")
      : null,
    reason = typeof result?.reason === "string" ? result.reason : "";
  return (
    <Row
      name="连接测试"
      error={probe.isError ? `测试未完成：${errorMessage(probe.error)}` : ""}
    >
      {result ? (
        <span
          role="status"
          className="settings-test-result"
          data-outcome={String(result.outcome)}
          // Page specs “网络”: hovering “错误” gives the raw cause; whoever
          // sets the proxy changes it by that.
          {...(result.outcome !== "passed" && reason
            ? {
                title: probeReason(reason).includes(reason)
                  ? probeReason(reason)
                  : `${probeReason(reason)}（${reason}）`,
              }
            : {})}
        >
          {result.outcome === "passed"
            ? `已连通 · ${Number(execution?.elapsed_ms ?? 0)} ms`
            : "错误"}
        </span>
      ) : null}
      <Button
        variant="text"
        aria-label="测试代理"
        disabledReason={configured ? undefined : "先保存代理地址"}
        isPending={probe.isPending}
        onPress={() => probe.mutate()}
      >
        测试
      </Button>
    </Row>
  );
}

/** 认证: “已配置” or “未配置”; opened, a user name and password, never shown back. */
function ProxyAuthentication({ configured }: { configured: boolean }) {
  const api = useApi(),
    configuration = useSettingsConfiguration();
  const [open, setOpen] = useState(false),
    [user, setUser] = useState(""),
    [message, setMessage] = useState<{ text: string; problem?: boolean }>({
      text: "",
    });
  const secret = useRef<HTMLInputElement>(null);
  const submit = async (edit: JsonRecord) => {
    try {
      configuration.onCredential(
        await api.request("/api/configuration/credential", {
          edit,
          baseline: configuration.revision,
        }),
      );
      return true;
    } catch (error) {
      setMessage({ text: `认证未保存：${errorMessage(error)}`, problem: true });
      return false;
    }
  };
  const save = async () => {
    const password = secret.current?.value ?? "";
    if (secret.current) secret.current.value = "";
    if (!user.trim() || !password) {
      setMessage({ text: "请填写用户名和密码。", problem: true });
      return;
    }
    if (user.includes(":")) {
      setMessage({ text: "用户名不能包含冒号。", problem: true });
      return;
    }
    if (
      await submit({
        namespace: "proxy",
        target: "proxy",
        kind: "set",
        value: `${user.trim()}:${password}`,
      })
    ) {
      setUser("");
      setOpen(false);
      setMessage({ text: "" });
    }
  };
  return (
    <ExpandRow
      name="认证"
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setUser("");
        setMessage({ text: "" });
      }}
      body={
        <RowForm
          label="代理认证"
          start={
            configured ? (
              <Button
                variant="text"
                confirm={{
                  title: "清除代理认证",
                  description: "清除后，下一次连接代理时不再发送用户名和密码。",
                  confirmLabel: "清除",
                }}
                onPress={async () => {
                  if (
                    await submit({
                      namespace: "proxy",
                      target: "proxy",
                      kind: "remove",
                    })
                  )
                    setOpen(false);
                }}
              >
                清除
              </Button>
            ) : null
          }
          end={
            <Button variant="primary" onPress={save}>
              保存
            </Button>
          }
        >
          <FormLine label="用户名">
            <TextField
              label="代理用户名"
              autoComplete="off"
              value={user}
              onChange={setUser}
            />
          </FormLine>
          <FormLine label="密码">
            <span className="credential-field">
              <input
                ref={secret}
                className="ui-input"
                aria-label="代理密码"
                type="password"
                autoComplete="new-password"
              />
            </span>
          </FormLine>
          {message.text ? (
            <FormNote
              tone={message.problem ? "problem" : undefined}
              role={message.problem ? "alert" : "status"}
            >
              {message.text}
            </FormNote>
          ) : null}
        </RowForm>
      }
    >
      {configured ? "已配置" : "未配置"}
    </ExpandRow>
  );
}

/** A switch inside an opened route row: one requester. */
function RouteSwitch({
  name,
  on,
  onChange,
}: {
  name: string;
  on: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <div className="settings-route">
      <span>{name}</span>
      <Switch aria-label={name} isSelected={on} onChange={onChange} />
    </div>
  );
}

/**
 * “设置 → 网络” (page specs; ADR 0056): 代理 and 使用代理的服务. The address and its
 * authentication are edited in their rows; a requester's switch saves as
 * it flips. Services on this machine or the local network are not listed:
 * they always connect directly.
 */
export function NetworkSettings({
  authentication,
}: {
  authentication: boolean;
}) {
  const api = useApi(),
    configuration = useSettingsConfiguration();
  const directory = useQuery({
    queryKey: sourceDirectoryKey,
    queryFn: ({ signal }) => readSourceDirectory(api, signal),
    retry: false,
  });
  const name = (source: string) =>
    directory.data?.rows.find((row) => row.source === source)?.name ??
    sourceName(source);
  const saved = networkOf(configuration.saved);
  const [routes, setRoutes] = useState<NetworkRoutes | null>(null);
  const shown = routes ?? saved.via_proxy;
  const [open, setOpen] = useState<"sources" | "providers" | null>(null);
  const sourcesSave = useRowSave(),
    providersSave = useRowSave(),
    mineruSave = useRowSave(),
    browserSave = useRowSave();
  const change = (next: NetworkRoutes, row: ReturnType<typeof useRowSave>) => {
    setRoutes(next);
    void row
      .run(() => configuration.saveFields([["network", "via_proxy", next]]))
      .then(() => setRoutes(null));
  };
  const providers = Object.entries(
    record(configuration.saved.providers ?? {}, "providers"),
  )
    .filter(([, value]) => !isLocalService(record(value, "provider").base_url))
    .map(([provider]) => provider);
  const parsing = record(configuration.saved.parsing ?? {}, "parsing"),
    mineru =
      parsing.connection_mode === "remote" && !isLocalService(parsing.base_url);
  const toggle = (list: string[], item: string, on: boolean) =>
    on
      ? [...list.filter((n) => n !== item), item]
      : list.filter((n) => n !== item);
  const listed = (items: string[], all: number) =>
    !items.length
      ? "全部直连"
      : items.length === all
        ? "全部经代理"
        : items.length <= 2
          ? items.join("、")
          : `${items.slice(0, 2).join("、")} 等 ${items.length} 个`;
  const sources = [
    ...shown.sources.map(name),
    ...(shown.doi_resolution ? ["DOI 解析"] : []),
  ];
  return (
    <>
      <RowSection title="代理">
        <Rows>
          <ProxyAddress saved={saved.proxy} />
          <ProxyTest configured={!!saved.proxy} />
          {saved.proxy ? (
            <ProxyAuthentication configured={authentication} />
          ) : null}
        </Rows>
      </RowSection>
      <RowSection title="使用代理的服务">
        {saved.proxy ? (
          <Rows>
            <ExpandRow
              name="文献来源"
              save={sourcesSave.state}
              error={sourcesSave.error}
              open={open === "sources"}
              onOpenChange={(next) => setOpen(next ? "sources" : null)}
              body={
                <div className="settings-routes-list">
                  {LITERATURE_SOURCE_IDS.map((source) => (
                    <RouteSwitch
                      key={source}
                      name={name(source)}
                      on={shown.sources.includes(source)}
                      onChange={(on) =>
                        change(
                          {
                            ...shown,
                            sources: toggle(shown.sources, source, on),
                          },
                          sourcesSave,
                        )
                      }
                    />
                  ))}
                  <RouteSwitch
                    name="DOI 解析"
                    on={shown.doi_resolution}
                    onChange={(on) =>
                      change({ ...shown, doi_resolution: on }, sourcesSave)
                    }
                  />
                </div>
              }
            >
              {listed(sources, LITERATURE_SOURCE_IDS.length + 1)}
            </ExpandRow>
            {providers.length ? (
              <ExpandRow
                name="模型服务"
                save={providersSave.state}
                error={providersSave.error}
                open={open === "providers"}
                onOpenChange={(next) => setOpen(next ? "providers" : null)}
                body={
                  <div className="settings-routes-list">
                    {providers.map((provider) => (
                      <RouteSwitch
                        key={provider}
                        name={provider}
                        on={shown.providers.includes(provider)}
                        onChange={(on) =>
                          change(
                            {
                              ...shown,
                              providers: toggle(shown.providers, provider, on),
                            },
                            providersSave,
                          )
                        }
                      />
                    ))}
                  </div>
                }
              >
                {listed(
                  shown.providers.filter((p) => providers.includes(p)),
                  providers.length,
                )}
              </ExpandRow>
            ) : null}
            {mineru ? (
              <Row
                name="解析服务"
                save={mineruSave.state}
                error={mineruSave.error}
              >
                <Switch
                  aria-label="解析服务使用代理"
                  isSelected={shown.mineru}
                  onChange={(on) =>
                    change({ ...shown, mineru: on }, mineruSave)
                  }
                />
              </Row>
            ) : null}
            <Row
              name="浏览器"
              save={browserSave.state}
              error={browserSave.error}
            >
              <Switch
                aria-label="浏览器使用代理"
                isSelected={shown.browser}
                onChange={(on) =>
                  change({ ...shown, browser: on }, browserSave)
                }
              />
            </Row>
          </Rows>
        ) : (
          <p className="settings-quiet">先填写并保存代理地址</p>
        )}
      </RowSection>
    </>
  );
}
