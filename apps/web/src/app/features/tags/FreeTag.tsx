import { useState } from "react";
import type { Tag } from "@sciretriever/contracts";
import {
  Button,
  Disclosure,
  ErrorNotice,
  Select,
  SuggestField,
  TextArea,
  TextField,
} from "../../components/index.js";
import { useArchiveAction } from "../../data/archive.js";
import { errorMessage } from "../../strings.js";
import { useTagSuggestions } from "./manual-tags.js";

/**
 * A tag not in the vocabulary (page specs “词表”): one put on by a person or
 * brought from Zotero. It is taken into the vocabulary with a definition
 * (收入词表), or merged into a vocabulary tag (并入词表标签); the papers
 * keep it either way.
 */
export function FreeTag({
  tag,
  uses,
  parents,
  version,
  onMerged,
}: {
  tag: Tag;
  uses: number;
  /** Top-level vocabulary tags, for the one it may sit under. */
  parents: readonly Tag[];
  /** The vocabulary's version as read, checked by the service. */
  version: unknown;
  onMerged: () => void;
}) {
  const action = useArchiveAction();
  const [includes, setIncludes] = useState(""),
    [excludes, setExcludes] = useState(""),
    [category, setCategory] = useState(""),
    [parent, setParent] = useState(""),
    [text, setText] = useState(""),
    [into, setInto] = useState({ value: "", label: "" });
  const found = (useTagSuggestions(text, true).data ?? []).map((t) => ({
    value: t.tag_id,
    label: t.name_zh || t.name_en,
  }));
  // The chosen tag keeps its name when the list read for the text does not hold it.
  const targets =
    into.value && !found.some((t) => t.value === into.value)
      ? [into, ...found]
      : found;
  const send = (operation: string, request: object, done?: () => void) =>
    action.mutate(
      {
        name: "tags",
        request: {
          operation,
          request: { ...request, expected_version: version },
        },
      },
      done ? { onSuccess: done } : {},
    );
  return (
    <>
      <h2>{tag.name_zh || tag.name_en}</h2>
      <p>
        {uses.toLocaleString()} 篇使用
        {tag.aliases.length ? ` · 同义词：${tag.aliases.join("、")}` : ""}
      </p>
      {action.error ? (
        <ErrorNotice message={errorMessage(action.error)} />
      ) : null}
      <Disclosure title="收入词表">
        <TextArea
          label="定义（必填）"
          value={includes}
          onChange={setIncludes}
        />
        <TextArea label="不包含" value={excludes} onChange={setExcludes} />
        <TextField label="类别" value={category} onChange={setCategory} />
        <Select
          label="上级标签"
          value={parent}
          onChange={setParent}
          options={[
            { value: "", label: "无上级" },
            ...parents.map((t) => ({
              value: t.tag_id,
              label: t.name_zh || t.name_en,
            })),
          ]}
        />
        <Button
          isPending={action.isPending}
          isDisabled={!includes.trim()}
          disabledReason={includes.trim() ? undefined : "请先写定义"}
          onPress={() =>
            send("promote", {
              tag_id: tag.tag_id,
              definition: { includes, excludes },
              ...(category.trim() ? { category: category.trim() } : {}),
              ...(parent ? { parent_id: parent } : {}),
              reason: "人工收入词表",
            })
          }
        >
          收入词表
        </Button>
      </Disclosure>
      <Disclosure title="并入词表标签">
        <SuggestField
          label="词表标签"
          placeholder="输入名称查找"
          text={text}
          onTextChange={setText}
          selected={into.value}
          onSelect={(value) =>
            setInto(
              targets.find((t) => t.value === value) ?? {
                value: "",
                label: "",
              },
            )
          }
          suggestions={targets}
        />
        <p>文献上的这个标签换成所选的词表标签；原标签不再单列。</p>
        <Button
          isPending={action.isPending}
          isDisabled={!into.value}
          disabledReason={into.value ? undefined : "请先选择词表标签"}
          onPress={() =>
            send(
              "change",
              {
                mutation: { op: "merge", tag_id: tag.tag_id, into: into.value },
                reason: "人工并入词表标签",
              },
              onMerged,
            )
          }
        >
          并入
        </Button>
      </Disclosure>
    </>
  );
}
