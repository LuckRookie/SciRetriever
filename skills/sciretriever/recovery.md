# 失败与恢复

中断、出错或隔了一段时间后，先重新读批次状态、进度、待交文件与报告，再决定下一步。确认返回后仍可能在后台处理；文件清单在书目处理中可能增长，不能用第一次清单判断完成。

- 密钥失效（401 `login-failed`，通常是使用者换了固定密码，或删掉服务器上的 `~/.sciretriever/web-key` 后重启生成了新密钥；普通重启不再换密钥）：
  - 若连接配置里记了 SSH 主机：skill 脚本（`upload_files.py`、`import_pdfs.py`、`zotero_import.py`、`connection.py`）会自动用 `scp -o BatchMode=yes` 重新拷一次密钥并重试一次；HTTP 版 MCP 返回 401 时，先运行 `python3 <SKILL_DIR>/scripts/connection.py refresh`（Windows 用 `py -3` 或 `python`）再重试一次。
  - 自动拷贝失败（例如 SSH 需要输入密码）或重试仍为 401 时：立即停止，不要反复试错；把脚本给出的那一条 `scp` 拷贝命令交给使用者自己运行一次。
  - 与服务在同一台电脑（未记 SSH）时：立即停止，请使用者确认 `connection.json` 里的 `key_file` 指向正在运行的文献库的 `~/.sciretriever/web-key`，必要时重新运行 `connection.py setup`（见安装说明 `<地址>/agent/install.md`）。批次不属于某一次连接，换了密钥照样能续做。
- 失败次数太多被锁定（429 `login-rate-limited`）：等 1 分钟再试，不要反复重试。
- 408、429：按服务端等待提示重试；没有提示时有限退避。同一文件的重试失败要记录并继续其他文件，不能无限循环。
- 上传中断或单个文件失败：按 [import.md](import.md) 重跑脚本，它重新读取待交清单。摘要冲突只报告，不替换已有主 PDF。
- 同一序号的数据冲突：不要换内容重发；核对原始分段与服务端状态，再按接口说明处理。
- 磁盘空间不足、后台入库失败或其他持续错误：保留批次编号与稳定错误码，告诉使用者已完成和未完成的部分，不盲目重建批次或重复写入。

完整错误码、状态转换与上限查文献库自己的 `GET <地址>/api/v1/intake/instructions`，不以这里的概括替代接口说明。
