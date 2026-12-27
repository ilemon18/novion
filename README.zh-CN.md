<p align="center">
  <img src="docs/logo.png" width="110" alt="Novion" />
</p>

<h1 align="center">Novion</h1>

<p align="center">
  适用于 macOS 和 Windows 的本地优先笔记应用，离线也能写。
</p>

<p align="center">
  <a href="README.md">English</a> · <b>简体中文</b>
</p>

<p align="center">
  <a href="https://github.com/ilemon18/novion/releases">下载</a> · <a href="docs/development.md">开发与构建</a>
</p>

<p align="center">
  <img src="docs/screenshots/preview.zh-CN.png" alt="Novion 亚麻色主题下的田野笔记与文档标签页" />
</p>

## 写作与整理

- **专注写作** · 输入 `/` 插入清单、表格、代码块或公式。打开专注模式，收起两侧面板。
- **随手查找** · 用文件夹和标签页整理笔记，通过全文搜索、大纲和反向链接回到上下文。
- **按喜好排版** · Paper、Linen、Sage、Slate 四套配色均支持浅色与深色，可分别设置界面、标题和正文字体。
- **掌握自己的数据** · 无需账号。笔记以 JSON 文件保存在本地，支持版本历史、完整备份和带附件的 Markdown 或 HTML 导出。

全文搜索 `⌘K` · 命令面板 `⌘⇧P` · 专注模式 `⌘⇧F`（Windows 用 `Ctrl` 代替 `⌘`）

### 查找和对照笔记

- 在全文搜索中输入 `xiangmu` 或 `xmjh` 可以找到「项目计划」。最近搜索仅在当前工作区会话中保留，最多五条。
- 大纲可以按标题筛选。展开笔记末尾的「未链接的提及」，查看正文包含此标题、但尚未链接到本篇的其他笔记，最多显示 40 篇。
- 开启文档标签页并打开两篇笔记后，点击标签栏右侧的分屏按钮。当前笔记在左，最近使用的另一篇在右。点击任意一侧切换操作对象，打开第三篇会退出分屏。

## 同步与共享

- **iCloud 云盘** · 在多台 Mac 之间同步工作区。
- **[Notion](docs/notion.md)** · 手动或在应用运行时定期推送。以 Novion 为准，Notion 中的修改不会同步回来。
- **[局域网共享](docs/sharing.md)** · 配对后，另一台电脑可直接编辑主机上的工作区。文件保留在主机上。

## AI 助手

配置模型后，在侧栏「工作区操作」选择问答、跨笔记总结或关联建议，补充主题后发送。点击回答中的引用或「已读取笔记」可打开原文。请核对引用是否支持结论。修改笔记仍需逐项确认。模型服务商可能会收到笔记内容。也可启用仅监听本机的 [MCP 服务](docs/mcp.md)，让其他 AI 客户端访问工作区。
