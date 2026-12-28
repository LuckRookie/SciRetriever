# 04 · 文档与证据技术设计

类型：规格
负责：建档、校订稿与算子输入（文档与证据合同）
状态：现行

[设计总览](../design.md) · [模块技术导航](../technical.md)

## 现在是怎样

本模块把主 PDF 变成可读、可定位的文字，并让引用能回到原处。它回答需求的[读1 与读3](../requirements.md#32-读人和-agent-都能读到每篇文献的全文)，不找文献、不下载，也不写跨篇的总结。

- 全文只有两级：初稿和校订稿，各处都标明是哪一级（[8.1](#81-两级文本)）。
- 解析由外部的 MinerU 完成，原始结果不可变地保存（[6.1](#61-部分与原始解析)）；解析完由程序形成初稿，不调用模型（[8.2](#82-初稿的形成)）。
- 默认读有效的校订稿，没有时读初稿（[8.5](#85-默认文本内容版本与证据)）。
- 校对（建档）由使用者需要时发起，分两道：第一道整理、校订、渲染、书目、参考文献、标签，第二道阅读层、翻译、配号（[6.5](#65-生产编排发布与历史读取)）。
- 校订稿一发布就能读、能查、能加工，第二道不挡（[ADR 0086](../decisions/0086-material-levels-and-delivery-order.md)）。
- 校订每页一次请求，模型的改字经程序检查后才应用（[6.3](#63-逐页校订与复用)）。
- 某一步出问题时，只跳过它和依赖它的步骤，其余照做，事后重做（[6.8](#68-步骤出问题时)）。
- 超过 50 页或整理输入过大的长文档不逐页校订，并注明以 PDF 为准（[ADR 0055](../decisions/0055-long-document-simplified-archive.md)）。
- 解析完就翻译初稿，校对由使用者需要时发起，之后只重译改过的段（[9.11](#911-初稿的译文)，[ADR 0089](../decisions/0089-translate-before-proofreading.md)，待实现）。
- 译文按段存进文献库，默认语言是简体中文（[9.1](#91-范围)）；别的语言由读者当场翻译这一篇（[9.6.1](#961-读者选的语言与当场翻译)）。
- PDF 的译文页用 MuPDF 删去原文字形，再排上译文（[9.10](#910-译文页的版面)）。
- 概览与脉络是全文的阅读层，随建档产生，不是算子结果（[第 10 节](#10-阅读层概览与脉络)）。
- 引用固定到具体版本，以后重新解析不会改变它指向的内容（[第 4 节](#4-证据定位版本与生命周期)）。
- 没有解析过的 PDF，Agent 用 `read` 直接读它自带的文字和页面图像（[01 核心工具](01-product-interface.md#核心工具与按需取用)）。

**容易看错的**

- ADR 0037 第 1 节写只有校订稿可读，以 [ADR 0060](../decisions/0060-two-level-full-text.md) 为准。
- ADR 0041 第 2 节的整理会话，以 [ADR 0048](../decisions/0048-single-pass-arrangement.md) 为准；第 3 节每页一个会话，以 [ADR 0047](../decisions/0047-single-pass-page-proofread.md) 为准；第 5 节元数据的读取范围，以 [ADR 0045](../decisions/0045-archive-metadata-reads-whole-paper.md) 为准。
- ADR 0068、0069、0074 各写过一个步骤顺序，现在是两道，以 [6.5](#65-生产编排发布与历史读取)为准。
- ADR 0068 的全库单一译文语言，以 [ADR 0072](../decisions/0072-reader-chooses-translation-language.md) 为准；ADR 0051 盖白底的做法，以 [ADR 0083](../decisions/0083-translated-page-removes-original-glyphs.md) 为准。
- ADR 0069 第 3–7 节，以 [ADR 0070](../decisions/0070-book-style-annotated-copy.md)、[ADR 0073](../decisions/0073-reading-layers-written-paragraph-by-paragraph.md) 为准。
- 6.1 写补充材料不再解析，还没有实现：旧的补充角色 PDF 现在仍会处理。

本篇目录：

- [1. 模块边界与连接](#1-模块边界与连接)
- [2. 解析转换与中性结果](#2-解析转换与中性结果)
- [3. 可读表示与有界读取](#3-可读表示与有界读取)
- [4. 证据定位、版本与生命周期](#4-证据定位版本与生命周期)
- [5. 文档与证据验证](#5-文档与证据验证)
- [6. 原始解析、校订稿与页码区域证据](#6-原始解析校订稿与页码区域证据)
- [7. 解析后的文章身份核验](#7-解析后的文章身份核验)
- [8. 两级文本](#8-两级文本)
- [9. 全文的译文](#9-全文的译文)
- [10. 阅读层：概览与脉络](#10-阅读层概览与脉络)

## 1. 模块边界与连接

任务②明确启动转换；读取文献材料③，经存储⑦发布；知识⑤、查询⑥与外部调用方通过公开接口消费。

## 2. 解析转换与中性结果

### 2.1 独立可读材料与证据的目标边界

按 [ADR 0026](../decisions/0026-agent-knowledge-and-human-collaboration.md)，解析是可独立请求的材料转换，用户和 Agent 无需等总结完成。Parsing 继续负责中性文本/资源与输入绑定；[文档与证据：可读表示与有界读取](#3-可读表示与有界读取)负责可读结构、稳定定位与被引用表示生命周期。

当前实现先保存 RawParse，再由程序形成初稿（[8.2](#82-初稿的形成)），建档后形成校订稿。解析失败不删除原始材料；旧结果只在一次性导入原始 Markdown 时校验。

### 2.2 目标结构

```text
parsing/
  ports.ts
  raw-service.ts
  artifact-rules.ts
  legacy-raw.ts
  backends/
    mineru/
      index.ts
      http.ts
      health.ts
      profile.ts
      protocol.ts
      loopback.ts
      archive.ts
```

- `raw-service.ts` 按显式请求或部署 profile 组织调用、源 hash 复核、逐 profile 复用和不可变发布；
- `artifact-rules.ts` 检查 Markdown、资源、hash、页数、provenance 和输入对齐；
- `ports.ts` 声明 Parsing 与所有后端共享的 RawParserBackend 兼容性接口，以及 artifact 存取能力；
- `backends/` 按具体后端隔离私有协议，并转换为统一合同；每个后端拥有自己的子目录和导出入口。

`RawParserBackend` 是 Parsing 模块内部所有后端的稳定兼容性接口，不是动态第三方插件平台。`bootstrap` 根据已解析配置显式构造一个后端；未指定 profiles 时对同一 PDF 只运行 `parsing.archive_profile`，显式请求也可包含 pipeline 与 vlm-engine，分别保存原始解析；不自动选择其他后端回退。增加 GROBID、Docling 或 PyMuPDF 等后端时，只需在 `backends/<name>/` 实现该接口并完成同一组结构验收，Analysis 不需要理解新的输入格式。MinerU 只是当前的一个后端，不拥有 Parsing 公共合同。

### 2.3 输入与 RawParserBackend

Parsing 公开输入定位 Literature 中已经接纳的固定主 PDF 资产（只解析主 PDF，见 [6.1](#61-部分与原始解析)）：

```text
ParserRequest
  source_asset_id: AssetId
  source_sha256: Sha256
  media_type: "application/pdf"
  withContent(consume, signal?) -> Promise<T>
```

`withContent` 是 Storage 提供的有界字节读取能力，不把机器绝对路径暴露给 backend。完整 `Literature`、元数据、供应商 URL、SQL row、Parser mode 和凭据不进入请求。后端选择、mode、模型和连接配置在 `bootstrap` 构造具体 backend 时固定。

逻辑 Port 为：

```text
RawParserBackend.identity(profile) -> parser/model/parameters identity
RawParserBackend.parseRaw(ParserRequest, profile) -> StagedRawParseOutput
```

`staged parser output` 只存在于 Parsing backend 边界，可以包含本次转换所需的临时 Markdown、资源和后端私有产物；它不是公共 Model，也不能直接持久化为产品事实。backend 在返回 Parsing service 前必须完成 vendor/service 类型隔离和初步协议验证。

Operator-managed MinerU 的 submit、poll、resume task 和归档下载仍属于 `backends/mineru/` 内部。外部 task ID 只服务当前尝试的有界恢复和诊断，不进入 `ParserRequest`、`ParserResult` 或 Catalog。

当前 production backend 锁定 MinerU 3.4.4、protocol 2、profiles `pipeline` 与 `vlm-engine`、分别对应 archive
backend `pipeline` 与 `vlm`，parse method `auto`。Bootstrap 从严格 `[parsing]` 读取 connection mode、
Base URL、model identity 与 remote upload consent；remote bearer token 从统一凭据文件读取并
与规范 origin 精确绑定，loopback 不读取 token。`config test parse` 复用同一 production
client 但只执行 health/release/protocol/profile 检查，不提交 task 或上传 PDF。

当前 TypeScript 接线中，`profile.ts` 就近保存固定版本、请求字段与转换规则版本；
`protocol.ts` 统一本机与远程的 health、multipart submit、poll 和 ZIP 下载，
`health.ts` 提供独立诊断和协议 client 共用的必需字段校验。`loopback.ts` 与 Bootstrap
中的远程运输层分别保持本机网络准入和逐请求凭据授权。未消费的外部扩展字段不会单独
导致失败；返回的 task URL 不用于导航，后续地址只由配置基址与已校验 task ID 构造。

归档转换从 middle 输出读取连续页数，由 Parsing service 与独立检查的输入 PDF 页数
交叉校验，不用 PDF 字节正则推测。资源以 Markdown 所在目录解析；公共资源引用继续
相对于发布的 Markdown。归档转换和 P2 接纳复用 Parsing 内部的资源发现与规范路径规则，
覆盖行内/引用式图片以及 HTML `src`/`srcset`，忽略代码与注释里的示例；正文与标题字节不因此改变。RawParse 清单固定输入、profile、parser/model/参数和产物 hash，不包含时间或任务 ID，相同输入、参数与结果可复用。

### 2.4 Backend 转换

不同 backend 使用自己的转换路径：

```text
MinerU Markdown/JSON/images ──> MinerUBackend ──┐
GROBID TEI                  ──> GROBIDBackend ──┤
Docling JSON                ──> DoclingBackend ─┼─> normalized Markdown + resources
PyMuPDF text/blocks         ──> PyMuPDFBackend ─┘
```

公共结果由通用文献读取、Document/Evidence 与 Analysis 的共同材料需求定义，不由 MinerU 私有输出定义，也不以总结完成为前提。backend 必须：

1. 验证自己支持的 Parser 版本、mode 和原始输出合同；
2. 恢复该 Parser 能稳定表达的阅读顺序；
3. 产生 UTF-8、非空的规范化 Markdown；
4. 把 Markdown 实际使用的本地资源改写为规范化相对引用；
5. 提供实际引用资源的字节、媒体类型、大小和 SHA-256；
6. 形成 parser identity、有效参数 hash 和输入 hash；
7. 隔离并在尝试结束后清理私有过程文件。

MinerU 的 VLM、pipeline 或其它 backend 是同一个 MinerU backend 的显式 profile。配置与返回声明不一致、版本不受支持或输出合同无法无歧义转换时稳定失败；backend 不根据 JSON 形状偷猜 mode，也不在一个 mode 失败后自动切换另一个 mode。只有未来真实输出合同出现不兼容时，才在 `backends/mineru/` 内增加版本或 profile 专属转换器，公共 RawParse 合同不由服务端私有格式决定。

### 2.5 现有 Markdown 的一次性登记

ParserResult 的执行器与发布器已删除。仅 `parsing/legacy-raw.ts` 可从已存在、已验证的旧结果登记 vlm-engine-markdown-only 原始解析；它不能调用解析服务、发布默认全文或伪造区块/坐标。原始字节、来源、图片闭包与 hash 均保留。若 Markdown 无唯一页归属，建档报告 needs-parse。

### 2.6 结构与发布

生产 RawParse 校验 PDF/资产绑定、页数、区块结构、资源引用、字节/hash 和有效解析参数。每个资产/profile 具有当前指针，旧版本按引用保护。发布前复检输入；后续建档失败不撤销原始结果。不用字数、页数或参考文献数量作为内容质量门槛。

### 2.11 TypeScript 运行接口与独立文档协作

`RawParserBackend.identity(profile)` 固定 parser/model/参数 hash，`parseRaw(request, profile, signal?)` 返回 `StagedRawParseOutput`：原始清单、区块、Markdown、被引用的资源和原始 v2 字节。请求中的 `withContent` 只允许在调用作用域内读取固定 PDF；不传路径、SQL 或凭据。

`RawParsingService` 复核 PDF hash/页数与返回绑定，按 asset/profile 互斥，逐 profile 发布或复用。两份解析可并发准备；数据库补全只把短发布操作交给提交队列。共享存储失败优先于同时发生的取消；任何失败不撤销 PDF 或其他 profile 的成功结果。

`DocumentProcessingService.parseDocuments` 请求为 `{ literature_id, asset_id, asset_sha256, profiles?, force? }`；未指定 profiles 时由服务采用 `parsing.archive_profile` 一种，`force=false`。回执含固定 PDF、逐 profile 的 raw ID/hash/状态/失败信息，以及初稿结果 `draft`。旧 `mode`、默认文档 CAS 与 Document 回执已移除；不接受旧请求形状，不发布 ParserResult。同一次解析操作在 RawParse 发布后另行提交初稿，见 [8.2](#82-初稿的形成)。

缺 PDF 或原始输入变化返回明确失败。解析不获取 PDF、不建档、不总结；获取 PDF 与解析分别由用户显式发起。校订稿及其默认版本更新由独立校订文档发布操作负责；初稿何时成为默认文本见 [8.5](#85-默认文本内容版本与证据)。原始 PDF 与旧证据继续固定到原始 ID/hash，不能跟随 current 重定向。

### 2.13 Parsing 准备与发布

`ApplicationOptions.parsing: { rawParser }` 是离线测试注入端口；生产 backend 由 bootstrap 根据配置组装。`Application.rawParsing` 在具备 raw 存储 schema 与有效 parser 配置时存在，否则为 null。旧 `Application.parsing`、`ParsingService`、旧发布器和单结果转换接口已删除，历史 fixture 仅在 test 中组装。

当前 MinerU adapter 只接纳 ZIP，保留 v2、Markdown 和使用中的图片；旧 JSON 响应或缺失 v2 会失败，不尝试旧转换。所有 HTTP 请求经过共享 NetworkBudget；远程上传要求 exact-origin credential grant，每次请求重新授权，loopback 不附带远程凭据。RawParse 文件采用 create-if-absent，成功发布与 current profile 关系在存储 owner 中确认；失败保留已提交事实。

## 3. 可读表示与有界读取

### 3.1 责任、子能力与依赖

| 子能力        | 输入与输出                                               | 不承担的决定                                  |
| ------------- | -------------------------------------------------------- | --------------------------------------------- |
| 表示构建      | 初稿或 complete 校订稿 → DocumentVersion、结构与资源闭包 | 不执行外部 parser，不判断论文身份，不调用模型 |
| 结构浏览      | 精确版本 → 目录、段落/表格/资源条目、能力描述            | 不补造 parser 没有提供的结构                  |
| 有界读取      | 版本、选择器、预算 → DocumentSlice、继续位置             | 不隐式重新解析、不调用模型                    |
| 证据创建/解析 | 版本与位置 → EvidenceRef → 受校验内容                    | 不断言科学解释正确                            |
| 版本与依赖    | 已发布版本、默认关系、下游引用 → 可用性与保护            | 不接管原材料删除或下游数据集                  |

Document/Evidence 只从 Literature/Acquisition 的公开只读面取得身份和资产，从 Parsing 取得已验证结果，通过自己的发布 Port 使用 Storage。Analysis、Q、外部提取器与人类阅读都使用同一个读取面；禁止各自解释 MinerU JSON、猜文件路径或直接查私表。

建议在模块内分离 builder、reader、locator 和 repository adapter。该划分用于隔离变化：新增 parser 不应修改 EvidenceRef 消费者，新增定位方案不应修改 Literature 身份算法。它不要求部署多个服务。

### 3.2 材料、解析结果与表示的区别

同一 PDF 的 Asset ID/hash 固定原始字节。RawParse 固定某次原始解析的区块、Markdown、资源、输入 hash 和解析身份；ProofreadVersion 固定校订内容。DocumentVersion 再固定结构与定位规则；重新分段、换 builder 或 locator scheme 都可能产生新表示，即使 PDF 不变。

文本等级是 DocumentVersion 的固定属性：同一部分的初稿和校订稿是同一 `document_id` 下的不同版本，等级不随默认关系改变（[8.3](#83-初稿的结构与核对依据)）。

| 对象                        | 身份依据                                                       | 变化时的处理                                     |
| --------------------------- | -------------------------------------------------------------- | ------------------------------------------------ |
| MaterialRef                 | Literature、Asset ID、PDF hash                                 | 新字节创建新资产；不覆写旧字节                   |
| RawParse / ProofreadVersion | 输入资产、解析/校订输出与资源 hash                             | 不可变版本，current 指针独立更新，受有效依赖保护 |
| DocumentRef                 | document/version ID、representation hash、builder/locator 版本 | 新构建创建新版本                                 |
| default relation            | 文档到默认 DocumentVersion                                     | 独立 CAS 更新；旧引用不跟随变化                  |
| EvidenceRef                 | 精确材料/表示目标与 locator                                    | 引用不可被服务端静默改写                         |

`document_id` 是一组表示的逻辑身份，`document_version_id` 是具体可读版本。它们不替代 LiteratureId，也不把预印本与正式版合并为一个“文本版本”。同 hash 的文件可被多个文献关系引用，来源关系继续分别保留。

### 3.3 表示合同

#### 3.3.1 DocumentRef 与结构清单

以下省略与模块契约重复的 branded ID 定义：

```ts
interface DocumentRef {
  readonly schema_version: 1;
  readonly document_id: string;
  readonly document_version_id: string;
  readonly representation_sha256: Sha256;
  readonly source_material_ref: DocumentMaterialRef;
  readonly parser_result_sha256: Sha256;
  readonly parser_provenance_id: string;
  readonly builder_version: string;
  readonly locator_scheme: "utf8-segment-v1";
  readonly markdown: ArtifactRef;
  readonly structure: ArtifactRef;
  readonly resources: readonly DocumentResource[];
}
interface DocumentMaterialRef {
  readonly literature_id: string;
  readonly asset_id: string;
  readonly asset_sha256: Sha256;
  readonly media_type: "application/pdf";
  readonly byte_size: number;
  readonly artifact: ArtifactRef;
}
interface DocumentResource {
  readonly resource_id: string;
  readonly reference: string;
  readonly artifact: ArtifactRef;
  readonly relation: "image" | "table-source" | "supplement" | "other";
}
```

表示 hash 覆盖输入绑定、parser result、builder/locator 版本、规范化结构、Markdown 与资源闭包；不包含机器路径、创建时间或默认关系 revision。hash 相同不自动合并业务身份或 provenance。

当前校订稿的 DocumentRef 是 `schema_version: 2`（第 4 节）。初稿的 DocumentRef 取 `schema_version: 3`，绑定原始解析、页面文字层与初稿方法，见 [8.3](#83-初稿的结构与核对依据)。

结构条目至少能定位章节和有序文本片段。表格、图片、图注与页码是明确能力，不是每个文档必填的假数据。无法可靠识别表格时可以返回原 Markdown 及 `table-structure-unavailable`，不能按空格随意切列。

#### 3.3.2 能力描述

能力按具体表示返回，不能以“配置了 MinerU”替代实际产物检查：

| 能力           | 成立条件                                  | 不成立时                             |
| -------------- | ----------------------------------------- | ------------------------------------ |
| text/outline   | 有经过验证的文本和可复核章节边界          | 返回不可读或无目录；允许全文文本读取 |
| resources      | 资源引用有实际对象且 hash/size 正确       | 指明缺失资源，不显示假图片           |
| table-context  | 能保持单元关系、表头、单位、脚注          | 返回原始片段并报告结构能力缺口       |
| figure-caption | 图与图注有可靠关系                        | 可分别读取，不能猜测配对             |
| page/bbox      | parser 或受支持原始材料定位器提供可靠映射 | 不返回虚构页码/坐标                  |

读取图片只是交付资源字节；图中数值识别属于提取策略。文档不能因为存在一张图就声明具有数值提取能力。

### 3.4 版本绑定的有界读取

建议读取面包括 `describe`、`outline`、`readSlice`、`readResource` 和 `resolveEvidence`。查询型操作不触发新建档或 parser；已有表示由 verified reader 按记录的 builder 核对，表示不存在直接返回缺口。

verified reader 在进程内按文档版本与 representation hash 保留有界的整篇校验证明（Owner 2026-11-05 决定）。每次读取仍核对版本声明、限额、表示 hash 与校对稿绑定，并比对闭包中每个文件的 dev/ino/size/mtime/ctime；全部一致才跳过重算 PDF 与资源 hash 和重建结构，任一不同即完整核验，失败不留证明。证明不跨进程、不落盘；保持五项文件元数据全不变的篡改不在其检测范围内。交付给调用方的字节仍逐字节核验。规则细节见 `apps/server/src/document/README.md`。

```ts
interface SliceRequest {
  readonly document: DocumentRef;
  readonly selector: DocumentSelector;
  readonly max_bytes: number;
  readonly continuation: string | null;
}
type DocumentSelector =
  | { kind: "section"; section_id: string }
  | { kind: "range"; locator: DocumentLocator }
  | { kind: "resource-context"; resource_id: string };
interface DocumentSlice {
  readonly document: DocumentRef;
  readonly actual_range: DocumentLocator;
  readonly text: string;
  readonly evidence: readonly EvidenceRef[];
  readonly related_resources: readonly DocumentResource[];
  readonly truncated: boolean;
  readonly continuation: string | null;
  readonly gaps: readonly Gap[];
}
```

`DocumentLocator` 是按 locator_scheme 判别的封闭类型。不能接受 SQL、任意 XPath、文件路径或 parser 私有 JSON。版本/schema 不匹配在读取前拒绝；预算必须为合法正整数且不超过服务上限。读取合同规定 slice 正文最多 64 KiB、完整片段 evidence/location 最多 200 条；outline、segments、resources 的分页上限也是 200 条。正文预算与 JSON 元数据条目边界分别生效；触及 evidence 上限时返回 `evidence-page-limit` 和 continuation，不丢弃后续段落。

继续位置绑定版本、selector 与返回顺序，不能把上一版本 cursor 用于新版本。一个 slice 的文本、资源和 evidence 由同一固定版本组成。预算不足以容纳完整单元时返回截断和可继续位置；对大表格说明仅返回哪些行及重复的表头，不能伪称整表已读。

以字节作为基础资源计量。文本边界不能截断 UTF-8 字符；若公开文本 offset，locator scheme 必须明确采用 UTF-8 byte、Unicode code point 或其它单位，不能混用 JavaScript UTF-16 索引。token 预算需要声明 tokenizer，由 Q/Analysis 管理，不从字符数猜成准确 token。

资源 JSON 读取继续提供有界 Base64 分页。阅读器也可向 `POST /api/v1/query/document-resource-bytes` 提交协议 1 包装的 `{document_version_id, resource_id}`，一次流式读取此固定版本的完整 PNG/JPEG/GIF/WebP 图片，单图上限 32 MiB。此接口与原始 PDF 的 material-bytes 同属 HTTP 二进制运输面，沿用查询认证、取消、背压与停服等待；CLI/MCP 保留原资源 JSON 读取。每次请求先经 verified reader 校验完整文档闭包，再校验所交付资源，响应头绑定文档版本、representation hash、resource ID/hash 与字节数。流结束前资源核验失败时中断响应，不能把部分字节视为成功。整篇闭包可由上述校验证明命中，所交付资源本身每次都完整核验。

### 3.5 分句与出处角标

分句规则已实现（contracts 包，阅读层使用，见第 10 节）；回答里的出处角标随知识加工实现。

机器写的内容用“¶段·句”标出依据，例如“¶13·2,3”。段号和句号都是显示用的编号，由引用的文本位置算出，不保存在结果里。

- **段号**：片段在所读文档版本里的序号，从 1 起。
- **句号**：片段内句子的序号，从 1 起。分句由固定的程序规则 `sentence-split-v2` 完成，不调用模型；按 [ADR 0074](../decisions/0074-archive-steps-own-their-format-problems.md)，它只给显示用的句号，阅读层的依据不按句子取（10.2）：
  - 句末标点是中文的“。！？”和西文的“. ! ?”。紧跟其后的引号和括号归入前一句。
  - 西文的句点只有在后面是空白加大写字母、数字或引号，或者片段到此结束时，才算句末。常见缩写（e.g.、i.e.、et al.、Fig.、Eq.、vs.、No.、Dr.）之后、数字内部（例如 3.12）和省略号内部不断句。
  - 分号、冒号和换行不断句。
  - “!”“?”后面是空白或片段到此结束时才算句末。省略号的最后一个点按句点的规则处理；“…”不算句末。
  - 句点后面是空白再接中文、或接开括号时不断句。
  - 缩写表还包括 Figs.、Eqs.、Nos.、Ref.、Refs.、cf.、ca.、Tab.。
  - 行内公式算在所在的句子里。独立公式、图注、表题和标题各自算一句。
  - v2 在上面各条之外：句点后紧跟引用号，再接空白与大写字母、数字、引号或公式时，在引用号之后断开，引用号归前一句。引用号是 `$^{…}$`（紧贴句点，或隔着空白）或紧贴句点的方括号，里面只有数字、逗号、空白与连接号。句点加空白之后是行内公式时也断开。这两条在缩写、姓名首字母（前面是空白的单个大写字母）与网址之后不断，句点前须是字母、数字、`)`、`]`、`%`、`$` 或 `°`。句点后没有空白的地方仍不断：解析丢掉的空格由校订补回（6.3）。
- 一条引用跨几句时列出各句的句号。引用的起点落在句子中间时，取包含起点的那一句。
- 规则有版本号。规则改变只改变显示的句号，不改变引用所指的文本位置，也不使结果过时：阅读层文件记下写成时的规则（`sentence_rule`），读取时句号一律按现行规则算，记着更早规则（`sentence-split-v1`）的文件照常读取。

## 4. 证据定位、版本与生命周期

校订稿生成 DocumentRef v2，绑定 Literature/Asset、proofread_id、校订内容 hash、builder/locator、正文/结构和资源闭包。每个 segment 保留区块 ID、UTF-8 范围、page/region、continuation regions、核对依据。只有页定位的区块不能伪造 bbox。初稿的 DocumentRef 改为绑定原始解析与初稿方法，片段的核对依据取初稿的三种值，见 [8.3](#83-初稿的结构与核对依据)。

DocumentStructure 的 heading 由校订区块类型决定，正文里的 Markdown 标记不能意外生成目录。构建与读取共享正文 8 MiB、结构 16 MiB 上限，取消和输入篡改明确失败；长循环让出事件循环。默认版本更新是独立 CAS，失败仍保留已发布版本。索引失败不撤销文档。

EvidenceRef 固定材料或文档表示和片段 hash；定位必须在固定版本内复核，不能悄悄重绑 current。Web 跳转将内部页码转换为公开页码，区域核对复用经过验证的 PDF 原图；ID/hash 隐藏在技术详情，不作为阅读正文。

只读服务按请求持有有界核验作用域，关闭等待在途操作结束。原始解析、校订稿、文档、算子结果和外部回执的引用保护由存储 owner 执行。新路径不发布或读取旧 markdown-utf8-v1 默认文档；旧字节仅在一次性登记原始解析时处理。

## 5. 文档与证据验证

### 5.1 使用示例与验证

用户已有论文 P 的 PDF M1，未配置任何内部模型。调用原材料读取即可取得 M1，并创建文件级证据；要求表格第 3 行时若尚无可靠定位，返回能力缺口。用户明确启动解析后，程序形成初稿 D1，等级为初稿（见第 8 节）。外部程序读取 D1 中表 2 的表头、目标行和脚注，再将 EvidenceRef 与提取字段绑定；每个片段带核对依据，表 2 所在页如果是扫描页，片段标为“没有文字层可以核对”。

之后用户对 P 发起建档，得到校订稿 D2，默认文本改为 D2。依据 D1 的结果标为过时，它的引用仍解析到 D1 的原片段，不改指 D2。重解析得到新初稿时同样如此。若 D2 修正了 OCR，调用方可以重新提取并生成新候选，旧候选不会自动被改写。通过引用解析只说明对应内容真实存在，测量值解释与实验归属仍由下游判断。

直接验证覆盖：无模型原始材料读取、结构/资源有界读取、跨 UTF-8 边界、旧 cursor 拒绝、两类 EvidenceRef、资源闭包、hash 冲突、重解析后旧引用、发布/回收竞争和取消。两级文本的验证见 [8.9](#89-验证)。测试用合成文档中已知的具体文本/单元，不能只检查返回了一个 ID。

## 6. 原始解析、校订稿与页码区域证据

本节规定原始解析到校订稿和可读文档的处理合同。原始解析、建档与算子分别显式发起。

### 6.1 部分与原始解析

- 一篇文献只有主 PDF 是**部分**，解析、初稿、整理、校订与建档都只作用于它。附件不参与解析与加工（[ADR 0080](../decisions/0080-a-paper-holds-attachments-and-notes.md)，[文献与材料 5.6](03-literature-materials.md#56-附件)）。
- `literature_assets` 里已有的补充角色关系（`supplementary-pdf` 等）照旧保存，不当作附件，也不再生成新的。它们已有的原始解析、初稿、校订稿、结构与加工结果原样保留，按 `document_version_id` 照旧可读；之后不再为它们解析、形成初稿或建档，文献状态、文献库、阅读页的默认文本和加工都只看主 PDF。这一修订尚未实现：当前实现仍把补充角色的 PDF 当作部分处理。
- MinerU 适配保留 `pipeline` 与 `vlm-engine` 两种 profile。建档只需要部署选定的一种；另一种如果存在，只供人工查看。
- 每份不可变的 `RawParse` 包括：
  - 中性区块列表 `raw-blocks-v1`：页码、页内顺序、封闭类型、文字或 LaTeX、表格 HTML、图片引用、0–1000 归一化坐标；
  - 原始 `content_list_v2.json` 字节；
  - Markdown；
  - 实际引用的图片；
  - 页面尺寸。
- 页码与坐标只是定位提示，不作为正确性依据。
- 未知的 MinerU 类型会使转换失败，而不是被静默丢弃。
- 现有文献只有 VLM Markdown，登记为 `vlm-engine-markdown-only`，可以直接作为初稿；段落页归属由文字层确定，无法确定时需重新解析。
- 完整建档以解析为第一步：部分缺少部署 profile 的原始解析时，编排先调用 `parseDocuments`（不强制重解析），已有解析直接复用；解析失败记为该部分 `parse` 步骤的问题，原因取解析的失败码，这一部分其余各步跳过，其他部分照做（[6.8](#68-步骤出问题时)）。解析不写 `archive_steps` 行，只在任务中记 `task_steps` 与 `archive-progress` 事件（步骤名 `parse`），用时与页数仍在解析自己的尝试记录里。单独的解析操作保留。

### 6.2 整理与叶块

按 [ADR 0041](../decisions/0041-arrange-then-per-page-proofread.md)，每个部分先整理，再对保留内容逐页校订；普通文献的整理按 [ADR 0048](../decisions/0048-single-pass-arrangement.md) 每部分一次整理请求、按需一次断段请求，校订按 [ADR 0047](../decisions/0047-single-pass-page-proofread.md) 每页一次请求、由程序防护把关。长文档按 [ADR 0055](../decisions/0055-long-document-simplified-archive.md) 使用下面的分段与简化规则。整理与校订都使用现有 `proofreading` 模型角色，不增加角色配置。

**来源和坐标**：

- 从不可变 `RawParse` 的中性区块直接构造 `ArrangementSourceBlock`，不经过会删除、合并或去连字符的 `cleanRawBlocks`。校验原始清单身份、字节长度、SHA-256、页数和资源闭包。全部原始区块保留在来源清单里；规则预处理只形成显式删除操作，不修改原始字节。
- 表格以原始 HTML 为 canonical text，其余以原始 text 为准，不同时计算两份正文。Markdown-only 输入保留原始子串，只有页归属唯一且顺序一致才进入整理。
- `page_index` 从 0 起始；字符坐标是 Unicode code point 的半开区间 `[start,end)`，不是 UTF-16 下标或 UTF-8 字节。`region` 继续采用 0–1000 的归一化区域；公开 `page-region-v1` 定位的页码仍从 1 起始，在表示边界转换。
- root ID 绑定 raw result 和原始定位；叶块 ID 绑定 raw result、root ID 与源区间，由宿主生成。拆分后的叶块连续且完整覆盖原块；空文字图片也有一个叶块和明确去向。归属或责任页变化不改变相同源区间的叶块 ID。

**去向**：每个最终叶块恰好归属或删除一次。骨架固定为 `title` 标题、`authors` 作者、`abstract` 摘要、`keywords` 关键词、`introduction` 引言、`methods` 方法、`results-discussion` 结果与讨论、`conclusion` 结论、`end-matter` 文末信息、`references` 参考文献、`additional` 附加章节。角色只供结构注释与算子选材，不决定渲染顺序或生成标题；论文自己的标题文字保留为章节标题或小标题。附加章节的原标题引用现有标题叶块，不能由 Agent 新写标题。

作者章节只收姓名；单位、通讯作者、致谢、资助、利益声明、作者贡献、注释和文末支持信息进入文末信息。书目行不进入阅读正文，标题区的期刊、年份与 DOI 由元数据渲染。参考文献表是内容，标题和每一条都归入 `references`，不能用 `bibliography` 删除；提示词与该理由的说明都写明这一点。2026-10-29 发现模型把 `bibliography` 理解成参考文献表，整表删除：1.9 的 5 篇真实样本中有 2 篇、P28 样本 1 篇因此在引用关系一步报 `references-missing`。

删除理由为封闭枚举，不接受自由理由或“其他”：

| 值             | 含义                     |
| -------------- | ------------------------ |
| `header`       | 页眉                     |
| `footer`       | 页脚                     |
| `interface`    | 页面界面杂项与链接标签   |
| `bibliography` | 期刊卷期页、DOI 等书目行 |
| `copyright`    | 版权句                   |
| `decoration`   | 装饰                     |

正文中夹带的版权句用 split 后 drop 对应叶块处理：页眉、页脚、页码以外的区块里，从 `©`、`(c) 年份`、Copyright 或“This article/journal is licensed”开始的一行，以及以“© 年份”结尾的块尾，由程序在该处预拆（`copyrightCut`），模型只决定各部分去向。整理不改任何原文字符（下面的写法统一除外）；split、merge、caption、assign-page 都不代替唯一的去向。

**整理前预处理**（`page-chrome-v1`）：

- MinerU 类型 header、footer、page-number、aside 直接形成 drop，理由分别为 header、footer、footer、interface；footnote 是内容，不在此列。
- text 块整块在页面顶部 9% 内或底部 9% 内时，页码直接删除；同一边缘的归一文字不少于 4 个字母、至多 80 个词，出现在至少 3 页，或至少 2 页且占全文不少于 30%，删除；与 MinerU 已标页眉页脚文字相同且至多 25 词的也删除。归一键采用 NFKC、小写、连续数字换成 `#`，仅保留字母与该占位符。
- 删除操作附 `source=program` 与命中的 `rule`，仍参加“每个最终叶块恰好一个去向”的验证。已被程序删除的块不进入整理请求；人工恢复或文字锁所在原块优先，下一次整理会再次提供。书目和版权仍按显式整理决定；首页收稿、接受和发表日期保留为 end-matter。
- `ArrangementSourceBlock.pdf_geometry` 是可选的文字层度量：行数、PDF 点单位的行高与主字体字号、首行缩进/行高、末行占宽与主字体。使用 PDF 的真实页面宽高换算 0–1000 坐标；与解析页宽高比相差超过 2%、隐藏 OCR、旋转方向不可靠、无可见水平文字层或超过单页 20,000 个文字项时不做度量。不根据 MinerU 的框估计行宽。几何参与整理输入身份，不进入页校订缓存键。

**写法统一与表注**（`format-normalize-v1`，[ADR 0074](../decisions/0074-archive-steps-own-their-format-problems.md) 第 2 节），在整理请求之前：

- 正文类区块（表格的 HTML 除外）里的 `<sup>…</sup>`、`<sub>…</sub>` 写成 `$^{…}$`、`$_{…}$`；行内公式以句点结尾、其后是空白、另一个公式或块尾时，句点移到 `$` 之外（`$177 - 178^{\circ}C.$` 写成 `$177 - 178^{\circ}C$.`）。
- 这是整理里唯一改字符的地方：改动记为程序的改字（`source=program` 与 `rule`），与校订的改字一样按叶块坐标保存，人工可以撤销；整理请求送出的是统一后的文字。
- 解析类型为 `footnote`、来源为 `table` 的区块是表注：程序把它挂到同一页上方最近的一张表（与图注挂接同一种操作，记为表注），不交模型决定；那一页上方没有表时照旧是脚注。

**断段与合并**（规则版本 `paragraph-break-v3`）：

1. 按来源顺序检查正文文本叶块，不要求同章节或附加组；跳过已删除内容及独立脚注、图、表、图注，首页已归 end-matter、确定为单位/作者信息或日期的文字属于独立文章信息，不阻断跨页续接；其它保留正文或标题会阻断跳过。
2. 程序先判定版面边界：前块是本页/栏最后一块正文，后块是下一页/栏首块正文；或者中间只隔独立图、表、图注、脚注。文字为字母加连字符结尾、小写字母开头，或非句末标点结尾、小写字母开头，且双方均为正文而非标题、列表项、图注、参考条目/分图标签时，直接合并。程序合并记录 source、规则和候选依据，不请求模型。
3. 论文采用首行缩进（至少 5 个不短于 3 行的正文块可度量、其中至少 60% 首行缩进超过 0.8 个行高）时，句末标点结尾、末行占宽至少 93%、下块首行缩进小于 0.3 个行高、跨页/栏的组合新增为 layout 候选，交模型裁决；没有可用文字层不生成这一类候选。其余前块未以 `.?!:;。？！：；`（可带闭引号/括号）结束、后块非空的现有候选继续交模型。
4. 每条候选都有 merge 或 keep 决定；模型 keep 附一行理由（至多 120 code points）。候选与 review hash 绑定当前操作集合，提交时重算。没有待模型裁决候选时不发断段请求。
5. merge 仅允许有序正文叶块，禁止重复成员、交叠合并或跨过普通保留正文。跨章节合并后，各叶块原角色不变，合并段归前段所在章节，后章边界顺延到合并段后；图表、图注、脚注紧随合并段，不丢失或重复。
6. 前叶块去掉尾部空白仅用于判断：若以 `-` 结尾，使用空 joiner 且保留原 `-`；其余 joiner 是一个空格。原文空白不 trim。结构 joiner 与原文 payload 分开计量，逐叶校验原文与源区间逐字一致。

阅读顺序纠正已实现但默认关闭：仅在有可靠双/三栏与明显栏次序倒置时调整该版面带内的区块，图表跟随其上方正文；含糊页面保持来源顺序。真实双栏误序样本验证、Owner 确认前不在生产启用。

**整理与按需断段请求**（`arrangement-single-pass-v2`）：

- **整理请求**一次发出本部分未被程序删除的全部区块：短编号（按来源顺序 `r1`、`r2`…，程序预拆的部分为 `r5#1`、`r5#2`…）、类型、原始页提示、`title_level`、图片与表格的 `region`、完整原文。强制以 `submit_arrangement` 作答：`sections`（按阅读顺序连续、合起来恰好覆盖请求内全部区块的范围，每段一个角色；`additional` 注明自己的标题区块）、`headings`（章节标题或 2–6 级小标题，其余都是内容）、`drops`（区块或部分及封闭理由，优先于所在范围）、`captions`（图片或表格对象与图注区块）、`splits`（程序未预拆、且块内同时有要删和要留的文字时使用）。提示词以 `apps/server/src/archive/arrangement-service.ts` 的 `ARRANGEMENT_SYSTEM` 为准。
- 宿主把回答展开成 assign、drop、split、caption 操作，再执行上面的全部校验。同一图的多个对象可以共享完全相同的图注列表及类型；互相冲突的挂接、不属于 `caption` 类型的区块或已删除的对象不挂，被去掉的挂接记在整理检查点的 `caption_fixes`。几条通用的宽容规则（2026-12-10，真实文献里 41 篇有 30 篇图注被整段丢掉）：`object` 写成逗号相连的几个编号时按各自的对象展开；多个面板既挂共享的主图注、又各挂只属于自己的子标签（坐标轴、刻度、面板字母）时，去掉子标签、保留主图注，让它们留在同一个图组；新挂接的图注是之前挂接的子集时兼容收敛。`caption` 区块开头粘着图内文字、其后紧接 `Fig.`/`Figure`/`Scheme`/`Table`（含 Extended Data、Supplementary）加编号与定界符时，宿主在引导词前预拆（200 code points 以内），前段交整理删除。
- **页归属**：保留叶块的词至少 4 个不同、且只在另一个 `text-layer` 页的文字层里全部出现（含次数）时，宿主加一条 assign-page，依据页即该页；`image-only` 页不作为目标。assign-page 要求目标页等于依据页，且依据页在本次的文字层证据页集合里（`evidence_pages`）；改变责任页时清除旧 bbox，不改 raw locator。人工也可以改页归属并锁定。
- **断段请求**：展开通过后，只对尚待模型裁决的断段候选再发一次请求，每条给出左块结尾与右块开头各 120 code points（不超过 200 的块给全文）、前块是否以连字符结尾、中间跨过的元素类型；强制以 `submit_breaks` 作答。相连的 merge 接成一条合并操作。没有候选时不发这次请求。提示词以 `BREAK_SYSTEM` 为准。
- **人工锁定**：锁定叶块的去向按人工决定，所在原块沿用人工版本的拆分；带人工文字修正的叶块若被模型删除，恢复为人工版本的去向。
- **退回与重发**：回答无法展开（编号不认识、范围重叠或漏块）或校验不通过时，问题以短编号退回同一请求，模型只能修正一次；再被拒，本部分整理停为 `model-failed`，`cause_code` 为 `arrangement-invalid`。请求没有得到回答（网络、服务或格式问题）时自动重发一次。
- **判定与大小上限**：规则预处理后，计算未分段整理输入 JSON 的 UTF-8 字节数；PDF 页数超过 50 或该字节数超过 384 KiB（`ARRANGE_INPUT_MAX_BYTES`）即为长文档，等于阈值不触发。新快照的可选 `classification={pages,arrange_input_bytes,reasons}` 保存本次判定，原因按 pages、arrange-input 顺序列出，普通文献为空数组；旧快照缺字段照旧读取。重新整理重新判定。
- **长文档分段**：按完整 PDF 页、来源顺序贪心装入请求，每个请求连同 `previous_section` 外壳均不超过同一字节上限，依次调用；前段末尾保留块的角色及附加章节原标题身份由宿主交接。后段起始若延续 additional 且没有新标题，宿主沿用该附加章节的标题叶块，不能凭空生成标题。程序删除、人工锁、预拆和页归属规则照常，全部段合并后重验完整覆盖与零改字。单页本身超过请求上限时仍返回 request-too-large，不截断正文或擅自拆页。整理回执 stats.segment_count 记录段数。
- **长文档断段**：在合并后的完整整理上生成全部候选，保留跨段候选；待裁决请求按序、按实际输入 JSON 字节数分批，每批受同一上限约束，保留所有已接纳批次的决定，最后全局接纳。
- 整理检查点为 `arrangement-checkpoint-v2`，保存快照、用量、文字层证据页与 `caption_fixes`；命中时重验快照并按证据页重验页归属。

### 6.3 逐页校订与复用

- PDF 页分类继续按可见字形区分 `text-layer`、`image-only`、`blank`；隐藏 OCR 不进入参照文字，页面原图始终是最终依据。
- 普通文献每个有保留叶块的页发**一次**请求（`page-review-guards-v1`）：整页原图、本页保留叶块（按阅读顺序编为 `b1`、`b2`…，带类型与原文）、程序算出的差异、图内文字叶块清单；人工锁定的叶块单列并注明不改。请求不含邻页、已删除叶块或整理历史，并强制以 `submit_corrections` 作答：改字列表（叶块、原文片段、改成什么、一行理由）与拿不准的地方（叶块、文字、理由）。宿主收到后把短编号换回真实 ID。
- 页请求按配置的并发数运行，默认与范围见[配置手册](../../guides/configuration.md#整理校订模型与停止保护)。完成次序不影响最终页码顺序；进度提交串行执行，required/accepted/reused/pending/failed 始终按已接纳状态计数。PDF 渲染保留内部队列，缓存及 SQLite 写入沿用共享 admission，接受后的缓存写入不因随后取消而丢失。
- **差异**：逐叶块把解析文字与本页文字层对齐（Ratcliff/Obershelp 序列匹配）。对齐前先去掉记号差异：NFKC、文字层的断行连字符、LaTeX 命令与 `$…$` 内的空白和上下标标记、连接号与弯引号。一个叶块的词在文字层中匹配不到 30% 时视为图内文字，单列为图内文字叶块；其余叶块匹配率合计不低于 90% 的 `text-layer` 页为可信页，发送逐处差异，否则不发差异，请模型对照原图校整页。只是分词不同的地方不算差异。
- **句末空格**（`sentence-space-v1`，[ADR 0074](../decisions/0074-archive-steps-own-their-format-problems.md) 第 3 节）：整理记有写法规则（`format_rule`，6.2）时，页请求之前，程序在可信页上检查每个保留的正文类叶块（表格的 HTML、图片、显示公式与图内文字叶块不查）：公式（`$…$`、`$$…$$`）之外，字母、数字、`)`、`]` 或 `%` 接句点、再接“大写字母加字母”的地方（`yield).MP`），把叶块的词与本页文字层的词对齐（与差异同一种序列匹配），找到文字层里同一位置的这两个词：两词之间除空白外是同样的字符、且句点之后印着空白或换行时，补一个空格；文字层里也粘着的不动；找不到这两个词或两词之间是别的字符时不动。补的空格是程序的改字（`source=program` 与 `rule`），与写法统一的改字一样先放进每页的改字，与模型的改字分开列出；长文档免校订的页同样带上。送给模型的仍是解析的文字：模型给出与之相同的改字只记一次，与之交叠的改字作为冲突拒收。非可信页不做；整理没有 `format_rule`（ADR 0074 之前的整理）时不做，页输入与缓存照旧。差异照旧不计其余的空格，模型不裁决空格。
- **提示规则**以 `apps/server/src/proofread/page-review.ts` 的 `PAGE_REVIEW_SYSTEM` 为准，要点：照印刷原样转录，作者原文不改；不删内容，可疑的放进拿不准；不转写结构式中的原子与基团标签；破折号和引号按印刷，印刷是连字符的不改；印刷分开而解析粘在一起的单位拆开；图或反应式里的文字不进图注、表格和正文。
- 公式按印出的字符校订，不按写法校订。数学中的间距、LaTeX 与 Unicode 写法（`^{\circ}` 与 °、`\times` 与 ×）、`\mathrm` 与 `\text`、花括号和 `$` 位置都不算转录错误。改写时沿用周围写法：单位和元素符号用 `\mathrm{}`，多字符上下标加花括号，分开的单位写成 `\mathrm{mg}\,\mathrm{cm}`，`$` 成对。校订新增或改动的上下标，在正文和表格单元格里一律写成 LaTeX（`$^{7}$`、`$^{a,b}$`、`$\mathrm{Cs_2CO_3}$`），与 MinerU 自身写法一致；不写 `<sup>`/`<sub>` 标签（阅读器只在表格内放行这两个标签，正文中会原样显示），也不新造 Unicode 上下标字符。原有写法保持不动。
- **程序防护**逐条检查模型的改字，不通过的不应用：
  - 原文片段为空（G5）、不在该叶块里、叶块被人工锁定，拒收；
  - 新增版权或许可声明（G6），拒收；
  - 原文不少于 20 个字符而改后不到一半，或改后变短并少了数字（G2），拒收；
  - 连续插入三个以上原子或基团标签（G3），拒收；
  - `text-layer` 页上新增的连接号、破折号或弯引号，必须在文字层中前后相邻两词之间（不超过 8 个字符）印着；减号 U+2212 视同连接号与破折号；位置找不到也拒收（G7）；
  - 可信且没有未映射字形的页上（G1），新增的每个词、字母或数字必须是文字层在该处印的：以改字前后最近的已对齐词为锚点，一到两个字符的记号必须落在两锚点之间，更长的词允许两侧各多 2 个词；上下标里的内容只要求出现在该叶块对应的文字层里（文字层常把上标粘在前一个词后）；把一个粘连词拆开（`yielda` → `yield$^{a}$`）不算新拼写；找不到锚点时，三个字母以上的新词须出现在该叶块的文字层里；
  - 任何页上（G1b），新增的四个字母以上的词不在该处印的词里、却与那里某个词的相似度不低于 0.8，拒收；
  - 与已接受改字交叠或破坏表格结构，拒收。
- **标识符**（G4）：叶块里的 DOI、网址、邮箱不在文字层中、而文字层有一个相似度不低于 0.85 的同类标识符时，按文字层改正。
- 改字只有 correct：叶块、原文半开区间、原文片段、替换文字、依据页和一行理由。模型给的原文片段在叶块中出现多处时，每处都改。改字逐条试应用，冲突的那条拒收，其余照常；每条改字确定性映射回 raw root 与源区间。
- 页记录的 `review` 保存被拒的改字（叶块、原文、改成、规则、理由）与拿不准的地方；`suspects`、`dispositions` 为空；证据记录请求携带的全部保留叶块与整页图。`review` 只供诊断与人工查看，不进入阅读视图，也不形成可信度。ADR 0047 之前的页记录没有 `review`，照旧读取；人工改这类页时仍按旧规则重算疑点。
- 一页请求因网络、服务或格式问题失败时，自动重发该页一次；远端可重试的失败（5xx、429、连接中断、服务端或限流类的流式错误）先等一会儿再重发：有 Retry-After 按它（至多 60 s），没有则随机等 15–30 s，只停这一页。仍失败时该页为 failed，可以只重试该页。每次模型调用的成功（耗时、用量）与失败（HTTP 状态、远端错误类型与代码、Retry-After、耗时）记在该会话的事件里（`model-response`、`model-failed`），不记正文与请求头。页面图渲染失败时不发请求，记 `page-tools-unavailable`。
- 没有保留叶块的页返回 not-required，不调用模型。PDF 有可见内容而没有任何叶块时，同时产生不阻断就绪的 `page-content-missing` 问题和页码，供后续“需处理”投影与重新解析；不虚构正文叶块。
- 长文档默认不调用页模型或页面图工具，保留叶块的解析文字直接发布，人工文字锁仍有效。有保留叶块的页记 status=unreviewed、unreviewed_reason=long-document；无伪造阅读证据、无模型改字，用量为零。这是简化流程已完成，允许 complete；无保留叶块继续 not-required。required 仍计有保留叶块的页，新增可选 unreviewed 计数，pending 不包括这些页，accepted 只计实际校订通过。unreviewed 不写入成功页缓存；已有 accepted 页及人工决定照常复用。
- 显式 retry_page_indexes 只重试所选页；未选页（含 unreviewed 与未完成页）保留原记录，本次不计执行或模型消耗；所选长文档页按正常页校订规则运行，成功后改为 accepted。整篇仍须所有必需页完成或按简化流程免校订。所选重试对应的方法已变时返回 input-stale，应重新检查完整页输入，不能沿用旧方法的局部提交。
- `page_input_sha256` 绑定 PDF/raw 身份、本页分类与文字层、保留及已删除叶块、改字方法、校订方法与提示词 hash、页面工具方法和有效模型设置，不绑定全篇 arrangement ID。重新整理后，只重校页输入变化的页。成功页记录按键保存，命中时重验来源与改字映射；失败页不作为成功缓存。返回历史页用量与本次新消耗时分别计量，复用页本次消耗为 0。

### 6.4 停止保护与受控上下文

整理和逐页校订服务不设每篇调用次数或 token 上限。保护规则版本为 `validation3-progress8-v1`。普通整理每部分至多两次请求，长文档按各整理段和断段批分别请求，各只有一个工具，被拒的回答只能修正一次（6.2 节）；校订每页一次请求、一个工具。实际起作用的是“同一校验问题连续 3 次”与限流规则；下面关于无进展、读取窗口与压缩的规则保留在共用会话里，现在不会被整理或校订触发：

- 同一校验问题集连续 **3 次**返回，停止该部分整理或该页校订；中间有一次被接受的工具调用就重新计数。问题集按稳定 code 与 ID 排序去重后计算 fingerprint，错误措辞不参与；批量提交中格式不合法的项，以“字段名[序号].字段”作为 ID，告诉模型具体要改哪一项。停下记录 fingerprint、issue_codes、实际次数与阈值。
- 连续 **8 次实际派发的模型调用**没有新进展，停止该会话。新进展是读到新的源字符、页面或参照窗口，或提交新的合法语义操作/疑点处置；重复读取、去掉再放回同一操作或只改理由措辞不计。压缩调用也如实计入实际调用。压缩后模型需要重读草案才能接着做：上次压缩以来有过新进展时，压缩后重新计数；没有进展的压缩不重新计数，避免空转循环。
- 模型返回 429（适配器归一为 retryable agent-quota）时，在同一页、同一 DSH 会话重试同一请求，不追加重复用户输入。页调度与实际模型请求共用本次文献的递减额度，每次限流降一档，最少 1；遵守 Network 已限界的 Retry-After，全篇等待窗口取最大值。已在运行的页不撤销，其后续请求等待降档后的空位，新页也等空位。限流派发计 calls，不能作为无进展决定；usage.rate_limits 保存页码、服务等待提示、实际等待和降档前后额度。无可靠响应 usage 的 token 仍为 null，不推算限流请求用量。单页质量停止不取消其它页；用户取消才中断全部在途请求与限流等待。
- no-progress、validation-repeated 与 cancelled、模型异常、输入冲突、页面工具不可用、协议大小拒绝分别记录，不能把质量停止记成取消。失败派发后没有可靠 usage 时，token 为 null，usage_complete=false，不填成 0；所有已报告 usage 含压缩实耗。
- 工具回执只是确认或退回，不超过 16 KiB，不回传原文。
- 使用 DSH 的 image_policy=latest，旧图在请求中换成文字占位。中性请求超过 384 KiB 的文字/图片字节窗口后，在当前工具批收尾处交回 DSH 显式压缩，再继续同一会话；模型上下文触发的原生压缩也保留。宿主草案、覆盖和用量不依赖压缩摘要，可用有界工具重新查询。协议原有请求/响应大小保护仍有效；这不是文献调用预算。

### 6.5 生产编排、发布与历史读取

新建档的步骤为 `arrange → proofread → render → metadata → references → tags`，然后 `layers → translate → align`，分在两道里执行（见下文“两道”；[ADR 0074](../decisions/0074-archive-steps-own-their-format-problems.md) 第 5 节原定的一条顺序按此修订，依赖不变）；各步依赖哪几步、某一步出问题时跳过哪些步骤见 [6.8](#68-步骤出问题时)。`layers`、`translate` 与 `align` 只在主 PDF 上执行，规则见[第 10 节](#10-阅读层概览与脉络)、[第 9 节](#9-全文的译文)与 [9.9](#99-译文与原文的对应)。整理和逐页校订都绑定 `proofreading` 角色。`archive/text-pipeline.ts` 组装 source、整理、逐页校订与接纳清单；检查点和页缓存继续使用现有不可变 artifact、校订版本和 raw pin，不另建业务库。新的写入请求为 schema 2；旧步骤与旧写请求返回 `archive-contract-obsolete`，不把 document/structure 当作新步骤别名。

render 从保留叶块及已记录 correct 确定性生成普通 Markdown、DocumentStructureV2 和叶块 UTF-8 source map。新建档及显式重新发布采用 `source-order-leaves-v4`：公式叶块有非空 LaTeX 时只输出 LaTeX，不再同时输出该叶块截图或将未使用截图加入资源闭包；LaTeX 为空时保留截图兜底。有表注的整理采用 `source-order-leaves-v6`（普通与长文档共用，其余排版同 v4/v5）。触发章节层级修正的新渲染采用 `source-order-leaves-v8`（普通、长文档与含表注共用：带编号的正文标题全部深度 ≥ 2、共享同一首段章号、第二段至少 2 个不同值且含 2 段顶层节标题时，不管前面有无无编号节如 Contents/Abstract，编号标题均归一化至 2 级并识别编号后紧接 `$` 的公式标题；离开首页 `article_info` 进入正文标题时先闭合 `article_info` 节；非正文角色之后的正文浮动物如扩展数据图单开新节；未触发上述规则时产出与 v4/v5/v6 逐字节相同，仍记原 builder，不再新记 v7）。历史 `source-order-leaves-v7` 冻结为章号前缀归一化必须所有非 abstract 正文顶层标题都带编号的旧条件（其余规则同 v8），仅用于逐字节重建已发布 v7 版本；历史 `source-order-leaves-v3` 保留公式图片与文字并列的原行为，`arranged-leaves-v2` 保留原骨架渲染算法；固定旧版本读取与 hash 校验按记录的 builder 逐字节重建。同一 proofread 的派生 Markdown 按 builder 与内容 hash 分别登记，文档发布核对实际资源 hash/path，不覆盖旧排版资源。保留 payload 恰好出现一次，标题标记、公式分隔符、合并接缝、资源语法和段落分隔单独记录；不插自定义指令、HTML 注释或固定角色标题。原文顺序决定章节顺序，同角色可分多段，原文没有标题的章节 title=null。

标题层级先依章节编号（1 / 1.1 / 1.1.1），其次依可见 PDF 文字层的重复字号/字体样式；至少 90% 标题有样式且嵌套一致率不少于 90% 才使用样式层级，否则沿用整理给出的层级。文末信息与参考文献标题固定同正文章节层级。首页单位、通讯作者/作者注释及收稿/发表信息仍归 end-matter，排在作者后；正文标题区的期刊、年份与 DOI 继续由 catalog 元数据在阅读层投影，不进入不可变正文。

同一图注的面板图片连续排列、图注紧随其后，结构记录图片行列；关系不明的无图注图片独立保留。紧邻已有标题表格、宽度相近而没有自己标题的续表合成一组。表注排在它的表下面，记进这张表的 `figure_groups`（[ADR 0074](../decisions/0074-archive-steps-own-their-format-problems.md)）。脚注有本页引用标记时放在首次引用段落之后；没有标记的留在原位置。独立内容不会插入合并段内部。

`DocumentStructureV2.layout`（可选 schema 1）保存 article_info 字节区间、figure_groups（figure/scheme/table 的对象及图注区间、segment ID、0 起始 row/column 和每行数量 rows；表的可选 notes 为表注区间与 segment ID，表注不再列入 footnotes）以及 footnotes（每条脚注区间、segment ID、0 起始 page_index）。区间均为固定校订稿 UTF-8 半开区间。文档 describe 原样返回可选 layout；outline 继续分页返回 title（string|null）、role、level 与起止字节。HTTP、CLI 与 MCP 共用同一读取合同，历史无 layout 的结果照旧读取。

结构注释采用独立 schema 2，直接从整理归属和图注挂接派生，role_source 为 arrangement 或 manual，不再调用章节分类模型。11 个新骨架角色与历史角色分别解码，不作名称映射。`body_content_leaf_ids` 记录真正具有保留正文 payload 的正文类叶块；纯标题不满足 READY。正文类角色恰为 introduction、methods、results-discussion、conclusion、additional。主文仍需校订流程 complete（包括长文档的 unreviewed 页）、该校订稿是当前默认文档、派生注释、必需元数据与标签；默认文本是初稿时不成立 READY。READY 表示库整理完成；它不是阅读的门槛，按 ADR 0060 也不再是加工的门槛（目标，见 [8.6](#86-加工读取)；当前实现的算子仍只读取 READY 文献）；参考文献缺口不独自阻断主文。没有叶块的页所产生的 page-content-missing 是非阻断问题。

普通文献的元数据按 [ADR 0045](../decisions/0045-archive-metadata-reads-whole-paper.md) 读取校订稿的全部保留片段，以及全部删除叶块的原始文字；长文档只读取前 20 页与最后 5 页的并集，保留片段及删除叶块都按各自实际责任页过滤（跨页合并段的叶块片段仍各有页码），删除叶块的角色写作 `dropped:<理由>`。后者带 raw parse、整理、源 span 和删除理由的专门证据，不冒充文档 segment。模型引用 `f1`、`f2` 等本次输入内的短编号，宿主按编号保存真实证据；输入上限为 4096 个片段、1 MiB。方法版本为 `archive-metadata-dsh-v5`：书目事实字段（DOI、ORCID/ROR、年份、卷期、页码等）仍不猜测，ORCID/ROR 只填片段中原样印出的值否则填 null；预印本、接受稿或作者手稿按稿件体裁填写 `publication_form`（如期刊稿填 `journal-article`、会议稿填 `conference-paper` 等，版本角色另字段记录、不留空）；文章类型（`article_kind`）对普通与长文档统一按正文内容与结构（摘要、引言、方法与结果组织、参考文献篇幅等）归类并引用对应片段，拿不准且有原创结果时归为 `research-article`（长文档仅保留前 20 页与最后 5 页范围说明，与普通文档共用同一套文章类型规则）。回答经 `submit_result` 提交，校验不通过或合并裁决后仍缺必填字段时将逐项问题（字段、路径与原因，不回传原文）作为短工具回执退回同一会话，模型只能修正一次；再不合格或仍缺必填字段才以原失败码（含 `metadata-missing:<字段>`）停下。参考文献、标签、检索和算子使用固定文档的保留内容；元数据、参考文献和标签只来自校订稿，初稿不提供。校订稿的内容版本仍为 hash(文档版本, 结构注释)，变更经现有事务内事件使下游结果过时，不隐式重算。初稿的内容版本见 [8.5](#85-默认文本内容版本与证据)。

机器读取的 `long_document` 为非空 reasons 的判定对象，普通与历史未标记结果为 null。archive status 顶层及文献库条目表示主 PDF，parts[] 分别表示各部分；来源为当前资产整理步骤的非秘密 JSON 回执，列表按本页 ID 批量读取，不读正文。document describe 的标记属于指定不可变文档版本，来自结构 JSON 可选字段 long_document；只在长文档结构中写入，普通结构字节不变。archive-arrangement summary 也提供标记。HTTP、CLI、MCP 共享这些读取；Markdown 正文不加标记，骨架角色和下游选材不变。长文档的文本等级是校订稿，“长文档”是校订稿上的附加标记，不是第三个等级（[8.4](#84-文本等级的标注)）。

新旧校订稿发布都只等待全文索引刷新请求持久化，回执为 index_status=scheduled；不等待整库扫描，也不因索引失败撤销发布或阻断建档完成。排队、失败读取与显式重试见[检索技术篇](06-retrieval-context.md#49-材料-context-的实现边界)。索引状态与固定文档、注释和 READY 分开。

全文摘要读取器按 builder 分派片段覆盖校验：历史表示连续覆盖全文，新表示允许已验证渲染器生成的结构字节位于叶块片段之外。指定的算子角色在该校订稿版本注释中无法表达时，返回 `structure-role-unavailable` 缺口，不把空片段冒充完整阅读或自动映射旧角色。初稿没有结构注释，按角色读取的规则见 [8.6](#86-加工读取)。

历史 proofread-blocks-v1、结构注释 schema 1、DocumentStructureV2、page-region-v1 与固定证据继续按各自历史 parser 读取，不转换 hash、不自动重建。历史步骤单列为 legacy_steps；新步骤使用 schema 2 的回执与 archive-progress 事件。历史 document/structure 行保留，不能成为新写请求。

**两道（2026-12-08，Owner：“翻译另开一道”）。** 依据：同日一次 24 篇的批量建档，每篇约 30 分钟，其中 `translate` 与 `align` 占一半以上；一篇要等译文做完才让出位置，后面的文献干等。

- 第一道：`arrange → proofread → render → metadata → references → tags`。这一道做完，全文已发布，书目与标签就位，文献可以就绪（6.8 的“影响就绪”各步都在这一道）。
- 第二道：`layers → translate`（正文译文），正文译文一发布，`align` 立即开始，与“阅读层译文”并行；两者都完成（或各自失败）后第二道才结束（2026-12-15 起 `align` 与阅读层译文并行，取代 [ADR 0074](../decisions/0074-archive-steps-own-their-format-problems.md) 第 5 节的先后；原文阅读层仍先于 `translate`，供术语表使用）。一篇做完第一道就进入第二道的队列，同时让出第一道的位置，任务里的下一篇接着开始。
- 两道各有并行篇数，默认都是 4；每篇内部的模型并发：校订由 `[proofread].max_concurrent_pages` 决定，翻译与对应由 `[translation].max_concurrent_requests` 决定（9.11）。阅读层译文与 `align` 共享同一篇的这一上限，不另开名额，满载时退化成先后、不报错。两道同时运行时，发往模型服务的请求最多是原来的两倍。
- 各步的依赖、跳过与需处理照 6.8，不因分道或并行改变：第一道某步出问题而被跳过的后续各步不进入第二道；`render` 做成时第二道照常进行；阅读层译文失败不影响 `align` 的发布，反之亦然，`align` 发布时仍核对正文译文的内容版本、语种与 sha256，正文译文重做后旧的 `align` 结果不得覆盖新稿。
- 任务的进度仍按两道都做完的篇数计；另给第一道做完的篇数 `progress.published`。取消对两道同时生效；暂停后恢复时，各篇从各自的步骤回执接着做。完全可复用时，任务只列实际要跑的那一道。
- 当场翻译（9.6.1）与重做（6.8）照旧，按同样的两道执行。

### 6.6 人工修改、并发与资源

`archive-arrangement` 提供摘要、保留/删除叶块、断段、source map 和有界页状态；固定 proofread ID 后继续游标。大块通过 JSON-UTF8 字节窗口无损续读，不能悄悄截掉原文。`archive-arrangement-edit` 以 proofread、arrangement 和 manual revision 做 CAS，原子恢复或重归属并锁定 destination。文字锁和 destination 锁各自保存，源 span 变化返回 manual-conflict，不按相似文本重绑。

人工操作不调用模型。页输入仍有效时确定性重渲染；恢复使保留页输入改变时保存决定、列出待校订页，保留上次完整固定文档，显式恢复建档才重校。Markdown 保存仅接纳能由 source map 唯一分解的叶块改字；无唯一来源边界时返回 typed mapping conflict，不发布无来源全文。人工改字也使用叶块 code point 范围并保留 raw 映射。

校订发布在同一事务内检查 current revision、manual revision 与当前 raw parse，登记资源并 pin 输入。缓存竞争采用首个已验证结果，竞争者的实际调用用量仍记录到本次 attempt；不修改既有 immutable 清单的 usage。默认文档与注释失败不撤销先前有效事实，完整输入与注释未接纳时不成立 READY。

### 6.7 Schema 与预计消耗

`archive_steps.step` 自增补集 `document-translations` 起只做格式检查（小写字母与连字符），合法的步骤名由代码把关；历史的 document/structure 照旧读出。当前 catalog 的状态投影结构与版本见[存储合同](07-versioned-storage.md#41-当前-schema-与显式转换)，离线转换入口和顺序见[初始化与恢复](../../guides/upgrade.md#状态投影-schema-13)；打开旧库不自动迁移，转换不执行获取或模型工作。

`[proofread].max_calls_per_document` 不再生效；识别到字段名时不校验、使用或回显旧值，配置状态返回 configuration-option-removed、路径与固定删除说明，其它未知键仍严格拒绝。运行时停止条件见 6.4；协议大小限制继续有效。

usage-estimate 的建档分支为 ArchiveUsageEstimateV2，给出页数、复用篇数、各步的 calls/input/output 中位数和 P90、样本数与未知原因。只使用新流程、相同方法/模型绑定且 usage 完整的成功历史；不混用旧校订/结构分类数据。无历史返回 null，不以旧预算充当预计，也不阻止显式提交。render 和当前确定性参考文献步骤为零模型调用；组件分位数相加仅作展示，不承诺总成本分布。

完整复用与部分文本复用分别计算。原稿、方法、模型及人工决定均匹配时，已有整理的调用单元为零，已接纳或免校订页不计入预计待校订页，page_basis 为 accepted-arrangement；没有可复用整理时按全部 PDF 页保守估计。模型工作完成后缓存或发布失败，失败步骤仍保留本次实际 usage；成功页缓存的历史用量不重复计入新尝试。

### 6.8 步骤出问题时

依据 [ADR 0079](../decisions/0079-runs-do-not-stop-for-people.md) 第 5 节：建档发起之后一路做完，运行中不停下等人。

**各步依赖。** 建档只作用于主 PDF 这一个部分（6.1）。

| 步骤         | 依赖                       | 读取的当前值（不是依赖）                    | 出问题时跳过                                                              | 影响就绪     |
| ------------ | -------------------------- | ------------------------------------------- | ------------------------------------------------------------------------- | ------------ |
| `parse`      | 这一部分的 PDF             | —                                           | 这一部分的其余各步                                                        | 是（主 PDF） |
| `arrange`    | 这一部分的原始解析         | 人工整理决定                                | `proofread` 及其后各步                                                    | 是（主 PDF） |
| `proofread`  | `arrange`                  | 人工文字锁                                  | `render` 及其后各步                                                       | 是（主 PDF） |
| `render`     | `proofread`                | —                                           | 其后各步                                                                  | 是（主 PDF） |
| `layers`     | `render`                   | —                                           | 无；`translate` 只译全文（9.3）                                           | 否           |
| `metadata`   | `render`                   | 书目字段                                    | 无                                                                        | 是           |
| `references` | `render`                   | —                                           | 无                                                                        | 否           |
| `tags`       | `render`                   | 书目字段、标签词表                          | 无                                                                        | 是           |
| `translate`  | `render`                   | 原文语言的阅读层、书目的语言字段            | 无；正文译文一发布即启动 `align` 与阅读层译文并行，任一路失败不阻断另一路 | 否           |
| `align`      | `translate` 正文译文已结束 | 正文译文文件（绑定内容版本、语种与 sha256） | —                                                                         | 否           |

- **依赖**指没有那一步的结果，这一步无从做起；被依赖的一步出问题时，这一步跳过。
- **读取的当前值**不构成依赖：提供它的那一步没做成时照样读已有的值。`metadata` 出问题通常是缺必填项，已写的字段照常可用，所以 `tags` 不跳过。这些值以后变了，读取它们的步骤在重做时按输入键重做（6.5、[9.3](#93-作为建档的一步)、[9.9](#99-译文与原文的对应)、[10.3](#103-作为建档的一步)）。
- `metadata` 认出文章性质为排除的类别时，不做 `references` 与 `tags`，`translate` 与 `align` 照做。这是排除，不是出问题，不进需处理。
- 当场翻译（9.6.1）的 `translate-<语言>` 与 `align-<语言>` 同 `translate` 与 `align`。

**出问题时。**

- 某一步失败或不可用时，记下原因，跳过上表中依赖它的步骤，与它无关的步骤照常做完。任务不暂停、不等人；这一篇做完后接着做任务里的下一篇。
- 跳过的步骤不写步骤回执，列在出问题那一步的需处理条目里。
- 文献是否就绪照现有规则推导（6.5 的 READY 条件，[03 · 8.3](03-literature-materials.md#83-文献状态)）：上表“影响就绪”为“是”的步骤在主 PDF 上出问题，文献不就绪；`layers`、`references`、`translate`、`align` 失败不挡全文（9.3、9.9、10.3），没有叶块的页的 `page-content-missing`（6.3）也不影响就绪。

**需处理。**

- 需处理是建档之后可以处理的问题清单，不是运行中的停顿，清单上没有“继续”“跳过”“取消”的决定。要停下正在运行的建档，用任务本身的取消。
- 每篇文献、每个部分、每一步至多一条，写明步骤、原因码与细节、是否影响就绪，以及因它跳过的步骤；`page-content-missing` 按页各一条。
- 条目在下面两种情况离开清单：
  1. 这一步后来做成（重做或再次建档），条目自动关闭。
  2. 使用者忽略这一条（网页上的“忽略”，接口为 `acknowledge`）：条目移出清单，不补造缺失的事实。照现有规则，它不再算正文部分未解决的失败（03 · 8.3），READY 仍要求 6.5 的各项事实齐全。
- 这一步以后再出问题时，同一条目重新打开，原因与跳过的步骤按最近一次。

**重做。**

- 使用者改好原因之后（例如补上 PDF、恢复模型或解析服务、补全书目字段），选一条或几条需处理条目重做；同一篇文献的几条合成一次。原因已经消失的（例如服务一时不可用），可以直接重做。
- 重做是对这些文献再走一次完整建档（`from_step` 为空），按上表顺序：出问题和被跳过的步骤执行；已经做完、输入没变的步骤不重做，沿用结果，不调用模型。`metadata` 及其后各步按输入键判断（6.5、9.3、9.9、10.3）；`arrange` 与 `proofread` 按整理复用和页缓存，只校订没有通过的页（6.3）。改动使某一步的输入变了，这一步照常重做。`from_step` 取 `arrange` 时整理强制重做（保留人工决定）。
- `translate` 与 `align` 只补缺译、没有对应的单元；`layers` 整个重做。
- 重做是一次建档任务，其中再出问题时同样按本节处理。入口由[统一产品接口](01-product-interface.md)规定。

## 7. 解析后的文章身份核验

落实 ADR 0029 的后续核验能力，不修改下载原则。`ArticleIdentityService.assess` 是对已有固定
DocumentVersion 的显式操作，复用 analysis 模型绑定；普通解析和查询不会隐式产生模型费用。
模型接收完整预算内解析文本及 segment ID，不接收目标元数据，提取文章自身标题、署名及标识符，
明确排除参考文献、正文引用和无法识别的材料。精确原文、字段值和片段 hash 均须可核对；
预算不足、模型失败或坏证据属于本次失败，不冒充信息不足。没有出版社专用规则或固定首页门槛。

Parsing 形成证据，`LiteratureArticleIdentityService` 比较当前元数据并接纳判断，Storage 只执行
不可变插入和绑定检查。同一命名空间的明确标识符冲突为 `conflict`，一致支持 `match-supported`；
没有稳定标识符时，规范化标题与至少一位完整署名均匹配才能支持。歧义或缺少证据保留
`insufficient-evidence`。这些是有证据的辅助判断，不是模型语义必然正确或科学结论正确的保证。

当前 catalog 的 `article_identity_assessments` 保存有限证据、模型方法和 provenance，绑定 Literature、
asset ID/hash、DocumentVersion/representation hash、metadata revision/hash；不保存 PDF/全文 BLOB。
当前标签仅投影与当前元数据、材料关系和校订文档对齐的判断；输入变化回到 `unverified`，
历史结果仍可按 assessment ID 读取。普通启动只接纳当前结构；不匹配的旧库须按[初始化与恢复指南](../../guides/upgrade.md)离线转换。判断不修改权威元数据/文献身份，不自动删除、失效或重新下载 PDF，不阻断后续加工。

调用及请求字段见[Agent 接口指南](../../guides/agent-interface.md)。离线流程和证据检查的通过
不能代替真实文献身份抽取质量验收。

## 8. 两级文本

本节按 [ADR 0060](../decisions/0060-two-level-full-text.md) 规定两级文本怎样形成、标注和读取，决定的理由见该 ADR。除 8.6 注明的一项与 8.7 中“找不到”投影的写入外，本节均已实现；这两项随知识加工（计划 16）实现，在此之前 `unfound_citations` 恒为 0。

### 8.1 两级文本

| 等级   | 机器取值    | 怎样形成                                  | 片段核对依据                                     |
| ------ | ----------- | ----------------------------------------- | ------------------------------------------------ |
| 初稿   | `draft`     | 解析完成后由程序形成（8.2），不调用模型   | 与文字层一致、与文字层有差异、没有文字层可以核对 |
| 校订稿 | `proofread` | 建档的整理与逐页校订（第 6 节），标准不变 | 文字层核对、仅图像核对、人工（第 4 节）          |

- 只有这两级。长文档按 6.5 的简化流程建档，产物仍是校订稿，另带“长文档”标记。
- 两级文本都是正式的 DocumentVersion：可以阅读，可以查找，可以加工。
- 原始解析（RawParse）不是文本等级。它只供人工查看，不进入阅读视图的正文，也不进入算子上下文。

### 8.2 初稿的形成

**时机。** 一个部分的原始解析发布后，同一次解析操作接着形成初稿：

- 不调用模型，不联网，不需要使用者另外发起；
- 适用于所有发布原始解析的操作：单独的解析、`parse-documents` 维护任务，以及建档的第一步解析（6.1）。

**输入。**

- 该部分部署 profile（`parsing.archive_profile`）的当前原始解析。没有它时，用已登记的 `vlm-engine-markdown-only` 原始解析。另一种 profile 的结果不形成初稿。
- 一次解析请求只在本次发布或复用了部署 profile 的原始解析时形成初稿。请求只含另一种 profile，或部署 profile 本次失败时，不形成初稿，也不改用该部分以前的原始解析。
- 固定 PDF 的页面分类与可见文字层，与 6.3 使用的页面工具相同，在本机运行。
- 来源区块按 6.2 的“来源和坐标”构造，与建档整理用同一个 `ArrangementSourceBlock` 构造函数（包括可选的 `pdf_geometry`）；身份和完整性按同一处核验：清单身份、字节长度、SHA-256、页数和资源闭包。
- 仅 Markdown 的输入按 6.2 的规则确定页归属。无法唯一确定时形成失败，对外原因为 `needs-parse`（内部的 `input-missing` 不出现在回执里）。

**规则。** 只使用 ADR 0054 的规则预处理。除断段另有规则外，与建档整理前的程序步骤相同：

1. 程序删除页眉页脚：6.2 的 `page-chrome-v1`，规则不变。
2. 程序直接接上断开的段：按下面的“初稿的断段”，规则版本 `draft-paragraph-break-v1`，不请求模型。6.2 第 3 条的 layout 候选不合并。合并的接缝按 6.2 第 6 条。
3. 阅读顺序纠正：只在 6.2 所说的纠正开关启用时执行。
4. 不做模型整理：没有章节角色，没有图注挂接，没有拆分。书目行、版权句和界面文字只由整理删除，所以初稿保留它们。每个保留的原始区块是一个叶块，叶块 ID 按 6.2 的规则生成（源区间为整个区块）。

**没有章节角色时的判定。** 初稿只按解析类型判定“正文”和“标题”，不调用模型，不推断章节角色：

- 正文：未被程序删除、解析类型为 `text` 的叶块。断段规则要求的“双方均为正文”指这一类；“而非列表项、图注、参考条目/分图标签”等文字条件照旧。
- 标题：解析类型为 `title` 的叶块。
- 可跳过的独立内容（第 1 条）：程序已删除的叶块，以及解析类型为 `footnote`、`image`、`table`、`caption`、`aside`（页边文字）的叶块。
- 第 1 条里“首页已归 end-matter 的单位、作者信息或日期”依赖章节角色，初稿不用。这类文字在初稿里是 `text` 类型，按正文对待：它阻断跳过，自己也可以成为合并的一方。
- 其余保留叶块（`title`、`list`、`equation`、`reference`、`discarded` 等）阻断跳过。

**初稿的断段。** 初稿没有模型裁决，所以在页或栏的边界上，前段明确没说完就接上，不管后段以小写、大写、数字、公式还是括号开头（[ADR 0089](../decisions/0089-translate-before-proofreading.md)）。偶尔接错由校对纠正。

- 边界：两块是按来源顺序相邻的正文（中间只有可跳过的内容），后块在后面的页，或者在同一页、整块位于前块右侧，且两块都宽于页宽的 15%。不要求它们是整页的末块和首块：首页跨栏的摘要、栏顶的图都不影响。
- 前段没说完：不以句末标点结束。末尾的引用号（`[12]`、`$^{12}$`、紧贴句点的数字）先去掉再判断。
- 有版面度量时，前段末行至少占栏宽的 70%；末行短说明这一段到此为止（日期、地址、作者信息）。前段只有一行时看不出这一点，后段须以小写字母开头。
- 后段不是另起的内容：表注（`${}^{a}$`、“Notes.”）、罗马数字编号的表题、带多级编号的标题，以及以大写的 The、This、These、We、It、However 开头的句子，都不接。
- 同一栏里只隔独立图、表、图注、脚注的断段，仍只按 6.2 第 2 条合并。

**渲染。**

- 保留的叶块按来源顺序排列。
- 每个渲染出的段落是一个片段（segment）。没有被合并的叶块单独成一个片段。程序合并的几个叶块合成一个片段：片段 ID 与 `block_id` 取第一个叶块的 ID，`page` 与 `region` 取第一个叶块，其后各叶块按顺序写入 `continuation_regions`（没有区域的叶块不写，页码仍在差异记录里）。校订稿是每个叶块一个片段（6.5），这一点两级不同。
- 标题叶块单独成片段，类型为 `heading`，并开始一个章节。章节的 `title` 是标题文字，`role` 与 `role_source` 为 null。第一个标题之前的内容属于 `title` 为 null、层级 2 的章节，同 6.5。
- 标题层级按 6.5 的程序规则，有三处不同：
  - 所有标题叶块都参加字号字体的样式统计，包括论文题名。初稿分不出题名、文末信息和参考文献的标题，所以不给它们固定层级（校订稿里题名固定为 1，文末信息与参考文献固定为 2）。
  - 次序是：有章节编号时，层级为编号段数加 1，最大 6；否则样式层级可靠（6.5 的条件）时用样式层级；两者都不成立时取解析的 `title_level` 加 1，最大 6，`title_level` 为 null 时取 2。
  - 初稿不使用层级 1。
- 公式、图片、表格按 `source-order-leaves-v4` 的写法输出。图注、脚注留在来源位置。结构不写可选的 `layout`：初稿没有图注挂接，不重排文章信息与脚注。
- 资源闭包只含渲染后正文实际引用的原始解析图片，规则同 `source-order-leaves-v4`。
- 正文与结构的大小上限同第 4 节：正文 8 MiB，结构 16 MiB。

**与文字层对比。** 程序逐个叶块与所在页的文字层对比，结果写成片段的核对依据，见 8.3。

**版本。**

- 初稿是不可变版本。身份由四项决定：固定 PDF 的资产 ID 与 hash、原始解析 ID 与 result hash、PDF 页面分类与文字层、初稿方法。
- 页面分类与文字层用 `page_layer_sha256` 表示：各页 `pdfPageText`（页码、分类、可见文字层、字形计数、是否有图形）组成的规范 JSON 的 SHA-256。字段与建档整理来源的 `input_sha256` 所用的页面字段相同。
- 初稿方法用 `draft_method_sha256` 表示：规范 JSON `{chrome, breaks, reading_order, comparison, builder}` 的 SHA-256。五项依次是 `page-chrome-v1`、`draft-paragraph-break-v1`（2026-12-25 之前的初稿是 `paragraph-break-v3`，照常可读）、阅读顺序纠正开关（布尔值）、对比规则版本 `draft-compare-v1`、builder 版本 `draft-leaves-v1`。任一项改变就是新方法。
- 相同输入和方法得到相同字节和相同 `document_version_id`，复用已有版本，不重复登记。
- 解析操作总按当前方法形成初稿；身份相同时复用。重新解析产生新原始解析时，形成新初稿。
- 初稿方法改变后，已有初稿不自动重新形成：不在启动、读取或建档时重建。重新形成由使用者显式发起：对单个部分重新解析，或用 8.11 的维护操作并打开 `include_older_method`。

**失败。**

- 初稿形成失败时，原始解析和其它部分的结果照常保留，不登记部分产物。
- 失败原因是封闭取值，写进回执的初稿结果：

| `failure_code`           | 含义                                                    |
| ------------------------ | ------------------------------------------------------- |
| `page-tools-unavailable` | 页面工具不可用，得不到页面分类或文字层                  |
| `draft-too-large`        | 正文、结构或初稿内容超过上限（8.3）                     |
| `needs-parse`            | 仅 Markdown 的输入无法唯一确定页归属，需要重新解析      |
| `source-integrity`       | 原始解析或资源闭包的身份、字节长度或 SHA-256 核验不通过 |
| `draft-publication`      | 文件发布或 catalog 提交失败                             |
| `cancelled`              | 原始解析已提交、初稿提交前收到取消；原始解析保留        |

- 失败后可以用 8.11 的维护操作单独重试，也可以对该部分再次解析（复用原始解析，见上文“版本”）。

**已有的原始解析。** 已经存在、但还没有初稿的原始解析，用 8.11 的维护操作形成初稿。范围用库内筛选写明（ADR 0052）。这个操作同样不调用模型、不联网。

**回执。** 解析回执（`ParseDocumentReceipt`）在逐 profile 的原始结果之外增加 `draft`，表示该部分这次的初稿结果：

```ts
type DraftOutcome =
  | {
      readonly status: "formed" | "reused";
      readonly raw_parse_id: string;
      readonly document_version_id: string;
      readonly representation_sha256: Sha256;
      readonly default_changed: boolean;
      readonly default_text_level: "draft" | "proofread";
    }
  | {
      readonly status: "failed";
      readonly raw_parse_id: string;
      readonly failure_code: DraftFailureCode;
    }
  | {
      readonly status: "not-formed";
      readonly reason: "profile-not-requested" | "raw-parse-failed";
    };
```

- `formed`：新形成；`reused`：身份相同的初稿已经存在。
- `default_changed` 表示这次是否改了默认关系；`default_text_level` 是本次之后该部分默认文本的等级（8.5）。
- `not-formed`：请求只含另一种 profile（`profile-not-requested`），或部署 profile 本次解析失败（`raw-parse-failed`）。
- 原始解析提交后收到取消：初稿不提交，回执（如果返回）为 `failed` 与 `cancelled`。整次操作以取消结束、不返回回执时，结果相同：原始解析保留，没有初稿。
- `parse-documents` 维护任务的逐篇回执与建档第一步的解析使用同一个 `draft` 结果。

### 8.3 初稿的结构与核对依据

**DocumentRef。** 初稿的 DocumentRef 和校订稿使用同一读取合同，`schema_version` 取新值 3：

```ts
interface DraftDocumentRef {
  readonly schema_version: 3;
  readonly text_level: "draft";
  readonly document_id: string;
  readonly document_version_id: string;
  readonly representation_sha256: Sha256;
  readonly source_material_ref: DocumentMaterialRef;
  readonly raw_parse_id: string;
  readonly raw_parse_result_sha256: Sha256;
  readonly page_layer_sha256: Sha256;
  readonly draft_method_sha256: Sha256;
  readonly draft_content: ArtifactRef;
  readonly builder_version: "draft-leaves-v1";
  readonly locator_scheme: "utf8-segment-v1";
  readonly markdown: ArtifactRef;
  readonly structure: ArtifactRef;
  readonly resources: readonly DocumentResource[];
}
type DocumentRef = ProofreadDocumentRef | DraftDocumentRef;
```

- 校订稿的 DocumentRef 仍是 `schema_version: 2`，字节与 hash 不变，不加 `text_level` 字段；它的等级由 `schema_version` 推出。读取结果（describe、文献库、证据解析等）对两级都显式给出 `text_level`。
- 现有只接受 `schema_version: 2` 的检查遇到初稿时照旧拒绝。哪些读取方接受初稿，只按 8.10 的表逐项放开，不靠默认接收。
- `document_id` 与校订稿相同，按文献与资产生成；`document_version_id` 按 `document_id` 与 representation hash 生成，规则同校订稿发布。
- representation hash 是规范 JSON `{schema_version: 3, ...}` 的 SHA-256，覆盖上面除 `document_id`、`document_version_id`、`representation_sha256` 以外的全部字段：资产、原始解析 ID 与 result hash、`page_layer_sha256`、`draft_method_sha256`、初稿内容（含差异记录）、builder 与 locator、Markdown、结构和资源闭包。
- 没有结构注释。outline 的 `role` 为 null，`title` 来自解析标题，`level` 按 8.2 的规则。

**初稿内容。** 形成初稿时保存一份不可变的初稿内容 `draft-content-v1`（规范 JSON，`application/json`），即 `draft_content` 所指的文件：

- `raw`：原始解析 ID、result hash 与 profile；`page_layer_sha256`；各页的页码与分类（不含文字层文字）；初稿方法的五项与 `draft_method_sha256`。
- `source_blocks`：8.2 构造的全部来源区块，与 6.2 的 `ArrangementSourceBlock` 相同。
- `operations`：程序的删除与合并，按 6.2 的方式记录 `source=program` 与命中的规则；合并记录有序叶块 ID 与接缝。
- `leaves`：每个保留叶块的 ID、所在页、核对依据，以及该叶块的差异记录。
- 上限 16 MiB，与结构相同。超过时形成失败，原因 `draft-too-large`。

verified reader 只从初稿内容重建初稿：按 `draft-leaves-v1` 重新渲染 Markdown 与结构，核对它们与资源闭包的 hash，并核对初稿内容的字节、hash 及其中的原始解析绑定与 DocumentRef 一致。读取时不打开 PDF 页面工具，不重算对比，不读取原始解析的区块文件。初稿内容文件和校订稿的 manifest、blocks 一样，计入 3.4 校验证明的文件指纹与预算。

**片段与叶块。** 8.2 合成的一个片段可能含多个叶块，也可能跨页：

- 每个叶块各自按下面的对比规则得到一个取值，只和它自己所在页的文字层比，跨页片段也一样。
- 片段取其中最差的一个，顺序为：`text-layer-differs` 差于 `no-text-layer`，`no-text-layer` 差于 `text-layer-match`。
- 片段的差异记录是各叶块差异记录的并集，按叶块在片段中的顺序排列，每条注明叶块与页。
- 只有一个叶块的片段，取值和差异就是这个叶块的。

**对比规则（`draft-compare-v1`）。** 程序对每个保留叶块按下面的步骤取值，单位是词和数字，不做区块仲裁：

1. 所在页不是 `text-layer`（是 `image-only` 或 `blank`）：取 `no-text-layer`。
2. 取叶块的词。叶块文字用解析原文（表格为 HTML）。先把 HTML 标签换成空格，再解码字符引用：`&amp;`、`&lt;`、`&gt;`、`&quot;`、`&apos;`、`&nbsp;` 与数字引用解码为字符，其余命名引用换成空格。然后按 6.3 的写法归一化并切词（NFKC、LaTeX 命令与 `$…$` 内的记号、连接号与弯引号）。表格的标记因此从不算作词。
3. 没有词（纯图片，或去掉 LaTeX 记号后什么也不剩的公式）：取 `no-text-layer`。公式叶块不单独处理，有词就照样对比。
4. 取本页文字层的词，写法同 6.3（含文字层的断行连字符）。用 6.3 的序列匹配对齐叶块的词与文字层的词。
5. 对上的词少于叶块词数的 30%（与 6.3 判定图内文字的门槛相同）即“找不到”：
   - 叶块文字按 6.2 页归属的条件（`textLayerPage`：至少 4 个不同的词，含次数全部出现在另一个、且只在一个 `text-layer` 页上）找到另一页：取 `text-layer-differs`，记一条“在另一页”的差异。
   - 找不到另一页：取 `no-text-layer`（例如图片里的文字）。
6. 其余叶块按 6.3 的方式逐段比较：对齐范围从第一处匹配到最后一处匹配，每个不相等的段落、且两边连起来不相同（不只是分词不同）的，记一条差异。没有差异取 `text-layer-match`，有差异取 `text-layer-differs`。对上了 30% 以上但缺了很多词的叶块，缺的词就是差异，同样取 `text-layer-differs`。
7. 对比结果不受整页匹配率影响：6.3 的“可信页”只决定校订请求里发不发差异，不决定初稿的核对依据。

初稿与逐页校订共用对齐和差异提取这一步。逐页校订请求一侧保持现在的行为：照旧用解析原文取词（不去掉表格标记），照旧按可信页决定发不发差异、丢弃不可信页的差异；请求字节、方法与 `page_input_sha256` 都不变。上面第 2 步的取词与第 5 步的“另一页”判定只用于初稿。

**核对依据的取值。** 初稿片段的 `basis` 取以下三种之一：

| 取值                 | 显示文字           | 什么时候取这个值（叶块；片段取最差）                                                                                     |
| -------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `text-layer-match`   | 与文字层一致       | 所在页是 `text-layer`；叶块对上 30% 以上，归一化后没有剩下的差异                                                         |
| `text-layer-differs` | 与文字层有差异     | 所在页是 `text-layer`；叶块对上 30% 以上，但至少剩下一处差异。或者叶块在本页找不到，却全部出现在另一个 `text-layer` 页上 |
| `no-text-layer`      | 没有文字层可以核对 | 所在页是 `image-only` 或 `blank`；或者叶块没有可比的词；或者本页找不到，别的页也没有                                     |

- 校订稿片段的 `basis` 仍取 `text-layer`、`image-only`、`manual`。片段的取值集合由所在版本决定：初稿取上表三种；校订稿取这三种，唯一的例外是下面的长文档。
- 片段读取与证据解析的 `basis` 字段（`DocumentSegmentLocation.basis`）因此有六种取值；解析时按版本核对，不在本版本取值集合里的值拒绝。
- `text-layer-differs` 就是“疑点，未处理”。差异不写进正文，也不换算成可信度分数。

**差异记录（`draft-differences-v1`）。** 每条差异是：

```ts
interface DraftDifference {
  readonly leaf_id: string;
  readonly page_index: number; // 叶块所在页，从 0 起
  readonly kind: "mismatch" | "elsewhere";
  readonly parsed: string;
  readonly text_layer: string;
  readonly other_page_index: number | null;
}
```

- `mismatch`：对比第 6 步的一段差异。`parsed` 与 `text_layer` 是两边归一化后的词，用一个空格连接，不是原文字节；一边为空表示缺词或多词。`other_page_index` 为 null。
- `elsewhere`：对比第 5 步找到另一页。`parsed` 是叶块全部的词，`text_layer` 为空串，`other_page_index` 是那一页。
- 差异按叶块保存在初稿内容的 `leaves` 里，读取时按片段组织（上文“片段与叶块”）。它们在初稿内容里，所以受 representation hash 覆盖，不另设文件；大小计入初稿内容的 16 MiB 上限，单条不截断。
- 形成时同时算出三个计数并保存为 catalog 事实（07 §2.3.4）：取 `text-layer-differs` 的片段数、差异条数、`image-only` 页数。它们由初稿内容确定，同一版本不变。

**差异的有界读取。** 操作名 `draft-differences`，形式与校订对照（`corrections`）相同：

- 请求：`{document_version_id, segment_id, max_bytes, continuation}`。`max_bytes` 为 1 到 65536 的整数；首次 `continuation` 为 null。
- 结果：`{document, segment_id, location, text_level, basis, encoding: "json-utf8", text, actual_range, total_bytes, continuation}`。`text` 是该片段差异列表（`DraftDifference[]`，可能为空）规范 JSON 的有界字节片段，不截断 UTF-8 字符；按 `continuation` 收集后再解析，可以无损读取。`location` 同片段读取，页码从 1 起。
- 继续位置绑定版本、片段与字节位置，不能用于别的版本。
- 版本不是初稿（`schema_version` 不是 3）时返回 `document-unsupported`；片段不存在时按请求无效拒绝。
- HTTP 为 `POST /api/v1/query/document-draft-differences`，MCP 为 `document_inspect` 的 `draft-differences` 操作。两者共用同一合同与上限。这条 HTTP 路由只对 Web 登录开放；Agent 凭 Web 密钥经 HTTP 版 MCP 的 `document_inspect` 读取（[01 §2.4.1](01-product-interface.md#241-机器接入web-密钥)）。
- 读取不形成初稿，不打开页面工具，不调用模型。

**长文档。** 长文档（6.5）里未逐页校订的页（`unreviewed`）的文字没有经过校订：

- 这些页上叶块的 `basis` 取初稿的三种取值之一，用上面的对比规则逐叶块计算；校订稿每个叶块一个片段，所以不需要片段合并。叶块带人工文字锁时取 `manual`，与现在相同。
- 计算在形成校订内容时进行，写进 `ArchiveTextBundleV2` 叶块的 `basis`。校订内容中 `basis` 的取值集合因此扩展为六种：三种初稿取值只允许出现在 `unreviewed` 页的叶块上，其余页仍按页面类型取 `text-layer` 或 `image-only`，或取 `manual`。所需的页面分类与文字层已经在建档来源里，不另调用页面工具。
- 用“重试指定页”校订过的页（`accepted`），取校订稿的取值。
- 只对本规则上线后新形成的长文档校订内容生效，渲染使用新 builder `source-order-leaves-v5`。v5 与 v4 的渲染完全相同，只多接受上述三种取值；v4 遇到它们拒绝。普通文献继续使用 v4，字节不变。
- 已发布的版本不重写、不重新发布，按记录的 builder（v3、v4）照旧重建，hash 不变。
- 长文档校订稿不保存差异记录。`draft-differences` 对它返回 `document-unsupported`；疑点的具体差异可以在该部分的初稿上读取。

**人工修改。** 初稿是程序产物，不接受人工改字。人工修改通过建档进行（6.6）。

### 8.4 文本等级的标注

文本等级属于具体的 DocumentVersion，在以下位置显示：

| 位置                                  | 显示的内容                                               |
| ------------------------------------- | -------------------------------------------------------- |
| 文献库的文献行                        | 主 PDF 默认文本的等级                                    |
| 阅读页的信息栏                        | 各部分默认文本的等级                                     |
| 全文阅读视图的顶部                    | 当前所读版本的等级；初稿附说明文字                       |
| HTTP、CLI、MCP 的文档描述（describe） | `text_level`；长文档另有 `long_document`（6.5）          |
| 文献库与建档状态的机器读取            | 每个部分默认文本的 `text_level`，与 `long_document` 并列 |
| 查找结果                              | 每个命中片段所在版本的 `text_level`                      |
| 证据解析                              | 所引片段所在版本的 `text_level` 与片段的 `basis`         |

- 初稿的说明文字固定为：“未经校订，文字可能含解析错误；以 PDF 为准”。
- 长文档的等级显示为校订稿，同时保留 6.5 的“长文档”标记和说明文字。
- Markdown 正文不加等级标记。Web 上的摆放见[页面规格](../web/page-specs.md#阅读页)。
- describe 的结果增加 `text_level: "draft" | "proofread"`。初稿另有 `draft_summary: {differs_segments, differences, image_only_pages}`，即 8.3 保存的三个计数；校订稿没有这个字段。
- 文献库、文献详情、建档状态与查找命中的字段名和位置见[查询技术篇 2.1.7](06-retrieval-context.md#217-文本等级与选择校订范围的事实)。

### 8.5 默认文本、内容版本与证据

**默认文本。** 每个部分的默认文本按下面的规则确定：

- 该部分有当前有效的校订稿时，默认文本是校订稿。“当前有效”指校订完整，并且它依据的原始解析仍是该 profile 的当前原始解析。
- 没有当前有效的校订稿时，默认文本是当前有效的初稿。“当前初稿”是该部分最近一次形成或复用、并登记为当前的初稿（07 §2.3.4 的当前指针）；“当前有效”指它依据的原始解析仍是该 profile 的当前原始解析。
- 两者都没有时，该部分没有默认文本。默认关系删除，不保留一个已失效的版本。读取默认文本返回现有的缺口 `document-missing`；阅读、查找和加工把这个部分当作没有文本。
- 默认关系的更新仍是独立 CAS（第 4 节）。下面三种写入都在各自的事务内按上面三条重新求默认文本：原始解析当前指针切换、初稿形成（含复用并登记为当前）、校订稿发布。默认文本改变或删除时请求全文索引刷新，同 6.5。

边界情形：

- 重新解析：新原始解析成为当前后，旧校订稿与旧初稿都不再有效，默认关系先删除；同一次操作形成新初稿后，默认文本是新初稿。初稿形成失败时，该部分保持没有默认文本，直到再次解析或 8.11 的维护操作形成初稿，或者完成新的校订。
- 部署 profile 改变：已有的初稿与校订稿不重写，按 `document_version_id` 照旧可读，默认关系不因配置改变而变化。按新 profile 形成新初稿时，当前初稿才换成新的，默认文本再按上面三条重新求：旧 profile 的校订稿只要它依据的原始解析仍是该 profile 的当前原始解析，就仍然有效并优先。
- 补充角色的 PDF：不再形成新的初稿或校订稿（6.1）。已有的版本与默认关系原样保留、按 `document_version_id` 照旧可读，文献库、阅读页与加工都只用主 PDF 的默认文本（8.4）。

阅读页、查找和加工默认使用默认文本。调用方可以按 `document_version_id` 读取另一级文本，前提是该版本仍然可读。

**内容版本。** 文本等级是内容版本的一部分：

- 校订稿：hash(文档版本, 结构注释)，与 6.5 相同。
- 初稿：hash(`draft`, 文档版本)，没有结构注释。
- 上面这个初稿的内容版本用于加工结果是否过时。译文登记用的是另一个值，由文档版本与初稿内容的 sha256 算出（[9.11](#911-初稿的译文)）；两者都只随初稿改变，不互相比较。

内容版本的机器读取同时给出 `text_level`。

**过时。**

- 一个部分的默认文本改变时，内容版本随之改变。依据旧内容版本的加工结果经现有事件标为过时，不自动重算。这包括从初稿升级为校订稿、重新解析形成新初稿，以及默认关系被删除（这时内容版本为 null）。
- 过时的结果仍然可读。它的证据继续解析到原来那份初稿的片段。

**证据。**

- EvidenceRef 固定具体的初稿版本和片段 hash。部分校订之后，引用不会悄悄改指校订稿的片段，即使两边文字相同也不会。
- 被有效结果引用的初稿版本受引用保护，和校订稿一样，不被回收（第 4 节）。确需失效时明确报告，不无声断开。

### 8.6 加工读取

算子按声明的最低材料档读取初稿或校订稿，已实现（[知识加工 2.1](05-knowledge-processing.md#21-有证据的知识压缩)）。一次运行另行限定“只用校订稿”尚未实现，随知识加工提案（本地留存：`docs/proposals/2026-11-16-knowledge-processing/README.md`）进行。

算子的准入、复用与计数归[知识加工](05-knowledge-processing.md#72-算子输入与复用)。本模块为它提供以下读取合同：

- 算子输入取每个部分的默认文本，同时取得它的 `text_level` 和内容版本。READY 不是读取的前提。
- 运行限定“只用校订稿”时，默认文本是初稿的部分记为输入缺失，不读取初稿。
- 初稿没有章节角色。按角色限定读取范围时（`segments` 带 `roles`，或算子声明了角色范围），在初稿上返回整篇文本，结果带 `coverage_note`，取值固定为“初稿没有章节角色，读取了整篇”。这时不返回 `structure-role-unavailable` 缺口。整篇包括初稿保留的书目行和参考文献表。
- 这句说明文字由本模块的读取结果给出，以本节为准。知识加工原样写进结果的覆盖说明，不另写一句。
- 用时核对（提取值与所引片段的文字比对）在初稿上同样执行。核对结果旁显示片段的文本等级和核对依据。
- 原始解析不进入算子上下文。

### 8.7 选择校订范围的事实

为了帮助使用者决定校订哪些文献，每个以初稿为默认文本的部分提供下列事实。它们都不调用模型：

| 事实                       | 字段                              | 来源                                                                   |
| -------------------------- | --------------------------------- | ---------------------------------------------------------------------- |
| 疑点数量                   | `differs_segments`、`differences` | 初稿中取 `text-layer-differs` 的片段数与差异条数，形成初稿时计算并保存 |
| 是否含有扫描页             | `image_only_pages`                | 页面分类中 `image-only` 页的数量，形成初稿时保存                       |
| 是否被加工结果引用         | `citing_results`                  | 读取了该初稿版本、且未过时的加工结果数，读取时聚合                     |
| 是否有“找不到”的引用指向它 | `unfound_citations`               | 用时核对为“找不到”、且引用该初稿片段的值的数量，读取时聚合             |

- 前三个字段属于初稿版本本身，形成后不变（8.3）。
- `citing_results`：只计内容未过时的结果，即 `processor_result_freshness` 为 `current`；内容已过时的不计。算子方法版本较旧（`processor_result_currentness` 因方法记为过时）不影响计数，因为结果仍然读了这份文字。只计输入记录里有这个初稿 `document_version_id` 的结果（`processor_result_documents`）；同一结果计一次。
- `unfound_citations`：只计同样未过时的结果。一个值（结果、记录、字段指针）有任一来源的用时核对状态为 `not-found`，且该来源引用这个初稿版本的片段，计一次。
- 逐值核对的结果现在只在结果文件里。知识加工在发布结果的同一事务内写入一张可重建的投影，每个“找不到”的值与它引用的初稿版本一行；结构与写入所有权见[存储技术篇 4.2](07-versioned-storage.md#42-数据与写入所有权)。读取时只按版本聚合这张投影，不打开结果文件。
- 这些事实只对默认文本是初稿的部分给出；默认文本是校订稿或没有默认文本时为 null。
- 它们可以用于文献库的筛选和排序，并在机器入口的文献库读取中返回，字段与位置见[查询技术篇 2.1.7](06-retrieval-context.md#217-文本等级与选择校订范围的事实)。校订范围仍用库内筛选写明（ADR 0052），只在使用者明确发起建档时校订，系统不自动校订。
- 发起前的用量估算沿用 6.7 的 usage-estimate，按每页一次请求计算（ADR 0047）。

### 8.8 不变的规则

- 解析不触发建档。整理和逐页校订只在使用者明确发起建档时进行。
- 校订稿的标准、防护与完成条件不变（6.2–6.5）。
- 原始解析不进入阅读正文，也不进入算子上下文。
- READY 的条件不变，仍要求校订稿是默认文档（6.5）。
- 读取已有内容不形成初稿，不解析，不调用模型（3.4）。

### 8.9 验证

用合成文档中已知的文字和页面核对，不能只检查返回了一个 ID：

- 解析完成后不调用模型、不联网就得到初稿；解析失败或初稿失败时，原始解析与 PDF 不受影响。
- 三种核对依据各有覆盖：文字一致的页、故意改错一处的片段、扫描页、图片里的文字、放错页的片段。
- 相同输入重复形成初稿，得到相同的字节和版本。
- 默认文本：只有初稿时是初稿；校订完成后改为校订稿；重新解析后回到新初稿。
- 升级为校订稿后，依据初稿的结果标为过时，它的证据仍解析到初稿片段。
- 文本等级在 describe、文献库读取、查找命中和证据解析中都能读到，与实际版本一致。
- 按角色读取初稿时返回整篇并带覆盖说明；“只用校订稿”时初稿部分记为缺失。
- 8.7 的四项事实与合成数据的已知值相等。
- 片段取值：一个合并片段里分别有一致、无文字层、有差异的叶块时，片段取 `text-layer-differs`，差异是各叶块差异的并集；跨页片段的每个叶块只与本页比。
- 对比：带 HTML 标记与字符引用的表格，印出的文字与文字层一致时取 `text-layer-match`；只有 LaTeX 的公式去掉记号后没有词时取 `no-text-layer`；对上 30% 以上但缺词的叶块取 `text-layer-differs`。
- 逐页校订请求在共用对比代码前后，对同一组合成页得到逐字节相同的请求和 `page_input_sha256`。
- 断段：页或栏的边界上，后段以数字、公式、括号、大写开头各接上一例；已说完（含句末带引用号）、末行短、后段是表注或标题的不接；同一栏内不接。
- 跳过与层级：首页单位行（`text` 类型）阻断跳过；论文题名参加样式统计；没有编号和可靠样式时层级为 `title_level + 1`。
- verified reader 在页面工具不可用时仍能读取已形成的初稿；改动初稿内容一个字节即核验失败。
- 失败码：页面工具不可用、超过上限、仅 Markdown 无法定页、来源篡改、原始解析提交后取消，各得到 8.2 表中对应的码，原始解析保留。
- 默认关系：重新解析后初稿失败时该部分没有默认文本，读取返回 `document-missing`；部署 profile 改变后旧版本仍按 ID 可读，默认文本直到形成新初稿才变化。
- 差异读取：小 `max_bytes` 分多次续读后拼出的 JSON 与一次读出的相同；对校订稿返回 `document-unsupported`。
- 长文档：上线后新建的长文档在 `unreviewed` 页带初稿取值、builder 为 v5；已发布的 v4 长文档按 v4 重建，hash 不变。
- 8.10 表中每个读取方遇到初稿时的行为各有一例；8.11 的预览计数与创建任务后的成员一致。

### 8.10 各读取方对初稿的处理

现有读取方默认只接受校订稿（8.3）。下表逐项写明遇到初稿时接受还是返回缺口：

| 读取方                                                                                  | 遇到初稿                                                                                                                                         |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| 文档读取（describe、outline、segments、slice、resources、resource、资源字节、evidence） | 接受，结果带 `text_level`（8.4）                                                                                                                 |
| 全文索引与查找（06 §4.9）                                                               | 接受。索引收入全部已接纳的固定文档版本，两级相同；命中带 `text_level`                                                                            |
| 解析后的文章身份核验（第 7 节）                                                         | 接受。它比较的是文章自身的题名、署名和标识符，不依赖文本等级。判断照旧绑定具体 DocumentVersion；当前标签对齐的是该部分当前的默认文本，不论哪一级 |
| 全文的译文                                                                              | 接受。译初稿的规则见 [9.11](#911-初稿的译文)；读取结果带 `source_level`                                                                          |
| 阅读层（概览与脉络）                                                                    | 不接受。阅读层只为校订稿产生（10.1）；初稿读到的阅读层状态恒为 `none`                                                                            |
| 外部提取（第 5 节例子）                                                                 | 接受。提取准备固定默认文本，不论等级；每次读取（准备的清单、片段读取、证据解析）都返回 `text_level`，初稿片段另返回 `basis`                      |
| 知识加工                                                                                | 接受，规则见 8.6                                                                                                                                 |
| 批注锚点校验                                                                            | 接受，规则见[用户整理 5.4](09-user-organization.md#54-文本变化时)                                                                                |
| 标签、元数据、参考文献                                                                  | 不接受。它们是建档步骤，只读校订稿（6.5）；初稿不提供，不返回缺口也不改读初稿                                                                    |
| 整理与人工保存（6.6）                                                                   | 不接受。请求绑定 proofread ID，初稿没有，无从提交；初稿不接受人工改字（8.3）                                                                     |
| 校订对照（`corrections`）                                                               | 不接受，返回 `document-unsupported`；初稿的差异用 8.3 的 `draft-differences` 读取                                                                |
| 结构注释（`document_annotate`）                                                         | 不接受，返回 `document-unsupported`；初稿没有结构注释                                                                                            |
| READY 判定（6.5）                                                                       | 不变：默认文本是初稿时不成立 READY                                                                                                               |

### 8.11 补形成初稿的维护操作

为已有的原始解析形成初稿，用一次显式的维护操作。它同时覆盖两种对象：

- 没有初稿的原始解析：默认处理。
- 初稿是用旧方法形成的：只在请求打开 `include_older_method` 时处理。8.2 的“初稿方法改变时，只在使用者显式发起时重新形成”就是指这个开关。

**请求。**

```text
FormDraftsRequest
  selector: AcquirePdfSelector            # {kind:"query",query,sort,limit} | {kind:"literatures",literature_ids}
  include_older_method: bool = false
  idempotency_key: str
```

- 范围的写法与获取 PDF 相同（[查询技术篇 2.1.6](06-retrieval-context.md#216-入库批次范围词频与-pdf-获取范围)）：`query` 由服务端展开全部命中，不受前端已加载行数限制；`literatures` 是点名的文献，最多 10,000 篇。
- 对象是文献的主 PDF 这一个部分（6.1）。它只看 8.2 的输入：部署 profile 的当前原始解析，没有时用 `vlm-engine-markdown-only` 原始解析。
- 一个部分“要处理”：它有这样的原始解析，并且该原始解析没有任何初稿；或者 `include_older_method` 为真，且它的当前初稿的 `draft_method_sha256` 不是当前方法。
- 一篇文献“要处理”：至少有一个部分要处理。两种范围都按同一规则跳过：同样的输入和方法得到同样的字节（8.2），点名也没有可强制的事。

**预览。** 提交前用同一个选择函数读出计数，不形成初稿：

```text
FormDraftsCounts
  matched                 # 范围命中的文献数
  process                 # 要处理的文献数
  process_parts           # 要处理的部分数
  skipped_has_draft       # 有原始解析的部分都已有初稿（按 include_older_method 的口径）
  skipped_no_raw_parse    # 没有一个部分有可用的原始解析
  over_limit              # query 范围中排在 limit 之后的要处理文献
```

`matched = process + skipped_has_draft + skipped_no_raw_parse + over_limit`；`process_parts` 不计入这个等式。`query` 范围先跳过，再按 `sort` 取前 `limit` 篇，同获取 PDF。

**执行。**

- 作为持久任务运行，与获取 PDF、解析的批量维护任务相同：成员在创建时固定，之后入库或新解析的文献不加入；任务保存 `scope: {selector, counts}`，任务列表、详情和运行记录返回同一份。持久任务的目标为 `draft`。
- 单次上限与这些任务相同：固定的目标超过 10,000 篇时拒绝创建任务，返回相同的错误。
- 并发受 `[execution].max_concurrency` 限制。不调用模型，不联网，不解析，不建档。
- 每个部分按 8.2 形成，默认文本按 8.5 更新，索引刷新按 6.5 排队。取消保留已提交的初稿；一个部分失败不影响其它部分和其它文献。

**回执。** 每篇目标给出各部分的结果：

```text
FormDraftsPartResult
  asset_id, part: "main"                    # 之前的回执里可能有 "supplementary"
  status: "formed" | "reused" | "failed" | "skipped"
  document_version_id: str | None
  failure_code: DraftFailureCode | None     # 8.2 的表
  default_changed: bool
```

`skipped` 是不需要处理的部分（已有初稿或没有原始解析）。`reused` 只在创建任务后另一操作先形成了同一初稿时出现。

**入口。**

| 动作     | HTTP                                                                                 | MCP                   |
| -------- | ------------------------------------------------------------------------------------ | --------------------- |
| 预览     | `POST /api/v1/query/form-drafts-preview`，request `{selector, include_older_method}` | `form_drafts_preview` |
| 创建任务 | `POST /api/v1/maintenance/form-drafts`，request `FormDraftsRequest`                  | `form_drafts`         |

HTTP 使用 `protocol_version: 1` 封套与现有维护认证；任务进度与结果用现有任务读取。这两条 HTTP 路由只对 Web 登录开放；Agent 凭 Web 密钥经 HTTP 版 MCP 调用这两个工具。

## 9. 全文的译文

依据 [ADR 0068](../decisions/0068-stored-full-text-translation.md)；决定的理由见该 ADR。已实现（计划 28 的 8.3、8.4、8.6），只用假模型验证过；真实文献上的质量与花费见计划 28 的 8.8。阅读页的三种读法见[阅读体验](../web/reading-experience.md)。划词翻译与它的缓存不在本节，规则不变。

### 9.1 范围

- 译文只为主 PDF 产生，初稿与校订稿都可以。译校订稿是建档的一步（9.3）；译初稿见 [9.11](#911-初稿的译文)。
- 译文语言是部署配置里的一项 `[translation].target_language`，取翻译支持的语言之一，默认 `zh-Hans`。它只决定以后译成什么；改了之后，已有的译文保留，读取时按当时的配置取（9.6）。
- 译文是机器写的，不是证据。证据定位、引用、批注与加工读取都只用原文；带译文的读取结果一律标明 `machine_translation`（9.6）。

### 9.2 单元

- 翻译的单元是校订稿渲染出的一段：通常是一个叶块；整理把跨页、跨栏续接的叶块并成一段时（6.2 的合并段），整段是一个单元。单元的编号取它第一个叶块的编号，单元的原文是各叶块的文字按渲染时的 joiner 接起来的文字。
- 一个单元对一段译文，不合并、不拆分；单元的顺序与章节归属不变。
- 翻译的单元：叶块类型为 `text`、`title`、`caption`、`list`、`footnote`，并且不属于下一条。
- 不翻译、读取时原样给出的：公式、表格、图片、参考文献、作者行（`authors` 角色），以及首页的文章信息（`layout.article_info`：单位、通讯作者与作者注释、收稿与发表日期）。表格首版不翻译，它的标题是图注，照常翻译。
- 文末信息（致谢、资助、作者信息）照常翻译：机构在校订稿里归文末信息而不归作者行，文末的作者信息块因此会被翻译。
- 单元的原文摘要 `source_sha256` 是单元原文（UTF-8，不做规范化）的 sha256。译文靠它对上原文：全文改动、重新整理或重新解析之后，文字没变的单元沿用原来的译文，不看叶块编号是否变了。

### 9.3 作为建档的一步

- 建档的步骤见 6.5：`translate` 排在最后，只在主 PDF 上执行（[ADR 0074](../decisions/0074-archive-steps-own-their-format-problems.md) 第 5 节）。它先逐段译全文（本节），再写阅读层的译文语言版本（10.5）；这篇没有当前的阅读层时（短文、长文档、分层失败）只译全文。全文有缺译时，译文语言的版本照样按已译的段写。
- **输入**：这篇文献当前的校订稿内容版本与译文语言，以及当前的原文语言阅读层（阅读层文件去掉译文部分后的 sha256，写译文部分不改变它；没有时为空）。上次完成时都相同，这一步跳过；只有阅读层一项变了时，这一内容版本完整的全文译文原样保留、不请求模型，只重做 10.5 的部分。`from_step` 取 `translate` 时强制重翻全部单元，不沿用旧译文也不读翻译缓存，并重做 10.5 的部分；取 `layers` 时只重做 10.5 的部分；取更早的步骤时照常沿用。提示词版本和模型的变化不触发重翻。本决定之前记下的输入键不含阅读层；阅读层的译文部分已按当前的译文写成时，它照样算相同，这一步跳过并改记新键。
- **已经是译文语言的不翻译**，这一步直接完成，结果记 `same-language`。判断顺序：
  1. 书目的语言字段有值并且认得出时，比较语言（只比主语言，`zh`、`zh-CN`、`zh-Hans`、`zh-Hant` 算同一种；`English`、`eng` 这类写法按别名表认）。认不出的当作没有值。
  2. 没有值时看文字：统计可译单元里各文字系统的字符数，定出占多数的文字系统。它与译文语言所用的文字不同，就翻译；相同，就不翻译。汉字与假名并存时，假名不少于两者合计的一成算日文。同一种文字的不同语言（如德文资料、译文语言是英文）因此不会被翻译，补上书目的语言字段再建档即可。
- **沿用**：先取这篇文献这种语言最近一份译文，原文摘要相同的单元直接沿用；只把剩下的单元交给模型。
- **术语表**：需要向模型翻译单元时，在分批之前用同一步内的一次结构化模型调用为整篇抽取一份 20–40 对“原词—译名”的术语表（提示词版本 `document-glossary-v2` 起要求：缩写、化合物代号、软件与方法名按原文写法保留，不把独立缩写展开为全称；同一专名在原文有多种大小写或拼写时收最常见写法作为译名）。输入取题名、摘要、各级标题、作者关键词；存在当前原文阅读层时（9.3 开头，layers 排在 translate 之前）再附带各段重点词与数据的量名，没有阅读层时只用前几项。程序核对每个原词在全文中找得到，找不到的与把独立缩写/代号展开为全称的条目丢掉。抽取结果存进译文文件的 `glossary` 字段，不改数据库表结构；全文改动后的增量翻译与补译沿用同一份术语表不重抽，只有 `from_step: translate` 重抽；中断重跑经翻译缓存复原同一份术语表。术语表抽取失败时不中断、也不令这一步失败，按无术语表照常翻译并在回执记下失败。提示词版本 `document-translation-v3` 起，分批翻译每批只注入在这一批文本里出现的术语条目，提示词要求这些术语照表译（`document-translation-v4` 起补充不得把原文缩写展开为全称、补译附带公式差异反馈）；翻译缓存的单元键带入这篇术语表的摘要。译文完成后回执统计“原词出现而译名未出现”的单元数（仅统计、不据此打回），与术语条数、是否用了阅读层、调用是否失败一并记入回执。按本节开头的规则，方法与提示词版本升级不触发重翻，旧译文在 `from_step: translate` 时才换新表与新版本。
- **分批**：按文中顺序把相邻的单元分批，一批不超过 3,000 个码点、30 个单元，不按页切；几批同时进行，按文中顺序发出，前面的页因此先有译文。每个请求附带文献的标题、这批单元所在章节的标题，以及本批文本中出现的术语表条目，作为不翻译的上下文。
- **公式**：单元里的公式（`$…$` 与 `$$…$$`）原样送出，不做字符规范化，要求原样返回。比较公式时只比按规范化去重后的集合（不比先后，也不比同一公式的出现次数，同一公式多写或少写仍通过），规范化忽略行内公式边界上未配对的解析粘连括号（如 `$(22\% s$` 移出左括号、方括号已成对的 `$[2^{\mathrm{calc}}]^{-})$` 移出右括号；存在未配对方括号的半开区间如 `$[0, 1)$`、`$(a, b]$` 保留）与数学模式中的纯排版间距（`\,`、`\:`、`\;`、`\!`、`\ ` 及非语义空白）；缺少原文独有的公式、改写公式或编造原文没有的公式的单元算没翻好。
- **标点**：提示词版本 `document-translation-v5` 起，译成中文、日文时用全角标点。
- **图表编号**：提示词版本 `document-translation-v2` 起，图、表、方案的编号，无论在图注开头还是正文的引用里，都按译文语言的固定写法写：词、一个空格、原文的编号（含 S、a、罗马数字等），如简体中文“图 8”“表 3”“方案 1”。九种语言的写法是合同包里的一张表（`TRANSLATION_FIGURE_WORDS`），提示词按目标语言从中取。阅读页原样显示存下的译文，不改写。按本节开头的规则，提示词版本的变化不触发重翻：已有的译文要在 `from_step: translate` 重翻后才换成新写法。
- **补译**：全部批次跑完一轮后，没翻好或缺失的单元按单元一个一个补译，至多两轮；因远端可重试失败（5xx、429、连接中断、超时、服务端或限流类流式错误）重发或进入补译轮的单元，按与校订相同的退避规则先等（有 Retry-After 按它至多 60 s，否则随机 15–30 s，只停该批/该段、不占模型名额），不可重试的不等；因公式不一致被打回的单元在补译请求中附带缺失与多余公式的反馈（`formula_feedback`）；已接受的单元不再送，校验规则不变。仍然没有的记为缺译，已译部分照常发布。输出记下补了几轮（`repair_rounds`）、补回几段（`repaired`），并按未通过原因分类计数（`rejections`：`formula_mismatch`、`truncated`、`unmatched_unit`、`empty_answer`、`other`）；对仍因公式不一致未通过的段落另记 `formula_mismatches`（仅 `unit_id`、每段至多 10 个、每个至多 120 字的缺失与多余原公式 TeX 及按规范化去重后两边公式集合是否相同的 `count_only`，不记其它正文或译文），随步骤输出带入 `archive_issues.detail_json`；调用与用量计入这一步。
- **截断**：模型的回答因输出上限被截断时，不原样重试，把这一批按单元对半拆成两批分别请求；再截断就继续对半。只剩一个单元仍被截断时，这个单元记为缺译，并计入步骤输出的 `truncated`。
- **并发与用量**：这一步同时发出的请求数取 `[translation].max_concurrent_requests`（9.11），与其他步骤共用全进程的模型名额，不另加名额。每次请求的调用数与 token 记入这一步的尝试记录；用量估算按页给出这一步的历史中位数与 P90，与其他步骤一并列出；历史样本只取向模型请求过单元的那些次，并按请求的单元占全部单元的比例折算成译完整篇的用量；没有历史时按每页输入 3,750、输出 1,900 token 估，`basis` 为 `default`。对已经是译文语言或全部沿用的文献估得偏高。
- **结果**：
  - 全部单元都有译文，或不需要翻译：`done`。
  - 有缺译，或模型不可用：`failed`，原因 `translation-incomplete`（带已翻与缺译的单元数）或 `translation-unavailable`。已经翻好的单元照常发布（9.4），可以读取。
- **失败不挡全文**：这一步失败不中断后面的步骤，产生的问题不影响文献是否就绪，与参考文献一步的处理相同。问题进入需处理；重做时（[6.8](#68-步骤出问题时)）只补缺译的单元。
- **中断**：翻好的单元先进翻译缓存（上限 20,000 条，与划词翻译共用）；进程中断后重新执行这一步，已翻的单元从缓存取回，不重新请求模型。

### 9.4 译文的存放

- 一份译文是一个不可变的文件，放进 ArtifactStore，与校订稿的做法相同（[存储 2.3](07-versioned-storage.md#23-sqlite-责任)）；库里只登记它的身份。
- 文件内容：`schema_version`、文献与主 PDF 的编号、文档版本与结构注释的编号（初稿没有，为 null）、所依据的内容版本、`target_language`、`status`，以及按文中顺序排列的单元。每个单元记 `unit_id`、`segment_ids`（它包含的原文片段）、`source_sha256`、`translation`（缺译为 null）、`model`、`prompt_version`。
- 登记表 `document_translations`：一行对应文献、主 PDF、内容版本与语言的一个组合，记文件的 sha256 与大小、单元总数、已翻数、状态（`complete`、`partial`、`same-language`）与时间。同一组合再次发布时登记换成新的一份；旧文件与其他被替换的不可变文件一样留在 ArtifactStore。
- 库结构：增补集 `document-translations` 新建登记表；重建 `archive_steps`，把步骤名的取值列表换成格式检查，以后加步骤不再改表；给全文索引的条目与代各加两列（译文的语言与文件、建索引时的规则与译文语言），给检索的状态行加一列记书目检索所用的规则，并加上 9.7 所说的触发器。重建表属于[存储 4.4](07-versioned-storage.md#44-只加的结构变化不停服)的例外：要停服执行，执行之后旧版本不能打开这个库。
- ADR 0051 的全文译文缓存文件（程序缓存目录下的 `fulltext/`）不再读写，新版本首次启动时删除这个目录。

### 9.5 全文改动之后

- 校订稿有了新的内容版本（人工改字、重新整理、重新校订或重新解析），旧版本的译文仍属于旧版本，不当作新版本的译文读出。
- 建档时，`render` 一发布新的校订稿，就把上一份译文里原文相同的单元沿用过来并立即发布，读者因此不会看到译文消失（9.11）。
- 再次建档或重做时，`translate` 按 9.3 的“沿用”只翻文字变了的单元，发布新版本的译文。
- 人工改字之后不自动建档。此时新版本没有译文，读取返回 `stale`（9.6），阅读页说明“全文改过，译文还没有更新”。

### 9.6 读取

读取合同在 HTTP、CLI 与 MCP 上相同。

- `describe` 的结果多一项 `translation`：`{target_language, state, units, translated}`。`state` 取 `none`（没有译文）、`complete`、`partial`、`same-language`、`stale`。`stale` 指这一版内容没有译文，而这篇文献在这种语言下有别的内容版本的译文。正在翻译时另有 `in_progress: true`；有译文时 `source_level` 说明译自初稿还是校订稿（9.11）。`translation`、`slice` 与 PDF 的译文接口同样带这两项。
- 新增操作 `translation`（HTTP `/api/v1/query/document-translation`，MCP `document_inspect` 的 `translation`）：请求 `{document_version_id, section_id, limit, cursor}`，`limit` 最多 200，一页的译文合计不超过 64 KiB；返回各单元的 `{unit_id, segment_ids, translation}` 与 `state`、`target_language`、`total`、`next_cursor`，没有译文的单元 `translation` 为 null。阅读页的对照与 PDF 视图用它。
- `slice` 多一个可选项 `text`，取 `original`（默认）、`translation`、`bilingual`：
  - 范围仍用原文的字节位置；返回的 Markdown 由范围内的片段重新排出，结构标记（标题层级、列表符号、图注位置）与原文相同。
  - `translation`：可译单元换成译文；不翻译的内容与缺译的单元保持原文。
  - `bilingual`：每个可译单元先原文、后译文，各成一段；不翻译的内容只出现一次。标题保持原文的标题行，它的译文是紧随其后的一段普通文字，不另成标题。
  - 单元整个落在范围内才换成译文，跨范围边界的保持原文。一段译文不拆开，放不进 `max_bytes` 时返回 `document-budget`。
  - 结果带 `machine_translation: true`、`target_language` 与范围内缺译的单元数 `untranslated_units`，`evidence` 为空。这两种文本不能用来解析证据：证据定位只接受原文的位置。
- 全文已经是译文语言（`same-language`）时，`slice` 的后两种取值返回原文并标 `machine_translation: false`；`translation` 操作列出单元，译文为 null。
- 没有译文（`none`、`stale`）时，`translation` 操作的各单元译文为 null，`slice` 的后两种取值返回 `translation-unavailable`（HTTP 409），不退回原文冒充。
- PDF 视图的对照翻译读同一份译文，不再请求模型。一个单元跨几个页面区域时，译文按各区域原文的字数比例、在最近的标点处分开，标点留在前一段，切点不落在括号（`[…]`、`(…)`、`（…）`、`【…】`）里面（比例位置前后各半段平均长度内找标点，找不到就按比例切；公式 `$…$`、`$$…$$` 里面的空白与标点不算，切点不落在公式里面，按比例落在公式里时移到这个公式之后），依次放进这些区域。`GET /api/translation/fulltext` 返回 `{summary, pages}`：概况与每一页有译文块的译文，打开译文页只请求这一次，文献与译文只读取、核验一遍；`POST /fulltext/page` 返回其中一页，只在翻译还在进行时补看着的页用。两者都带 `state`；`force` 照收，不再触发翻译。

### 9.6.1 读者选的语言与当场翻译

已实现（2026-11-27，[ADR 0072](../decisions/0072-reader-chooses-translation-language.md)）。

- **库的默认语言**：`[translation].target_language` 是库的默认语言：建档的 `translate` 一步翻译成它，读取不指明语言时读它。
- **读取时指明语言**：`describe`、`translation`、`slice`（`text` 为 `translation` 或 `bilingual` 时）、`layers`（`text` 为 `translation` 或 `bilingual` 时）与 PDF 的两个译文接口（`/api/translation/fulltext`、`/fulltext/page`）都接受可选的 `target_language`（九种之一），不给时用库的默认语言。结果里的 `target_language` 是实际读的那一种。`describe` 的 `translation` 按请求的语言给出；另加一项 `translation_languages`：这一版内容已有译文的语言（`complete`、`partial`、`same-language` 的那些），按语言代码排序。
- **阅读层**：阅读层的译文部分只有一种语言（10.5）。请求的语言与它不同时，`layers` 的 `translation`、`bilingual` 返回 `translation-unavailable`，阅读页改读原文的阅读层。
- **当场翻译**：新增一种操作“把一篇文献翻译成某种语言”：请求 `{literature_id, target_language}`。它执行 9.3 的 `translate` 与 9.9 的 `align` 两步，用指定的语言，作为任务运行，与建档共用模型名额；输入、沿用、分批、重试、结果、发布与问题都按 9.3、9.4。已经有这种语言的完整译文时这一步跳过。没有全文时不能发起，返回原因。预估用量同建档的翻译一步。HTTP、CLI 与 MCP 都有；需要维护权限。
- **译哪一版**：译这篇文献当前的默认文本。默认文本是初稿时只有翻译这一件事，没有 `align`，不写步骤记录，也不改变文献的状态；下面两条只适用于校订稿。
- **入口**：维护操作 `document-translate`（HTTP `POST /api/v1/maintenance/document-translate`，CLI `archive translate <文献> --target-language <语言>`，MCP `translate_document`）。结果是 `{literature_id, target_language, outcome, state, job}`：`outcome` 为 `queued`（建了任务）或 `skipped`（这种语言已有完整译文，或原文就是这种语言，不建任务）。没有任何全文返回 `translation-needs-text`（422），默认文本是校订稿而正在建档时返回 `archive-busy`（409）。任务是一个只含翻译一步的建档任务（请求里 `translate_only` 写语言），进度与问题的看法和建档相同；运行期间文献的状态是 `ARCHIVING`。
- **预估**：`usage-estimate` 的 `kind: "document-translate"`，请求同上，只算翻译一步，按主 PDF 的页数与翻译一步的历史（当场翻译的历史也算样本）；另给 `refusal` 与这种语言已有译文的 `state`。`kind: "parse-documents"` 的请求是 `{selector, translate?}`，按选出来还没有做完的文献估：篇数、`total_pdf_pages`，以及翻译的 token；解析本身不用模型。
- **步骤记录按语言分开**：翻译成库默认语言的记在 `translate`；当场翻译成别的语言的记在 `translate-<语言代码的小写>`（如 `translate-ja`、`translate-zh-hant`）。对应同样分开，记在 `align` 与 `align-<语言代码的小写>`。因此再建档时 `translate` 不受当场翻译影响；建档预估不因当场翻译把这篇算作待翻译；各语言的问题各自关闭。
- **库结构**：不变。登记表本来按语言分行；步骤记录的步骤名只检查格式（9.4）。

### 9.7 检索

- 全文索引（[查询 4.9](06-retrieval-context.md#49-材料-context-的实现边界)）收入译文：默认校订稿、当前内容版本、当前译文语言的每个已译单元一条，范围、章节与序号取原文单元的，正文是译文。索引仍是可重建的投影。
- 译文的发布与换版、当前结构注释的变化、文献的删除与撤回，都由库里的触发器记进变更表，逐篇增量刷新据此增删条目，不依赖写入方的代码。
- 命中译文时，结果的 `reference` 与 `evidence` 指向对应的原文单元（文档版本、字节位置与章节），另带 `matched: "translation"` 与 `language`；`text` 是译文，“在全文中查看”打开原文的那一段。译文文件已经换了而索引还没刷新时，这条命中按 `index-stale` 的缺口跳过。
- 同一单元的原文与译文都命中时，只算一条，按原文命中显示。合并段的译文只与它第一个叶块的原文命中归并，后面几个叶块的原文命中仍各自出现。
- 中文、日文、韩文的索引与查询按字切分（规则 `cjk-char-v1`）：每个汉字、假名、谚文各成一个词；查询里连续的这类字按相邻的短语匹配，短语不跨标点、不跨单元。拉丁等其他文字不变。文献库的书目检索用同一规则。查询里的化学式按几种写法展开，见[检索与上下文](06-retrieval-context.md)的“检索词的写法”。
- 索引的每一代记下建它时的切分规则与译文语言。与当前不一致时，检索结果的 `coverage` 为 `index-stale`，照常返回结果；增量刷新不消除它，要显式重建（`maintenance rebuild-index`）。启动不自动重建。改了 `[translation].target_language` 同样要重建一次。
- 书目检索的旧行按旧规则写成，中文的部分词查不到；`rebuild-library-search`（CLI `maintenance rebuild-library-search`，HTTP 维护路由与 MCP `rebuild_library_search`，权限同重建索引）按当前规则重写全部行，元数据有改动的文献会自动按新规则重写。
- 索引状态多三项可选字段：`rule_current`（这一代是否按当前规则与译文语言建成）、`rule_reason`（`text-rule` 或 `translation-language`，一致时为 null）、`library_search_rule_current`（书目检索的行是否都已按当前规则重写）。

### 9.8 验证

- 假模型下各一条服务端测试：全部翻完；部分缺译时全文照常就绪、问题进入需处理；恢复时只补缺译的单元；文字没变的单元沿用、变了的重翻；已经是译文语言的不翻译；公式不一致的单元算没翻好。
- 读取：`translation` 操作、`slice` 的三种取值、`stale` 与 `none` 各一条；译文文本不能解析证据一条。
- 检索：用译文语言命中并回到原文单元一条；两个汉字的词能命中一条。
- 真实文献上的质量、花费与耗时见计划 28 的 8.8。

### 9.9 译文与原文的对应

依据 [ADR 0076](../decisions/0076-translation-aligned-by-chunk.md)；决定的理由与实测见那份 ADR。

- **步骤**：`align` 排在 `translate` 之后，每次建档默认执行，只在主 PDF 上执行，绑定 `translation` 角色（与翻译同一个模型）。当场翻译（9.6.1）的任务在 `translate-<语言>` 之后同样执行 `align-<语言>`。
- **输入**：这一版内容在这种语言下的译文文件 sha256。上次完成时相同，这一步跳过。没有译文（`none`、`stale`）或 `same-language` 时直接完成，结果记 `no-translation` 或 `same-language`。译文只有一部分（`partial`）时，对已译的单元照做。`from_step` 取 `align` 时强制重做全部单元；取更早的步骤时照常沿用。提示词版本、切块规则与模型的变化不触发重做。
- **切块**：合同包的一条规则，版本 `align-chunk-v1`，原文与译文各按自己的语言切：
  - 用 `Intl.Segmenter(语言, {granularity: "word"})` 分词；公式（`$…$` 与 `$$…$$`，读法与 `sentence-split` 相同：`\` 转义、行内公式不跨空行、落单的 `$` 算文字）整个算一个词。
  - 在标点处切开，标点不进块：英文的 `, ; : ( ) [ ] ! ?`；句点也切，但缩写（Fig.、Figs.、Eq.、Ref.、et al.、e.g.、i.e.、vs.、ca.、No.、Tab.、Sec.、cf.、resp.）与两数字之间的点不切；中文的全角与半角标点。两数字之间的逗号与冒号不切（如“2,6,10-”“1:1”）。
  - 在功能词之前切开：词表按语言列在规则里，首版有英文（介词、连词、关系词、系动词与 thus、however 这类连接词）与简体中文（“在、与、和、对、以、由、为、被、从、通过、到、相比、因此、由于”这类）。中文另在“的”“等”之后切（块已有 6 个字符以上时），在以“了”“过”结尾的词之后切（块已有 4 个字符以上时）。没有词表的语言只按标点切。
  - 空白不成块。块是单元文字里的一段位置。
- **请求**：分批、并发、用量记录、截断时对半拆批按 9.3；一批的码点数按原文与译文合计。每个单元送 `{id, original, translation}`，两边都是“`[1]`块`[2]`块……”的写法；回答是 `{units: [{id, pairs}]}`，`pairs` 的每一项写作 `E|C`，两边是块号，用 `,` 连接，`a-b` 表示连续的一串（如 `13-16|9,10`）。提示词 `translation-alignment-v1` 要求：每对尽量小，一块单独能对上就不并；允许语序调换；每块至多用一次，一块里含有另一边几块的意思时，把这几块放进同一对；没有对应的块不写。原文与译文都只有一块的单元不请求模型，直接配成一对。
- **校验**：写法不对或块号不存在的一对丢掉；一块出现在两对里时，保留先出现的一对。单元没有回答时，全部批次跑完一轮后按单元补问，至多两轮，规则同 9.3 的补译（远端可重试失败进入补问前同样先退避，只停该单元、不占模型名额）；仍没有，这个单元记为没有对应。
- **结果**：
  - 有译文的单元都有了对应，或不需要对应：`done`。
  - 有单元没有对应：`failed`，原因 `alignment-incomplete`（带已对上与没对上的单元数）；模型不可用：`alignment-unavailable`。已对上的单元照常发布。
  - 这一步失败不中断后面的步骤，不影响文献是否就绪，问题进入需处理，与 `translate` 相同。重做时（6.8）只补没有对应的单元。
  - 步骤输出另记两边的块数与配上的块数，作为质量的量度。
- **不缓存**：对应不进翻译缓存；进程中断后重做这一步没完成的单元。
- **存放**：
  - 一份对应是一个不可变的文件，放进 ArtifactStore。文件内容：`schema_version`、文献与主 PDF 的编号、所依据的校订稿内容版本、`target_language`、所依据的译文文件 sha256、`chunk_rule`、`prompt_version`、`model`，以及按文中顺序排列的单元：`unit_id`、`source_sha256`、`translation_sha256`（单元译文文字的 sha256）、`pairs`（没有对应为 null）。
  - `pairs` 的每一对是 `{source: [[start, end], …], translation: [[start, end], …]}`。`source` 是校订稿 Markdown 里的 UTF-8 位置，与证据、批注所用的位置相同；`translation` 是这个单元译文里的 UTF-8 位置。一边相邻的块之间只隔着空白或标点时并成一段；原文一段跨过合并段的接缝（单元由几个叶块接成）时，在接缝处分成两段，各落在自己的叶块里。
  - 登记：`document_translations` 加两列，`alignment_sha256` 与 `alignment_state`（`complete`、`partial`，没有对应文件为 null）。由增补集 `document-alignments` 加列，属于只加的结构变化，不停服（[存储 4.4](07-versioned-storage.md#44-只加的结构变化不停服)）。
  - **沿用**：取这篇文献这种语言最近一份对应，`source_sha256` 与 `translation_sha256` 都相同的单元沿用它的 `pairs`；内容版本变了时，原文位置按新旧两版这个单元的片段位置换算。只把其余单元交给模型。
- **读取**（HTTP、CLI 与 MCP 相同）：
  - `translation` 操作的每个单元多一项 `alignment`：`{pairs}` 或 null；结果多一项 `alignment_state`。一页 64 KiB 的上限只算译文。
  - `describe` 的 `translation` 多一项 `aligned`：有对应的单元数。
  - PDF 译文页的接口 `/api/translation/fulltext/page`：每块多三项可选字段 `unit_id`、`translation_start`、`translation_end`（这一块译文在单元译文里的 UTF-8 位置）与 `source_start`、`source_end`（这一块原文在校订稿 Markdown 里的 UTF-8 位置）；结果多一项 `alignments`：这一页出现的单元各自的 `pairs`。
- **验证**：
  - 切块规则：公式整块、缩写与小数不切、数字间逗号不切、中文功能词与“的”“了”的切法，各一条合同包测试。
  - 假模型下各一条服务端测试：全部对上；块号不对与一块两用的丢弃规则；单元没回答时重试后记为没有对应、步骤 `failed` 而文献照常就绪；单块单元不请求模型；沿用（含内容版本变了后的位置换算）；跨接缝的一对分成两段；没有译文与 `same-language` 直接完成；`from_step: align` 不重翻。
  - 读取：`translation` 操作与 PDF 译文页接口带出对应各一条；旧库（没有新列）打开与读取一条。

### 9.10 译文页的版面

依据 [ADR 0083](../decisions/0083-translated-page-removes-original-glyphs.md)，取代 ADR 0051 的盖白底与按版面框定位。规则版本 `translated-page-v9`（v2 补了横排、分栏、对齐、粗细与衬线；v3 补了隔开的字分行、删除框归属、避让区、颜色片段与按页生成；v4 把一块分在两处的拆成两段；v5 补了列表符号与编号；v6 补了符号的颜色与墨迹大小；v7 见下文“净底 PDF”；v8 起图片按露出来的部分算；v9 起图注可以在整页里找，删除框归属改为逐字对齐，见下文）。原型与实测见 `sandbox/runs/2026-12-09-translated-pdf/agy/`。

**输入。** 主 PDF、这一版内容在所选语言下的译文（9.4）与每页的块（`/api/translation/fulltext/page` 已给出的 `leaf_id`、`type`、`region`、`source`、`translation`）。只处理有译文的块。

**读文字层（服务端，MuPDF `toStructuredText`）。** 每页取每个字符的四角坐标、字号、字体、粗细、斜体与颜色，按纵向重叠合成视觉行。一行记：外框、起点、终点、字号的众数、粗细与斜体（多数字符的取值）、颜色的众数（只算字母，不算引导点与页码），以及行末单独的数字（与前文隔开一段空白或一串引导点；记下它的文字、右端和有没有引导点）。

- **隔得很开的字不合成一行。** 同一高度上，两段文字之间的空白明显大于词间距（初值：大于 1 倍字号，并且大于这一行词距中位数的 4 倍）时，各成一行。正文绕排在表格、图旁边时，左边的正文和右边的表格、题注因此分开；目录条目与行末页码之间隔得开时，页码仍按“行末单独的数字”归回这一条。
- **只合横排的字。** 书写方向不是水平的字（页边竖排的下载水印、出版社的侧边页眉）不参与合行，不对上任何叶块，也不删。
- **粗细**：字体标为粗体，或字体名表明字重不低于半粗（Semibold、Bold、Heavy、Black 及其缩写），算粗体。
- **衬线**：按字体名与字体标志判断衬线与否，一行取多数字符的取值。
- **对齐**：一段的右端多数行贴齐右边界、左端除首行外贴齐同一起点时是两端对齐，首行缩进不改变这个判断；只有各行左端参差、右端贴齐时才是右对齐；各行两端都参差、中线对齐时是居中。

**对上叶块。**

- 叶块的原文与行的文字都先做 6.3 的规范化（NFKC、断行连字符、LaTeX 记号、连接号与引号），再去掉空白。
- 在叶块的版面框外扩一段范围内（初值：上下各 3% 页高，左右各 2% 页宽）按阅读顺序找一串连续的行，使它们的文字依次覆盖叶块原文的 90% 以上（初值）；同一行不分给两个叶块。版面框只用来缩小范围，不作位置。
- 对上 90% 之后，紧接的行只要文字都在叶块剩下的原文里，也归这一块，段末的短行因此不会留在页上。
- 共用一个版面框的几个叶块（列表各项）依次在框内往下找，各得自己的行。
- **图注与脚注**的版面框常是图里某一小图的框，不是它自己的。框边找不到时，先从与它开头相同的那一行往下找，再在整页里找，仍要对上 90%。图里的字粘在“Fig. 1”这类开头前面时，从这个开头算起。
- 公式多的长段，LaTeX 与字形差得多，按以上都对不上时降到 72%，同时要求找到的行有 70% 属于它（初值）。
- 首字下沉的大写字母不并入旁边的行；它那一段对上时，字母随这一段一起删。
- 对不上的叶块不删原文，进 `unplaced`。
- 图片里的字（叶块的原文在本页文字层里一个字也没有，例如结构式里的化合物编号、子图的字母）本来就不在文字层上，不算失败：浏览器不给它们标“未放置”，原样留在图里。

**净底 PDF。**

- 对每个对上的叶块，为它的每一行做一个删除框：行的外框，向内收到不碰任何不删的字符（留 0.25pt 间隙）。
- MuPDF 编校：只删文字，不删图片，不删矢量线条（`applyRedactions(false, 0, 0, 0)`），不画任何填充。
- 核对，任何一项不过，这一页就用原页，不删：
  1. 删除前这一页有可取的文字（有文字层）。没有时记 `no-text-layer`。字形里画在页上的不到一半时（扫描件带的 OCR 文字层：字是图像，文字不可见，渲染模式 3），删掉这些文字页面不变，同样记 `no-text-layer`，原因 `invisible-text-layer`（2026-12-16，规则版本 `translated-page-v7`）。
  2. 删除后重新取文字：中心落在删除框里的字符为 0；删除框外的字符数与删除前相同。组合记号（向量箭头、重音）与连字的后几个字母没有自己的位置，不计数。不符时记 `verify-failed`，写明残留与误删的个数。
  3. 删除框里的字都属于对上的叶块：一个删除框里有别处的字（例如同一高度上表格里的数字），这个框不删，这个叶块进 `unplaced`。原文里没有的词，先把这一行与原文逐字对齐：原文在同一处另有字，是同一个词的另一种写法（出版社数学字体把 `(k)` 存成 `ðkÞ`、`|M⟩` 存成 `jMi`，文字层认错的字母，校对改过的错字），算它自己的；原文在这一处没有字，才是别处的。混进来的一两行短标注（坐标刻度）留在页上，不影响这一段。
- 一篇一份净底 PDF，与主 PDF 页数相同、页面大小相同。

**排版数据。** 每页一项：

```text
{ page, status: "ok" | "no-text-layer" | "verify-failed", reason,
  size: [w, h],                       // pt
  body_font_size,                     // 本页正文行字号的中位数
  groups: [{ box: [x0, y0, x1, y1],   // 这一组可用的区域，pt
             obstacles: [[x0, y0, x1, y1], …], // 组里不删的内容，排版绕开
             items: [{ leaf_id, lines: [[x0, y0, x1, y1], …],
                       first_x, hang_x, right_x,   // 首行起点、续行起点、右边界
                       align: "justify" | "left" | "center" | "right",
                       font_size, bold, italic, serif, color,
                       color_runs: [{ text, color }, …],  // 原文里异色的一段
                       line_pitch,                 // 原文行距
                       trailing: { text, right, leader } | null }] }],
  unplaced: [leaf_id, …] }
```

- **分组**：同一栏里相邻的已放置的块，中间没有不删的内容（公式、图表、未翻译的文字）时合成一组。跨栏不合组。
- **分栏按纵向分段判断**：把页面按横跨全宽的内容（通栏的标题、摘要、图表）分成若干段，每段各自按行的起点与终点找栏间空白。一页里一处通栏的内容不影响其他段的分栏。图片按裁切后露出来的部分算：版面上的小图常是一张大图裁出的一块，按整张算会盖住旁边的栏。
- **避让区**：组的区域里不删的内容（表格、图、它们的题注、未放置的文字）各记一个外框，放在这一组的 `obstacles` 里，浏览器排版时绕开它们。
- **颜色片段**：一项原文里颜色与这一项主色不同的一段文字（引用、链接、强调色），记进这一项的 `color_runs`：`[{ text, color }]`。
- **组的区域**：左右取各行的最小起点与最大终点，上取第一行的顶，下取到下方最近的不删内容的顶（没有时取最后一行的底再加一个行距）。

**浏览器排版。**

- 译文页的底图是净底 PDF 这一页，由 pdf.js 渲染；`status` 不是 `ok` 的页显示原页，页上注明原因：
  - `no-text-layer`：“此页无 PDF 自带的文字，译文请在读本中查看”；
  - `verify-failed`：“此页无法替换原文”。
- 每组一个绝对定位的容器，在其中按顺序流式排各项：
  - 中文字号 = 原文字号 × 系数。**系数取放得下的最大值**（Owner 2026-12-09：“字体在未超出排版的情况下是比较能看清的”），在 0.94 到 1.15 之间（初值）：
    - 每组先求自己的最大系数：比 0.94 大的系数要同时满足三条：用 0.94 时的行距排得进组框（不拿行距换字号）；每一项首行比 0.94 时多下移不超过 0.5pt（不把任何一项推离原位）；公式等不能断行的内容伸出右边界不比 0.94 时多；
    - 一组到不了上限时再逐项求：会推开下一项的那一项单独留小，不拖住同组其他项；
    - 本页系数只统计正文（段落、列表）：各项按自己的最大系数从大到小排，累计译文字数到正文的三分之二时的那个系数。每组用“自己的最大系数”与“本页系数”中较小的一个。一页大部分正文因此大小一致又尽量大；个别排得紧的组（标题、目录、夹在公式间的段落）只缩自己，不拉低全页。Elsevier 这类正文只有 8pt 的期刊，中文能到 9pt 以上；
    - “推开”按字量：前一项最后一行文字的位置加上行距，压到下一项首行才算推开；标题的行框比原文高，只是留白重叠，不算推开；
    - 同一段原文分在同一页两栏的两部分用同一个系数，取两者中较小的。“同一段”由排版数据的 `continues` 给出（同一翻译单元、校对判为同一段的续接，或下一条拆出的部分）；
  - 列表符号与编号从 PDF 取：首行在 `hang_x` 左侧、被删掉的短符号或编号（•、■、–、“1.”、“(a)”、“[3]” 等，不超过 6 个字符，与正文隔开）记为 item 的 `marker`。译文开头已有符号或编号时不再加，没有时把 `marker` 挂在悬挂位置。解析时漏掉的符号因此不会在译文页上丢失；
- 单个符号（•、■ 等）另记它在原 PDF 上的墨迹大小 `marker_ink`（在原页上把这个字的小块区域放大渲染，取墨迹的外接框，单位 pt），译文页按它缩放符号，使符号和原件一样大；符号颜色和这一项的正文颜色不同时，另记 `marker_color`，译文页的符号用这个颜色。编号不量墨迹，按译文字号排。
  - 一个叶块的行在页上分成几处、中间隔着图表或别的组（或空隙大于 3 倍行距）时，每处是它的一个部分（item 带 `continues` 与切开的 `translation`）；译文优先在下一部分开头的图表编号处切开（“Figure 3” 对“图 3”），否则按 9.6 切；
  - 在 0.94 下也排不下的组按下面“整组排不下时”单独缩小；
  - 行距取 1.4 倍中文字号（初值）。原文英文的行距约为字号的 1.16 倍，中文照搬会显得挤；
  - 原文只有一行的项（目录条目、标题、短句）行距取原文行距，但不小于 1.2 倍、不大于 1.4 倍字号，连排的单行项因此不会逐条往下漂；
  - 首行缩进 = `first_x − hang_x`，左边距 = `hang_x − 组左`，右边距 = `组右 − right_x`；
  - **每项从原文首行的位置开始**：译文比原文短时，下面留出空白，标题与下一段仍在原来的高度；前一项排得比原文长、占到下一项的起点时，下一项顺延，紧接在它后面；
  - 字体按 `serif`：衬线的原文用宋体（思源宋体），无衬线的原文用黑体（思源黑体）；
  - 对齐、粗细与颜色照原文；中文没有斜体，原文是斜体的也排正体；
  - `trailing` 在 `right` 处右对齐，有引导点时以点线连接。
- 避让区按位置绕开：译文排到避让区所在的高度时，从避让区旁边过去，不压到它上面。
- `color_runs` 里的文字在这一项的译文里找到时（引用、编号、人名按翻译规则原样保留），按原色显示；链接的颜色因此与原件页相同。
- 行内公式不撑高行：公式超出行高的上下标可以伸进行距，不把这一行撑高。
- 整组排不下时，先把行距逐步降到 1.2 倍字号，再把这一组的系数一起降低，下限是初值的 0.8 倍（初值）；到下限仍放不下时，行距最后再降到 1.1 倍（两个公式之间的空隙常常只有原文行那么高）。仍排不下的组，在页面右边缘外侧画一个小圆点，悬停说明“此处译文排不下，已缩到最小字号”；页面上不写字。
- 底图上不画底色。行内公式用 KaTeX。
- 译文块的 `leaf_id`、选字、批注、对看与右键菜单照 [阅读体验 3.5](../web/reading-experience.md) 不变。`blockInfo.region` 改为这一项各行的外框。

**接口。**

- **按页生成。** 不再一次生成整篇：读者停在哪一页，就先单独生成那一页，不等别的页；其余页由阅读页在后台从这一页往后、再往前预先读取，每次 2 页、同时两组，一篇最多 80 页，某页读不出就停。服务端只生成被请求的页（一次 `mutool run` 最多 4 页），同一篇的 PDF 与译文读一次后留 10 秒，连续几次请求共用。每页的排版数据与单页的净底 PDF 分开缓存，已生成的页直接读。第一次打开译文页只等当前一页，不等整篇。在 PDF 视图里读一篇译文完整的论文时，空闲时先取当前页的排版与净底，再预先读取其余页的排版，点开译文就不再等服务端。快速滚动时，滚过去的页不排版、不画、不取净底（判断同阅读体验 5.3），停下的页不排在它们后面。还没翻到的页，浏览器空闲时先把字号试好，翻到时直接用。每个段落在一个字号与行距下只量一次，一组里各段的位置由量得的高度相加得出；只有要绕开表格、图片的组才整组排版来量。每页排版前先加载本页文字要用的字体，到齐后只排一次，不先用替代字体排一遍。译文页的中文用整份字体，不用界面的切片：排版要试许多字号，切片字体每换一个字号，浏览器都要把文字逐片重新匹配，一段约 250 毫秒，整份字体 1–3 毫秒（2026-12-26 实测）。
- `GET /api/translation/fulltext/layout?document_version_id=…&target_language=…&pages=a-b`：返回 `{ key, rule_version, pages }`，只含所问的页。缓存里没有的页当场生成：同一页同时只生成一次，其余请求等它。生成失败返回 `translated-page-unavailable`，并写明原因。
- `GET /api/translation/fulltext/clean-pdf?layout_key=…&page=n`：返回第 n 页的单页净底 PDF。
- 两个接口与译文页的其他接口一样只供 Web 阅读页使用，按账号的文献库隔离。

**缓存。**

- 净底 PDF 与排版数据放在这个文献库的缓存目录 `translated-page/<key>/`，一页一对文件。key 是主 PDF 的 sha256、译文文件的 sha256、规则版本三者的散列。
- 读到时更新最近使用时间；最多 50 篇，满了删除最久没用的。
- 不登记，不改库结构；删除后下次打开重算。

**验证。**

- 服务端（合成 PDF）：
  - 一段正文、一个三项列表共用一个版面框、一个展示公式紧挨正文：各项对上自己的行；删除后残留为 0，公式字符不少；
  - 扫描页（只有图像）记 `no-text-layer`；
  - 删除框会碰到公式字符时收窄；
  - 同一 key 并发请求只生成一次；
  - 缓存满 50 的淘汰。
- 浏览器：
  - 夹具页上，各组按排版数据放置，底图来自净底 PDF，没有白底；
  - 排不下时整组缩小，到下限后标溢出；
  - `status` 不是 `ok` 的页显示原页与说明；
  - 选字、批注、对看的测试照旧通过。
- 真实论文（只读复制到 sandbox）：FEAT 第 16、22、30、33、36 页，以及一篇双栏论文的两页。截图对比原件页与译文页，看有没有原文残留、切边、叠字、溢出。

### 9.11 初稿的译文

依据 [ADR 0089](../decisions/0089-translate-before-proofreading.md)。已实现，只用假模型与假解析服务验证过（[计划 31](../../plans/2026-12-25-read-first/README.md)）。本节与 9.1、9.3、9.6.1 不一致的地方以本节为准。

- **译什么文本**：译文属于一个固定的文档版本，初稿与校订稿都可以。翻译一篇文献时译它当前的默认文本（[8.5](#85-默认文本内容版本与证据)）。
- **单元**：初稿没有章节角色与合并段之外的归属，一个保留的叶块（合并段为一个）是一个单元；类型为正文、标题、图注、列表、脚注的都译，公式、表格、图片、参考文献条目不译；参考文献标题之后到下一个标题之前的叶块不译。作者与单位在初稿里认不出，照常译。
- **身份**：初稿没有结构注释。它的内容版本由文档版本与初稿内容的 sha256 算出；译文文件的 `annotation_id` 为 null，登记行的同名列存初稿内容的 sha256（同为 64 位十六进制）。库结构不变。
- **发起**：
  - `parse-documents` 任务的请求多一个可选项 `translate`：`{target_language}` 或缺省。给出时，每篇形成初稿之后接着译它的默认文本；已经有全文的不再解析，已经有这种语言完整译文的不再翻译；旧格式的校订稿（没有整理记录）译不了，不选。正在建档的一篇，译成库的默认语言时交给建档去译；译成别的语言时这一篇以 `archive-busy` 失败，可以重试。
  - 当场翻译（9.6.1）不再要求已校对的全文；没有任何全文时返回 `translation-needs-text`。
- **两道**：解析是第一道，翻译是第二道，各有自己的并行篇数，一篇解析完立即让出位置。所以成批时，全部文献先陆续可读，译文随后跟上。
- **请求**：批次为 3,000 个码点、30 个单元，按文中顺序发出；一篇同时发出的请求数由 `[translation].max_concurrent_requests` 决定（默认 12），受全进程的模型名额限制，名额的默认值相应提高。同一设置也用于校对这一程的翻译与对应。术语表在第一批之前形成，不依赖阅读层。
- **提示词** `document-translation-v5`：译成中文、日文时用全角标点；其余同 v4。版本变化不触发重翻。
- **边译边读**：翻译进行时，已经译好的单元立即能从 `translation`、`slice` 与 PDF 的译文接口读到。`describe` 的 `translation` 此时 `state` 为 `partial`，多一项 `in_progress: true`，`units` 与 `translated` 为当时的数。结束时一次发布成不可变的文件。中断后重做从翻译缓存取回已译的单元。
- **标明**：读取结果多一项 `source_level`：`draft` 或 `proofread`，说明译自哪一级文本。
- **PDF 译文页**（9.10）同样支持初稿：叶块、位置与类型取自初稿的内容清单，角色为空。
- **校对之后**：校订稿发布时（`render` 完成），把上一份译文里原文相同的单元沿用到新版本并立即发布，状态为 `partial`；`translate` 一步再译其余单元。只差空白、字体命令与连接号写法、去掉这些之后完全相同的单元也沿用。沿用的单元仍记自己的来源模型与提示词版本。
- **校对这一程**：还没有这种语言译文的文献，形成初稿后先译初稿，与整理、校对同时进行；译初稿失败不影响校对。
- **任务的进度**：`progress` 多一项 `translated`（译完的篇数）；`published` 为有可读全文的篇数。运行中的目标带 `translation: {units, translated}`。
- **解析服务连不上**：任务暂停，原因 `parser-unavailable`，没有做的篇目不算失败；服务进程每分钟查一次，恢复后自己接着做。使用者也可以取消。解析服务接下一篇之后断开，同一篇累计 5 次，就只算这一篇失败，任务接着做别的；只是在等、没有交给解析服务的不计。次数记在服务进程里，解析成功或重启后重新计；只解析、解析并翻译、校对这一程相同。配置状态里“已配置”与“现在连得上”分开写。

## 10. 阅读层：概览与脉络

依据 [ADR 0069](../decisions/0069-reading-layers-as-one-folded-page.md)、[ADR 0070](../decisions/0070-book-style-annotated-copy.md) 与 [ADR 0073](../decisions/0073-reading-layers-written-paragraph-by-paragraph.md)；决定的理由见这几份 ADR。版本 3（按段写）已实现（计划 28 的 09 块 A），版本 4（依据为原文摘录，ADR 0074）已实现（计划 28 的 9.5e 块 C），都只用假模型验证过；真实文献上的质量与花费见计划 28 的 09 块。阅读页上三层的样子与换层见[阅读体验第 3 节](../web/reading-experience.md#3-视图)。

### 10.1 范围

- 阅读层只为主 PDF 的校订稿产生，是建档的一步 `layers`（10.3）。初稿没有阅读层。
- 长文档（6.5 的 `long_document`）首版不做阅读层。正文可译单元（不计标题，图注计入）合计不足 3,000 个码点的也不做。这两种情况这一步直接完成，结果分别记 `long-document`、`too-short`。
- 阅读层里机器写的话（要点、提要）不是证据。证据定位、引用与批注都只用原文；依据是原文里的位置，可以照常解析成证据。

### 10.2 内容

依据 [ADR 0073](../decisions/0073-reading-layers-written-paragraph-by-paragraph.md)：阅读层按段写，正文每一段一条批语。按 [ADR 0074](../decisions/0074-archive-steps-own-their-format-problems.md)，依据是原文摘录（下面的 `evidence`、10.3、10.5）。阅读层文件的版本是 4，提示词版本是 `reading-layers-v5`、`reading-layers-section-v7`、`reading-layers-translation-v12`（v4 起：图注的批语写图显示出的结果，只列出画了什么的图注不写；依据不选主要是数据罗列的文字。v5 起：依据是逐字摘录，不再是句号。2026-11-29 起，即全篇的 v4、分节与译文的 v6：局限是机器读完全篇后的评判；不再写精读建议；作者没有列关键词时写关键词；数据的量写清是什么的量；节旨写这一节对论证的作用，不写收率、条件一类细节；译文版本里的数字、单位与图表名照这一段库里的译文写。译文的 v7：数据一行送给模型的是所测之物的名称，模型译名称，不写数值。2026-11-30 起，即全篇的 v5、译文的 v8：局限退回只写作者自己写出的，不再写关键词（机器只复述原文，不评判原文，阅读体验 3.2）。2026-12-10 起，译文的 v9：分节提示词去掉“无结果图注留空”条款，要求输入中每一段都写出非空译文批语，并单设译文节旨提示词，使原文有节旨而本节无待译批语段时仍译写节旨；分节的 v7：把文献主语言传入分节与节旨调用，原文版本一律用文献主语言写；译文的 v10：数据行中含词的 `value` 一并送译，仅译词、数字与公式原样保留并由程序核对，未过核对的回退原文；译文的 v11：译文分节与节旨调用一并送入原文版本的 `statement`、`reason` 与节旨，使译文要点与原文版本一致，仍从库内译文落笔；译文的 v12：分节、节旨与全篇译文调用均附全文译文文件 `glossary` 中在本次输入文字里出现的术语条目，要求照表统一术语。见 10.2 的 `digest` 与 `data`）；版本 1 到 3 的文件按 10.6 算过时。界面上把要点叫“批语”，数据里的名字仍是 `points`。

一份阅读层是下面这些，别的都由它与全文算出，不另存。

- **段**：这一步的单位是 9.2 的单元里正文的那些：段落、列表项、图注、表题，不含标题、作者行、参考文献与首页的文章信息；结构注释里角色为 `keywords`（关键词）与 `end-matter`（致谢、利益冲突与资助声明、作者贡献、补充材料说明等）的段也不送，这些节没有批语与节旨；表注（6.5 的 `figure_groups` 里一张表的 `notes`）不是段，不送、不计，随它的表出现，翻译照常译它。下文“段”都指这样的单元，`pN` 是它在这次输入里的短编号。脚注单元也是段（输入里记 `footnote`）；图注既是段，又随它的图表出现在图表一行里。
- **可批的段**：比一句批语长的、不是图注的段，即含中日韩文字时这些字多于 40 个、否则多于 20 个词。10.3 的三分之二按可批的段算；更短的段模型可以不写，写了照存，不计入分子。 图注只在它显示出结果时写批语（提示词），所以不计入。
- **节**：段按它第一个片段的 `section_id` 归节，节的次序是节里第一段的位置；有标题的文献里落在任何章节之外的段归 `section_id` 为 null 的一节。没有段的章节不调用、没有节旨，只在目录里出现。
- **批语** `points`：按全文顺序，每一段至多一条；不是一段文字的单元（只有一个标签、一个词、日期或地址）和本身已经和一句批语一样短的段没有批语。每条：
  - `number`：从 1 起连续，只作内部编号；界面与 Markdown 用段号（`paragraph`，读取时算出）。
  - `unit_id`：它所批的段。
  - `kind`：类别，只能是 `context`（背景）、`question`（问题）、`method`（方法）、`result`（结果）、`analysis`（分析）、`claim`（结论）、`limit`（局限）。不在取值里的丢掉，这条批语没有类别。
  - `statement`：批语，一句。含中日韩文字时这些字不超过 40 个，否则按空白分词不超过 20 个词；总长不超过 300 个码点。为空或超长的，这一段没有批语。
  - `reason`：理由，一句，接着批语写它的理由、机制、条件或后果。含中日韩文字时不超过 60 个字，否则不超过 30 个词；只有一句的短段可以为 null。超长的记为 null。
  - `label`：题，一个名词短语，在 `statement` 里逐字找得到；含中日韩文字时不超过 8 个字，否则不超过 3 个词。找不到或超长的丢掉，这条批语没有题。
  - `key_terms`：0 到 2 个重点词，每个不超过 40 个码点，必须能按规则 `key-term-match-v1`（10.7）在 `statement` 里标出。库里只存词，不存位置。
  - `evidence`：依据，这一段里 1 到 2 处原文，按顺序；每处是连续的一段（一句，或一句里承载要点的部分），不超过 300 个码点，由模型逐字摘录、程序在段里定位（10.3），记为一条 `sentence` 依据：`unit_id` 与 UTF-8 半开字节范围。重叠或相连的合成一条。没有依据留下的，这一段没有批语。图注的批语另有一条 `block` 依据，指它自己的图表。
  - `relations`：0 到 3 条，每条是 `word` 与 `targets`。`word` 只能是 `see`（见）、`follows`（承接）、`based_on`（依据）、`explains`（解释）、`sums_up`（总结）、`extends`（引申自）。`see` 的 `targets` 是这一节里的图表的片段编号（6.5 的 `figure_groups` 的对象），至多 3 件，由分节的调用给出；其余的 `targets` 是 1 到 5 条别的批语的 `number`，由全篇的调用给出。指向不存在的、指向自己的、`see` 指向批语的，整条丢掉。
  - `primary`：是不是全篇主干，全篇 3 到 5 条；由全篇的调用给出。
  - `basis`：主干批语的第一条依据，由程序取，不由模型给。
  - `section_id`：它所在的章节，由程序按段的位置从文档结构取得；全文没有任何带标题的章节时为 null。
- **节旨** `sections`：每个带标题的章节一项，`section_id`、`statement`（一句，“这一节在全文里确立了什么”：它对全文论证的作用，不写收率、用量、条件这类细节；长度同批语）与 `label`（题，规则同批语）。全文没有章节标题时只有一项，`section_id` 为 null。为空或超长的，这一节没有节旨。
- **提要** `digest`：
  - `summary`：两三句，写研究对象、做法、结论；不超过 400 个码点；不能为空。0 到 2 个重点词。`units`：它所依据的段，0 到 6 个。
  - `keywords`：2026-11-30 起恒为空列表，模型不写关键词；关键词只用作者列的，读取时从全文取（10.7）。2026-11-29 写下的文件里可能有机器写的关键词，读取不用。版本 4 更早的文件没有这一项，按空列表读。
  - `limits`：0 到 5 条，每条 `text`（不超过 200 个码点）与 `units`（作者写出它的段，至少一个）。只写作者自己写出的局限与未决之处（ADR 0073），不写模型的推断、比较与批评；作者没有写就是空列表。`units` 为空的丢掉，计入 `dropped.limits`。Owner 2026-11-30：“咱们的 概览 脉络等内容中还是不要出现默认自主判断出来的内容比较好，比如主观局限性……所有的信息还是都要来源于文章自身比较好，不要出现让AI主观臆断的内容”；2026-11-29 改为机器评判的写法这一天撤销。
  - `advice`：2026-11-29 起不再写（Owner 去掉了精读建议）。文件结构不变：新写的文件里 `text`、`not_given` 都为 null，`units`、`key_terms`、`places` 为空；读取照旧给出这一项，网页不显示。之前写的文件里的精读建议留在文件里，不再显示。
- **关键数据** `data`：0 到 8 行，每行 `quantity`（不超过 60 个码点；写清是什么的量，带上它所属的对象，如“C1 的光电转换效率”，不能只是数值；与 `value` 相同的，这一行丢掉）、`value`（带单位，不超过 60 个码点）、`source`（一个段的单元编号，或一张表的片段编号）。`value` 里的每个数字都要在 `source` 的文字里找到并且前后不连着别的数字，否则这一行丢掉。
- 丢掉了多少，按项记入步骤输出与阅读层文件的 `dropped`：`unanswered`（所在的一份两次都没有合格回答，或回答漏了它）、`points`（批语超长或没有依据留下，整条丢掉）、`evidence`、`key_terms`、`kinds`、`labels`、`reasons`、`see`、`sections`、`relations`、`primary`、`digest_units`、`data`、`places`、`limits`。
- 题在批语里“逐字找得到”：连续空白算一个、拉丁字母不分大小写，其余逐字。
- 文件里 `sections` 只存留下的节旨；`basis` 照存（主干为第一条依据，其余为 null）。一份文件至多 2,000 条批语（`LAYERS_POINTS_MAX`；长文档不做阅读层）。

### 10.3 作为建档的一步

- 建档的步骤见 6.5。`layers` 只在主 PDF 上执行，排在 `render` 之后、`metadata` 之前；它只写原文语言的版本，译文语言的版本在 `translate` 一步里写（10.5，[ADR 0074](../decisions/0074-archive-steps-own-their-format-problems.md) 第 5 节）。
- **输入**：这篇文献当前的校订稿内容版本与阅读层文件的版本。上次完成时都相同，这一步跳过。本决定之前记下的输入键另含译文语言与当前内容版本的译文文件；按当前的这两项算出相同时，它照样算相同，这一步跳过并改记新键。`from_step` 取 `layers` 时强制重做，并使 `translate` 重做 10.5 的部分（全文的译文照旧）。提示词版本和模型的变化不触发重做。
- **模型**沿用翻译一步的选择，不新增配置键。提示词是固定的核心，带版本号，没有按资料类型的补丁（ADR 0061 第 5 节第 5 条）。写法的规则见 ADR 0073 第 2 节，写进分节的提示词。
- **分节的调用**（`reading-layers-section-v7`），一节一次，各节并行：
  - 送出：题名；文献主语言（按 9.3 同一顺序确定：书目语言字段优先，没有时看可译单元占多数的文字，能识别出具体语言时给出 `Document language:`）；摘要（文档结构里摘要一节的各段，作背景；没有时为空）；全文的目录，各章节标题前写 `sN`，这一节前加 `▶`；这一节的各段，每段一行 `[pN] 段落|列表项|图注`，其下是这一段的原文，不分句、不编号；这一节的图表，每件一行 `[fN] figure|scheme|table: 图注`。`pN`、`fN`、`sN` 在全篇里唯一。原文版本一律用文献主语言写，不因个别段落（如中文论文末尾的英文摘要）改用别的语言。
  - 回答：`{section: {statement, label}, units: [{id, kind, statement, reason, label, evidence, key_terms, see}]}`，每段恰好一项、按顺序；`evidence` 是 1 到 2 段从这一段原文里逐字摘出的文字，`see` 是 `fN` 的列表。没有批语的段 `statement` 为空字符串。
  - 一节超过 40 段或 12,000 个码点时分成几份，每份段数大致相等，各份并行；这一节的节旨另用一次调用，只送这一节各段的批语与文献主语言（`reading-layers-section-v7` 的“节旨”写法）。
- 分节调用与节旨调用的输入是纯文本；目录各标题按级别相对最高一级缩进。摘要取角色为 `abstract` 的段，没有时取标题为 Abstract、Summary、摘要、要旨、초록 的那一节的段。一份的输入首行之后写 `This is part i of n of this section: paragraphs pA to pB.`，这时回答的节旨留空。
- 分节回答的核对：每处摘录只在它的段里找。先逐字找；找不到时两边去掉空白、TeX 记号（`$`、命令、花括号、`^`、`_`、`~`）与引用号（只含数字、逗号与连接号的 `$^{…}$`、`[…]`、`<sup>…</sup>`），破折号与引号写法统一，按 NFKC 规范化、不分大小写后再找，并记下每个字回到原文的位置；再找一遍时 TeX 的符号命令按它显示的字符算（`\circ` 为 °，`\alpha` 等希腊字母、`\times`、`\pm`、`\rightarrow`、`\cdot`、`\leq`、`\geq`、`\infty`、`\equiv`、`\approx` 为各自的符号，`\%` 为 %），KaTeX 显示的 `∘` 与 `∗` 算作 ° 与 `*`。服务端不引入 KaTeX，这张符号表代替公式渲染。仍找不到时，接受与原文只差一两个字符（规范化后的编辑距离不超过 2）、在段里唯一的一处；规范化后不足 12 个字符的摘录不这样放宽。找到的位置落在行内公式中间时扩到整个公式。找到不止一处的、超过 300 个码点的、空的、第 3 处起的丢掉，计入 `dropped.evidence`；余下的按位置排好，重叠或之间只有空白的合成一条，另加图注自己的图表一条。实现在服务端 `layers/locate.ts`。`see` 只认这一节的图表、不认图注自己的那件，重复的与第 4 件起丢掉。
- **全篇的调用**（`reading-layers-v5`），在各节之后一次：
  - 送出：题名；摘要；按章节排出各节的 `sN`、标题与节旨，其下每段一行 `[pN] 批语`；图表各一行 `[fN]` 与图注。不送全文。
  - 回答：`{digest: {summary, limits}, primary: [pN…], relations: [{from: pN, word, targets: [pN…]}], data: [{quantity, value, source}]}`；`source` 写 `pN` 或表的 `fN`。
- **核对**全部由程序做，不改写模型写的文字（ADR 0073 第 7 节）：短编号存在；依据按上面的规则定位；长度、题与重点词按 10.2 的规则；关系与主干指向存在的批语；`data` 的数字在出处里逐字找得到。不过的那一项丢掉，计入 `dropped`。
- **重试**：每次调用的回答先按固定的 schema 检查。不合法或失败的再请求一次；远端可重试失败（5xx、429、连接中断、超时、服务端或限流类流式错误）重发前先退避（有 Retry-After 按它至多 60 s，否则随机 15–30 s，只停这一份、不占模型名额），不可重试或不合法回答不等；被输出上限截断的，分节调用把这一份对半拆开再请求，全篇调用再请求一次。分节调用两次都不合法的，这一份的段没有批语；全篇调用两次都不合法的，这一步失败。
  - “不合法”：不是所要的结构，或回答里认得出的段不到这一份的一半。
  - 对半拆开的两半各作一份请求（各有一次重试），再被截断的继续对半拆，直到一段；一段被截断再请求一次。拆开过的节与本来就分份的节一样，节旨另用一次调用（两次不合格时这一节没有节旨，计入 `sections`）。
  - 主干：不是批语的段号与重复的丢掉，多于 5 条时按号数留前 5 条。关系：`see` 算在每段 3 条之内，全篇的关系填满为止；`word` 不在五种里（`see` 不由全篇给出）、`from` 或任一目标不是批语、指向自己、目标重复或超过 5 个的，整条丢掉。
- **结果**：有批语的段不少于可批的段的三分之二，主干不少于 3 条，`summary` 不为空：`done`，写出文件并登记。否则 `failed`，原因 `layers-incomplete`（带可批的段数、有批语的段数、主干数、`summary` 是否为空）；模型不可用为 `layers-unavailable`。失败时不发布阅读层。
  - 各节写完后有批语的段已不足三分之二时，不再做全篇的调用，直接 `layers-incomplete`。
  - 没有配置模型，或分节调用一次合乎 schema 的回答也没有得到（请求失败与不合 schema 的回答在模型层同为失败），为 `layers-unavailable`；各节有了回答而全篇调用两次都不合格，为 `layers-incomplete`。
  - 回执 `output.layers`：完成时 `{status, reason, redone, annotatable, points, sections, primary, dropped, sha256}`（`redone` 为 `all`，或这一内容版本已有当前文件版本的完整阅读层、照样保留时为 `none`；译文部分的回执在 `translate` 一步，10.5），失败时另有 `annotated`、`summary_missing` 与 `missing_annotatable`（按 `unanswered`、`empty`、`overlong`、`no_evidence` 分列缺批语的可批段计数及前 50 段的 `{unit_id, short, section_id, reason}`，使 `annotated` 与各项计数之和严格等于 `annotatable`）；`stats` 记 `pages`、`units`（段数）、`annotatable`、`sections`、`figures`、`body_code_points` 与 `requested`。
- **失败不挡全文**：这一步失败不中断后面的步骤，产生的问题不影响文献是否就绪，与翻译一步相同。问题进入需处理；重做时（6.8）重做这一步。
- **用量**：各次调用的调用数与 token 记入这一步的尝试记录；用量估算多出 `layers` 一项。它与其他步骤共用全进程的模型名额，不另加名额。
- 实现时定下的细节：
  - 数据一行的 `quantity` 与 `value` 按同样的比法相同时丢掉，计入 `dropped.data`。
  - 回答里仍带的 `advice` 不用：新写的文件里它总是空的（10.2）。

### 10.4 存放

- 一份阅读层是一个不可变的文件，放进 ArtifactStore，与译文的做法相同（9.4）；库里只登记它的身份。
- 文件内容：`schema_version`（4）、写成时的分句规则 `sentence_rule`、文献与主 PDF 的编号、文档版本与结构注释的编号、所依据的校订稿内容版本、`digest`、`sections`、`points`、`data`、`model`、`prompt_version`、丢掉的各项计数；有译文部分时另有 `target_language`、所依据的译文文件的 sha256 与 10.5 的各项（按批语与节旨的下标对齐）。
- 登记表 `document_layers`：一行对应文献、主 PDF 与校订稿内容版本的一个组合，记文件的 sha256 与大小、要点数、状态（`complete`、`not-applicable`）、不适用的原因、译文语言与译文文件的 sha256（没有译文部分时为空）与时间。同一组合再次发布时登记换成新的一份。
- 库结构：增补集 `document-layers` 只新建这张登记表，属于[存储 4.4](07-versioned-storage.md#44-只加的结构变化不停服)的普通追加，不停服；正式库执行须经 Owner 同意。
- 阅读层不进全文索引：检索的命中是作者的文字或它的译文，不是机器写的要点。

### 10.5 译文部分

按 [ADR 0074](../decisions/0074-archive-steps-own-their-format-problems.md) 第 5 节，这一部分在 `translate` 一步里、全文译完之后写，只在库的默认语言里写（当场翻译成别的语言时没有这一部分，9.6.1），带着它把阅读层文件再发布一次并更新登记。这一内容版本没有当前文件版本的完整阅读层、全文已经是译文语言（9.3 的 `same-language`）或当前内容版本没有译文时，没有这一部分，阅读层只有文献自己的语言。否则译文语言的版本也逐节从库里的译文直接写、不逐词翻译原文批语，同时锚定原文版本确立的要点与理由（与 ADR 0073 第 5 节的方向不变：仍从库内译文落笔，以防翻译腔并与库内译文用词一致，只是要点以原文版本为准；Owner 2026-12-10 同意）：

- **分节的调用**（`reading-layers-translation-v12`），一节一次，各节并行，在原文语言的各节与全篇调用之后：送出题名、这一节各段在库里的译文（不分句），以及每段原文版本的类别、`statement`、`reason` 与它的依据原文（不分份时一并送本节的原文节旨）；若全文译文文件带有术语表 `glossary`（9.3），按与全文翻译相同的筛选规则（`filterGlossaryForTexts`）只送出在本次输入原文中出现的条目，要求照表统一译名（无术语表时省略）。模型用译文语言为每段写 `statement`、`reason`、`label`、`key_terms`（输入里的每段都已在原文版确立批语，不留空），要求说与原文版本同一个要点和同一个理由、节旨说同一件事，同时仍从这一段的库内译文落笔、用库内译文的词，并从译文里逐字摘出与各条依据对应的文字；为这一节写节旨与题。写法规则与原文版本相同；数字、单位、公式与图表名（“表 3”“图 6”）照这一段库里的译文的写法写，不另换成 TeX 或别的写法。
- **全篇的调用**：送出题名、在本次输入原文中出现的术语表条目（有术语表时）与各节、各段的译文版本批语，模型用译文语言写 `summary`、`limits` 各条的 `text`、`data` 各行的 `quantity`（按原文版本的行序），并把含字母词（公式 `$…$`/`$$…$$` 外有文字词）的 `value` 一并送译：`quantity` 是所测之物的名称（“C1 敏化 DSSC 的光电转换效率”），模型把名称译过去，不写数字、数值、公式或“未提供”一类占位；`value` 只译其中的词（如“above about 300 °C”译为“约 300 °C 以上”、“3.4M samples”译为“3.4M 样本”而非“340 万样本”），数字、符号、单位与公式原样保留；只有数字符号或公式的 `value` 不送译，直接沿用原文。主干、关系与出处沿用原文版本，不另给。
- **核对、补写与完成判定**：批语、理由、题、重点词按 10.2 的规则；依据的摘录按 10.3 的规则在单元译文里定位，找到的换成单元译文里的 UTF-8 字节范围，否则这条依据的译文位置为空。与原文对应项完全相同的回答按缺失算。送译的 `value` 另由程序核对数字与公式（复用数字提取与 9.3 的公式扫描）：数字集合或公式集合与原文不一致、或超长的拒收记为 null，读取时回退原文，单独计入 `dropped.data_values`，不计入缺失也不使译文部分记 `incomplete`。应有集合是：原文版本有批语且库里有全文译文的段、有节旨的节、提要、各条局限与各数据行的 `quantity`（上游全文缺译的段不计入这里的缺失，已由 `translation-incomplete` 报过）。第一轮后缺的项逐项补写，至多两轮（同 9.3 的补译；远端可重试失败重发或进入补写轮前同样先退避，只停该项、不占模型名额）；已写的照常发布。零缺失才算 `done`；两轮后仍缺的记 `incomplete`，原因 `layers-translation-incomplete`（带已写与缺失的数目）作为 `translate` 一步的问题进入需处理，不影响就绪；下次重做（6.8）沿用同一译文文件下已写的条目，只补缺的。
- 段与原文版本一一对应，类别取原文版本的。
- 译文位置绑定译文文件的 sha256。译文重新发布之后，旧的位置不再使用，读取时按“没有确认”处理（10.7），再次建档时 `translate` 只重做这一部分。
- 库里的译文缺译的段，它的译文版本批语为空。
- 实现时定下的细节：
  - 两次调用的输入都是 JSON。分节调用送 `{title, section, original_section_line?, part, glossary?, paragraphs: [{id, kind, text, original_note: {statement, reason}, evidence: [{id, original}]}]}`：`section` 是标题在库里的译文（缺译时用原文），`original_section_line` 在不分份且原文版有节旨时给出，`glossary` 由 `filterGlossaryForTexts` 按本节原文筛选、非空时附带，只送原文版本有批语、库里有译文的段；依据按原文版本的依据编为 `e1`、`e2`…，回答的每段带 `evidence: [{id, quote}]`，按这些编号给译文里的逐字摘录，没有对应的给空字符串；摘录按 10.3 的规则定位，长度上限用译文文字的上限 1,200 个码点（译文可能比原文长），不合并。分份与对半拆开同原文版本，按译文的码点数分；拆开过的节，节旨用译文节旨调用从原文节旨与译文版本的批语写出，只附题名、这一节标题的译文、`Original section line` 与匹配的术语表条目；原文版本有节旨而本节没有可送段落（或分份后没有留下译文批语）时，同样经译文节旨调用传入原文节旨、匹配的术语表条目与本节已有的段译文写出该节译文节旨，不漏译。
  - 全篇调用送 `{title, glossary?, sections: [{heading, line, notes: [{id, note}]}], write}`；`glossary` 按 `title` 与 `write` 中的原文经 `filterGlossaryForTexts` 筛选、非空时附带；`write` 是原文版本的提要、各条局限（`L1`…）、各行数据的 `quantity`（`Q1`…，送给模型时字段名为 `name`，回答也用 `name`，以免读作数量；含字母词的 `value` 一并附 `value` 字段送译，纯数字符号或公式的不送），回答按这些编号逐项写，以保持与原文版本按下标对齐；文件里 `translation.data` 每项记 `{quantity, value}`（早于 v10 的版本 4 文件仍为单字符串或 null，读取时按 `{quantity, value: null}` 兼容解析）。译文的量与这一行的 `value` 相同（比法同 10.3 的细节）、去掉 TeX 命令后没有字母或中日韩文字，或者带着 `value` 里有而原文的量里没有的数字时，记为 null；译文的 `value` 未送译、为空或与原文相同时记为 null，数字集合或公式集合与原文不一致或超长时记为 null 并计入 `dropped.data_values`。
  - 译文版本的重点词是它自己的（在它的批语里按 `key-term-match-v1` 找得到，至多 2 个），不与原文的重点词一一对应。题不合格丢掉时，读取用原文版本的题。
  - 回执是 `translate` 一步的 `output.layers`：`{status: done|incomplete|not-needed, target_language, translation_sha256, points, expected_points, translated_points, missing_points, sections, translated_sections, missing_sections, digest, translated_digest, missing_digest, translated_data_values, translated, missing, repair_rounds, repaired, evidence, aligned, dropped}`，`dropped` 计 `points`、`sections`、`reasons`、`labels`、`key_terms`、`evidence`、`places`、`data_values`（早于 v10 的文件缺 `data_values` 时读作 0）。译文部分已按当前的译文文件完整写成、这次没有重写时只有 `{status: done, target_language}`；没有可写的时为 `{status: not-needed, target_language: null}`。这一步的 `usage` 是全文与这一部分之和。

### 10.6 全文改动之后

- 校订稿有了新的内容版本，旧版本的阅读层仍属于旧版本，不当作新版本的读出。
- 再次建档或重做时，`layers` 整个重做。要点依赖全文，不逐条沿用。
- 人工改字之后不自动建档。此时新版本没有阅读层，读取返回 `stale`（10.7），阅读页说明“全文改过，概览与脉络还没有更新”。
- 阅读层文件的版本不是现行版本（10.2 的版本 4）时同样算 `stale`：不迁移旧文件，不改库结构，下次建档时这一步重做。

### 10.7 读取

读取合同在 HTTP、CLI 与 MCP 上相同；只读已有的内容，不触发建档或模型调用。

- `describe` 的结果多一项 `layers`：`{state, points, target_language, reason}`。`state` 取 `none`、`complete`、`stale`、`not-applicable`；`reason` 在 `not-applicable` 时为 `long-document` 或 `too-short`；`target_language` 在阅读层有译文部分时给出，否则为 null；译文文件被替换后依据的译文位置失效，是读取时的回退（见下），不影响这一项。`stale` 指这一版内容没有阅读层，而这篇文献别的内容版本有。初稿恒为 `none`。
- 新增操作 `layers`（HTTP `/api/v1/query/document-layers`，MCP `document_read` 的 `layers`）。请求 `{document_version_id, part, text, limit, cursor}`：
  - 每条批语都带 `number`、`unit_id`、段号 `paragraph`、`statement`、`reason`、`label`、`key_terms`、`section_id` 与章节标题、`primary`、`kind`、`relations`（指向批语的目标另带它的段号，指向图表的另带类别与段号）。
  - `part: "overview"`：题名；`summary`；`primary`（主干要点，各带 `basis`：原文的那一段或那件图表，以及 `fallback`）；`keywords`：`{source, items}`，`source` 为 `author`（取自结构注释里角色为 `keywords` 的段，一段一个词，去掉“关键词”“Keywords”这一类引导的段）或 null（作者没有列，`items` 为空）；`data`（出处带段号）；`limits`；`advice`（照旧给出，`places` 的去处带章节编号、标题与段号，或图表的类别与段号）；`sections`（按章节分组：章节编号、标题、节旨与它的题，以及这一节的全部批语，不带依据）。一次给全。
  - `part: "outline"`：按批语分页，`limit` 最多 50，默认 20；每页另带这一页涉及的各节的节旨。每条批语带依据：`sentence` 给出 `unit_id`、`segment_ids`、字节范围、段号 `paragraph`、句号 `sentences` 与这几句原文；`block` 给出片段编号、类别与图注。结果的 `evidence` 列出这些依据的证据定位，与 `slice` 的相同，可以照常解析。
  - `text` 取 `original`（默认）、`translation`、`bilingual`，含义同 9.6：
    - `translation`：`statement`、`reason`、`label`、节标题（库里有这一节标题的译文时换成译文，没有时保留原文，不计入 `untranslated`）、节旨、`text`、`quantity`、有译文的 `value` 与去处的文字换成译文，作者的关键词换成那一段在库里的译文，没有译文的保持原文并计入 `untranslated`（`value` 为 null 时回退原文，不计入 `untranslated`）；依据给出译文（有译文位置时是那一段摘录，否则是整个单元的译文并标 `aligned: false`；单元缺译时保持原文）；重点词换成对应词。
    - `bilingual`：两者都给。
    - 结果带 `machine_translation: true` 与 `target_language`。证据定位始终是原文的。
  - 没有译文部分时，后两种取值返回 `translation-unavailable`（HTTP 409）。
- 没有阅读层（`none`、`stale`、`not-applicable`）时，`layers` 操作返回 `layers-unavailable`（HTTP 409），带 `state` 与 `reason`。
- 结果都带 `machine_written: true`、`model` 与 `prompt_version`。
- 导出：`layers` 操作加 `format: "markdown"` 时返回一份 Markdown（`outline` 与 JSON 用同一组 `limit` 与 `cursor`，第一页带题名与提要）：题名、提要、各章节标题与节旨、每段的批语与理由（前写段号）与其下以引用块排出的依据。文首一行写明批语与提要是机器写的。`text` 三种取值同样适用。
- 实现时定下的细节：
  - `overview.sections` 列出有批语或有节旨的每一节，次序取它标题片段的位置（没有标题时取它第一段的位置）；没有节旨的节 `statement` 与 `label` 为 null。`outline` 每页的 `sections` 是这一页的批语所属各节的节旨，形状相同。节标题在 `translation` 下取库里该节标题片段的译文（缺译回退原文，不计入 `untranslated`），在 `bilingual` 下另给 `translation.title`（无译文为 null）；节旨在 `translation` 下换成译文、在 `bilingual` 下另给 `translation: {title, statement, label}`（早于此字段的结果按 `title: null` 兼容读），没有节旨译文的计入 `untranslated`。
  - 作者的关键词按片段取：角色为 `keywords`、不是标题的每个片段一个词，去掉开头的列表记号、引导（“Keywords”“Key words”“Index terms”“关键词”“关键字”“キーワード”“키워드”等，连同它前后的强调记号与冒号）与末尾的分隔号（`;`、`,`、`、`、句号）；什么也不剩的是引导，不算一个词；分类号与文献代码行（PACC、PACS、MSC、JEL、CCS、UDC、CLC、OCIS、DOI、中图分类号、文献标识码、文章编号，以及形如短大写代码前缀加冒号且主体为数字/代码与分隔号的行）不算作者关键词；同一关键词（按空白、大小写与 NFKC 归一）只收一次。`translation` 下作者的词是这一片段在库里的译文按同样规则去掉之后的文字。`keywords` 在 `translation` 下另带 `translated`（每个词都有译文时为 true，没有词时为 false），在 `bilingual` 下另带 `translation`，按下标给各个词的译文，没有的为 null；没有译文的词计入 `untranslated`。早于关键词的结果没有这一项时，contracts 按 `{source: null, items: []}` 读。
  - Markdown 文首依次是机器说明、题名、一行作者的关键词、`## 提要`、`## 数据`、`## 局限`，不另列主干。关键词一行写成 `关键词：词 · 词`，`bilingual` 下另起一行写译文；作者没有列时没有这一行。没有数据或没有局限时那一块不排（阅读体验 3.2）。精读建议不再导出。各节是 `## 标题`（`translation` 下为标题译文，`bilingual` 下有标题译文时写成 `## 原文标题（译文标题）`）与一行 `*节旨：…*`；每条批语一段 `**¶段号** ● 〔类别〕批语 理由`（● 只在主干上），关系写成 `（承接 ¶41；见 图 ¶12）`，图表以它的类别与段号指出。机器说明为“批语与提要由机器写成，不是证据；依据是原文里的句子与图表。”
- 重点词标在哪几个字上，由规则 `key-term-match-v1` 在显示时算出，这条规则只有一份实现，放在 contracts 包里供服务端与网页共用：拉丁文字不分大小写、从词的开头匹配，词尾允许多一个 `s` 或 `es`；中日韩文字逐字匹配。

### 10.8 验证

- 假模型下各一条服务端测试：正常产生并发布（每段一条批语、每节一句、全篇一次）；在段里找不到或不唯一的依据被丢掉、没有依据的段没有批语；一节的回答两次不合法时这一节的段没有批语而其余照存；有批语的段不足三分之二时这一步失败而全文照常就绪、问题进入需处理；一节被截断时对半拆开再请求；长文档与过短的文献记为不适用；题或重点词在批语里找不到的被丢掉；输入没变时跳过；只有译文变了时只重做译文部分。
- 译文部分：译文版本逐节写成、依据的译文摘录找不到时译文位置为空、缺译的段没有译文版本批语；已经是译文语言的文献没有这一部分。
- 读取：`overview`（带节旨）、`outline` 分页、三种 `text`、Markdown 导出各一条；`none`、`stale`、`not-applicable` 各一条；版本 3 的文件读作 `stale` 一条；依据的证据定位能解析回原文一条。
- `key-term-match-v1`：大小写、复数、词中间不匹配、中文逐字各一条。
- 核对的每条规则一条测试（`document-layers-check.test.ts`）。
- 真实文献上的质量、花费与耗时：计划 28 的 09 块，要调用模型的授权。
