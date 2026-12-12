import { Assignment } from "../tags/Assignment.js";
import {
  openBatch,
  openFolder,
  folderPaths,
  useFolders,
} from "../library/Folders.js";
import { MetadataFields } from "../archive/MetadataFields.js";
import { StepActions } from "../archive/StepActions.js";
import { OperationDialog } from "../library/OperationDialog.js";
import { useState, type ReactNode } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import {
  ARTICLE_KIND_LABELS,
  PUBLICATION_FORM_LABELS,
  parseLiteratureSearchItem,
  parseReferenceDetail,
  type LiteratureDetail,
  type TextLevel,
} from "@sciretriever/contracts";
import {
  Button,
  Disclosure,
  ErrorNotice,
  Icon,
  IconButton,
  TechDetails,
  Popover,
  RichTitle,
} from "../../components/index.js";
import { useApi } from "../../data/query.js";
import {
  emptyQuery,
  paperAuthors,
  paperCitation,
  paperTitleParts,
} from "../../data/library.js";
import { navigate } from "../../data/url.js";
import { useShell } from "../../shell/context.js";
import { record } from "../../data/wire.js";
import {
  errorMessage,
  layerStrings,
  statusLabels,
  textAccount,
} from "../../strings.js";
import { copyText } from "../../../browser-platform.js";
import { EvidencePreview } from "./SummaryView.js";
import { readReadingStatus } from "../../data/reading-status.js";
import { useStructureAnnotation } from "./structure.js";

function Relations({
  id,
  direction,
}: {
  id: string;
  direction: "references" | "cited-by";
}) {
  const api = useApi(),
    shell = useShell(),
    [selected, setSelected] = useState<string | null>(null);
  const query = useInfiniteQuery({
    queryKey: ["literature", id, "references", direction],
    initialPageParam: null as string | null,
    queryFn: async ({ signal, pageParam }) => {
      const value = await api.query(
        "references",
        { literature_id: id, direction, limit: 25, cursor: pageParam },
        signal,
      );
      const p = record(value.page, "references");
      if (
        !Array.isArray(p.items) ||
        (p.next_cursor !== null && typeof p.next_cursor !== "string")
      )
        throw new Error("引用分页返回的数据无效，请刷新后重试");
      return {
        items: p.items.map((raw) => {
          const r = record(raw, "reference");
          return {
            reference: record(r.reference, "reference id"),
            item: parseLiteratureSearchItem(r.related_literature),
            supports: Number(r.support_count),
          };
        }),
        cursor: p.next_cursor as string | null,
      };
    },
    getNextPageParam: (page) => page.cursor,
  });
  const evidence = useQuery({
    queryKey: ["literature", "reference", selected],
    enabled: !!selected,
    queryFn: async ({ signal }) => {
      const value = parseReferenceDetail(
        (await api.query("reference", { reference_id: selected }, signal))
          .detail,
      );
      if (value.reference.reference_id !== selected)
        throw new Error("引用来源不匹配");
      return value;
    },
  });
  return (
    <div className="reader-relations">
      {query.error && (
        <ErrorNotice
          message={errorMessage(query.error)}
          onRetry={() => {
            void query.refetch();
          }}
        />
      )}
      {query.data?.pages
        .flatMap((page) => page.items)
        .map((row) => (
          <div key={String(row.reference.reference_id)}>
            <Button
              variant="text"
              onPress={() => shell.openPaper(row.item.literature.literature_id)}
            >
              <RichTitle parts={paperTitleParts(row.item)} />
            </Button>
            <Button
              variant="text"
              size="compact"
              onPress={() => setSelected(String(row.reference.reference_id))}
            >
              来源证据（{row.supports}）
            </Button>
          </div>
        ))}
      {!query.isPending &&
        !query.data?.pages.some((page) => page.items.length) && (
          <p>尚无已保存的关系，不代表原文无参考文献。</p>
        )}
      {query.hasNextPage && (
        <Button
          isPending={query.isFetchingNextPage}
          onPress={async () => {
            await query.fetchNextPage();
          }}
        >
          加载更多引用
        </Button>
      )}
      {evidence.error && <ErrorNotice message={errorMessage(evidence.error)} />}{" "}
      {evidence.data && (
        <Disclosure title="所选引用的来源证据" defaultExpanded>
          <ul>
            {evidence.data.supports.map((support, index) => (
              <li key={index}>
                {support.source.kind === "provider_relation"
                  ? "由书目来源提供的关系"
                  : support.source.kind === "metadata_reference_text"
                    ? `书目参考文献第 ${support.source.reference_index + 1} 条`
                    : `全文参考文献第 ${support.source.reference_index + 1} 项`}
              </li>
            ))}
          </ul>
          <TechDetails
            copyText={JSON.stringify(evidence.data.supports, null, 2)}
          >
            <pre>{JSON.stringify(evidence.data.supports, null, 2)}</pre>
          </TechDetails>
        </Disclosure>
      )}
    </div>
  );
}
/**
 * The original's reference list (reading-experience 3.7 item 3), from the
 * proofread text's structure annotation: folded under its count.
 */
function OriginalReferences({ document }: { document: string }) {
  const annotation = useStructureAnnotation(document, true);
  if (annotation.error)
    return (
      <ErrorNotice
        message={errorMessage(annotation.error)}
        onRetry={() => {
          void annotation.refetch();
        }}
      />
    );
  const references = annotation.data?.references ?? [];
  if (!references.length) return null;
  return (
    <section className="reader-original-references" aria-label="原文参考文献">
      <Disclosure
        title={`原文参考文献 · ${references.length.toLocaleString()}`}
      >
        <ol>
          {references.map((r) => (
            <li key={r.reference_index}>
              {r.text}
              {r.doi ? (
                <Button
                  variant="text"
                  size="compact"
                  onPress={() =>
                    navigate({
                      view: "lib",
                      literature: null,
                      query: JSON.stringify({
                        identifiers: [{ namespace: "doi", value: r.doi }],
                      }),
                    })
                  }
                >
                  在文献库中查找
                </Button>
              ) : null}
            </li>
          ))}
        </ol>
      </Disclosure>
    </section>
  );
}
/**
 * “关联” (reading-experience 1.4, 3.7): always there, since citations between
 * papers need no processing. Of the overview, the rows 被引用 and 引用; the
 * rest (一致, 矛盾, the topic pages, by key point) waits for processing.
 * Below it, the original's reference list when there is a proofread text
 * (`document`, its version; null for none or a draft).
 */
export function ReaderRelations({
  detail,
  document = null,
}: {
  detail: LiteratureDetail;
  document?: string | null;
}) {
  const [open, setOpen] = useState<"references" | "cited-by" | null>(null);
  const id = detail.literature.literature_id;
  const rows = [
    {
      key: "cited-by" as const,
      label: "被引用",
      total: null,
      library: detail.cited_by_count,
    },
    {
      key: "references" as const,
      label: "引用",
      total: detail.reference_count,
      library: null,
    },
  ];
  // Plan 25 block 30: no citation data at all is said in one sentence, not
  // as a table of dashes and noughts.
  const overview =
    !detail.reference_count && !detail.cited_by_count ? (
      <section className="reader-relations-overview" aria-label="库内概况">
        <h3>库内概况</h3>
        <p className="reader-relations-empty">尚无本文献的引用数据。</p>
      </section>
    ) : (
      <section className="reader-relations-overview" aria-label="库内概况">
        <h3>库内概况</h3>
        <table className="reader-relations-table">
          <thead>
            <tr>
              <td />
              <th scope="col">总数</th>
              <th scope="col">库内数</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.key}>
                <th scope="row">
                  <Button
                    variant="text"
                    size="compact"
                    aria-expanded={open === row.key}
                    onPress={() =>
                      setOpen((value) => (value === row.key ? null : row.key))
                    }
                  >
                    {row.label}
                  </Button>
                </th>
                <td>{row.total === null ? "—" : row.total.toLocaleString()}</td>
                <td>
                  {row.library === null ? "—" : row.library.toLocaleString()}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {open ? <Relations key={open} id={id} direction={open} /> : null}
      </section>
    );
  return (
    <>
      {overview}
      {document ? <OriginalReferences document={document} /> : null}
    </>
  );
}
/** One archive fact: done, in progress, needs attention, or not yet. */
function Step({
  state,
  children,
}: {
  state: "done" | "pending" | "warning" | "todo";
  children: ReactNode;
}) {
  return (
    <li className="reader-step" data-state={state}>
      <span aria-hidden="true">
        {state === "done" ? (
          <Icon name="check" />
        ) : state === "warning" ? (
          <Icon name="warning" />
        ) : null}
      </span>
      <div>{children}</div>
    </li>
  );
}
/** A text's account of where its words came from (technical 04 §8.10). */
function useReadingStatus(assetId: string | null, enabled: boolean) {
  const api = useApi();
  return useQuery({
    queryKey: ["document", "reading-status", assetId],
    queryFn: ({ signal }) => readReadingStatus(api, assetId!, signal),
    enabled: enabled && !!assetId,
    retry: false,
  });
}
/**
 * One text in 材料 (reading-experience 1.4 item 5): its level in one
 * sentence — for a proofread text the paragraphs the Agent and people
 * changed, never the parsed block count — and, on a line of its own, the
 * pages whose words were recognised because the PDF has none of its own.
 */
function TextAccount({
  part,
  assetId,
  level,
  long,
  imageOnlyPages,
  load,
}: {
  /** “补充材料 n”; null for the main text. */
  part: string | null;
  assetId: string | null;
  level: TextLevel | null;
  long: { pages: number } | null;
  /** A draft's pages without their own text (its draft facts). */
  imageOnlyPages: number | null;
  load: boolean;
}) {
  const status = useReadingStatus(
    assetId,
    load && (level === "proofread" || !!long),
  ).data;
  const { sentence, scanned } = textAccount({
    level,
    long,
    status: status ?? null,
    imageOnlyPages,
  });
  return (
    <>
      <p className="reader-text-account">
        {part ? `${part}：` : ""}
        {sentence}
      </p>
      {scanned ? <p className="ui-description">{scanned}</p> : null}
    </>
  );
}
export function ReaderInformation({
  detail,
  pdfPages = null,
  archivePrimaryElsewhere = false,
  layers = null,
  load = true,
}: {
  detail: LiteratureDetail;
  /** False until the reader's first screen is drawn: its reads wait for it. */
  load?: boolean;
  /** The original PDF's pages as the PDF view counted them, when it has. */
  pdfPages?: number | null;
  /**
   * Spec 1.4, 3.9: the “概览与脉络” row, once the text's description says
   * whether it has them; `reason` says why not.
   */
  layers?: { reason: string | null } | null;
  /** The text area already shows “建立文献档案” as the screen's one primary button. */
  archivePrimaryElsewhere?: boolean;
}) {
  const api = useApi(),
    shell = useShell(),
    folders = useFolders(),
    [expanded, setExpanded] = useState(false),
    [editing, setEditing] = useState<"metadata" | "tags" | null>(null),
    [versionsOpen, setVersionsOpen] = useState(false),
    [operation, setOperation] = useState<
      "archive" | "export" | "identity" | null
    >(null);
  // Page specs “删除的文献”: a paper in 最近删除 is read, not changed.
  const readOnly = !!detail.deleted_at;
  const assetId = detail.primary_pdf?.asset.asset_id ?? null,
    maintenance = api.workspace.capabilities.maintenance && !readOnly;
  const status = detail.literature.status,
    long = status === "READY" ? (detail.long_document ?? null) : null;
  // The proofread text's account also counts the PDF's pages.
  const reading = useReadingStatus(
    assetId,
    load && (detail.text_level === "proofread" || !!long),
  );
  const pages = reading.data?.total_pages ?? long?.pages ?? (pdfPages || null);
  const id = detail.literature.literature_id,
    m = detail.literature.metadata,
    doi = m.identifiers.find((value) => value.namespace === "doi")?.value,
    otherIdentifiers = m.identifiers.filter(
      (value) => value.namespace !== "doi",
    );
  // Archiving parses first when needed (Owner 2026-10-30): one next step.
  const next = status === "ASSET_READY" ? "archive" : null,
    unparsed = next && detail.missing_step === "raw-parse";
  // The supplements with a default text, each a line of its own.
  const supplements = detail.additional_assets.filter(
    (part) => !!part.default_text,
  );
  const hasText = !!detail.text_level || !!long;
  const statusLine =
    status === "ARCHIVING"
      ? statusLabels.ARCHIVING!
      : status === "ARCHIVE_FAILED"
        ? "全文解析失败，可重新解析"
        : null;
  const anyDraft =
    detail.text_level === "draft" ||
    supplements.some((part) => part.default_text?.text_level === "draft");
  const identity = detail.primary_pdf
    ? (detail.primary_pdf.article_identity_status ?? "unverified")
    : null;
  const tags = [...(detail.tags ?? [])].sort((a, b) => a.rank - b.rank),
    paths = new Map(
      folderPaths(folders.data?.items ?? []).map((p) => [p.id, p.label]),
    ),
    memberOf = (detail.folder_ids ?? []).filter((f) => paths.has(f));
  const kind = [
    m.publication_form ? PUBLICATION_FORM_LABELS[m.publication_form] : null,
    m.article_kind ? ARTICLE_KIND_LABELS[m.article_kind] : null,
  ].filter(Boolean);
  /** Each term opens the library filtered by it. */
  const terms = (
    field: "keywords" | "subject_terms",
    values: readonly string[],
  ) => (
    <span className="reader-terms" data-field={field}>
      {values.map((value) => (
        <Button
          key={value}
          variant="text"
          size="compact"
          className="reader-term"
          aria-label={`在文献库查看${field === "keywords" ? "作者关键词" : "主题词"}“${value}”`}
          onPress={() =>
            navigate({
              view: "lib",
              literature: null,
              query: JSON.stringify({ ...emptyQuery(), [field]: [value] }),
            })
          }
        >
          {value}
        </Button>
      ))}
    </span>
  );
  // Only what the metadata holds: a missing field is left out, not "未提供".
  const fields: [string, ReactNode][] = [
    ["作者", paperAuthors(detail)],
    ...(m.venue
      ? [["期刊", <cite key="venue">{m.venue}</cite>] as [string, ReactNode]]
      : []),
    ...(m.publication_date || m.publication_year
      ? [
          ["发表", m.publication_date ?? String(m.publication_year)] as [
            string,
            ReactNode,
          ],
        ]
      : []),
    ...(m.volume || m.issue
      ? [
          [
            "卷期",
            [m.volume && `第 ${m.volume} 卷`, m.issue && `第 ${m.issue} 期`]
              .filter(Boolean)
              .join("，"),
          ] as [string, ReactNode],
        ]
      : []),
    ...(m.pages ? [["页码", m.pages] as [string, ReactNode]] : []),
    ...(m.publisher ? [["出版方", m.publisher] as [string, ReactNode]] : []),
    ...(kind.length ? [["类型", kind.join("，")] as [string, ReactNode]] : []),
    ...(m.language ? [["语言", m.language] as [string, ReactNode]] : []),
    ...(doi
      ? [
          [
            "DOI",
            <span className="reader-doi" key="doi">
              <a
                href={`https://doi.org/${encodeURIComponent(doi)}`}
                target="_blank"
                rel="noopener noreferrer"
              >
                {doi}
              </a>
              <IconButton
                size="inline"
                variant="text"
                aria-label="复制 DOI"
                icon={<Icon name="copy" />}
                onPress={() => {
                  void copyText(doi)
                    .then(() => shell.notify("DOI 已复制"))
                    .catch(() =>
                      shell.notify("浏览器未允许复制，可选择 DOI 文本复制。"),
                    );
                }}
              />
            </span>,
          ] as [string, ReactNode],
        ]
      : []),
    ...otherIdentifiers.map(
      (i) => [i.namespace.toUpperCase(), i.value] as [string, ReactNode],
    ),
    ...(m.keywords.length
      ? [["作者关键词", terms("keywords", m.keywords)] as [string, ReactNode]]
      : []),
    ...(m.subject_terms.length
      ? [
          ["主题词", terms("subject_terms", m.subject_terms)] as [
            string,
            ReactNode,
          ],
        ]
      : []),
    ...(detail.intake_batches.length
      ? [
          [
            "批次",
            <span className="reader-batches" key="batches">
              {detail.intake_batches.map((batch) => (
                <Button
                  key={batch.batch_id}
                  variant="text"
                  size="compact"
                  onPress={() => openBatch(batch.batch_id)}
                >
                  {batch.label}
                </Button>
              ))}
            </span>,
          ] as [string, ReactNode],
        ]
      : []),
  ];
  return (
    <>
      <section className="reader-info-metadata" aria-label="书目">
        {/* The title is already on the tab and the page; the panel adds the rest. */}
        <dl className="reader-fields">
          {fields.map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        <div className="reader-action-group">
          <Button
            variant="text"
            size="compact"
            onPress={() => {
              void copyText(paperCitation(detail))
                .then(() => shell.notify("引用已复制"))
                .catch(() =>
                  shell.notify("浏览器未允许复制，可选择书目信息手动复制。"),
                );
            }}
          >
            复制引用
          </Button>
          {api.kind === "workspace" ? (
            <Button
              variant="text"
              size="compact"
              onPress={() => setOperation("export")}
            >
              导出书目
            </Button>
          ) : null}
          {readOnly ? null : (
            <Button
              variant="text"
              size="compact"
              aria-expanded={editing === "metadata"}
              onPress={() =>
                setEditing((value) =>
                  value === "metadata" ? null : "metadata",
                )
              }
            >
              {editing === "metadata" ? "收起书目编辑" : "编辑书目"}
            </Button>
          )}
        </div>
        {editing === "metadata" && !readOnly ? (
          <MetadataFields id={id} />
        ) : null}
      </section>
      <section>
        <h3>摘要</h3>
        {m.abstract ? (
          <>
            <p className={expanded ? "" : "reader-abstract-clamped"}>
              {m.abstract}
            </p>
            <Button
              size="compact"
              variant="text"
              onPress={() => setExpanded((value) => !value)}
            >
              {expanded ? "收起摘要" : "展开摘要"}
            </Button>
          </>
        ) : (
          <p className="reader-quiet">
            {readOnly
              ? "书目中无摘要。"
              : detail.literature.status === "READY"
                ? "书目中无摘要，可在“编辑书目”中补充。"
                : "书目中无摘要，解析全文时将从全文补充。"}
          </p>
        )}
      </section>
      <section>
        <h3>标签</h3>
        <div className="paper-tags reader-tags">
          {tags.map((t) => (
            <span
              key={t.tag_id}
              className={t.rank === 1 ? "paper-tag primary" : "paper-tag"}
              title={t.rank === 1 ? "主标签" : undefined}
            >
              {t.name}
            </span>
          ))}
          {!tags.length ? (
            <span className="reader-quiet">尚无标签。</span>
          ) : null}
        </div>
        {readOnly ? null : (
          <>
            <Button
              variant="text"
              size="compact"
              aria-expanded={editing === "tags"}
              onPress={() =>
                setEditing((value) => (value === "tags" ? null : "tags"))
              }
            >
              {editing === "tags" ? "收起标签编辑" : "编辑标签"}
            </Button>
            {editing === "tags" ? <Assignment id={id} /> : null}
          </>
        )}
      </section>
      {memberOf.length ? (
        <section>
          <h3>文件夹</h3>
          <ul className="reader-folders">
            {memberOf.map((folder) => (
              <li key={folder}>
                <Button
                  variant="text"
                  size="compact"
                  icon={<Icon name="folder" />}
                  onPress={() => openFolder(folder)}
                >
                  {paths.get(folder)}
                </Button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <section className="reader-info-archive">
        <h3>材料</h3>
        {/* Reading-experience 1.4 item 5: is there a PDF, is it this paper,
            was its text checked against it. Citations between papers are in
            “关联” only. */}
        <ul className="reader-steps">
          <Step state={detail.primary_pdf ? "done" : "todo"}>
            {detail.primary_pdf
              ? pages
                ? `原始 PDF · ${pages.toLocaleString()} 页`
                : "原始 PDF"
              : "尚无原始 PDF"}
          </Step>
          {identity ? (
            <Step
              state={
                identity === "match-supported"
                  ? "done"
                  : identity === "conflict"
                    ? "warning"
                    : "todo"
              }
            >
              {
                {
                  unverified: "尚未核对 PDF 是否为本文献",
                  "match-supported": "已核对：PDF 与本文献一致",
                  conflict: "PDF 可能不是本文献",
                  "insufficient-evidence":
                    "已核对，但证据不足以确认 PDF 为本文献",
                }[identity]
              }
              {detail.primary_pdf?.article_identity_assessment ? (
                <Disclosure title="核对依据">
                  <p>{detail.primary_pdf.article_identity_assessment.reason}</p>
                  <div className="reader-evidence-list">
                    {detail.primary_pdf.article_identity_assessment.evidence.map(
                      (item, index) => (
                        <Popover
                          key={index}
                          label={`核对依据 ${index + 1}`}
                          trigger={<span>[{index + 1}]</span>}
                        >
                          <EvidencePreview
                            evidence={item.evidence}
                            index={index + 1}
                          />
                        </Popover>
                      ),
                    )}
                  </div>
                </Disclosure>
              ) : null}
              {identity !== "match-supported" && maintenance ? (
                <Button
                  variant="text"
                  size="compact"
                  onPress={() => setOperation("identity")}
                >
                  核对身份
                </Button>
              ) : null}
            </Step>
          ) : null}
          <Step
            state={
              status === "READY"
                ? "done"
                : status === "ARCHIVE_FAILED"
                  ? "warning"
                  : status === "ARCHIVING"
                    ? "pending"
                    : "todo"
            }
          >
            {hasText ? (
              <TextAccount
                part={null}
                assetId={assetId}
                level={detail.text_level ?? null}
                long={long}
                imageOnlyPages={
                  detail.primary_pdf?.default_text?.draft_facts
                    ?.image_only_pages ?? null
                }
                load={load}
              />
            ) : (
              <p className="reader-text-account">
                {statusLine ??
                  (next && !unparsed ? "已解析 PDF，尚无全文" : "尚无全文")}
              </p>
            )}
            {hasText && statusLine ? (
              <p className="ui-description">{statusLine}</p>
            ) : null}
            {supplements.map((part, index) => (
              <TextAccount
                key={part.asset.asset_id}
                part={`补充材料 ${index + 1}`}
                assetId={part.asset.asset_id}
                level={part.default_text!.text_level}
                long={null}
                imageOnlyPages={
                  part.default_text!.draft_facts?.image_only_pages ?? null
                }
                load={load}
              />
            ))}
            {/* Reading-experience 3.4: a draft takes no edits. */}
            {anyDraft ? (
              <p className="ui-description">
                未校对的全文不接受改字，解析全文并校对后再修改
              </p>
            ) : null}
          </Step>
          {layers ? (
            <Step state={layers.reason ? "todo" : "done"}>
              {layerStrings.material}：{layers.reason ?? layerStrings.present}
            </Step>
          ) : null}
        </ul>
        {detail.other_versions.length ? (
          <>
            <ul className="reader-relation-list">
              <li>
                <Button
                  variant="text"
                  size="compact"
                  aria-expanded={versionsOpen}
                  onPress={() => setVersionsOpen((value) => !value)}
                >
                  <span>其他版本</span>
                  <span className="reader-count">
                    {detail.other_versions.length.toLocaleString()} 个
                  </span>
                </Button>
              </li>
            </ul>
            {versionsOpen ? (
              <div className="reader-relations">
                {detail.other_versions.map((version) => (
                  <div key={version.literature.literature_id}>
                    <Button
                      variant="text"
                      onPress={() =>
                        shell.openPaper(version.literature.literature_id)
                      }
                    >
                      <RichTitle parts={paperTitleParts(version)} />
                    </Button>
                  </div>
                ))}
              </div>
            ) : null}
          </>
        ) : null}
        {next && maintenance ? (
          <div className="reader-next-step">
            <p>
              {/* Reading-experience 3.4: what archiving adds to a draft. */}
              {detail.text_level === "draft"
                ? "已有未校对的全文，可阅读和翻译；解析全文后得到已校对的全文，可编辑文字和运行算子。"
                : "解析全文后可阅读全文、翻译和运行算子。"}
              {unparsed
                ? "将使用 MinerU 解析版面，并调用模型校订全文、补全书目。"
                : "将调用模型校订全文、补全书目。"}
            </p>
          </div>
        ) : null}
        {maintenance ? (
          <div className="reader-action-group">
            {next ? (
              <Button
                variant={archivePrimaryElsewhere ? "text" : "primary"}
                onPress={() => setOperation(next)}
              >
                解析全文
              </Button>
            ) : null}
            <StepActions id={id} />
          </div>
        ) : null}
        {operation ? (
          <OperationDialog
            ids={[id]}
            kind={operation}
            onClose={() => setOperation(null)}
          />
        ) : null}
      </section>
    </>
  );
}
