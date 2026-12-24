import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { WritingFileChange } from "@sciretriever/contracts";
import {
  Button,
  ErrorNotice,
  Icon,
  IconButton,
  useToast,
} from "../../components/index.js";
import { ApiError } from "../../data/api.js";
import { readVersionFile } from "../../data/writing.js";
import { errorMessage, shortTime } from "../../strings.js";
import { AssetView } from "./AssetPane.js";
import { createChangesView, type ChangesView } from "./changes-view.js";
import type { ChangedPlace, HistoryEntry } from "./history.js";
import type { Persons } from "./HistoryList.js";
import type { HistoryState } from "./use-history.js";

const KEPT = "现在的内容会先留一版，可以再恢复回来。";

/** 那时的改动, in the source's place (page specs “历史”). */
export function HistoryText({
  manuscriptId,
  history,
  persons,
  canWrite,
  mono,
  filesOpen,
  onFiles,
}: {
  manuscriptId: string;
  history: HistoryState;
  persons: Persons;
  canWrite: boolean;
  mono: boolean;
  filesOpen: boolean;
  onFiles: () => void;
}) {
  const toast = useToast();
  const { entry, file, changes } = history;
  const view = useRef<ChangesView | null>(null);
  const [places, setPlaces] = useState(0),
    [place, setPlace] = useState<number | null>(null);
  const takeBack = async ({ index }: ChangedPlace) => {
    if (!entry || !file) return;
    try {
      await history.restore(entry.to, {
        file_id: file.file_id,
        change: { from: entry.from, index },
      });
      view.current?.go(null);
      toast("已撤回这处改动");
    } catch (error) {
      toast(errorMessage(error));
    }
  };
  if (!entry)
    return <div className="writing-history-text" aria-label="那时的改动" />;
  const when = entry.name ? `“${entry.name}”` : shortTime(entry.at);
  return (
    <section className="writing-history-text" aria-label="那时的改动">
      <div className="writing-bar">
        <IconButton
          variant="text"
          size="inline"
          aria-label={filesOpen ? "收起文件栏" : "展开文件栏"}
          aria-expanded={filesOpen}
          icon={<Icon name="outline" />}
          onPress={onFiles}
        />
        <span className="writing-name">
          {[file?.path, `${when} 的改动`].filter(Boolean).join(" · ")}
        </span>
        <Steps
          places={places}
          place={place}
          onGo={(to) => view.current?.go(to)}
        />
        {canWrite ? <RestoreButtons history={history} when={when} /> : null}
      </div>
      {changes.isError ? (
        <ErrorNotice
          message={errorMessage(changes.error)}
          onRetry={() => void changes.refetch()}
        />
      ) : !changes.data ? (
        <p className="writing-note">正在读取…</p>
      ) : !file ? (
        <p className="writing-note">这段时间写的都删掉了，没有留下改动。</p>
      ) : file.kind === "text" ? (
        <FileText
          key={`${entry.from}:${entry.to}:${file.file_id}`}
          file={file}
          people={changes.data.people}
          persons={persons}
          mono={mono}
          {...(canWrite ? { onTakeBack: takeBack } : {})}
          view={view}
          onPlaces={setPlaces}
          onPlace={setPlace}
        />
      ) : (
        <FileAsset
          key={`${entry.from}:${entry.to}:${file.file_id}`}
          manuscriptId={manuscriptId}
          entry={entry}
          file={file}
        />
      )}
    </section>
  );
}

/** 上一处, 下一处, and which of how many. */
function Steps({
  places,
  place,
  onGo,
}: {
  places: number;
  place: number | null;
  onGo: (place: number) => void;
}) {
  if (!places) return null;
  return (
    <span className="writing-step">
      <IconButton
        variant="text"
        size="inline"
        className="writing-step-back"
        aria-label="上一处"
        icon={<Icon name="chevron" />}
        onPress={() => onGo(((place ?? 0) - 1 + places) % places)}
      />
      <span>
        {place === null ? "" : `${place + 1} / `}
        {places} 处
      </span>
      <IconButton
        variant="text"
        size="inline"
        aria-label="下一处"
        icon={<Icon name="chevron" />}
        onPress={() => onGo(((place ?? -1) + 1) % places)}
      />
    </span>
  );
}

/** Back to how it was: this file, or all of it. Nothing to do for what is so now. */
function RestoreButtons({
  history,
  when,
}: {
  history: HistoryState;
  when: string;
}) {
  const toast = useToast();
  const { entry, file, isNow } = history;
  if (!entry) return null;
  return (
    <>
      {file && (!isNow || file.state === "deleted") ? (
        <Button
          size="compact"
          confirm={{
            title: "恢复这个文件",
            description:
              file.state === "deleted"
                ? `“${file.path}”回到删掉之前的样子，别的文件不动。${KEPT}`
                : `“${file.path}”回到 ${when} 的样子，别的文件不动。${KEPT}`,
            confirmLabel: "恢复这个文件",
          }}
          onPress={async () => {
            await history
              .restore(file.state === "deleted" ? entry.from : entry.to, {
                file_id: file.file_id,
              })
              .catch((error: unknown) => {
                throw error instanceof ApiError &&
                  error.code === "writing-path-taken"
                  ? new Error(
                      "那时的位置现在有别的文件，先给那个文件改名，再恢复。",
                    )
                  : error;
              });
            if (file.state === "deleted") toast(`已恢复 ${file.path}`);
            else toast(`${file.path} 已恢复到 ${when}`);
          }}
        >
          恢复这个文件
        </Button>
      ) : null}
      {!isNow ? (
        <Button
          size="compact"
          confirm={{
            title: "恢复整份",
            description: `整份稿件回到 ${when} 的样子，之后新加的文件算删除，仍能找回。${KEPT}`,
            confirmLabel: "恢复整份",
          }}
          onPress={async () => {
            await history.restore(entry.to, {});
            toast(`整份已恢复到 ${when}`);
          }}
        >
          恢复整份
        </Button>
      ) : null}
    </>
  );
}

function FileText({
  file,
  people,
  persons,
  mono,
  onTakeBack,
  view,
  onPlaces,
  onPlace,
}: {
  file: WritingFileChange;
  people: HistoryPeople;
  persons: Persons;
  mono: boolean;
  onTakeBack?: (place: ChangedPlace) => Promise<void>;
  view: React.RefObject<ChangesView | null>;
  onPlaces: (count: number) => void;
  onPlace: (place: number | null) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const latest = useRef({ onTakeBack, persons });
  latest.current = { onTakeBack, persons };
  const mayTakeBack = !!onTakeBack;
  useLayoutEffect(() => {
    const made = createChangesView(host.current!, {
      path: file.path,
      changes: file.changes ?? [],
      personOf: (account) => {
        const { persons: all } = latest.current;
        return {
          name: all.nameOf(
            people.find((one) => one.account_id === account) ?? {
              account_id: account,
              display_name: "不知道是谁",
            },
          ),
          colour: all.colourOf(account),
        };
      },
      mono,
      ...(mayTakeBack
        ? { takeBack: (place) => void latest.current.onTakeBack?.(place) }
        : {}),
      onPlace,
    });
    view.current = made;
    onPlaces(made.places.length);
    onPlace(null);
    return () => {
      view.current = null;
      onPlaces(0);
      made.destroy();
    };
    // Made once for these changes; the width of its letters changes in place.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file.changes, file.path, people, mayTakeBack]);
  useEffect(() => view.current?.mono(mono), [mono, view]);
  return (
    <>
      {file.path_before ? (
        <p className="writing-moved">原来是 {file.path_before}</p>
      ) : null}
      <div className="writing-source">
        <div className="writing-editor" ref={host} />
      </div>
    </>
  );
}
type HistoryPeople = NonNullable<HistoryState["changes"]["data"]>["people"];

/** A figure that came, went or was put in another's place, the two side by side. */
function FileAsset({
  manuscriptId,
  entry,
  file,
}: {
  manuscriptId: string;
  entry: HistoryEntry;
  file: WritingFileChange;
}) {
  const sides = [
    ...(file.state === "added"
      ? []
      : [
          {
            version: entry.from,
            path: file.path_before ?? file.path,
            said: file.state === "deleted" ? "删掉的" : "原来的",
          },
        ]),
    ...(file.state === "deleted"
      ? []
      : [
          {
            version: entry.to,
            path: file.path,
            said: file.state === "added" ? "新加的" : "换上的",
          },
        ]),
  ];
  return (
    <div className="writing-sides">
      {sides.map(({ version, path, said }) => (
        <figure key={version}>
          <figcaption>{said}</figcaption>
          <AssetView
            name={`${file.file_id}:${version}`}
            path={path}
            load={(signal) =>
              readVersionFile(manuscriptId, version, file.file_id, signal)
            }
          />
        </figure>
      ))}
    </div>
  );
}
