import { useEffect, useRef, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { normalizedTagName, parseTagListItem } from "@sciretriever/contracts";
import {
  Button,
  ErrorNotice,
  Icon,
  IconButton,
  TextField,
} from "../../components/index.js";
import { archiveQuery, rows, useArchiveAction } from "../../data/archive.js";
import { useApi } from "../../data/query.js";
import { errorMessage } from "../../strings.js";
import "./tags.css";

/** At most this many names are suggested; typing narrows them. */
const SUGGESTED = 20;
/** A paper holds at most this many tags, people's and the model's together. */
export const TAGS_PER_PAPER = 64;

/**
 * Tags whose name or synonym holds the typed words, as the service finds
 * them in the whole vocabulary (vocabulary tags and those not in it). The
 * service is asked once typing settles, for a bounded page.
 */
export function useTagSuggestions(text: string, controlled?: boolean) {
  const api = useApi();
  const [search, setSearch] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setSearch(text.trim()), 200);
    return () => clearTimeout(timer);
  }, [text]);
  return useQuery({
    queryKey: ["tags", "suggest", search, controlled ?? "all"],
    // The last names stay while the next are read: a list of suggestions
    // that emptied would close and not open again until the next keystroke.
    placeholderData: keepPreviousData,
    queryFn: async ({ signal }) =>
      rows(
        await archiveQuery(
          api,
          "tags",
          {
            operation: "list",
            request: {
              query: search,
              limit: SUGGESTED,
              status: "active",
              ...(controlled === undefined ? {} : { controlled }),
            },
          },
          signal,
        ),
      ).map(parseTagListItem),
  });
}

/**
 * Top-level vocabulary tags, the ones a tag may sit under: read on their
 * own, not taken from the list on screen, which a filter or its first page
 * may leave without them. The service does not filter on a null parent, so
 * the children it returns are left out here.
 */
export function useParentTags() {
  const api = useApi();
  const read = useQuery({
    queryKey: ["tags", "parents"],
    queryFn: async ({ signal }) =>
      rows(
        await archiveQuery(
          api,
          "tags",
          {
            operation: "list",
            request: {
              query: "",
              limit: 200,
              status: "active",
              controlled: true,
              parent_id: null,
            },
          },
          signal,
        ),
      ).map(parseTagListItem),
  });
  return (read.data ?? []).filter((t) => !t.parent_id);
}

/**
 * A person adds and removes one paper's tags (ADR 0086 §3): no evidence and
 * no reason; the service reuses a tag of that name or makes one that is not
 * in the vocabulary, and leaves every other tag as it was.
 */
export function useManualTags(literatureId: string) {
  const action = useArchiveAction();
  const send = (operation: "add" | "remove", request: object) =>
    action.mutateAsync({
      name: "tags",
      request: {
        operation,
        request: { literature_id: literatureId, ...request },
      },
    });
  return {
    add: (tag: { tag_id: string } | { name: string }) => send("add", tag),
    remove: (tagId: string) => send("remove", { tag_id: tagId }),
    pending: action.isPending,
    error: action.error,
    reset: action.reset,
  };
}

/** One tag of a paper; the model's carry how many passages they cite. */
export function TagChip({
  name,
  primary,
  evidence,
  onRemove,
  isDisabled,
}: {
  name: string;
  primary: boolean;
  /** Passages the model cited; absent for a person's tag. */
  evidence: number | undefined;
  onRemove?: (() => void) | undefined;
  isDisabled?: boolean;
}) {
  return (
    <span
      className={primary ? "paper-tag primary tag-chip" : "paper-tag tag-chip"}
    >
      {name}
      {evidence ? (
        <span className="tag-chip-evidence" title={`依据原文 ${evidence} 段`}>
          {evidence}
        </span>
      ) : null}
      {onRemove ? (
        <IconButton
          aria-label={`移除标签“${name}”`}
          variant="text"
          size="inline"
          isDisabled={isDisabled ?? false}
          onPress={onRemove}
        >
          <Icon name="close" />
        </IconButton>
      ) : null}
    </span>
  );
}

/** Suggestions shown under the add field. */
const SHOWN = 8;

/**
 * “添加标签”: typing suggests tags already named so, each a button that
 * adds it; Enter, or the first button “添加“名称””, adds the typed name. The
 * suggestions sit under the field, not in a layer of their own, so the field
 * works the same inside the library's tag editor.
 */
export function TagAddField({
  present,
  onAdd,
  autoFocus = false,
}: {
  /** Tags the paper has already, left out of the suggestions. */
  present: readonly string[];
  onAdd: (tag: { tag_id: string } | { name: string }) => Promise<unknown>;
  autoFocus?: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const typed = text.trim();
  const suggested = useTagSuggestions(typed ? text : "");
  useEffect(() => {
    if (autoFocus) box.current?.querySelector("input")?.focus();
  }, [autoFocus]);
  const found = typed
    ? (suggested.data ?? []).filter((t) => !present.includes(t.tag_id))
    : [];
  const named = found.some((t) =>
    [t.name_zh, t.name_en, ...t.aliases].some(
      (n) => n && normalizedTagName(n) === normalizedTagName(typed),
    ),
  );
  const add = (tag: { tag_id: string } | { name: string }) => {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    onAdd(tag).then(
      () => {
        setBusy(false);
        setText("");
        box.current?.querySelector("input")?.focus();
      },
      (error: unknown) => {
        setBusy(false);
        setFailure(error);
      },
    );
  };
  return (
    <div ref={box} className="tag-add" aria-busy={busy || undefined}>
      <TextField
        label="添加标签"
        placeholder="输入名称，选已有的或直接添加"
        value={text}
        onChange={setText}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || !typed) return;
          event.preventDefault();
          add({ name: typed });
        }}
      />
      {typed ? (
        <ul aria-label="可添加的标签" className="tag-chips tag-suggestions">
          {named ? null : (
            <li>
              <Button
                variant="text"
                size="compact"
                isDisabled={busy}
                onPress={() => add({ name: typed })}
              >
                添加“{typed}”
              </Button>
            </li>
          )}
          {found.slice(0, SHOWN).map((t) => (
            <li key={t.tag_id}>
              <Button
                variant="text"
                size="compact"
                isDisabled={busy}
                onPress={() => add({ tag_id: t.tag_id })}
              >
                {t.name_zh || t.name_en}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {failure ? <ErrorNotice message={errorMessage(failure)} /> : null}
    </div>
  );
}
