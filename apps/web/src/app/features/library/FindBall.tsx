import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Ball, Button } from "../../components/index.js";
import { useFileDrag } from "../../data/file-drag.js";
import { LOOKUP_LINE_LIMIT, submitLookup } from "../../data/intake-lookup.js";
import {
  followIntake,
  intakeTitle,
  type FolderRef,
} from "../../data/intake-progress.js";
import { PHASE_WORDS } from "../../data/intake-words.js";
import { progress } from "../../data/progress.js";
import { invalidateLibraryContents, useApi } from "../../data/query.js";
import { useMotionPreference } from "../../motion/index.js";
import { LookupFailureNotice } from "../intake/LookupFailureNotice.js";
import { findDraft, summarize, useFindDraft } from "./find-draft.js";
import { ChooseFolderDialog } from "./FolderChoice.js";
import { folderPaths, useFolders } from "./Folders.js";
import { FindLines, TopicConfirm } from "./find-parts.js";
import { handOn, useFindWork } from "./find-work.js";
import "./find-ball.css";

const EMPTY_HINT = "PDF、BibTeX、RIS、EndNote 等导出文件：拖到窗口任意处";
/** Never narrower than this, however little room the main area has. */
const NARROWEST = 260;

/** A key pressed to choose an input method's word, not meant for the page. */
const composing = (event: { nativeEvent: KeyboardEvent }) =>
  event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;

/**
 * Runs `then` once the modal layer is gone from the page, so the focus it
 * gives back on leaving lands before ours, not after.
 */
function afterOverlay(then: () => void) {
  let frames = 0;
  const wait = () => {
    if (document.querySelector(".ui-overlay") && frames++ < 120)
      requestAnimationFrame(wait);
    else then();
  };
  requestAnimationFrame(wait);
}

type Place = (FolderRef & { name: string }) | null;
/** The panel's title, and where what is added goes, pressed to change it. */
function FindHead({
  place,
  locked,
  onPlace,
}: {
  place: Place;
  locked: boolean;
  onPlace: () => void;
}) {
  return (
    <header>
      <h2>找文献</h2>
      <Button
        variant="text"
        size="compact"
        className="find-place"
        isDisabled={locked}
        onPress={onPlace}
      >
        {place ? `放进「${place.name}」` : "放进文献库"}
      </Button>
    </header>
  );
}

/**
 * The 找 ball's panel (page specs “文献库 → ‘找’球”): one box, each line
 * labelled as the lookup rules read it, 加入 handing the lines to “指定文献”
 * (a batch, followed in “进行中”) and 按主题发现 asking for a topic run.
 * Every count, label and button reads one summary of the lines and the
 * box's text; while the lines are being handed on nothing can be changed.
 * What is added goes into `place` (its folder's name beside the title,
 * pressed to choose another), or only into the library when it is null.
 */
function FindPanel({
  open,
  input,
  place,
  onPlace,
  onTopic,
  onSend,
}: {
  open: boolean;
  input: RefObject<HTMLInputElement | null>;
  place: Place;
  onPlace: () => void;
  onTopic: (query: string) => void;
  /** A handing begins; what it gives is called once the lines are in. */
  onSend: () => () => void;
}) {
  const api = useApi(),
    queries = useQueryClient();
  const { reduced } = useMotionPreference();
  const draft = useFindDraft();
  const locked = draft.sending;
  const summary = summarize(draft.lines, draft.typed);
  const { entries, topic } = summary;
  useEffect(() => {
    if (!open) return;
    // After the panel has begun to grow, not while it is a ball.
    const timer = setTimeout(() => input.current?.focus(), reduced ? 0 : 120);
    return () => clearTimeout(timer);
  }, [open, reduced, input]);
  const hint = summary.over
    ? `最多 ${LOOKUP_LINE_LIMIT} 行，请分批加入`
    : !summary.total
      ? EMPTY_HINT
      : topic
        ? "可以当作一篇的标题加入，也可以按这个主题去发现"
        : summary.unread
          ? `${summary.unread.toLocaleString()} 行认不出，加入时跳过`
          : summary.repeated
            ? `${summary.repeated.toLocaleString()} 行与上面重复，只算一次`
            : "回车或粘贴多行，逐行放进上面";
  const ready = summary.over ? [] : entries;
  const add = async () => {
    if (!ready.length || locked) return;
    const sent = onSend();
    findDraft.lock();
    try {
      const batch = await submitLookup(
        api,
        ready.join("\n"),
        place ? [place.id] : [],
      );
      const item = progress.start({
        title: intakeTitle(
          `指定文献 ${ready.length.toLocaleString()} 篇`,
          place,
        ),
        stage: PHASE_WORDS.recognizing,
        kind: "intake",
        batch,
      });
      handOn(item, batch);
      void followIntake(api, batch, item, place, () =>
        invalidateLibraryContents(queries),
      );
      findDraft.clear();
      sent();
    } catch (error) {
      findDraft.fail(error);
    }
  };
  const key = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (composing(event)) return;
    if (event.key === "Enter" && draft.typed.trim()) {
      event.preventDefault();
      findDraft.take(draft.typed);
    } else if (event.key === "Backspace" && !draft.typed) {
      const last = draft.lines.at(-1);
      if (last) findDraft.drop(last.id);
    }
  };
  return (
    <>
      <FindHead place={place} locked={locked} onPlace={onPlace} />
      <div className="find-box" data-locked={locked || undefined}>
        <FindLines
          lines={draft.lines}
          locked={locked}
          onDrop={(id) => {
            findDraft.drop(id);
            // The × goes with its line: the box keeps the focus, and Esc.
            input.current?.focus();
          }}
        />
        <input
          ref={input}
          aria-label="DOI、arXiv 号、PMID 或完整标题"
          autoComplete="off"
          spellCheck={false}
          placeholder="DOI、arXiv 号、PMID 或完整标题；可一次粘贴多行"
          readOnly={locked}
          value={draft.typed}
          onChange={(event) => findDraft.type(event.target.value)}
          onPaste={(event) => {
            const text = event.clipboardData.getData("text");
            if (locked || !/[\r\n]/u.test(text.trim())) return;
            event.preventDefault();
            // What was selected is replaced; the rest of the box stays.
            const box = event.currentTarget,
              value = box.value;
            const from = box.selectionStart ?? value.length,
              to = box.selectionEnd ?? from;
            findDraft.take(`${value.slice(0, from)}${text}${value.slice(to)}`);
          }}
          onKeyDown={key}
        />
      </div>
      {draft.failure ? (
        <LookupFailureNotice error={draft.failure} />
      ) : (
        <p className="find-hint" data-warning={summary.over || undefined}>
          {hint}
        </p>
      )}
      <div className="find-actions">
        <Button
          variant="text"
          size="compact"
          isDisabled={!topic || locked}
          onPress={() => {
            if (topic) onTopic(topic);
          }}
        >
          按主题发现
        </Button>
        <Button
          variant="primary"
          size="compact"
          isDisabled={!ready.length}
          isPending={locked}
          onPress={add}
        >
          {ready.length ? `加入 ${ready.length.toLocaleString()} 篇` : "加入"}
        </Button>
      </div>
    </>
  );
}

/** A folder by its id: its name, and its path for “进行中”. */
function usePlace(id: string | null): Place {
  const items = useFolders().data?.items ?? [];
  if (!id) return null;
  return {
    id,
    name: items.find((item) => item.folder_id === id)?.name ?? "文件夹",
    label: folderPaths(items).find((path) => path.id === id)?.label ?? "文件夹",
  };
}

/** How wide the panel may be: the main area left of the ball, minus a margin. */
function useRoom(
  open: boolean,
  corner: RefObject<HTMLDivElement | null>,
): number | null {
  const [room, setRoom] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (!open) return;
    const measure = () => {
      const box = corner.current?.getBoundingClientRect(),
        page = corner.current
          ?.closest(".library-page")
          ?.getBoundingClientRect();
      if (!box) return;
      const left = Math.max(page?.left ?? 0, 0);
      setRoom(Math.max(NARROWEST, Math.round(box.right - left - 16)));
    };
    measure();
    addEventListener("resize", measure);
    return () => removeEventListener("resize", measure);
  }, [open, corner]);
  return room;
}

/**
 * The 找 ball at the library's lower right (page specs “文献库 → ‘找’球”):
 * papers from outside, without leaving the library. Pressed, its panel
 * grows upward out of it and the ball stays, inked, to close it again; Esc
 * or a press outside closes it too. While work it handed on runs a ring
 * turns around it, and what was added shows at its corner. Files dragged
 * into the window for the library make it swell; the pointer's own label
 * says what a release does, and the window's drop takes them. Opened in a
 * folder (`folder`), what it adds goes there unless another place is chosen
 * for this opening.
 */
export function FindBall({ folder }: { folder: string | null }) {
  const api = useApi();
  const [open, setOpen] = useState(false);
  const [topic, setTopic] = useState<string | null>(null);
  const [choosing, setChoosing] = useState(false);
  // Chosen in this opening, for the view it was chosen in.
  const [aim, setAim] = useState<{
    view: string | null;
    to: string | null;
  } | null>(null);
  const place = usePlace(aim && aim.view === folder ? aim.to : folder);
  // Which opening this is: a handing that ends closes only the one it began in.
  const opening = useRef(0);
  const shown = useRef(false);
  shown.current = open;
  const corner = useRef<HTMLDivElement>(null);
  const ball = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const work = useFindWork(api);
  const catching = useFileDrag()?.target === "library";
  const room = useRoom(open, corner);
  const show = (next: boolean) => {
    if (next) opening.current++;
    else setAim(null);
    setOpen(next);
  };
  const close = () => {
    show(false);
    ball.current?.focus({ preventScroll: true });
  };
  useEffect(() => {
    if (!open || topic !== null || choosing) return;
    const press = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (corner.current?.contains(target)) return;
      // A dialog over the page (the topic's confirmation) is not outside.
      if (target?.closest?.('.ui-overlay, [role="dialog"]')) return;
      show(false);
    };
    // Esc with the focus outside the panel (it handles its own) still closes.
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      show(false);
    };
    document.addEventListener("pointerdown", press, true);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", press, true);
      document.removeEventListener("keydown", key);
    };
  }, [open, topic, choosing]);
  return (
    <div
      ref={corner}
      className="find-corner"
      data-open={open || undefined}
      data-catching={catching || undefined}
      style={room ? { ["--find-room" as string]: `${room}px` } : undefined}
    >
      {/* “进行中” folds to its chip and stands 12 px above the ball. */}
      <span className="find-clearance" data-progress-avoid="" />
      <Ball
        ref={ball}
        className="find-ball"
        face="找"
        inked={open}
        aria-label={open ? "收起找文献" : "快捷找文献"}
        aria-expanded={open}
        title={
          open ? "收起找文献" : "快捷找文献：DOI、arXiv 号、PMID、标题或主题"
        }
        busy={work.busy}
        count={work.count}
        catching={catching}
        onClick={() => (open ? close() : show(true))}
      />
      <section
        className="find-panel"
        // A dialog only while open: closed, the page's own keys (the rows'
        // arrows, the preview's Esc) must not take it for one.
        {...(open ? { role: "dialog", "aria-label": "找文献" } : {})}
        inert={!open}
        tabIndex={-1}
        data-progress-avoid={open ? "" : undefined}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || !open || composing(event)) return;
          event.stopPropagation();
          close();
        }}
      >
        <FindPanel
          open={open}
          input={input}
          place={place}
          onPlace={() => setChoosing(true)}
          onTopic={setTopic}
          onSend={() => {
            const began = opening.current;
            // Closed, or closed and opened again, meanwhile: that stays,
            // and the focus is left where the person put it.
            return () => {
              if (began === opening.current && shown.current) close();
            };
          }}
        />
      </section>
      {choosing ? (
        <ChooseFolderDialog
          current={place?.id ?? null}
          none="只放进文献库"
          onChoose={(to) => setAim({ view: folder, to })}
          onClose={() => setChoosing(false)}
        />
      ) : null}
      <TopicConfirm
        query={topic}
        onClose={(started) => {
          setTopic(null);
          if (started) {
            findDraft.clear();
            show(false);
          }
          // The modal gives the focus back as it leaves; ours comes after.
          afterOverlay(() =>
            (started ? ball : input).current?.focus({ preventScroll: true }),
          );
        }}
      />
    </div>
  );
}
