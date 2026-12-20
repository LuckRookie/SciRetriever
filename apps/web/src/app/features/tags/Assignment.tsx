import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  parseTag,
  parseTagAssignment,
  type TagAssignmentItem,
} from "@sciretriever/contracts";
import { Button, ErrorNotice, Skeleton } from "../../components/index.js";
import { archiveQuery, useArchiveAction } from "../../data/archive.js";
import { useApi } from "../../data/query.js";
import { ApiError } from "../../data/api.js";
import { record } from "../../data/wire.js";
import { navigate } from "../../data/url.js";
import { useTagEvidence } from "./tag-evidence.js";
import {
  TAGS_PER_PAPER,
  TagAddField,
  TagChip,
  useManualTags,
} from "./manual-tags.js";
import { errorMessage } from "../../strings.js";

/**
 * 编辑标签 (page specs “右栏”, ADR 0086 §3): a person adds and removes tags
 * without evidence or reason, on any paper, its full text proofread or not;
 * the model's tags keep the passages they cite, read here on request.
 */
export function Assignment({ id }: { id: string }) {
  const api = useApi(),
    action = useArchiveAction(),
    edits = useManualTags(id),
    [failed, setFailed] = useState<unknown>(null);
  const assignment = useQuery({
    queryKey: ["tags", "assignment", id],
    queryFn: async ({ signal }) => {
      const a = await archiveQuery(
        api,
        "tags",
        { operation: "assignment", request: { literature_id: id } },
        signal,
      );
      return a ? parseTagAssignment(a) : null;
    },
  });
  const items = assignment.data?.items ?? [];
  const names = useQuery({
    queryKey: ["tags", "assignment-names", items.map((i) => i.tag_id)],
    queryFn: async ({ signal }) =>
      new Map(
        await Promise.all(
          items.map(async (item) => {
            const t = record(
              await archiveQuery(
                api,
                "tags",
                { operation: "show", request: { tag_id: item.tag_id } },
                signal,
              ),
              "tag",
            );
            const tag = parseTag(t.tag);
            return [tag.tag_id, tag.name_zh || tag.name_en] as const;
          }),
        ),
      ),
  });
  const revision = assignment.data?.revision;
  // Order is the one change sent whole: each tag goes back as it was read,
  // so the service keeps who put it there and what it cites.
  const reorder = async (next: readonly TagAssignmentItem[]) => {
    const state = record(
      await archiveQuery(api, "tags", { operation: "state", request: {} }),
      "vocabulary state",
    );
    await action.mutateAsync({
      name: "tags",
      request: {
        operation: "assign",
        request: {
          literature_id: id,
          items: next.map((item, index) => ({ ...item, rank: index + 1 })),
          expected_revision: revision ?? 0,
          expected_version: state.version,
          reason: "人工调整标签顺序",
          model: null,
        },
      },
    });
  };
  const move = (index: number, by: -1 | 1) => {
    const next = [...items];
    [next[index], next[index + by]] = [next[index + by]!, next[index]!];
    setFailed(null);
    reorder(next).catch((error: unknown) => {
      setFailed(error);
      // Changed meanwhile: read it again, so the next try carries its revision.
      if (
        error instanceof ApiError &&
        [error.code, error.message].includes("tag-assignment-stale")
      )
        void assignment.refetch();
    });
  };
  const busy = action.isPending || edits.pending;
  if (assignment.isPending) return <Skeleton label="正在读取文献标签" />;
  // An add that fails is said under the add field itself.
  const failure = failed ?? action.error ?? assignment.error;
  return (
    <section aria-label="文献标签编辑" className="tag-assignment-editor">
      <h3>文献标签</h3>
      <p className="ui-description">
        第一个是主标签。人工添加、移除的标签，自动处理不再改动。
      </p>
      {failure ? <ErrorNotice message={errorMessage(failure)} /> : null}
      {items.length ? (
        <ol className="tag-assignment">
          {items.map((item, index) => (
            <AssignedTag
              key={item.tag_id}
              item={item}
              name={names.data?.get(item.tag_id) ?? "正在读取标签…"}
              busy={busy}
              first={index === 0}
              last={index === items.length - 1}
              onMove={(by) => move(index, by)}
              onRemove={() => {
                setFailed(null);
                edits.remove(item.tag_id).catch(setFailed);
              }}
              onLock={() =>
                action.mutate({
                  name: "tags",
                  request: {
                    operation: "lock",
                    request: {
                      literature_id: id,
                      tag_id: item.tag_id,
                      locked: !item.locked,
                      expected_revision: revision,
                    },
                  },
                })
              }
            />
          ))}
        </ol>
      ) : (
        <p className="ui-description">尚无标签。</p>
      )}
      {items.length < TAGS_PER_PAPER ? (
        <TagAddField
          present={items.map((item) => item.tag_id)}
          onAdd={edits.add}
        />
      ) : null}
      <Button
        variant="text"
        onPress={() => navigate({ view: "tags", literature: null })}
      >
        到词表管理标签
      </Button>
    </section>
  );
}
/** One tag: its name, what the model cites for it, and what can be done. */
function AssignedTag({
  item,
  name,
  busy,
  first,
  last,
  onMove,
  onRemove,
  onLock,
}: {
  item: TagAssignmentItem;
  name: string;
  busy: boolean;
  first: boolean;
  last: boolean;
  onMove: (by: -1 | 1) => void;
  onRemove: () => void;
  onLock: () => void;
}) {
  const model = item.origin !== "manual";
  const [shown, setShown] = useState(false);
  const evidence = useTagEvidence(item.evidence, model && shown);
  const cited = item.evidence.reduce((n, e) => n + e.segment_ids.length, 0);
  return (
    <li>
      <div className="tag-assignment-line">
        <span className="tag-chips">
          <TagChip
            name={name}
            primary={first}
            evidence={model ? cited : undefined}
          />
        </span>
        <span className="tag-assignment-actions">
          <Button
            variant="text"
            size="compact"
            isDisabled={first || busy}
            onPress={() => onMove(-1)}
          >
            上移
          </Button>
          <Button
            variant="text"
            size="compact"
            isDisabled={last || busy}
            onPress={() => onMove(1)}
          >
            下移
          </Button>
          <Button
            variant="text"
            size="compact"
            isDisabled={busy}
            onPress={onRemove}
          >
            移除
          </Button>
          <Button
            variant="text"
            size="compact"
            isDisabled={busy}
            onPress={onLock}
          >
            {item.locked ? "解锁" : "锁定"}
          </Button>
        </span>
      </div>
      {model && cited ? (
        <Button
          variant="text"
          size="compact"
          aria-expanded={shown}
          onPress={() => setShown(!shown)}
        >
          {shown ? "收起依据" : "查看依据"}
        </Button>
      ) : null}
      {model && shown ? (
        <div className="tag-assignment-evidence">
          {item.reason ? <p>{item.reason}</p> : null}
          {evidence.error ? (
            <ErrorNotice message={errorMessage(evidence.error)} />
          ) : evidence.passages ? (
            evidence.passages.map((text, n) => (
              <blockquote key={n}>{text}</blockquote>
            ))
          ) : (
            <Skeleton label="正在读取依据" />
          )}
          {evidence.more > 0 ? <p>另有 {evidence.more} 段依据。</p> : null}
        </div>
      ) : null}
    </li>
  );
}
