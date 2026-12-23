import { useEffect, useRef, useState, type DragEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Button,
  ErrorNotice,
  ExpandRow,
  FoldList,
  Row,
  Rows,
  Select,
} from "../../components/index.js";
import { invalidateLibraryContents, useApi } from "../../data/query.js";
import { navigate } from "../../data/url.js";
import { IMPORT_FORMATS } from "../../data/imports.js";
import {
  droppedFiles,
  encodingProblem,
  hiddenInFolder,
  pickedFiles,
  planDrop,
  skippedByBatch,
  skippedListing,
  sortDrop,
  submitBatch,
  type DropPlan,
  type DroppedExport,
  type DroppedFile,
} from "../../data/intake-drop.js";
import { errorMessage, intakeStrings } from "../../strings.js";
import { importPlan } from "../../data/intake-progress.js";

/** A drop as the page holds it: its plan, and whether it has gone in. */
interface Held {
  readonly plan: DropPlan;
  /** Its batches are made: only what it skipped is still shown. */
  readonly started: boolean;
}

/**
 * “文件” (page specs “添加文献 → 文件”): one place for PDFs, folders and
 * exports. A drop is sorted into batches here (technical 03 6.4.19). With no
 * export to use it goes in at once, as the window's drop does; with exports
 * it waits for their formats, then 继续 makes every batch: one batch opens
 * its page, several are followed in “进行中” while you stay.
 */
export function Dropzone() {
  const api = useApi(),
    queries = useQueryClient();
  const files = useRef<HTMLInputElement>(null),
    folder = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false),
    [held, setHeld] = useState<Held | null>(null),
    // The format of each export's batch, in the plan's order.
    [formats, setFormats] = useState<readonly string[]>([]),
    [listOpen, setListOpen] = useState(false),
    [sent, setSent] = useState<{ done: number; total: number } | null>(null);
  useEffect(() => {
    // Folder selection is a non-standard attribute React does not type.
    folder.current?.setAttribute("webkitdirectory", "");
  }, []);
  const plan = held?.plan ?? null;
  const exportBatches = plan?.batches.filter((b) => b.export) ?? [];
  const fileBatch = plan?.batches.find((b) => !b.export) ?? null;
  const listing = plan ? skippedListing(plan) : null;
  const formatOf = (exported: DroppedExport) =>
    formats[exportBatches.findIndex((b) => b.export === exported)] || null;
  const records = () =>
    void queries.invalidateQueries({
      queryKey: ["library", "intake-batches"],
    });
  const changed = () => invalidateLibraryContents(queries);
  /** Every batch made at once, followed in “进行中”; you stay here. */
  const startAll = (value: DropPlan) => {
    void importPlan(api, value, { folder: null, onChanged: changed, formatOf });
    records();
    setHeld({ plan: value, started: true });
  };
  // One batch: its files sent here, then its page opens.
  const submit = useMutation({
    mutationFn: (value: DropPlan) => {
      const only = value.batches[0]!;
      return submitBatch(
        api,
        only,
        only.export ? formatOf(only.export) : null,
        (done, total) => setSent({ done, total }),
      );
    },
    onSuccess: (id, value) => {
      const skipped = skippedListing(value);
      if (skipped) skippedByBatch.set(id, skipped);
      records();
      navigate({ session: id });
    },
    onSettled: () => setSent(null),
  });
  const take = async (list: DroppedFile[]) => {
    if (submit.isPending) return;
    submit.reset();
    setListOpen(false);
    const next = planDrop(
      await sortDrop(list.filter((item) => !hiddenInFolder(item))),
    );
    const exports = next.batches.flatMap((b) => (b.export ? [b.export] : []));
    setFormats(exports.map((exported) => exported.format ?? ""));
    // No export to use: in at once, as the window's drop (page specs).
    if (!exports.length && next.batches.length) startAll(next);
    else setHeld({ plan: next, started: false });
  };
  // Each export's format must be chosen and must read its encoding.
  const problems = exportBatches.map((batch, at) =>
    formats[at] ? encodingProblem(batch.export!, formats[at]) : null,
  );
  const waiting =
    !!held && !held.started && exportBatches.length > 0
      ? (problems.find(Boolean) ??
        (formats.slice(0, exportBatches.length).every(Boolean)
          ? null
          : "请选择导出文件的格式"))
      : null;
  const nothing = !!plan && !held!.started && !plan.batches.length;
  const shown = !!held && !held.started;
  return (
    <div className="intake-drop">
      <div
        className="intake-dropzone"
        data-over={over || undefined}
        aria-label="放置区"
        role="group"
        onDragOver={(event: DragEvent) => {
          event.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(event: DragEvent) => {
          event.preventDefault();
          setOver(false);
          void droppedFiles(event.dataTransfer).then(take);
        }}
      >
        <p className="intake-dropzone-lead">
          将 PDF、文件夹或导出文件拖放到此处，或
          <Button
            size="compact"
            isDisabled={submit.isPending}
            onPress={() => files.current?.click()}
          >
            选择文件
          </Button>
          <Button
            size="compact"
            isDisabled={submit.isPending}
            onPress={() => folder.current?.click()}
          >
            选择文件夹
          </Button>
        </p>
        <p className="ui-description">{intakeStrings.supported}。</p>
        <p className="ui-description">{intakeStrings.supportedAttachments}</p>
        <input
          ref={files}
          className="intake-drop-input"
          type="file"
          multiple
          aria-label="选择文件"
          tabIndex={-1}
          onChange={(event) => {
            void take(pickedFiles(event.target.files));
            event.target.value = "";
          }}
        />
        <input
          ref={folder}
          className="intake-drop-input"
          type="file"
          multiple
          aria-label="选择文件夹"
          tabIndex={-1}
          onChange={(event) => {
            void take(pickedFiles(event.target.files));
            event.target.value = "";
          }}
        />
      </div>
      <p className="ui-description">{intakeStrings.zoteroExport}</p>
      {(shown && plan!.batches.length) || listing ? (
        <Rows label="本次放入" className="intake-drop-plan">
          {shown
            ? exportBatches.map((batch, at) => {
                const exported = batch.export!;
                const name = exported.file.name;
                return (
                  <Row
                    key={`${exported.path ?? name}:${at}`}
                    plain
                    item="export"
                    label={name}
                    name={
                      <>
                        {name}
                        {exported.encoding === "gb18030" ? (
                          <small>{intakeStrings.gb18030}</small>
                        ) : null}
                        {batch.pdfs.length ? (
                          <small>{`配对 ${batch.pdfs.length.toLocaleString()} 个 PDF`}</small>
                        ) : null}
                      </>
                    }
                    error={problems[at] ?? undefined}
                  >
                    <Select
                      label={`格式 · ${name}`}
                      value={formats[at] ?? ""}
                      onChange={(value) =>
                        setFormats(
                          formats.map((format, i) =>
                            i === at ? value : format,
                          ),
                        )
                      }
                      options={[
                        { value: "", label: "请选择" },
                        ...IMPORT_FORMATS,
                      ]}
                    />
                  </Row>
                );
              })
            : null}
          {shown && fileBatch ? (
            <Row
              plain
              item="pdfs"
              name={`${fileBatch.pdfs.length.toLocaleString()} 个 PDF`}
            />
          ) : null}
          {listing ? (
            <ExpandRow
              plain
              item="skipped"
              name={listing.summary}
              open={listOpen}
              onOpenChange={setListOpen}
              body={
                <FoldList
                  groups={listing.groups}
                  foot={listing.foot}
                  label={listing.summary}
                />
              }
            />
          ) : null}
        </Rows>
      ) : null}
      {plan?.ambiguous ? (
        <p className="intake-drop-note" role="status">
          {intakeStrings.ambiguousExports}
        </p>
      ) : null}
      {nothing ? <p role="alert">{intakeStrings.nothingToImport}</p> : null}
      {shown && exportBatches.length ? (
        <div className="intake-drop-foot">
          {sent ? (
            <p role="status">
              正在上传文件 {sent.done.toLocaleString()} /{" "}
              {sent.total.toLocaleString()}…
            </p>
          ) : null}
          <Button
            variant="primary"
            isPending={submit.isPending}
            disabledReason={waiting ?? undefined}
            onPress={() => {
              if (plan!.batches.length === 1) submit.mutate(plan!);
              else startAll(plan!);
            }}
          >
            继续
          </Button>
        </div>
      ) : null}
      {submit.isError ? (
        <ErrorNotice
          message={errorMessage(submit.error)}
          retained="文献库未变化；重新放入即可重试。"
        />
      ) : null}
    </div>
  );
}
