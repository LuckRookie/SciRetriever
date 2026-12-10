import { useQuery } from "@tanstack/react-query";
import { parseStructureAnnotation } from "@sciretriever/contracts";
import {
  Button,
  Disclosure,
  ErrorNotice,
  Skeleton,
} from "../../components/index.js";
import {
  readAnnotationText,
  readDocument,
} from "../../../reading/transport.js";
import { useApi } from "../../data/query.js";
import { navigate } from "../../data/url.js";
import { errorMessage, sectionRoleNames as roles } from "../../strings.js";
/**
 * The version's sections, figures and reference list. Its reads are the
 * reader's own: the annotation the PDF's links read this opening, the
 * outline page the spine reads (session memory); `load` false holds them
 * until the reader's first screen is drawn.
 */
export function StructurePanel({
  id,
  document,
  load = true,
}: {
  id: string;
  document: string;
  load?: boolean;
}) {
  const api = useApi();
  const ctx = (signal: AbortSignal) => ({
    api,
    signal,
    root: globalThis.document.body,
    refresh: () => {},
  });
  const query = useQuery({
    queryKey: ["document", "annotation", document],
    enabled: load,
    queryFn: async ({ signal }) =>
      parseStructureAnnotation(
        JSON.parse(
          (await readAnnotationText(ctx(signal), document, null)).text,
        ),
      ),
  });
  const outline = useQuery({
    queryKey: ["document", "role-titles", document],
    enabled: load,
    queryFn: ({ signal }) =>
      readDocument(ctx(signal), "outline", {
        document_version_id: document,
        limit: 200,
        cursor: null,
      }),
  });
  // Held (`load` false: a hidden panel, or before the first screen), nothing
  // is being read, so nothing says it is: the skeleton shows only while the
  // read runs.
  if (query.isPending)
    return load ? <Skeleton label="正在读取章节角色" /> : null;
  if (query.error)
    return (
      <ErrorNotice
        message={errorMessage(query.error)}
        onRetry={() => query.refetch().then(() => {})}
      />
    );
  const a = query.data!,
    titles = new Map(
      outline.data?.sections.map((s) => [s.section_id, s.title]),
    );
  return (
    <section aria-label="章节、图表与参考文献">
      <h3>章节角色</h3>
      <p className="ui-description">
        {a.schema_version === 2
          ? "章节归属来自整理结果，不调用模型。如需调整某段内容的归属，请在全文中恢复或修改该段。"
          : "此为旧流程判定的章节角色，仅可查看。重新解析全文后将按新的章节归属显示。"}
      </p>
      <dl className="structure-roles">
        {a.sections.map((section, index) => (
          <div key={section.section_id}>
            <dt>{titles.get(section.section_id) ?? `章节 ${index + 1}`}</dt>
            <dd>
              {roles[section.role] ?? section.role}
              {section.locked ? " · 人工锁定" : ""}
            </dd>
          </div>
        ))}
      </dl>
      <Disclosure title={`图表 · ${a.figures.length}`}>
        {a.figures.map((f, index) => (
          <p key={f.object_segment_id}>
            {f.label ?? `${f.kind} ${index + 1}`} · 第 {f.page + 1} 页
            <Button
              variant="text"
              size="compact"
              onPress={() =>
                navigate({
                  view: "lib",
                  literature: id,
                  reader: "pdf",
                  page: String(f.page + 1),
                })
              }
            >
              定位 PDF
            </Button>
          </p>
        ))}
      </Disclosure>
      <Disclosure title={`原文参考文献 · ${a.references.length}`}>
        {a.references.map((r) => (
          <p key={r.reference_index}>
            {r.reference_index + 1}. {r.text}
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
          </p>
        ))}
      </Disclosure>
    </section>
  );
}
