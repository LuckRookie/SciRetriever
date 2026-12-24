import { useState } from "react";
import { createPortal } from "react-dom";
import { useQueryClient } from "@tanstack/react-query";
import type {
  WritingEngine,
  WritingManuscript,
  WritingUpdateRequest,
} from "@sciretriever/contracts";
import { Button, Icon, IconButton, Menu } from "../../components/index.js";
import { writingKeys } from "../../data/writing.js";
import { useShell } from "../../shell/context.js";
import { useManuscriptActions } from "./manuscript-actions.js";
import { PresentPeople, type Present } from "./People.js";
import { mayWrite } from "./persons.js";
import { ShareDialog } from "./ShareDialog.js";

const ENGINES: readonly { id: WritingEngine; label: string }[] = [
  { id: "pdflatex", label: "pdfLaTeX" },
  { id: "xelatex", label: "XeLaTeX" },
  { id: "lualatex", label: "LuaLaTeX" },
];

/** A manuscript's own controls, at the right end of the top bar. */
export function ManuscriptTools({
  about,
  me,
  present,
  colourOf,
  onGo,
  history,
  onHistory,
  mono,
  onMono,
  onChange,
}: {
  about: WritingManuscript;
  me: string;
  /** The other people who have it open. */
  present: readonly Present[];
  colourOf: (account: string) => number;
  /** To where a person is. */
  onGo: (person: Present) => void;
  /** Whether the history is open. */
  history: boolean;
  onHistory: () => void;
  mono: boolean;
  onMono: (on: boolean) => void;
  onChange: (request: WritingUpdateRequest) => void;
}) {
  const { readerBar } = useShell(),
    actions = useManuscriptActions(),
    queries = useQueryClient();
  const [sharing, setSharing] = useState(false);
  const owner = about.role === "owner";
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
              <PresentPeople people={present} colourOf={colourOf} onGo={onGo} />
              {owner ? (
                <Button size="compact" onPress={() => setSharing(true)}>
                  分享
                </Button>
              ) : null}
              <IconButton
                variant="text"
                aria-label="历史"
                aria-pressed={history}
                icon={<Icon name="clock" />}
                onPress={onHistory}
              />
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
                  ...(owner
                    ? [
                        {
                          id: "rename",
                          label: "改名…",
                          onAction: () => actions.rename(about),
                        },
                      ]
                    : []),
                  ...(mayWrite(about.role)
                    ? [
                        {
                          id: "engine",
                          label: "编译引擎",
                          onAction: () => {},
                          submenu: [
                            engine(null, "自动"),
                            ...ENGINES.map((one) => engine(one.id, one.label)),
                          ],
                        },
                      ]
                    : []),
                  {
                    id: "mono",
                    label: "全部等宽",
                    checked: mono,
                    onAction: () => onMono(!mono),
                  },
                  ...(owner
                    ? []
                    : [
                        {
                          id: "agents",
                          label: about.agents
                            ? "Agent 可以参与"
                            : "Agent 不能参与",
                          disabled: true,
                          onAction: () => {},
                        },
                        actions.leave(about),
                      ]),
                ]}
                // The owner may have said otherwise since, which no page is told.
                onOpenChange={(open) => {
                  if (open && !owner)
                    void queries.invalidateQueries({
                      queryKey: writingKeys.manuscript(about.manuscript_id),
                    });
                }}
              />
            </>,
            readerBar,
          )
        : null}
      {actions.dialog}
      {sharing && owner ? (
        <ShareDialog about={about} me={me} onClose={() => setSharing(false)} />
      ) : null}
    </>
  );
}
