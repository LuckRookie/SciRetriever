import type { IncomingMessage, ServerResponse } from "node:http";
import {
  ContractValidationError,
  IMPORT_LIMITS,
  INTAKE_HTTP_ENDPOINTS,
  INTAKE_ERROR_STATUSES,
  WEB_PAGE_LIMITS,
  importObject,
  importInteger,
  importHash,
  parseAssetId,
  parseLiteratureId,
  parseStrictJsonObject,
  parseIntakeBatchListFilters,
  parseIntakeFileName,
  parseIntakeRelativePath,
} from "@sciretriever/contracts";
import {
  ImportSessionError,
  type ImportActor,
  type ImportSessionService,
} from "../entry/import-sessions.js";
import { CaptureError } from "../entry/capture.js";
import { AttachmentError } from "../literature/attachments.js";
import { IntakeWithdrawalError } from "../literature/intake-withdrawal.js";
import { activityContext, withActivity } from "../logging/activity.js";
import { catalogCorruption } from "../storage/sqlite/errors.js";
import {
  assertRequestContentType,
  RequestContentTypeError,
  type MachineRoute,
} from "./machine-http.js";
import { intakeKeyTier } from "./key-tier.js";
const endpoints = INTAKE_HTTP_ENDPOINTS.filter(
  (e) =>
    ![
      "agent-guide",
      "skill",
      "extension",
      "page-preview",
      "page-save",
      "account",
    ].includes(e[2]),
);
const model = `WebPageData = {url:string,title:string|null,meta:{attribute:name|property,key:string,content:string}[],json_ld:string[],is_pdf:boolean}
IntakeData = { records: IntakeItem[], groups?: IntakeGroup[], excluded?: {kind:string,count:number}[] }
IntakeGroup = {external_id:string,parent_external_id:string|null,name:string}
IntakeItem = {external_id:string,metadata:LiteratureMetadata,source_type?:string|null,groups?:string[],user_tags?:string[],files?:IntakeFile[],links?:IntakeLink[],notes?:IntakeNote[],annotations?:IntakeAnnotation[]}
LiteratureMetadata = {title:string|null,authors:Author[],abstract:string|null,publication_date:string|null,publication_year:number|null,publication_form:journal-article|conference-paper|book-or-chapter|thesis|patent|report-or-standard|null,article_kind:research-article|review|letter-or-communication|perspective-or-commentary|correction-or-editorial|null,language:string|null,venue:string|null,publisher:string|null,volume:string|null,issue:string|null,pages:string|null,identifiers:{namespace:string,value:string}[],keywords:string[],subject_terms:string[]}
Author = {kind:person|organization|unknown,display_name:string,given_name:string|null,family_name:string|null,orcid:string|null,affiliations:{name:string,ror:string|null}[]}
IntakeFile = {external_id:string,file_name:string,media_type:string,preferred:boolean,size_bytes?:number|null,sha256?:string|null}
IntakeLink = {external_id:string,url:string,label?:string|null}
IntakeNote = {external_id:string,markdown:string,title?:string|null}
IntakeAnnotation = {external_id:string,file_external_id:string,kind:highlight|underline|region|note|text|ink,quote?:string,note?:string,color?:string|null,page_index?:number|null,coordinate_space?:pdf-bottom-left|normalized-top-left,rects?:[number,number,number,number][]}
IntakeBatch = {batch_id:string,kind:topic|citation|import|legacy,source:{system:string,library_id:string,identity:global|local|adhoc,name:string}|null,folder_ids:string[],state:collecting|running|finished|cancelled|withdrawn,result:completed|partial|failed|interrupted|null,initiated_by:string,created_at:string,confirmed_at:string|null,finished_at:string|null,label:string,default_label:string,renamed:boolean,request:object,counts:{hits:number,created:number,enriched:number,matched:number,rejected:number,restored:number,conflicts:number,possible_duplicates:number,needs_metadata:number},pdf:{has_pdf:number,unavailable:number,pending:number},full_text:{total:number,obtained:number,missing:number,exhausted:number},estimates:{acquire_pdf:number,parse:number},progress:{phase:metadata|files|closing,processed_items:number,total_items:number,files:object}|null,file_items:number,recognition:{state:idle|running|done|cancelled,recognized:number,total:number}|null}
IntakeFileStatus = {file_id:string,external_id:string,record_external_id:string,literature_id:string,file_name:string,use:primary-pdf|attachment,media_type?:string,size_bytes:number|null,expected_sha256:string|null,action:upload|hash,status:pending|uploaded|existing|attached|conflict,sha256:string|null,reason:string|null}
IntakeItemResult = {sequence:number,record_index:number,external_id:string,disposition:created|enriched|matched|restored|conflict|rejected|excluded,literature_id:string|null,meta_literature_id:string|null,reason:string|null,line?:{number:number,text:string},candidates?:{title:string|null,first_author:string|null,publication_year:number|null,identifiers:{namespace:string,value:string}[]}[]}
IntakeSummary = {full_text:{total:number,obtained:number,missing:number,exhausted:number},records:{created:number,enriched:number,matched:number,conflicts:number,rejected:number,restored:number,possible_duplicates:number,needs_metadata:number},files:{upload:number,hash:number,uploaded:number,existing:number,attached?:number,conflicts:number,missing:number,unpaired:number},attachments?:{files:number,notes:number,links:number,differs_from_primary:number,notes_updated:number,notes_kept_local:number,removed_not_restored:number},annotations:{supported:number,unsupported:number,imported:number,deferred:number,importable?:number,by_reason?:{unsupported-kind,annotation-other-file,pdf-differs,file-missing,position-invalid,comment-too-long,quote-invalid,already-imported:number}},excluded:{kind:string,count:number}[],path_folders:{created:number,reused:number,placed:number}|null,lookup?:IntakeLookupSummary}
IntakeLookupSummary = {lines:number,recognized:number,existing:number,candidates:number,unrecognized:number,rejected:number,duplicates:number,pending:number}
IntakeRecognitionProgress = {state:idle|running|done|cancelled,recognized:number,total:number,current:{file_name:string,step:1|2|3}|null,reason?:no-metadata-source}
IntakeBatchItem.lookup? = {line:number,text:string,kind:doi|arxiv|pmid|title|null,reason:lookup-unsupported-url|lookup-too-short|lookup-too-long|duplicate-line|null,outcome:pending|recognized|existing|candidates|unrecognized|rejected|duplicate,found:{title:string|null,first_author:string|null,publication_year:number|null,identifiers:{namespace:string,value:string}[]}|null}`;
const errorStatuses: Readonly<Record<string, number>> = INTAKE_ERROR_STATUSES;
/** Complete create requests the instructions show; tests parse them. */
export const INTAKE_CREATE_EXAMPLES = [
  {
    format: "file",
    source: null,
    scope: "PDFs from the folder papers",
    file_name: "papers",
  },
  {
    format: "zotero-api",
    source: {
      system: "zotero",
      library_id: "groups/2000001",
      identity: "global",
      name: "Group",
    },
    scope: "Zotero group, all collections",
    import_user_tags: true,
  },
] as const;
export function importInterface(formats: readonly string[]) {
  return {
    protocol_version: 1,
    model_version: 1,
    formats,
    limits: IMPORT_LIMITS,
    authentication: {
      bearer:
        "Authorization: Bearer <Web key>; same password or startup API key as Web login; no URL credentials",
      web: "Existing login, workbench cookie, client_id, same Origin and X-Workbench-Csrf on POST; never send an Authorization header with Web credentials",
    },
    json: "X-Sciretriever-Protocol-Version: 1; Content-Type: application/json; {protocol_version:1,request:...}. Response: {protocol_version:1,result:...}; failures: {protocol_version:1,code}.",
    model,
    errors: errorStatuses,
    catalog_corrupt: { status: 503, maintenance_hint: "verify-catalog" },
    endpoints: INTAKE_HTTP_ENDPOINTS.map(
      ([method, path, operation, request, result]) => ({
        method,
        path,
        operation,
        request,
        result,
        key_tier: intakeKeyTier(operation) ?? null,
      }),
    ),
    semantics: [
      "A key is of tier read, organize-intake or network-process, each including the ones before it; POST /account answers this key's, which may change later. key_tier of an endpoint is the least it needs (null: not for keys), and pages/save with a follow_up that asks for acquire_pdf or archive needs network-process. A key below that gets 403 agent-key-tier with {tier,needs} and nothing is done: ask the person to change the key in the Web under 设置 → Agent 与扩展, then send the same request again.",
      `Create: scope is required plain text, 1 to 8192 characters without control characters, that says what this batch brings in words a person reads on the batch page (for example the library and collections chosen, the folder of PDFs, or the export file's name); it is stored and shown, never interpreted, so there is no fixed set of values and null or an object is invalid. source is null for a one-off file, folder or pasted lines, or {system,library_id,identity,name} for a source library. Batches have no confirmation step or per-item decisions: after submitting data/files, calling /preview once starts server-side recognition and automatically transitions the batch to running and admits items as soon as recognition completes (even if the webpage closes); never-previewed batches stay collecting and do not auto-admit. Optional folder_ids lists up to ${IMPORT_LIMITS.folder_ids} existing folder UUIDs (missing IDs fail create with intake-folder-target-missing); admitted papers are added to those folders, and folders deleted before admission are skipped and recorded in summary.excluded. Optional path_folders (boolean, default false) builds folders from the directory segments of unpaired file-only items' X-Sciretriever-Relative-Path under the single folder_ids parent or top level (reusing existing same-name siblings, registering newly created folders for withdrawal, and reporting summary.path_folders {created,reused,placed}); passing more than one folder_ids with path_folders=true fails with intake-path-folders-parent (400). Examples of a complete request: ${INTAKE_CREATE_EXAMPLES.map((e) => JSON.stringify({ protocol_version: 1, request: e })).join(" ; ")}.`,
      "List batches (/batches/list): optional states filters by IntakeBatchState[] and kinds by topic|citation|import|legacy, returned in descending (created_at, batch_id) order with cursor pagination.",
      'Usage estimates are a query operation, not part of intake: an Agent is told the estimate by the first call of the HTTP MCP tool get, before it confirms (the Web uses POST /api/v1/query/usage-estimate, the CLI usage estimate) with {"kind":"archive","request":{"selector":S}}. Select by search conditions with S = {"kind":"query","query":LibraryQuery}, for example {"kind":"query","query":{"intake_batch_ids":[batch_id]}} for this batch\'s papers (statuses may list only READY), or by IDs with {"kind":"literatures","literature_ids":[...]} (1 to 10000).',
      "records is a public format for neutral items. When a source has a dedicated adapter, send its original data instead of rewriting it into records.",
      `Single-page capture accepts {page:WebPageData}, never decoded metadata or web-page data segments. The server interprets tags and JSON-LD. Limits: ${WEB_PAGE_LIMITS.meta} meta tags, ${WEB_PAGE_LIMITS.json_ld} JSON-LD blocks, ${WEB_PAGE_LIMITS.json_ld_bytes} UTF-8 bytes per block, ${WEB_PAGE_LIMITS.bytes} canonical JSON bytes in total. Both page operations require Bearer Web-key auth; Web login receives intake-key-required.`,
      "Create format=file for standalone PDFs and send file-items before preview. X-Sciretriever-File-Name is percent-encoded UTF-8; optional X-Sciretriever-Relative-Path is a safe relative path used only for pairing. Pairing takes the longest unique path suffix, then a unique filename with equal size when declared. Unpaired files are excluded (not admitted), listed in the report, and their staged bytes are deleted when the batch ends.",
      `Create format=lookup with source=null and send the whole pasted text as data (a string) in one segment: one DOI (bare, doi:, doi.org or publisher address), arXiv ID (arXiv: or arxiv.org), PMID (PMID prefix or pubmed address) or title per line. Blank lines are ignored; a segment that would bring the batch above ${IMPORT_LIMITS.lookup_lines} other lines in all is rejected whole with intake-lookup-too-many, without truncation; accepted segments stay. Other http(s) addresses are rejected as lookup-unsupported-url, titles under 10 normalized code points as lookup-too-short and over ${IMPORT_LIMITS.lookup_title_codepoints} as lookup-too-long; a repeated identifier or normalized title keeps its first line and counts duplicate-line under excluded. Report items carry line {number,text}; items carry lookup while the batch is open. Preview recognizes each line: an identifier already in this library (matched by the identity rules, deleted or withdrawn papers included) is existing without any source query and is restored on admission when deleted or withdrawn; any other identifier is looked up directly, a title is adopted only when exactly one work matches it, several matches or merely similar titles list candidates. Recognized lines are admitted automatically once recognition ends under the usual identity rules and enter the library, also when the paper was already a candidate. Unrecognized lines and candidate lines are not admitted (disposition=excluded, reason=lookup-unrecognized or lookup-candidates with candidate details in the report). summary.lookup counts recognized, existing, candidates, unrecognized, rejected, duplicates and pending lines.`,
      "Create format=zotero-api with source {system:zotero,...} for one Zotero library. Each data segment is {items?:ZoteroItem[],collections?:ZoteroCollection[]}: the Zotero API objects exactly as returned (items with include=data,csljson; collections), pages concatenated; keep a parent item and all its children in one segment. Collections may come in any segment; a membership in a collection never sent is left out, not an error. Bibliography comes from csljson through the CSL JSON rules, else from the Zotero fields; Extra lines DOI:, arXiv:, PMID: add identifiers. Collections become groups; automatic tags (type 1) become author keywords, manual tags user tags. The preferred PDF is links.attachment, else the stored or linked PDF (imported_file/imported_url/linked_file) added first; its file reference is the attachment key with filename (or basename of path for linked_file) and md5. A standalone stored or linked PDF is a file-only record: send its bytes to file-items before preview under its attachment filename, or it is excluded as standalone-file-missing. Annotations (itemType annotation, parentItem = the attachment) travel with the preferred PDF and are imported as reading marks when that file settles as the paper's main PDF with the same sha256; annotations on a standalone PDF travel with that file-only record the same way; annotations on other attachments count as annotation-other-file. Counted, not imported: note, additional-file, non-pdf-file, linked-url, trashed-item, child-without-parent, invalid-file-reference.",
      "Preview starts recognition and automatically transitions to admission in the background once recognition completes; calling /preview/cancel or /cancel during recognition stops recognition and cancels the batch. File items with possible candidates or unrecognized metadata are admitted with fallback title and needs_metadata. Recognition uses rules and bibliographic sources; when a file item remains unrecognized and an analysis model is configured, a background bibliography-completion task sends the PDF's opening pages' text to the model. Recognition does not validate article identity.",
      "For a PDF page, save requires file and returns a pending file with literature_id=null; upload to its returned file_id, which remains stable after recognition. Recognition reads the file's own identifiers first, then the address's and a DOI or arXiv tag on the page. After the upload, repeating the same save request returns the final receipt (literature_id, disposition, missing_folder_ids). file.source_url is the actual downloaded URL; only its normalized http(s) address without credentials, query or fragment is persisted. Title-only pages save immediately and recognize in the background; retrying the same request reads its completion.",
      "Preview counts are estimated before admission finishes: sequential admission rechecks each record including admitted predecessors, so its possible-duplicate count may be higher.",
      "Suspected duplicates have no identifiers or source library ID and did not match strict identity. Both batch imports and web page captures admit them as new papers (created), record up to three possible_duplicates candidates on the item and in literature_version_links for later library deduplication, and expose them on literature detail and the duplicates list.",
      "pages/preview returns found and matched_by (identity or null) with library_title, collected (true when that paper is in the library, false when it is only a candidate), and possible_duplicates (up to three similar existing papers when found is false). pages/save matches only strict identity as an existing paper (recording the page observation, collecting it if it is a candidate, adding it to folder_ids, and attaching a missing primary PDF without replacing an existing one); when only similar papers exist, it creates a new paper and returns possible_duplicates without overwriting the existing paper.",
      "Admission runs in the background with progress; the service resumes checkpoints and expires batches. Local CLI/stdio bibliography imports finish synchronously without recovering unrelated batches.",
      "The literature PDF supplement endpoint accepts Web login or Bearer Web-key auth, requires the percent-encoded UTF-8 X-Sciretriever-File-Name header and returns {batch_id,file}. It shares the streaming file channel and a per-entry (or shared web-key) daily open batch; an existing primary PDF is never overwritten (same sha256 settles as existing, different sha256 as attached, keeping the existing primary PDF and storing the upload as an attachment).",
      "One active batch per source library. Repeating a sequence with identical data is idempotent; different data is rejected with intake-data-conflict, without replacing the staged part. After /preview is requested, /data and /file-items return intake-batch-state.",
      "Global source library IDs are global; local library IDs are scoped to this library. source=null creates an isolated one-off source; it cannot resume a source namespace and uses bibliographic-import semantics, except web-page fields retain user/web-capture provenance.",
      "Import adds observations, folders/members and missing primary PDFs. HTTP withdrawal routes do not accept Bearer auth; over MCP the jobs tool does it with do: withdraw, after telling what would go and giving a code to confirm, and do: restore. Withdrawal marks eligible objects without deleting immutable facts or files. registered=false means this batch predates ownership registration; folders and marks are outside its withdrawal scope. Re-import restores the original literature and reports restored.",
      "metadata_only defaults to false and is fixed in batch.request. When true, attachment references are counted as metadata-only-attachment without creating file entries; bibliography-only CLI/stdio/legacy Web wrappers always set it.",
      "Upload the preferred PDF only when action=upload; action=hash needs only sha256. Missing files are paginated; repeat uploads are idempotent.",
      "No file-size ceiling; data requests and batch items have the limits above. Interrupted files restart from byte zero; accepted files remain durable.",
      "Unpreviewed collecting batches cancel after seven days; running batches finish after seven days without a newly settled file. Raw staged data and unpaired files are deleted when the batch ends.",
      "Outside zotero-api, supported annotations are counted and deferred; no reading marks are written. In zotero-api batches, summary.annotations gives importable (preview: waiting for their file; report: imported plus still waiting) and by_reason; highlight and underline become highlights with their text, image becomes a region, note/text/ink are unsupported-kind; positions use the page CropBox and /Rotate, never guessed; an annotation already imported from the same source library is already-imported, and a mark deleted here is not restored.",
      "POST /folders lists the full folder tree through the FolderService; it accepts Bearer Web-key or authenticated Web.",
      "Full-text counts deduplicate papers and inspect all current versions. Batch estimates count eligible versions; explicit acquire-pdf/parse-documents tasks freeze the batch query scope and do not run on import.",
      "Reports retain actual record outcomes and per-file status. Use files with pending=false for the final file report, including missing files.",
    ],
  };
}
function json(res: ServerResponse, status: number, value: unknown) {
  if (res.destroyed) return;
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(JSON.stringify(value));
}
export function importHttpFailure(res: ServerResponse, error: unknown) {
  if (res.headersSent || res.destroyed) {
    res.destroy();
    return;
  }
  if (error instanceof RequestContentTypeError) {
    json(res, 415, { protocol_version: 1, code: error.code });
    return;
  }
  if (catalogCorruption(error)) {
    json(res, 503, {
      protocol_version: 1,
      code: "catalog-corrupt",
      maintenance_hint: "verify-catalog",
    });
    return;
  }
  const candidate =
    error instanceof ImportSessionError ||
    error instanceof CaptureError ||
    error instanceof AttachmentError ||
    error instanceof IntakeWithdrawalError
      ? error.code
      : error instanceof ContractValidationError
        ? "intake-input-invalid"
        : "intake-unavailable";
  const code = Object.hasOwn(errorStatuses, candidate)
    ? candidate
    : "intake-unavailable";
  const status = errorStatuses[code]!;
  if (status === 413) res.setHeader("Connection", "close");
  json(res, status, { protocol_version: 1, code });
}
export async function importHttpBody(
  req: IncomingMessage,
  maxBytes: number = IMPORT_LIMITS.request_bytes,
) {
  assertRequestContentType(req);
  if (
    req.headers["x-sciretriever-protocol-version"] !== "1" ||
    req.headers["content-encoding"] !== undefined
  )
    throw new ContractValidationError();
  const chunks: Buffer[] = [];
  let total = 0;
  if (Number(req.headers["content-length"] ?? 0) > maxBytes) {
    req.resume();
    throw new ImportSessionError("intake-request-too-large");
  }
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    total += Buffer.byteLength(chunk);
    if (total > maxBytes) {
      req.resume();
      throw new ImportSessionError("intake-request-too-large");
    }
    chunks.push(Buffer.from(chunk));
  }
  const value = importObject(parseStrictJsonObject(Buffer.concat(chunks)), [
    "protocol_version",
    "request",
  ]);
  if (value.protocol_version !== 1) throw new ContractValidationError();
  return value.request;
}
function page(
  value: unknown,
  kind: "file" | "report" | "batch",
  pending = false,
) {
  const r = importObject(
    value,
    [],
    pending ? ["cursor", "limit", "pending"] : ["cursor", "limit"],
  );
  const limit =
    r.limit === undefined
      ? 50
      : importInteger(r.limit, IMPORT_LIMITS.page_items);
  if (
    limit < 1 ||
    (pending && r.pending !== undefined && typeof r.pending !== "boolean")
  )
    throw new ContractValidationError();
  let cursor: string | null = null;
  if (r.cursor !== undefined && r.cursor !== null) {
    if (kind === "report") {
      if (typeof r.cursor !== "string" || !/^\d{1,4}:\d{1,6}$/u.test(r.cursor))
        throw new ContractValidationError();
      cursor = r.cursor;
    } else cursor = parseAssetId(r.cursor);
  }
  return { cursor, limit, pending: r.pending !== false };
}
export async function importHttpBytes<T>(
  req: IncomingMessage,
  res: ServerResponse,
  upload: (
    chunks: AsyncIterable<Uint8Array>,
    signal: AbortSignal,
    cancel: () => void,
  ) => Promise<T>,
  externalSignal?: AbortSignal,
): Promise<T> {
  assertRequestContentType(req, "bytes");
  if (
    req.headers["x-sciretriever-protocol-version"] !== "1" ||
    req.headers["content-encoding"] !== undefined
  )
    throw new ContractValidationError();
  const stop = new AbortController(),
    abort = () => stop.abort();
  req.once("aborted", abort);
  res.once("close", abort);
  try {
    return await upload(
      req,
      externalSignal
        ? AbortSignal.any([stop.signal, externalSignal])
        : stop.signal,
      () => {
        // Revocation already sent a Connection: close response; let Node flush it.
        if (externalSignal?.aborted) return;
        if (!req.destroyed) req.destroy();
      },
    );
  } finally {
    req.off("aborted", abort);
    res.off("close", abort);
  }
}

/** Both authentication modes dispatch this exact handler after their own admission. */
function keyActor(): string {
  const current = activityContext().actor;
  return current.startsWith("account:") ? current : "web-key";
}
/** What `/batches/list` may be asked. */
const LIST_FIELDS = ["cursor", "limit", "states", "kinds"];
export function importHttpRoutes(
  service: ImportSessionService,
): MachineRoute[] {
  return endpoints.map(([method, path, operation]) => {
    const execute = async (
      req: IncomingMessage,
      res: ServerResponse,
      parameters: Readonly<Record<string, string>>,
      actor: ImportActor,
    ) => {
      try {
        if (operation === "instructions") {
          json(res, 200, {
            protocol_version: 1,
            result: importInterface(service.formats()),
          });
          return;
        }
        const id =
          parameters.batch_id === undefined
            ? null
            : parseAssetId(parameters.batch_id);
        if (id !== null) await service.requireOwner(id);
        let result: unknown;
        if (
          operation === "bytes" ||
          operation === "supplement" ||
          operation === "file-items"
        ) {
          if (operation === "supplement" || operation === "file-items") {
            const header = req.headers["x-sciretriever-file-name"];
            let name: string;
            try {
              name = decodeURIComponent(
                typeof header === "string" ? header : "",
              );
            } catch {
              throw new ContractValidationError();
            }
            parseIntakeFileName(name);
            if (operation === "file-items") {
              const raw = req.headers["x-sciretriever-relative-path"];
              let relative: string | null = null;
              try {
                if (raw !== undefined) {
                  if (typeof raw !== "string") throw new Error("Invalid path");
                  relative = decodeURIComponent(raw);
                }
              } catch {
                throw new ContractValidationError();
              }
              parseIntakeRelativePath(relative, name);
              result = {
                item: await importHttpBytes(
                  req,
                  res,
                  (chunks, signal, cancel) =>
                    service.receiveFileItem(
                      id!,
                      name,
                      relative,
                      chunks,
                      signal,
                      cancel,
                    ),
                ),
              };
            } else
              result = await importHttpBytes(
                req,
                res,
                (chunks, signal, cancel) =>
                  service.supplementPdf(
                    parseLiteratureId(parameters.literature_id),
                    chunks,
                    actor,
                    signal,
                    cancel,
                    undefined,
                    { file_name: name },
                  ),
              );
          } else
            result = {
              file: await importHttpBytes(req, res, (chunks, signal, cancel) =>
                service.upload(
                  id!,
                  parseAssetId(parameters.file_id),
                  chunks,
                  signal,
                  cancel,
                ),
              ),
            };
        } else {
          const request = await importHttpBody(
            req,
            operation === "data"
              ? IMPORT_LIMITS.request_bytes
              : IMPORT_LIMITS.json_request_bytes,
          );
          if (operation === "create")
            result = { batch: await service.create(request, actor) };
          else if (operation === "folders") {
            importObject(request, []);
            result = await service.listFolders();
          } else if (operation === "list") {
            const r = importObject(request, [], LIST_FIELDS);
            const filters = parseIntakeBatchListFilters(r);
            const p = page(
              {
                ...(r.cursor === undefined ? {} : { cursor: r.cursor }),
                ...(r.limit === undefined ? {} : { limit: r.limit }),
              },
              "batch",
            );
            result = await service.list(p.cursor, p.limit, filters);
          } else if (operation === "data") {
            const r = importObject(request, ["sequence", "data"]);
            result = {
              batch: await service.putData(
                id!,
                importInteger(r.sequence, IMPORT_LIMITS.parts - 1),
                r.data,
              ),
            };
          } else if (operation === "hash") {
            const r = importObject(request, ["sha256"]);
            result = {
              file: await service.reportHash(
                id!,
                parseAssetId(parameters.file_id),
                importHash(r.sha256),
              ),
            };
          } else if (operation === "files") {
            const p = page(request, "file", true);
            result = await service.missingFiles(
              id!,
              p.cursor,
              p.limit,
              p.pending,
            );
          } else if (operation === "report") {
            const p = page(request, "report");
            result = await service.report(id!, p.cursor, p.limit);
          } else if (operation === "items") {
            const r = importObject(request, [], ["cursor", "limit", "needs"]);
            if (
              r.needs !== undefined &&
              r.needs !== null &&
              r.needs !== "unpaired"
            )
              throw new ContractValidationError();
            const p = page(
              { cursor: r.cursor ?? null, limit: r.limit ?? 50 },
              "file",
            );
            result = await service.items(
              id!,
              p.cursor,
              p.limit,
              (r.needs ?? null) as "unpaired" | null,
            );
          } else if (operation === "item-status") {
            importObject(request, []);
            result = {
              item: await service.item(id!, parseAssetId(parameters.item_id)),
            };
          } else if (operation === "preview-cancel") {
            importObject(request, []);
            result = await service.cancelPreview(id!);
          } else {
            importObject(request, []);
            if (operation === "status")
              result = { batch: await service.status(id!) };
            else if (operation === "preview")
              result = await service.preview(id!);
            else if (operation === "finish")
              result = { batch: await service.finish(id!) };
            else if (operation === "withdrawal-read")
              result = await service.withdrawal(id!);
            else if (operation === "restore-preview")
              result = await service.restorePreview(id!);
            else if (operation === "withdrawal-preview")
              result = await service.withdrawalPreview(id!);
            else if (operation === "withdraw")
              result = await service.withdraw(id!);
            else if (operation === "restore")
              result = await service.restore(id!);
            else result = { batch: await service.cancel(id!) };
          }
        }
        json(res, 200, { protocol_version: 1, result });
      } catch (error) {
        importHttpFailure(res, error);
      }
    };
    const keyTier = intakeKeyTier(operation);
    return {
      method,
      path,
      ...(keyTier && {
        keyTier,
        handleKey: (
          req: IncomingMessage,
          res: ServerResponse,
          p: Readonly<Record<string, string>>,
        ) =>
          withActivity({ actor: keyActor() }, () =>
            execute(req, res, p, { kind: "web-key" }),
          ),
      }),
      handleWeb: (req, res, p) =>
        execute(req, res, p, { kind: "local", origin: "web" }),
    };
  });
}
