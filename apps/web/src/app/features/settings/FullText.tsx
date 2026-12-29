import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import {
  Button,
  ExpandRow,
  FormLine,
  FormNote,
  MenuRow,
  Radio,
  RadioGroup,
  Row,
  RowForm,
  RowSection,
  Rows,
  Switch,
  TextField,
  useRowSave,
} from "../../components/index.js";
import {
  errorMessage,
  localTime,
  shortTime,
  translationLanguageName,
} from "../../strings.js";
import { ConfigNumberRow } from "./ConfigRows.js";
import { parserState } from "./configuration-data.js";
import { field, text, useSettingsConfiguration } from "./configuration.js";
import { remoteOnly } from "./models.js";
import { Probe } from "./Probe.js";
import { SecretField } from "./SecretField.js";

const MODES: Readonly<Record<string, string>> = {
  loopback: "本机",
  remote: "远程",
};
const host = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** The parsing service fields as saved. */
function useSavedParsing() {
  const configuration = useSettingsConfiguration();
  return {
    base_url: text(field(configuration.saved, "parsing", "base_url")),
    connection_mode: text(
      field(configuration.saved, "parsing", "connection_mode"),
    ),
    model_identity: text(
      field(configuration.saved, "parsing", "model_identity"),
    ),
  };
}

/**
 * A parsing service's editor: address, connection (the administrator's
 * only; a member's own is remote), parse model and token; 测试连接 and 保存
 * bottom right. A member's save also makes it the service in use.
 */
function ParsingForm({
  own,
  onSaved,
}: {
  /** A member's own service: https only, saved as the one they use. */
  own: boolean;
  onSaved?: () => void;
}) {
  const configuration = useSettingsConfiguration();
  const saved = useSavedParsing();
  const [draft, setDraft] = useState(saved);
  const invalid = own ? remoteOnly(draft.base_url) : undefined;
  const save = useMutation({
    mutationFn: () =>
      configuration.saveFields([
        ["parsing", "base_url", draft.base_url.trim() || null],
        // The way shown is the way saved: 本机 unless 远程 was chosen.
        [
          "parsing",
          "connection_mode",
          own
            ? "remote"
            : draft.base_url.trim()
              ? draft.connection_mode || "loopback"
              : draft.connection_mode || null,
        ],
        ["parsing", "model_identity", draft.model_identity.trim() || null],
        ...(own ? [["parsing", "source", "own"] as const] : []),
      ]),
    onSuccess: () => onSaved?.(),
  });
  const changed =
    draft.base_url.trim() !== saved.base_url ||
    (!own && draft.connection_mode !== saved.connection_mode) ||
    draft.model_identity.trim() !== saved.model_identity;
  const profile =
    text(field(configuration.saved, "parsing", "archive_profile")) ||
    "vlm-engine";
  return (
    <RowForm
      label={own ? "我的解析服务" : "解析服务"}
      end={
        <>
          {saved.base_url ? (
            <Probe owner="parse" onDone={configuration.reread} />
          ) : null}
          <Button
            variant="primary"
            isPending={save.isPending}
            disabledReason={
              invalid ??
              (own && !draft.base_url.trim()
                ? "先填写地址"
                : changed
                  ? undefined
                  : "尚无改动")
            }
            onPress={() => save.mutate()}
          >
            保存
          </Button>
        </>
      }
    >
      <FormLine label="地址">
        <TextField
          label="MinerU 服务地址"
          width="long"
          value={draft.base_url}
          {...(invalid ? { errorMessage: invalid } : {})}
          onChange={(base_url) => setDraft({ ...draft, base_url })}
        />
      </FormLine>
      {own ? null : (
        <FormLine label="连接方式">
          <RadioGroup
            label="MinerU 连接模式"
            segmented
            value={draft.connection_mode || "loopback"}
            onChange={(connection_mode) =>
              setDraft({ ...draft, connection_mode })
            }
          >
            <Radio value="loopback">本机</Radio>
            <Radio value="remote">远程 HTTPS</Radio>
          </RadioGroup>
        </FormLine>
      )}
      <FormLine label="解析模型">
        <TextField
          label="MinerU 模型"
          value={draft.model_identity}
          onChange={(model_identity) => setDraft({ ...draft, model_identity })}
        />
      </FormLine>
      <FormLine label="访问令牌">
        <SecretField
          label="MinerU 访问令牌"
          saved={configuration.readiness?.credentials.mineru === true}
          namespace="mineru"
          target="mineru"
          baseline={configuration.revision}
          disabledReason={
            saved.base_url ? undefined : "先保存地址，再填写访问令牌"
          }
          onResult={configuration.onCredential}
        />
      </FormLine>
      {own ? null : (
        <FormLine label="解析方式">
          <span className="settings-mono" data-item="archive-profile">
            {profile}
          </span>
        </FormLine>
      )}
      {save.isSuccess && !changed ? (
        <FormNote tone="done" role="status">
          已保存。
        </FormNote>
      ) : null}
      {save.isError ? (
        <FormNote tone="problem" role="alert">
          {errorMessage(save.error)}
        </FormNote>
      ) : null}
    </RowForm>
  );
}

/** Whether the parsing service in use runs now, as “系统 → 运行状态” says it. */
function ParserStatus() {
  const status = parserState(useSettingsConfiguration().readiness);
  return status ? (
    <span className="settings-status" data-state={status.state}>
      {status.text}
    </span>
  ) : null;
}

/**
 * The administrator's parsing service (page specs “设置 → 全文处理”): one
 * row, its name, address and how it connects, and, with members to offer
 * it to, 向成员提供 on the right, which saves as it flips; opened, its editor.
 */
function ParsingService() {
  const configuration = useSettingsConfiguration();
  const saved = useSavedParsing();
  const [open, setOpen] = useState(false);
  const share = useRowSave();
  const [pending, setPending] = useState<boolean | undefined>(undefined);
  const shared = field(configuration.saved, "parsing", "shared") === true;
  return (
    <ExpandRow
      name="MinerU"
      item="parsing"
      open={open}
      onOpenChange={setOpen}
      save={share.state}
      error={share.error}
      body={<ParsingForm own={false} />}
    >
      {saved.base_url ? (
        <>
          <span className="settings-quiet">
            {host(saved.base_url)}
            {saved.connection_mode
              ? ` · ${MODES[saved.connection_mode] ?? saved.connection_mode}`
              : ""}
          </span>
          <ParserStatus />
        </>
      ) : (
        <span className="settings-problem">未配置</span>
      )}
      {configuration.sharing ? (
        <Switch
          aria-label="向成员提供解析服务"
          isSelected={pending ?? shared}
          onChange={(next) => {
            setPending(next);
            void share
              .run(() =>
                configuration.saveFields([["parsing", "shared", next]]),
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
 * A member's parsing service (page specs “设置 → 全文处理”): “使用的服务”
 * chooses the administrator's or their own; their own opens as a row of
 * its own below. Choosing their own before it exists opens its editor
 * instead, and saving it makes it the one in use.
 */
function MemberParsing() {
  const configuration = useSettingsConfiguration();
  const saved = useSavedParsing();
  const state = object(configuration.runtime.parsing);
  const available = state.shared_available === true;
  const desired =
    state.desired_source === "own" || state.desired_source === "shared"
      ? state.desired_source
      : saved.base_url
        ? "own"
        : "shared";
  const [wanted, setWanted] = useState<"own" | null>(null);
  const [open, setOpen] = useState(false);
  const save = useRowSave();
  const choice = wanted ?? desired;
  const test = object(state.shared_last_test);
  const tested = typeof test.tested_at === "string" ? test.tested_at : null;
  return (
    <RowSection
      title="解析服务"
      aside={
        choice === "shared" && available ? "计入本月文件解析额度" : undefined
      }
    >
      <Rows label="解析服务">
        <MenuRow
          name="使用的服务"
          item="parsing.source"
          selected={choice}
          save={save.state}
          error={save.error}
          options={[
            {
              id: "shared",
              label: "管理员提供",
              ...(available
                ? { detail: "计入本月文件解析额度" }
                : { detail: "管理员未提供", disabled: true }),
            },
            { id: "own", label: "我的服务", detail: "不计额度" },
          ]}
          onSelect={(id) => {
            if (id === "own" && !saved.base_url) {
              setWanted("own");
              setOpen(true);
              return;
            }
            setWanted(null);
            void save.run(() =>
              configuration.saveFields([["parsing", "source", id]]),
            );
          }}
        >
          {choice === "own" ? (
            <strong>我的服务</strong>
          ) : state.problem === "not-shared" || !available ? (
            <span className="settings-assignment" data-kind="fallback">
              管理员已停止提供
            </span>
          ) : (
            <>
              <strong>管理员提供</strong>
              <span className="settings-assignment-origin">
                {state.shared_connection_mode === "remote"
                  ? "MinerU · 远程"
                  : state.shared_connection_mode === "loopback"
                    ? "MinerU · 本机"
                    : "MinerU"}
              </span>
              {wanted ? null : <ParserStatus />}
            </>
          )}
        </MenuRow>
        {choice === "shared" && available ? (
          <Row name="连接测试">
            {tested ? (
              <>
                <span
                  className="settings-test-result"
                  data-outcome={test.outcome === "passed" ? "passed" : "failed"}
                >
                  {test.outcome === "passed" ? "通过" : "未通过"}
                </span>
                <span className="settings-quiet" title={localTime(tested)}>
                  管理员测试于 {shortTime(tested)}
                </span>
              </>
            ) : (
              <span className="settings-quiet">管理员尚未测试</span>
            )}
          </Row>
        ) : null}
        {choice === "own" ? (
          <ExpandRow
            name="我的解析服务"
            item="parsing.own"
            open={open}
            onOpenChange={setOpen}
            body={<ParsingForm own onSaved={() => setWanted(null)} />}
          >
            {saved.base_url ? (
              <>
                <span className="settings-quiet">{host(saved.base_url)}</span>
                {wanted ? null : <ParserStatus />}
              </>
            ) : (
              <span className="settings-problem">未配置</span>
            )}
          </ExpandRow>
        ) : null}
      </Rows>
    </RowSection>
  );
}

/**
 * “设置 → 全文处理” (page specs): 解析服务, 译文 and, for an administrator,
 * 文献标注's numbers, which save as they change.
 */
export function FullTextSettings() {
  const configuration = useSettingsConfiguration();
  const member = configuration.member;
  const language =
    text(field(configuration.saved, "translation", "target_language")) ||
    "zh-Hans";
  return (
    <>
      {member ? (
        <MemberParsing />
      ) : (
        <RowSection title="解析服务">
          <Rows>
            <ParsingService />
          </Rows>
        </RowSection>
      )}
      <RowSection title="译文">
        <Rows>
          <Row name="译文语言">
            <strong>{translationLanguageName(language)}</strong>
          </Row>
        </Rows>
      </RowSection>
      {member ? null : (
        <RowSection title="文献标注">
          <Rows>
            <ConfigNumberRow
              name="每篇标签上限"
              section="tags"
              keyName="max_per_literature"
              min={1}
              max={32}
              fallback={8}
            />
            <ConfigNumberRow
              name="候选标签数量"
              hint="每个主题交给模型挑选的候选标签数"
              section="tags"
              keyName="candidate_k"
              min={1}
              max={64}
              fallback={24}
            />
            <ConfigNumberRow
              name="补标批量"
              hint="为已有文献补标签时每批的篇数"
              section="tags"
              keyName="backfill_batch"
              min={1}
              max={64}
              fallback={16}
            />
          </Rows>
        </RowSection>
      )}
    </>
  );
}
