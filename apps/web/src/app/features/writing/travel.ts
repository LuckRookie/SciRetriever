import { useEffect, useRef, type RefObject } from "react";
import { useToast } from "../../components/index.js";
import { placeInPdf, placeInSource } from "../../data/writing.js";
import { errorMessage } from "../../strings.js";
import { markIndex } from "./marks.js";
import type { PdfHandle } from "./OutputPane.js";
import type { PagePoint } from "./pdf-view.js";
import type { DocFile, LocatedProblem, WritingSession } from "./session.js";
import type { SourceHandle } from "./SourcePane.js";

/** The ways between a place in the source, its place in the PDF and an error. */
export function useTravel({
  session,
  file,
  source,
  pdf,
  turnTo,
  open,
}: {
  session: WritingSession;
  /** The file on screen. */
  file: DocFile | null;
  source: RefObject<SourceHandle | null>;
  pdf: RefObject<PdfHandle | null>;
  turnTo: (side: "source" | "pdf") => void;
  open: (fileId: string) => void;
}) {
  const toast = useToast();
  const jump = useRef<{ file: string; go: (to: SourceHandle) => void }>(null),
    fileNow = useRef<string | null>(null);
  fileNow.current = file?.id ?? null;
  /** To a place in a file, opening it first when it is not the one on screen. */
  const goTo = (target: string, go: (to: SourceHandle) => void) => {
    turnTo("source");
    if (fileNow.current === target && source.current) return go(source.current);
    jump.current = { file: target, go };
    open(target);
  };
  useEffect(() => {
    const waiting = jump.current;
    if (!waiting || waiting.file !== file?.id || !source.current) return;
    jump.current = null;
    waiting.go(source.current);
  }, [file?.id, source]);
  const compiledId = () => session.snapshot().compile?.pdf?.compile_id ?? null;
  return {
    goTo,
    toProblem({ file: target, at }: LocatedProblem) {
      if (target && at)
        goTo(target.id, (to) => {
          const text = session.text(target.id);
          if (text) to.goTo(markIndex(text, at));
        });
    },
    async toPdf(line: number) {
      const compile = compiledId();
      if (!compile || !file) return toast("还没有成稿。");
      try {
        const { boxes } = await placeInPdf(session.id, compile, file.id, line);
        if (!boxes.length) return toast("成稿里没有找到这一处。");
        turnTo("pdf");
        // On a narrow screen the pane is measured before it can scroll.
        requestAnimationFrame(() => pdf.current?.light(boxes));
      } catch (error) {
        toast(errorMessage(error));
      }
    },
    async toSource({ page, x, y }: PagePoint) {
      const compile = compiledId();
      if (!compile) return;
      try {
        const { place } = await placeInSource(session.id, compile, page, x, y);
        if (!place) return toast("源码里没有找到这一处。");
        goTo(place.file_id, (to) => to.goToLine(place.line));
      } catch (error) {
        toast(errorMessage(error));
      }
    },
  };
}
