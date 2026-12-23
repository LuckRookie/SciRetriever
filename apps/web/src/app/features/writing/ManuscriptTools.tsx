import { createPortal } from "react-dom";
import type {
  WritingEngine,
  WritingManuscript,
  WritingUpdateRequest,
} from "@sciretriever/contracts";
import { Icon, IconButton, Menu } from "../../components/index.js";
import { useShell } from "../../shell/context.js";
import { useManuscriptActions } from "./manuscript-actions.js";

const ENGINES: readonly { id: WritingEngine; label: string }[] = [
  { id: "pdflatex", label: "pdfLaTeX" },
  { id: "xelatex", label: "XeLaTeX" },
  { id: "lualatex", label: "LuaLaTeX" },
];

/** A manuscript's own controls, at the right end of the top bar. */
export function ManuscriptTools({
  about,
  mono,
  onMono,
  onChange,
}: {
  about: WritingManuscript;
  mono: boolean;
  onMono: (on: boolean) => void;
  onChange: (request: WritingUpdateRequest) => void;
}) {
  const { readerBar } = useShell(),
    actions = useManuscriptActions();
  const engine = (id: WritingEngine | null, label: string) => ({
    id: id ?? "auto",
    label,
    checked: about.engine === id,
    onAction: () => onChange({ engine: id }),
  });
  return (
    <>
      {readerBar
        ? createPortal(
            <>
              <IconButton
                variant="text"
                aria-label="导出"
                tip="导出整份稿件（zip）"
                icon={<Icon name="download" />}
                onPress={() => actions.save(about)}
              />
              <Menu
                label="稿件的操作"
                iconOnly
                items={[
                  {
                    id: "rename",
                    label: "改名…",
                    disabled: about.role !== "owner",
                    onAction: () => actions.rename(about),
                  },
                  {
                    id: "engine",
                    label: "编译引擎",
                    onAction: () => {},
                    submenu: [
                      engine(null, "自动"),
                      ...ENGINES.map((one) => engine(one.id, one.label)),
                    ],
                  },
                  {
                    id: "mono",
                    label: "全部等宽",
                    checked: mono,
                    onAction: () => onMono(!mono),
                  },
                ]}
              />
            </>,
            readerBar,
          )
        : null}
      {actions.dialog}
    </>
  );
}
