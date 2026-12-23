# 编译

把一份稿件编译成 PDF，从日志里读出问题，并在源码与 PDF 之间对应位置。稿件里的 LaTeX 一律当作不可信的输入，只在隔离环境里运行。本目录不碰写作数据库，何时编译、同时几份由调用方决定。

## 内容入口

- [index.ts](index.ts)：`createWritingCompiler()`，给出 `probe`、`compile`、`toPdf`、`toSource`、`releaseOld`；编译的命令、产物的发布与页数。
- [sandbox.ts](sandbox.ts)：`runInSandbox`，隔离环境与各项上限。编译和 SyncTeX 都经过它。
- [engine.ts](engine.ts)：没有指定引擎时，从稿件看出该用哪一个；会跟进稿件自己的 `.tex`、`.cls` 与 `.sty`。
- [log.ts](log.ts)：读 TeX、BibTeX 与 Biber 的日志，得到问题、文件与行号。
- [explain.ts](explain.ts)：常见错误的中文说明，一条规则一句话；没有把握的不写。
- [synctex.ts](synctex.ts)：源码一行到 PDF 的框、PDF 一点到源码一行。
- [paths.ts](paths.ts)：TeX 写的文件名换算成稿件内路径。

## 一次编译

1. 稿件写到编译目录的 `source/`：文本写成文件，附件是原文件的硬链接，所以两者须在同一个磁盘。隔离环境里它是只读的。
2. 隔离环境把 `source/` 复制到自己的内存目录 `/w`，再放回上次成功留下的中间文件 `state.tar`（不覆盖稿件），然后运行 latexmk。
3. 日志、PDF、SyncTeX、`.bbl` 与新的中间文件各经一个文件描述符送出，各有上限。本进程不打开隔离环境里的任何文件名，链接与改名因此影响不到外面。
4. 成功时发布为 `<compile_id>.pdf`、`.synctex.gz`、`.bbl`，并换掉 `state.tar`；失败、超时与取消都不动它们。

中间文件只取自成功的编译：latexmk 对上次失败的书目不会重跑，半截的 `.aux` 也会让下一次报错。旧的中间文件自己出错时（例如 `.toc` 里还有已删掉的命令），去掉它从头再编译一次，时限合在一起算。

## 日志

- `max_print_line` 设为 10000，日志因此不在 79 列折行，不必猜哪几行该接起来；设得更大 BibTeX 会拒绝启动。
- 有错误时不报未定义的引用与标签：latexmk 停在错误处，还没有运行到能判断它们的那一遍。
- `Underfull`、“需要再编译一次”和汇总性的警告不报。

[服务端源码地图](../../README.md)
