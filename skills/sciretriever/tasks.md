# 任务、加工与翻译

加文献、获取 PDF、解析全文、加工、翻译、识别书目都在后台以任务运行。发起用 `add`、`get`、`process`、`discover`，它们只返回任务编号，不代表完成。按编号跟进，不因等待而重复提交。`create_task` 在按需取用的 `tasks` 一类，加工与翻译的工具在 `processing` 一类（只读用 `call_readonly_tool`，写入/联网用 `call_write_tool`，见 [SKILL.md](SKILL.md) 的约定）。

## 看任务与控制任务

用 `jobs`。不带参数列出正在进行的和最近的；`job` 写编号，给出进度、每篇的结果，没成的按原因合在一起并写明下一步；没列完时照它给的 `more` 接着看。

- **向人说明**：用文献标题，不用编号；每篇说清为什么没成、建议怎么办。说清做成几篇、没成几篇，不要只报“做了几篇”。
- **给人看**：按需的 `shared_view_show({target: {kind: "address", address: "/?view=task&task=<任务编号>"}, note})` 打开网页的任务页。
- **控制**：`do` 写 `pause`、`cancel`、`resume` 或 `retry`，返回的是做完之后的状态。`resume` 接着做没做完的，`retry` 重做没成的；两者都会再次联网或调用模型，先问使用者。`cancel` 之后不能再继续或重试，取消前先问并说明这一点。加文献的任务只能取消，已经加进来的留着。
- 解析全文出问题的步骤跳过并记进“需处理”，任务接着做下一篇。“需处理”的条目按 [use.md](use.md#获取-pdf-与解析全文) 用 `archive_manage`（`reading` 一类，经 `call_write_tool` 调用）的 `resolve` 重做或忽略。

## 取不到 PDF 之后

获取 PDF 的任务结束后有篇目没拿到时，不要反复提交，按下面几条交给使用者决定：

1. **说明原因**：`jobs` 写明每篇为什么没拿到，以及哪个来源没有配置、凭据无效或没有全文权限；后几种要使用者到设置里处理。要逐个来源细看时，用按需的 `inspect_task` 读 `acquisition_traces`。
2. **列出还缺 PDF 的篇目**：`search_library`（`reading` 一类，经 `call_readonly_tool` 调用）的 `query.has_primary_pdf: false` 列出没有主 PDF 的；`query.needs_manual_pdf: true` 只列自动来源都试过、仍没拿到的。把篇数和标题告诉使用者，需要时用按需的 `shared_view_show` 把这个查询指给他看。
3. **使用者手里有 PDF**：按 [import.md](import.md#给库里已有的文献补-pdf) 补交。
4. **来源要登录或验证**：获取记录里写着要登录、二次验证或人机验证时，请使用者先在网页的受控浏览器里登录好，再对这几篇用一次 `get`（点名即重试，已试完的也会再试）。

## 加工

加工是在解析好全文的文献上运行一个算子（调用模型），得到带依据的结果。用 `process`：不写 `operator` 就列出有哪些算子、`inputs` 怎样写；写了先给估算和确认码，使用者同意后带上确认码再调用。

- **先看有没有**：`read` 的 `part: "results"` 列出一篇已有的结果。同样的要求已经做过的，`process` 会直接用，不再花钱。
- **记录提取的字段**先和使用者商量好再估算：字段变了就是另一次加工。
- 向使用者转述时说明是模型生成的；引用用原文，不引用结果里的话。
- 过期的结果、快照、导出与核对依据用 `processing` 一类的按需工具（`processor_query`、`processor_runs`、`snapshot_create`）。

## 翻译

用 `get` 的 `what: "translation"`，`language` 不写就是文献库设的译文语言；要先有校对过的全文。做完后用 `read` 的 `as: "translation"` 读，说明是机器翻译；要使用者看时用 `show` 指到这篇文献。
