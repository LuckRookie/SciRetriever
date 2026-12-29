import { useEffect, useId, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  Button,
  ExpandRow,
  FoldList,
  Row,
  Rows,
  Select,
} from "../../components/index.js";
import type { FolderRef } from "../../data/intake-progress.js";
import { importPlan } from "../../data/intake-progress.js";
import { IMPORT_FORMATS } from "../../data/imports.js";
import {
  encodingProblem,
  hiddenInFolder,
  pickedFiles,
  planDrop,
  skippedListing,
  sortDrop,
  type DropPlan,
  type DroppedExport,
  type DroppedFile,
} from "../../data/intake-drop.js";
import { useTakesDrops } from "../../data/page-drop.js";
import { invalidateLibraryContents, useApi } from "../../data/query.js";
import { navigate } from "../../data/url.js";
import { intakeStrings } from "../../strings.js";

const toAgents = () =>
  navigate(
    { view: "set", setting: "agents", literature: null },
    { clearSource: true },
  );

/**
 * “其他方式” (page specs “添加文献”): the ways papers come in without being
 * named, a link each, and what files need before they go. Chosen here or
 * dropped on the page, files are sorted into batches (technical 03 6.4.19)
 * and go into `folder`: PDFs at once, an export after its format was seen.
 * The person stays; each batch shows in the list below and in “进行中”.
 */
export function OtherWays({
  folder,
  onCite,
}: {
  folder: FolderRef | null;
  onCite: () => void;
}) {
  const api = useApi(),
    queries = useQueryClient();
  const files = useRef<HTMLInputElement>(null),
    directory = useRef<HTMLInputElement>(null);
  const zotero = useId();
  const [zoteroOpen, setZoteroOpen] = useState(false),
    [plan, setPlan] = useState<DropPlan | null>(null),
    // The format of each export's batch, in the plan's order.
    [formats, setFormats] = useState<readonly string[]>([]);
  useEffect(() => {
    // Folder selection is a non-standard attribute React does not type.
    directory.current?.setAttribute("webkitdirectory", "");
  }, []);
  const start = (value: DropPlan, chosen: readonly string[] = []) => {
    const exports = value.batches.filter((batch) => batch.export);
    void importPlan(api, value, {
      folder,
      onChanged: () => invalidateLibraryContents(queries),
      formatOf: (exported: DroppedExport) =>
        chosen[exports.findIndex((batch) => batch.export === exported)] || null,
    });
    setPlan(null);
  };
  const take = async (list: DroppedFile[]) => {
    if (!list.length) return;
    const next = planDrop(
      await sortDrop(list.filter((item) => !hiddenInFolder(item))),
    );
    const exports = next.batches.flatMap((b) => (b.export ? [b.export] : []));
    setFormats(exports.map((exported) => exported.format ?? ""));
    if (!exports.length && next.batches.length) start(next);
    else setPlan(next);
  };
  useTakesDrops(folder, (list) => void take(list));
  return (
    <div className="intake-other">
      <p className="intake-other-ways">
        <span>其他方式：</span>
        <Button variant="text" size="inline" onPress={onCite}>
          从引用关系扩展
        </Button>
        <Button
          variant="text"
          size="inline"
          aria-expanded={zoteroOpen}
          aria-controls={zotero}
          onPress={() => setZoteroOpen(!zoteroOpen)}
        >
          从 Zotero 导入
        </Button>
        <Button variant="text" size="inline" onPress={toAgents}>
          在网页上收藏
        </Button>
        <Button
          variant="text"
          size="inline"
          onPress={() => files.current?.click()}
        >
          选择文件
        </Button>
        <Button
          variant="text"
          size="inline"
          onPress={() => directory.current?.click()}
        >
          选择文件夹
        </Button>
        <span>文件也可直接拖入窗口任意处</span>
      </p>
      {[files, directory].map((input, at) => (
        <input
          key={at}
          ref={input}
          className="ui-visually-hidden"
          type="file"
          multiple
          aria-label={at ? "选择文件夹" : "选择文件"}
          tabIndex={-1}
          onChange={(event) => {
            void take(pickedFiles(event.target.files));
            event.target.value = "";
          }}
        />
      ))}
      <div id={zotero} hidden={!zoteroOpen} className="intake-other-note">
        <p>
          由 Agent 完成，分类层级、笔记与批注一并导入。
          <Button variant="text" size="inline" onPress={toAgents}>
            连接 Agent
          </Button>
        </p>
        <p>
          从 Zotero 导出的
          BibTeX、RIS（须勾选导出文件）及附件文件夹也可拖入，不含分类层级、笔记与批注。
        </p>
      </div>
      {plan ? (
        <ExportFormats
          plan={plan}
          formats={formats}
          onFormats={setFormats}
          onStart={() => start(plan, formats)}
          onClose={() => setPlan(null)}
        />
      ) : null}
    </div>
  );
}

/** What was put in, once an export's format is to be seen, or nothing can go. */
function ExportFormats({
  plan,
  formats,
  onFormats,
  onStart,
  onClose,
}: {
  plan: DropPlan;
  formats: readonly string[];
  onFormats: (formats: readonly string[]) => void;
  onStart: () => void;
  onClose: () => void;
}) {
  const [listOpen, setListOpen] = useState(false);
  const exports = plan.batches.filter((batch) => batch.export),
    pdfs = plan.batches.find((batch) => !batch.export)?.pdfs.length ?? 0;
  const listing = skippedListing(plan);
  // Each export's format must be chosen and must read its encoding.
  const problems = exports.map((batch, at) =>
    formats[at] ? encodingProblem(batch.export!, formats[at]) : null,
  );
  const waiting =
    problems.find(Boolean) ??
    (exports.every((_, at) => formats[at]) ? null : "请选择导出文件的格式");
  return (
    <>
      <Rows label="本次放入" className="intake-drop-plan">
        {exports.map((batch, at) => {
          const exported = batch.export!,
            name = exported.file.name;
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
                  onFormats(
                    formats.map((format, i) => (i === at ? value : format)),
                  )
                }
                options={[{ value: "", label: "请选择" }, ...IMPORT_FORMATS]}
              />
            </Row>
          );
        })}
        {pdfs ? (
          <Row plain item="pdfs" name={`${pdfs.toLocaleString()} 个 PDF`} />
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
      {plan.ambiguous ? (
        <p className="intake-card-note" role="status">
          {intakeStrings.ambiguousExports}
        </p>
      ) : null}
      {plan.batches.length ? null : (
        <p role="alert">{intakeStrings.nothingToImport}</p>
      )}
      <div className="intake-drop-foot">
        <Button variant="text" onPress={onClose}>
          {exports.length ? "取消" : "关闭"}
        </Button>
        {exports.length ? (
          <Button disabledReason={waiting ?? undefined} onPress={onStart}>
            继续
          </Button>
        ) : null}
      </div>
    </>
  );
}
