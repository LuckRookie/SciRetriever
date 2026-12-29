import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { named, said } from "./read/voice.js";

const MAINTAINED = "由服务器上的人用命令行 sciretriever maintenance 做";
/**
 * Tools there were before 2026-12-29 (ADR 0087 point 4), under what does it now.
 * Agents still have these names from skills and conversations of that time.
 */
const NOW: readonly (readonly [string, string])[] = [
  [
    "找文献、数有几篇，用 find",
    "search_library search_context search_unified library_counts library_exact_count",
  ],
  ["看“最近删除”里的文献，用 find，which 写 deleted", "library_trash_query"],
  [
    "读一篇文献的书目、正文、图、参考文献、笔记、加工结果和附件，用 read",
    "read_literature document_read document_inspect document_annotation read_artifact_chunk read_references read_reference metadata_fields marks_query notes_query attachments_query literature_results proofread_page reading_open",
  ],
  [
    "看使用者打开着的网页，用 look（只在 HTTP 版 MCP 里有）",
    "shared_view_query",
  ],
  ["把一处指给使用者看，用 show（只在 HTTP 版 MCP 里有）", "shared_view_show"],
  ["看有哪些标签、一篇有哪些标签，用 tags", "tags_query library_facets"],
  [
    "给文献加标签、去标签，用 organize；改词表、让模型打标签，请使用者在网页的“标签词表”里做",
    "tags_manage",
  ],
  ["列出文件夹，用 folders；看里面的文献，用 find 的 folder", "folders_query"],
  [
    "放进或移出文件夹、加入或移出文献库、删除、恢复、改书目，用 organize",
    "folders_manage collect_literatures uncollect_literatures library_trash_manage metadata_edit",
  ],
  ["划线、写笔记，用 annotate", "marks_manage notes_manage"],
  ["导出书目、笔记和划线，用 export", "export_bibliography"],
  [
    "加文献、导入书目，用 add；交 PDF，用 add 的 upload: true",
    "add_literatures import_bibliography begin_pdf_upload append_pdf_upload commit_pdf_upload supplement_pdf_upload discard_pdf_upload",
  ],
  [
    "看导入和任务做得怎样，暂停、继续、取消、重试，撤回或恢复一次导入，用 jobs",
    "intake_batches intake_batch_status intake_batch_report intake_batch_withdrawal_preview intake_batch_withdraw intake_batch_restore list_tasks inspect_task read_task task_run control_task runtime_list_tasks runtime_read_task runtime_control_task",
  ],
  [
    "补摘要、取 PDF、解析、校对、翻译，用 get；要多少用量，它第一次调用时会说",
    "acquire_pdf acquire_pdf_preview translate_document submit_processing create_task runtime_create_task archive_manage lookup_metadata form_drafts form_drafts_preview",
  ],
  [
    "到外面找文献、按引用关系找，用 discover",
    "discover_metadata discover_citations",
  ],
  [
    '运行算子、问大约多少用量，用 process；看一篇已有的结果，用 read 的 part: "results"',
    "submit_processor processor_query processor_runs usage_estimate prepare_analysis_inputs",
  ],
  [
    "认不出书目的，用 read 读第一页，再用 organize 的 bibliography 改对；要重新识别一批，请使用者在网页的文献库里做",
    "recognize_literatures",
  ],
  [
    "现在的工具都直接列出，按名字直接调用，不用转调",
    "more_tools call_tool call_readonly_tool call_write_tool",
  ],
  [
    "文献库能不能用、解析服务在不在、有哪些书目来源，用 status",
    "configuration_status",
  ],
  [
    "看和改设置，请使用者在网页的“设置”里做",
    "configuration_read source_statistics",
  ],
  [
    "保存的筛选，请使用者在网页的文献库里存和用",
    "filters_query filters_manage",
  ],
  [
    "找出并合并疑似重复，请使用者在网页“任务”页的“⋯ → 疑似重复”里做",
    "duplicates_scan duplicates_query duplicates_merge",
  ],
  [
    "加、改、移除附件和换主 PDF，请使用者在网页的阅读页“附件”里做",
    "attachments_manage",
  ],
  ["导入批次不能再改名了，看导入用 jobs", "intake_batch_rename"],
  ["快照请使用者在网页上做", "snapshot_create snapshot_rename snapshots_query"],
  [
    "校对的稿子在网页的阅读页看和改，没做完的步骤在“任务”页的“整理未完成”里，请使用者去做",
    "archive_query archive_arrangement archive_arrangement_edit archive_references document_annotate document_publish_proofread proofread_build proofread_inspect proofread_save proofread_text reading_status read_article_identity",
  ],
  [
    "操作记录请使用者在网页上看，Agent 会话在“任务”页点开那个任务，每篇过程末尾的“模型原始记录”",
    "operation_history agent_sessions",
  ],
  [
    `检查和重建索引，${MAINTAINED}`,
    "index_status refresh_index rebuild_index rebuild_library_search rebuild_processor_index verify_index verify_catalog verify_projections",
  ],
  [
    "按自己的规范交付提取结果，只在服务器本机的 stdio 版 MCP 和 HTTP 接口里",
    "prepare_extraction create_extraction submit_extraction read_extraction read_extraction_receipt close_extraction cancel_extraction retain_extraction cleanup_extractions",
  ],
  [
    "受控浏览器请使用者在网页上操作；在服务器本机上可以用命令行 sciretriever browser session",
    "browser_view browser_select browser_tabs browser_disconnect browser_control browser_action browser_guidance browser_cancel_guidance browser_activate_tab browser_accept_candidate browser_abandon_candidate",
  ],
];
const GONE_TOOLS: ReadonlyMap<string, string> = new Map(
  NOW.flatMap(([how, names]) =>
    names.split(" ").map((name) => [name, how] as const),
  ),
);

/** A tool that is not here, in one sentence, with what to do instead. */
export function noSuchTool(
  name: string,
  listed: readonly string[],
): CallToolResult {
  const how = GONE_TOOLS.get(name),
    text = how
      ? `没有做。${name} 这个工具已经去掉了：${how}。`
      : `没有做。没有叫“${named(name)}”的工具，可以用的是 ${listed.join("、")}。`;
  return { isError: true, content: [{ type: "text", text: said(text) }] };
}
