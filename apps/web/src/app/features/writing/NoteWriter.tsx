import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "../../components/index.js";
import { OFFLINE, asked, type Said } from "./notes.js";
import { useSession, type WritingSession } from "./session.js";
import { createWordsView } from "./words-view.js";

/** Why nothing can be sent now, or null. */
export const useOffline = (session: WritingSession): string | null =>
  useSession(session, ({ save }) =>
    save === "offline" || save === "only-here" ? OFFLINE : null,
  );

/** A field for what is said, as high as its words; Ctrl+Enter sends it. */
export function NoteText({
  label,
  placeholder,
  value,
  onChange,
  onSend,
}: {
  label: string;
  placeholder?: string;
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
}) {
  return (
    <span className="writing-note-text" data-value={`${value}\n`}>
      <textarea
        className="ui-input"
        aria-label={label}
        {...(placeholder ? { placeholder } : {})}
        rows={1}
        maxLength={10_000}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (
            event.key !== "Enter" ||
            !(event.ctrlKey || event.metaKey) ||
            event.nativeEvent.isComposing
          )
            return;
          event.preventDefault();
          onSend();
        }}
      />
    </span>
  );
}

/** What a note says while it is written: a text, the quoted words changed, or both (page specs “批注”). */
export function NoteWriter({
  session,
  path,
  mono,
  quote,
  colour,
  said,
  action,
  failure,
  onChange,
  onSend,
  onCancel,
}: {
  session: WritingSession;
  path: string;
  mono: boolean;
  quote: string;
  colour: number;
  said: Said;
  action: string;
  /** Why it was not sent, and what can be done about it. */
  failure: ReactNode;
  /** Kept elsewhere too, so that it outlasts this card. */
  onChange: (said: Said) => void;
  onSend: (said: Said) => Promise<void>;
  onCancel: () => void;
}) {
  const [now, setNow] = useState(said);
  const offline = useOffline(session),
    { text, replacement } = asked(now, quote),
    empty = !text && replacement === null;
  const sending = useRef(false);
  const send = async () => {
    if (sending.current || offline || empty) return;
    sending.current = true;
    await onSend(now).finally(() => (sending.current = false));
  };
  const write = (patch: Partial<Said>) => {
    const next = { ...latest.current.now, ...patch };
    latest.current.now = next;
    setNow(next);
    onChange(next);
  };
  const latest = useRef({ now, send, write });
  latest.current = { now, send, write };

  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(
    () =>
      createWordsView(host.current!, {
        label: "原文，可以直接改",
        path,
        mono,
        quote,
        words: latest.current.now.words,
        colour,
        onChange: (words) => latest.current.write({ words }),
        onSend: () => void latest.current.send(),
      }),
    [path, mono, quote, colour],
  );
  return (
    <div className="writing-note-writer">
      <span className="writing-note-label">意见</span>
      <NoteText
        label="意见"
        value={now.text}
        onChange={(text) => write({ text })}
        onSend={() => void send()}
      />
      <span className="writing-note-label">原文，可以直接改</span>
      <div className="writing-note-words" ref={host} />
      <footer>
        {offline || failure ? (
          <div className="writing-note-failure" role="alert">
            {offline ?? failure}
          </div>
        ) : null}
        <Button size="compact" onPress={onCancel}>
          取消
        </Button>
        <Button
          size="compact"
          variant="primary"
          isDisabled={!!offline || empty}
          onPress={send}
        >
          {action}
        </Button>
      </footer>
    </div>
  );
}
