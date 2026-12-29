import { lazy, Suspense, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type {
  TaskPaperAction,
  TaskPaperProcess,
  TaskSummary,
} from "@sciretriever/contracts";
import { Button, Dialog, Skeleton } from "../../components/index.js";
import { useAccount } from "../../data/accounts.js";
import { readLiterature } from "../../data/library.js";
import { causeText, causeTone } from "../../data/process-text.js";
import { useApi } from "../../data/query.js";
import { useRedo } from "./use-redo.js";
import { useTaskControl } from "../../data/task-control.js";
import { navigate } from "../../data/url.js";
import { useShell } from "../../shell/context.js";

const OperationDialog = lazy(() =>
  import("../library/OperationDialog.js").then((module) => ({
    default: module.OperationDialog,
  })),
);
const MetadataFields = lazy(() =>
  import("../archive/MetadataFields.js").then((module) => ({
    default: module.MetadataFields,
  })),
);

/** Why the paper did not succeed and what can be done, above all it tells. */
export function CauseBlock({
  process,
  summary,
}: {
  process: TaskPaperProcess;
  summary: TaskSummary;
}) {
  const { cause, paper } = process;
  const [dialog, setDialog] = useState<"upload" | "acquire" | "doi" | null>(
    null,
  );
  if (!cause) return null;
  const { title, note } = causeText(cause, paper.unfinished),
    id = paper.literature_id;
  const close = () => setDialog(null);
  return (
    <section
      className="task-cause"
      data-tone={causeTone(cause, summary.kind, paper.unfinished)}
      aria-label="未成功的原因"
    >
      <h3>{title}</h3>
      {note ? <p>{note}</p> : null}
      <div className="task-cause-actions">
        {actionsFor(cause).map((action) => (
          <CauseAction
            key={action}
            action={action}
            process={process}
            summary={summary}
            onDialog={setDialog}
          />
        ))}
      </div>
      {dialog && id ? (
        <Suspense fallback={null}>
          {dialog === "doi" ? (
            <Dialog title="修改书目" isOpen onOpenChange={close}>
              <Suspense fallback={<Skeleton />}>
                <MetadataFields id={id} />
              </Suspense>
              <div className="form-actions">
                <Button variant="primary" onPress={() => setDialog("acquire")}>
                  重新获取 PDF
                </Button>
              </div>
            </Dialog>
          ) : (
            <OperationDialog ids={[id]} kind={dialog} onClose={close} />
          )}
        </Suspense>
      ) : null}
    </section>
  );
}

/** A model that is not set up is put right in the settings first. */
const UNCONFIGURED = new Set([
  "knowledge-unconfigured",
  "agent-role-unconfigured",
  "agent-unconfigured",
  "agent-configuration",
]);
const actionsFor = ({
  actions,
  detail,
}: NonNullable<TaskPaperProcess["cause"]>): readonly TaskPaperAction[] =>
  detail && UNCONFIGURED.has(detail) && !actions.includes("check-settings")
    ? ["check-settings", ...actions]
    : actions;

function CauseAction({
  action,
  process: { cause, paper, job_id },
  summary,
  onDialog,
}: {
  action: TaskPaperAction;
  process: TaskPaperProcess;
  summary: TaskSummary;
  onDialog: (dialog: "upload" | "acquire" | "doi") => void;
}) {
  const shell = useShell(),
    control = useTaskControl(),
    redo = useRedo(),
    member = useAccount().data?.role === "member";
  const id = paper.literature_id;
  switch (action) {
    case "edit-doi":
      return id ? (
        <Button onPress={() => onDialog("doi")}>修改 DOI</Button>
      ) : null;
    case "upload-pdf":
      return id ? (
        <Button onPress={() => onDialog("upload")}>上传 PDF</Button>
      ) : null;
    case "open-page":
      return id ? <PageLink id={id} /> : null;
    case "sign-in-and-retry":
      return id ? (
        <Button onPress={() => onDialog("acquire")}>登录后重新获取</Button>
      ) : null;
    case "retry":
      if (summary.kind === "acquire-pdf" && id)
        return <Button onPress={() => onDialog("acquire")}>重新获取</Button>;
      // The whole task, where it is over; what was done is not done again.
      if (summary.status !== "failed" && summary.status !== "interrupted")
        return null;
      return (
        <Button
          onPress={async () => {
            const notice = await control(
              job_id,
              summary.status === "interrupted" ? "resume" : "retry",
            );
            if (notice) shell.notify(notice);
          }}
        >
          重试
        </Button>
      );
    case "redo":
      return id ? (
        <Button onPress={() => redo([{ literature_id: id }])}>重做</Button>
      ) : null;
    case "check-settings":
      return member ? (
        <span>请联系管理员</span>
      ) : (
        <Button
          onPress={() =>
            navigate({
              view: "set",
              setting: settingOf(cause, summary.kind),
              literature: null,
            })
          }
        >
          前往设置
        </Button>
      );
  }
}
const settingOf = (
  cause: TaskPaperProcess["cause"],
  kind: TaskSummary["kind"],
) =>
  kind === "acquire-pdf"
    ? "acquire"
    : cause?.code === "service-unreachable" ||
        cause?.detail === "parser-credential-rejected"
      ? "fulltext"
      : "models";

/** The article's own page, by its DOI; nothing without one. */
function PageLink({ id }: { id: string }) {
  const api = useApi();
  const paper = useQuery({
    queryKey: ["literature", id],
    queryFn: ({ signal }) => readLiterature(api, id, signal),
  });
  const doi = paper.data?.literature.metadata.identifiers.find(
    ({ namespace }) => namespace === "doi",
  )?.value;
  return doi ? (
    <a
      className="ui-button"
      href={`https://doi.org/${encodeURI(doi)}`}
      target="_blank"
      rel="noreferrer"
    >
      打开网页
    </a>
  ) : null;
}
