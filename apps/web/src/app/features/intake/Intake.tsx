import "../processing/processing.css";
import "./intake.css";
import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  BackButton,
  Button,
  EmptyState,
  Icon,
  PageHeader,
  SegmentedControl,
} from "../../components/index.js";
import { LOOKUP_LINE_LIMIT } from "../../data/intake-lookup.js";
import { addNamed } from "../../data/add-named.js";
import { invalidateLibraryContents, useApi } from "../../data/query.js";
import { navigate, useUrlState } from "../../data/url.js";
import { useShell } from "../../shell/context.js";
import {
  ChooseFolderDialog,
  folderTrail,
  usePlace,
} from "../library/FolderChoice.js";
import { useFolders } from "../library/Folders.js";
import { BatchPage } from "./Batch.js";
import { BatchRecords, RecentBatches } from "./BatchLists.js";
import {
  CitationExpansion,
  EMPTY_TOPIC,
  TopicSearch,
  type TopicDraft,
} from "./Discovery.js";
import { NamedLines, type NamedText } from "./NamedLines.js";
import { OtherWays } from "./OtherWays.js";

/** `way` in the address; absent is 指定文献. */
type Way = "named" | "topic" | "cite";
const wayOf = (value: string | null): Way =>
  value === "topic" || value === "cite" ? value : "named";
const showWay = (way: Way) =>
  navigate({ way: way === "named" ? null : way }, { replace: true });

/** Lines put into the box: each once, on lines of their own, ready for more. */
function withLines(text: string, lines: readonly string[]): string {
  const kept = text.split("\n").filter((line) => line.trim());
  const has = new Set(kept.map((line) => line.trim()));
  const added = lines.filter((line) => !has.has(line.trim()));
  return [...kept, ...added, ""].join("\n");
}

/**
 * The page “添加文献” (page specs “添加文献”): papers named a line each, or
 * looked for by a topic; the other ways a link each; under them what came of
 * the last ones. A batch, or all of them, open on this page by the address.
 */
export default function Intake() {
  const api = useApi(),
    { parameters } = useUrlState();
  const batch = parameters.get("session"),
    records = parameters.get("records") !== null;
  if (api.kind !== "workspace")
    return (
      <EmptyState
        title="此入口不能添加文献"
        description="请从完整工作台查找或导入。"
      />
    );
  return (
    <section className="feature-page intake-page">
      <PageHeader title="添加文献" />
      {batch ? (
        <BatchPage id={batch} />
      ) : records ? (
        <BatchRecords />
      ) : (
        <AddPapers way={wayOf(parameters.get("way"))} />
      )}
    </section>
  );
}

function AddPapers({ way }: { way: Way }) {
  const api = useApi(),
    queries = useQueryClient(),
    shell = useShell();
  const box = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState(""),
    [topic, setTopic] = useState<TopicDraft>(EMPTY_TOPIC),
    [sending, setSending] = useState(false),
    [failure, setFailure] = useState<{ error: unknown; someIn: boolean }>();
  // None by default, and not kept once the page is left.
  const [folder, setFolder] = useState<string | null>(null),
    [choosing, setChoosing] = useState(false);
  const place = usePlace(folder);
  const folders = useFolders().data?.items ?? [];
  /** Lines to be written again, or handed from the reader (3.5). */
  const amend = (lines: readonly string[]) => {
    showWay("named");
    setFailure(undefined);
    setText((now) => withLines(now, lines));
    requestAnimationFrame(() => {
      box.current?.focus();
      box.current?.scrollIntoView({ block: "nearest" });
    });
  };
  const { lookupText, citationSeeds } = shell;
  useEffect(() => {
    if (lookupText === null) return;
    // Taken once: coming back to this page later starts empty again.
    shell.takeLookupText();
    amend(lookupText.split("\n").filter((line) => line.trim()));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lookupText]);
  useEffect(() => {
    // The form takes the seeds; here only the way to it.
    if (citationSeeds) showWay("cite");
  }, [citationSeeds]);
  const add = async ({ entries, bad }: NamedText) => {
    setSending(true);
    setFailure(undefined);
    let sent = 0;
    try {
      // One batch takes 200 lines; more go as several, one after another.
      for (; sent < entries.length; sent += LOOKUP_LINE_LIMIT)
        await addNamed(
          api,
          entries.slice(sent, sent + LOOKUP_LINE_LIMIT),
          place,
          () => invalidateLibraryContents(queries),
        );
    } catch (error) {
      setFailure({ error, someIn: sent > 0 });
    }
    // What went in leaves the box; what is still to be changed stays.
    const left = [...bad, ...entries.slice(sent)];
    if (sent) setText(left.length ? withLines("", left) : "");
    setSending(false);
    box.current?.focus();
  };
  if (way === "cite")
    return (
      <>
        <BackButton onPress={() => showWay("named")}>返回添加文献</BackButton>
        <h2 className="intake-way-title">从引用关系扩展</h2>
        <CitationExpansion />
        <RecentBatches list="searched" onAmend={amend} />
      </>
    );
  return (
    <>
      <div className="intake-ways">
        <SegmentedControl
          label="添加文献的方式"
          value={way}
          onChange={(value) => showWay(wayOf(value))}
          items={[
            { id: "named", label: "指定文献" },
            { id: "topic", label: "按主题查找" },
          ]}
        />
        {way === "named" ? (
          <Button
            className="intake-place"
            isDisabled={sending}
            onPress={() => setChoosing(true)}
          >
            {folder ? (
              <>
                <span>放入：</span>
                {folderTrail(folders, folder) ?? "文件夹"}
              </>
            ) : (
              "不放入文件夹"
            )}
            <Icon name="chevron" />
          </Button>
        ) : null}
      </div>
      {way === "named" ? (
        <>
          <NamedLines
            text={text}
            onText={(value) => {
              setText(value);
              setFailure(undefined);
            }}
            box={box}
            sending={sending}
            failure={failure?.error}
            someIn={failure?.someIn ?? false}
            onAdd={(named) => void add(named)}
            onTopic={(query) => {
              setTopic((now) => ({ ...now, query }));
              showWay("topic");
            }}
          />
          <OtherWays folder={place} onCite={() => showWay("cite")} />
          <RecentBatches key="added" list="added" onAmend={amend} />
        </>
      ) : (
        <>
          <TopicSearch draft={topic} onDraft={setTopic} />
          <RecentBatches key="searched" list="searched" onAmend={amend} />
        </>
      )}
      {choosing ? (
        <ChooseFolderDialog
          current={folder}
          none="不放入文件夹"
          onChoose={setFolder}
          onClose={() => setChoosing(false)}
        />
      ) : null}
    </>
  );
}
