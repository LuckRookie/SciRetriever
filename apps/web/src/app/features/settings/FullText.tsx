import { useState, type ReactNode } from "react";
import { useMutation } from "@tanstack/react-query";
import {
  Button,
  ExpandRow,
  FormLine,
  FormNote,
  Radio,
  RadioGroup,
  Row,
  RowForm,
  RowSection,
  Rows,
  TextField,
} from "../../components/index.js";
import { errorMessage, translationLanguageName } from "../../strings.js";
import { ConfigNumberRow } from "./ConfigRows.js";
import { field, text, useSettingsConfiguration } from "./configuration.js";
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

/**
 * The administrator's parsing service (page specs “设置 → 全文处理”): one
 * row, name, address and how it connects; opened, its address, connection,
 * model and token, 测试连接 and 保存.
 */
function ParsingService() {
  const configuration = useSettingsConfiguration();
  const saved = {
    base_url: text(field(configuration.saved, "parsing", "base_url")),
    connection_mode: text(
      field(configuration.saved, "parsing", "connection_mode"),
    ),
    model_identity: text(
      field(configuration.saved, "parsing", "model_identity"),
    ),
  };
  const [open, setOpen] = useState(false),
    [draft, setDraft] = useState(saved);
  const save = useMutation({
    mutationFn: () =>
      configuration.saveFields([
        ["parsing", "base_url", draft.base_url.trim() || null],
        // The way shown is the way saved: 本机 unless 远程 was chosen.
        [
          "parsing",
          "connection_mode",
          draft.base_url.trim()
            ? draft.connection_mode || "loopback"
            : draft.connection_mode || null,
        ],
        ["parsing", "model_identity", draft.model_identity.trim() || null],
      ]),
  });
  const changed =
    draft.base_url.trim() !== saved.base_url ||
    draft.connection_mode !== saved.connection_mode ||
    draft.model_identity.trim() !== saved.model_identity;
  const profile =
    text(field(configuration.saved, "parsing", "archive_profile")) ||
    "vlm-engine";
  return (
    <ExpandRow
      name="MinerU"
      item="parsing"
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setDraft(saved);
        save.reset();
      }}
      body={
        <RowForm
          label="解析服务"
          end={
            <>
              <Probe owner="parse" />
              <Button
                variant="primary"
                isPending={save.isPending}
                disabledReason={changed ? undefined : "尚无改动"}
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
              onChange={(base_url) => setDraft({ ...draft, base_url })}
            />
          </FormLine>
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
          <FormLine label="解析模型">
            <TextField
              label="MinerU 模型"
              value={draft.model_identity}
              onChange={(model_identity) =>
                setDraft({ ...draft, model_identity })
              }
            />
          </FormLine>
          <FormLine label="访问令牌">
            <SecretField
              label="MinerU 访问令牌"
              saved={configuration.readiness?.credentials.mineru === true}
              namespace="mineru"
              target="mineru"
              baseline={configuration.revision}
              onResult={configuration.onCredential}
            />
          </FormLine>
          <FormLine label="解析方式">
            <span className="settings-mono" data-item="archive-profile">
              {profile}
            </span>
          </FormLine>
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
      }
    >
      {saved.base_url ? (
        <>
          <span>{host(saved.base_url)}</span>
          {saved.connection_mode ? (
            <span className="settings-quiet">
              {MODES[saved.connection_mode] ?? saved.connection_mode}
            </span>
          ) : null}
        </>
      ) : (
        <span className="settings-problem">未配置</span>
      )}
    </ExpandRow>
  );
}

/**
 * “设置 → 全文处理” (page specs): 解析服务, 译文 and, for an administrator,
 * 文献标注's numbers, which save as they change.
 */
export function FullTextSettings({
  member,
  memberParsing,
}: {
  member: boolean;
  /** A member's choice of parsing service (part B of the redesign). */
  memberParsing?: ReactNode;
}) {
  const configuration = useSettingsConfiguration();
  const language =
    text(field(configuration.saved, "translation", "target_language")) ||
    "zh-Hans";
  return (
    <>
      {member ? (
        memberParsing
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
              section="tags"
              keyName="candidate_k"
              min={1}
              max={64}
              fallback={24}
            />
            <ConfigNumberRow
              name="补标批量"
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
