# 写作 fixture

一份很小的英文稿件：`main.tex`、`refs.bib`、两张图，以及用本机 latexmk 编出来的成稿 `sample.pdf`。内容、作者与曲线都是为测试编的；三条书目是真实论文的公开书目信息。供网页测试的内存写作服务（`apps/web/test/writing-service-fixture.ts`）使用。

重新生成成稿：在临时目录里放 `main.tex` 与 `refs.bib`，运行 `latexmk -pdf main.tex`。

[上级目录](../README.md)
