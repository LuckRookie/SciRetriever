# 写作 fixture

一份很小的英文稿件：`main.tex`、`refs.bib`、两张图，以及用本机 latexmk 编出来的成稿 `sample.pdf`。内容、作者与曲线都是为测试编的；三条书目是真实论文的公开书目信息。供网页测试的内存写作服务（`apps/web/test/writing-service-fixture.ts`）使用。

`writing-v1.sqlite` 是结构版本 1 的写作库，用升级之前的代码（提交 a7b58edc）生成，供升级测试使用，不再重新生成：一份稿件并过一次、之后有两人各一条改动，另一份从没并过。

`writing-v2.sqlite` 是结构版本 2 的写作库，用升级之前的代码（提交 651f5a10）生成，同样不再重新生成：一份稿件，两人，两条批注，其中一条有回复、一条附了改法。

重新生成成稿：在临时目录里放 `main.tex` 与 `refs.bib`，运行 `latexmk -pdf main.tex`。

[上级目录](../README.md)
