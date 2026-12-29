import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import {
  Button,
  ExpandRow,
  FormLine,
  FormNote,
  NumberField,
  Row,
  RowForm,
  RowSection,
  Rows,
  TextField,
  useRowSave,
} from "../../components/index.js";
import { record } from "../../data/wire.js";
import { navigate } from "../../data/url.js";
import { errorMessage } from "../../strings.js";
import { SourceDirectoryPanel } from "../sources/SourceDirectory.js";
import { ConfigSwitchRow } from "./ConfigRows.js";
import { field, text, useSettingsConfiguration } from "./configuration.js";
import { Probe } from "./Probe.js";

/** 书目结果上限: how many results each source reads per search; saved as it changes. */
function ResultLimit() {
  const configuration = useSettingsConfiguration();
  const save = useRowSave();
  const sources = record(configuration.saved.sources ?? {}, "sources"),
    metadata = record(sources.metadata ?? {}, "metadata");
  const saved = typeof metadata.limit === "number" ? metadata.limit : 500;
  const [pending, setPending] = useState<number | undefined>(undefined);
  return (
    <Row name="书目结果上限" save={save.state} error={save.error}>
      <NumberField
        label="书目结果上限"
        stepper={false}
        minValue={1}
        suffix="条 / 来源"
        value={pending ?? saved}
        onChange={(value) => {
          // Against what is being saved: going back to the saved one is a change.
          if (
            !Number.isSafeInteger(value) ||
            value < 1 ||
            value === (pending ?? saved)
          )
            return;
          setPending(value);
          void save
            .run(() =>
              configuration.saveFields([["sources", "metadata.limit", value]]),
            )
            .then(() => setPending((now) => (now === value ? undefined : now)));
        }}
      />
    </Row>
  );
}

/** 浏览器个人资料: the folder that keeps the browser's sign-ins; edited in place. */
function BrowserProfile() {
  const configuration = useSettingsConfiguration();
  const saved = text(field(configuration.saved, "browser", "profile"));
  const [open, setOpen] = useState(false),
    [value, setValue] = useState(saved);
  const save = useMutation({
    mutationFn: () =>
      configuration.saveFields([["browser", "profile", value.trim() || null]]),
    onSuccess: () => setOpen(false),
  });
  return (
    <ExpandRow
      name="浏览器个人资料"
      item="browser.profile"
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setValue(saved);
        save.reset();
      }}
      body={
        <RowForm
          label="浏览器个人资料"
          end={
            <Button
              variant="primary"
              isPending={save.isPending}
              disabledReason={value.trim() !== saved ? undefined : "尚无改动"}
              onPress={() => save.mutate()}
            >
              保存
            </Button>
          }
        >
          <FormLine label="目录">
            <TextField
              label="浏览器个人资料"
              width="long"
              value={value}
              onChange={setValue}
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
        <code className="settings-mono" title={saved}>
          <bdi>{saved}</bdi>
        </code>
      ) : (
        "未设置"
      )}
    </ExpandRow>
  );
}

/**
 * “设置 → 文献来源与 PDF” (page specs): the source directory, then 主题检索 and
 * 受控浏览器 as setting rows. The browser's model is chosen under “模型”.
 */
export function AcquireSettings() {
  const configuration = useSettingsConfiguration();
  return (
    <>
      <RowSection
        title="文献来源"
        label="文献来源设置"
        aside={
          <Button
            variant="text"
            size="compact"
            onPress={() =>
              navigate(
                { view: "stats", literature: null },
                { clearSource: true },
              )
            }
          >
            来源统计
          </Button>
        }
      >
        <SourceDirectoryPanel />
      </RowSection>
      <RowSection title="主题检索">
        <Rows>
          <ResultLimit />
        </Rows>
      </RowSection>
      <RowSection title="受控浏览器">
        <Rows>
          <ConfigSwitchRow
            name="启用浏览器"
            section="browser"
            keyName="enabled"
            needs={
              text(field(configuration.saved, "browser", "profile"))
                ? undefined
                : "先填写浏览器个人资料"
            }
          />
          <BrowserProfile />
          <Row name="连接测试">
            <Probe owner="browser-model" image name="浏览器模型" />
          </Row>
        </Rows>
      </RowSection>
    </>
  );
}
