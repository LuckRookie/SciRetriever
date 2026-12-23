import { useRef, useState, type SyntheticEvent } from "react";
import { Dialog, DialogTrigger, Popover } from "react-aria-components";
import type { LiteratureSearchItem } from "@sciretriever/contracts";
import { ErrorNotice, Icon, IconButton } from "../../components/index.js";
import {
  TAGS_PER_PAPER,
  TagAddField,
  TagChip,
  useManualTags,
} from "../tags/manual-tags.js";
import { VocabularyLink } from "../tags/VocabularyLink.js";
import { errorMessage } from "../../strings.js";

type Tags = NonNullable<LiteratureSearchItem["tags"]>;
/** A press inside the editor is the editor's, not the row's (select, drag). */
const own = (event: SyntheticEvent) => event.stopPropagation();

/**
 * The table's tag cell (page specs “单元格”): the main tag first, at most
 * two, the rest “+n”. Where the paper can be changed, a tag button shows on
 * touch and opens the paper's tags under the cell: each with its ✕, and a
 * field that adds one by name (ADR 0086 §3).
 */
export function TagsCell({
  item,
  editable,
}: {
  item: LiteratureSearchItem;
  editable: boolean;
}) {
  const tags = [...(item.tags ?? [])].sort((a, b) => a.rank - b.rank);
  const cell = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const names = tags.slice(0, 2).map((tag) => tag.name);
  const text = tags.length
    ? `${names.join("、")}${tags.length > 2 ? ` +${tags.length - 2}` : ""}`
    : "";
  if (!editable) return text ? <span title={title(tags)}>{text}</span> : null;
  return (
    <span ref={cell} className="tags-cell">
      {text ? (
        <span className="tags-cell-text" title={title(tags)}>
          {text}
        </span>
      ) : null}
      <DialogTrigger isOpen={open} onOpenChange={setOpen}>
        <IconButton aria-label="编辑标签" variant="text" size="inline">
          <Icon name="tag" />
        </IconButton>
        <Popover
          triggerRef={cell}
          placement="bottom start"
          className="ui-popover tag-edit-popover"
        >
          <Dialog aria-label="编辑标签" className="tag-edit-dialog">
            {/* Presses here bubble to the row through the portal: stop them. */}
            <div
              className="tag-edit-panel"
              onPointerDown={own}
              onClick={own}
              onDoubleClick={own}
              onContextMenu={own}
            >
              <TagsEditor id={item.literature.literature_id} tags={tags} />
            </div>
          </Dialog>
        </Popover>
      </DialogTrigger>
    </span>
  );
}
function title(tags: Tags) {
  return tags.map((tag) => tag.name).join("、");
}
function TagsEditor({ id, tags }: { id: string; tags: Tags }) {
  const edits = useManualTags(id);
  const [failure, setFailure] = useState<unknown>(null);
  return (
    <>
      {tags.length ? (
        <ul aria-label="本文献的标签" className="tag-chips">
          {tags.map((tag) => (
            <li key={tag.tag_id}>
              <TagChip
                name={tag.name}
                primary={tag.rank === 1}
                evidence={
                  tag.origin === "manual" ? undefined : tag.evidence_count
                }
                isDisabled={edits.pending}
                onRemove={() => {
                  setFailure(null);
                  edits.remove(tag.tag_id).catch(setFailure);
                }}
              />
            </li>
          ))}
        </ul>
      ) : (
        <p className="tag-edit-empty">尚无标签。</p>
      )}
      {failure ? <ErrorNotice message={errorMessage(failure)} /> : null}
      {tags.length < TAGS_PER_PAPER ? (
        <TagAddField
          present={tags.map((tag) => tag.tag_id)}
          onAdd={edits.add}
          autoFocus
        />
      ) : null}
      <VocabularyLink />
    </>
  );
}
