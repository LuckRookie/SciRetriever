import { useEffect, useLayoutEffect, useState, type RefObject } from "react";
import { preferences } from "../../data/preferences.js";

const FILES_KEY = "writing:files:v1",
  SPLIT_KEY = "writing:split:v1";
/** Below the first the files give way, below the second one pane shows at a time. */
const WITH_FILES = 1100,
  TWO_PANES = 760,
  FILES = 236,
  LEAST = 320;

/** How a manuscript's page is divided at its width (page specs “稿件页”). */
export function useLayout(root: RefObject<HTMLElement | null>) {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const measure = () => setWidth(root.current?.clientWidth ?? 0);
    measure();
    const observer = new ResizeObserver(measure);
    if (root.current) observer.observe(root.current);
    return () => observer.disconnect();
  }, [root]);
  const measured = width > 0,
    roomy = width >= WITH_FILES,
    narrow = measured && width < TWO_PANES;
  const [filesOpen, setFilesOpen] = useState(
    () => preferences.read(FILES_KEY) !== "closed",
  );
  // Put away as the window narrows, back as it was when there is room again.
  useEffect(() => {
    if (measured)
      setFilesOpen(roomy && preferences.read(FILES_KEY) !== "closed");
  }, [roomy, measured]);
  const [side, setSide] = useState<"source" | "pdf">("source");
  const [share, setShare] = useState(
    () => Number(preferences.read(SPLIT_KEY)) || 0.5,
  );
  const work = Math.max(0, width - (filesOpen && !narrow ? FILES : 0)),
    most = Math.max(LEAST, work - LEAST);
  return {
    narrow,
    filesOpen,
    toggleFiles: () => {
      if (roomy) preferences.write(FILES_KEY, filesOpen ? "closed" : "open");
      setFilesOpen(!filesOpen);
    },
    /** To the source or the PDF; on a narrow screen it takes the whole page. */
    turnTo: (to: "source" | "pdf") => {
      setSide(to);
      if (narrow) setFilesOpen(false);
    },
    side,
    /** The PDF's side of the split. */
    split: {
      width: narrow
        ? work
        : Math.round(Math.min(most, Math.max(LEAST, work * share))),
      min: narrow ? 0 : LEAST,
      max: narrow ? work : most,
      defaultWidth: Math.round(work / 2),
      collapsed: narrow && side === "source",
      onWidthChange: (value: number) => {
        if (narrow) return;
        setShare(value / work);
        preferences.write(SPLIT_KEY, (value / work).toFixed(4));
      },
    },
  };
}
