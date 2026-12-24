import { useState } from "react";
import type { WritingPerson, WritingVersion } from "@sciretriever/contracts";
import {
  Button,
  ErrorNotice,
  Icon,
  IconButton,
  Menu,
  Skeleton,
  useToast,
} from "../../components/index.js";
import { errorMessage } from "../../strings.js";
import {
  byDay,
  countsLine,
  entryLine,
  entryTime,
  type HistoryEntry,
} from "./history.js";
import { NameDialog } from "./NameDialog.js";
import type { HistoryState } from "./use-history.js";

export interface Persons {
  readonly colourOf: (account: string) => number;
  /** “你” for the one who reads. */
  readonly nameOf: (person: WritingPerson) => string;
}

/** 历史, where the PDF was (page specs “历史”): who changed what, and when. */
export function HistoryList({
  history,
  persons,
  canWrite,
  onPick,
  onClose,
}: {
  history: HistoryState;
  persons: Persons;
  canWrite: boolean;
  onPick: () => void;
  onClose: () => void;
}) {
  const toast = useToast();
  const [naming, setNaming] = useState<Pick<
    WritingVersion,
    "version" | "name"
  > | null>(null);
  const { list, entries, versions } = history;
  return (
    <section className="writing-history" aria-label="历史">
      <header>
        <h2>历史</h2>
        {canWrite && versions.length ? (
          <Button
            variant="text"
            size="compact"
            className="writing-link"
            // As it is now, not as it was when the history was opened.
            onPress={async () => setNaming((await history.read())[0] ?? null)}
          >
            给现在起名
          </Button>
        ) : null}
        <IconButton
          variant="text"
          aria-label="关闭历史"
          icon={<Icon name="close" />}
          onPress={onClose}
        />
      </header>
      {list.isError ? (
        <ErrorNotice
          message={errorMessage(list.error)}
          onRetry={() => void history.read()}
        />
      ) : !list.data ? (
        <Skeleton label="正在读取历史" />
      ) : !entries.length ? (
        <p className="writing-note">还没有改动。</p>
      ) : null}
      {byDay(entries).map(({ day, entries: lines }) => (
        <div key={day}>
          <h3>{day}</h3>
          <ul aria-label={day}>
            {lines.map((entry) => (
              <EntryRow
                key={entry.from}
                entry={entry}
                line={
                  // Exact once read; several versions together say less than their sum.
                  entry === history.entry && history.changes.data
                    ? entryLine({ ...entry, files: history.files }, versions)
                    : entryLine(entry, versions)
                }
                current={entry === history.entry}
                persons={persons}
                onPress={() => {
                  history.pick(entry.to);
                  onPick();
                }}
                {...(canWrite
                  ? {
                      onName: () =>
                        setNaming({ version: entry.to, name: entry.name }),
                      onUnname: () =>
                        void history
                          .name(entry.to, null)
                          .catch((error: unknown) =>
                            toast(errorMessage(error)),
                          ),
                    }
                  : {})}
              />
            ))}
          </ul>
        </div>
      ))}
      {naming ? (
        <NameDialog
          title={naming.name ? "改名" : "给这一版起名"}
          label="名字"
          hint="起了名的一版单独列出，方便以后找到。"
          value={naming.name ?? ""}
          action={naming.name ? "改名" : "起名"}
          onSubmit={(name) => history.name(naming.version, name)}
          onClose={() => setNaming(null)}
        />
      ) : null}
    </section>
  );
}

function EntryRow({
  entry,
  line,
  current,
  persons,
  onPress,
  onName,
  onUnname,
}: {
  entry: HistoryEntry;
  line: string;
  current: boolean;
  persons: Persons;
  onPress: () => void;
  /** Left out for a person who may not write. */
  onName?: () => void;
  onUnname?: () => void;
}) {
  return (
    <li className="writing-entry" data-current={current || undefined}>
      <button
        type="button"
        aria-current={current ? "true" : undefined}
        onClick={onPress}
      >
        <time dateTime={entry.at}>{entryTime(entry)}</time>
        <span>
          {entry.name ? <b>{entry.name}</b> : null}
          <span className="writing-by">
            {entry.by.length
              ? entry.by.map((one) => (
                  <span
                    key={one.account_id}
                    data-person={persons.colourOf(one.account_id)}
                  >
                    {persons.nameOf(one)}
                  </span>
                ))
              : "不知道是谁"}
          </span>
          <small>{line}</small>
        </span>
      </button>
      {onName && onUnname ? (
        <Menu
          label={`${entryTime(entry)} 这一版的操作`}
          iconOnly
          items={
            entry.name
              ? [
                  { id: "rename", label: "改名…", onAction: onName },
                  { id: "unname", label: "去掉名字", onAction: onUnname },
                ]
              : [{ id: "name", label: "起名…", onAction: onName }]
          }
        />
      ) : null}
    </li>
  );
}

/** The files an entry changed, in the files' place. */
export function HistoryFiles({
  history,
  onOpen,
}: {
  history: HistoryState;
  onOpen: () => void;
}) {
  return (
    <aside className="writing-files" aria-label="改动的文件">
      <h2>改动的文件</h2>
      <ul>
        {history.files.map((file) => (
          <li
            key={file.file_id}
            className="writing-file"
            style={{ paddingInlineStart: 8 }}
            data-current={file === history.file || undefined}
          >
            <button
              type="button"
              title={file.path}
              aria-current={file === history.file ? "true" : undefined}
              onClick={() => {
                history.setFile(file.file_id);
                onOpen();
              }}
            >
              <Icon name={file.kind === "text" ? "file" : "image"} />
              <span>{file.path}</span>
            </button>
            <small
              className="writing-counts"
              aria-label={countsLine(file.inserted, file.deleted)}
            >
              {file.kind === "asset"
                ? { added: "新加", changed: "换了", deleted: "删了" }[
                    file.state
                  ]
                : [
                    file.inserted ? `+${file.inserted.toLocaleString()}` : "",
                    file.deleted ? `−${file.deleted.toLocaleString()}` : "",
                  ]
                    .filter(Boolean)
                    .join(" ")}
            </small>
          </li>
        ))}
      </ul>
    </aside>
  );
}
