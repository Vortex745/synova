# Synova

本地优先的桌面 AI 智能体应用，基于 Electron + React + TypeScript + SQLite 构建。

## 界面预览

### 对话与受控交互界面
![Synova 对话主界面](docs/assets/preview-chat.png)

### 暗色模式
![Synova 暗色模式](docs/assets/preview-dark.png)

### 模型与扩展设置
![Synova 模型配置](docs/assets/preview-models.png)

## 核心功能

- **多模态对话**：支持流式推理与思考强度切换、图片粘贴/拖拽与原图放大预览、文本/代码附件、超长粘贴折叠及会话级临时 PDF 问答。
- **IM 远程入口**：内置微信扫码与 QQ 官方机器人双通道，支持配对码白名单、系统托盘后台驻留、附件透传、`/new` `/stop` `/status` `/help` 指令及聊天内高危操作审批；IM 与桌面端共用多会话内核并同步历史记录。
- **受控交互式 UI**：将回复中的 `ui` 块编译为安全组件树并流式渲染卡片、指标、表格等交互界面，可按需开关。
- **后台任务与沙箱审批**：主对话默认只读；文件修改与终端命令派发至隔离 Worker 执行，高危操作在聊天内弹出审批卡片确认。
- **分层长期记忆**：沉淀跨会话偏好与专题笔记，结合本地 SQLite FTS5 全文检索，空闲时自动整理。
- **本地知识库（RAG）**：内置 MuPDF 零外部依赖解析 PDF，支持向量检索与重排，并提供本机管理后台用于文档治理与检索调测。
- **多模型与生态扩展**：统一配置 OpenAI Compatible 模型槽位（主模型、向量嵌入、重排、OCR），内置 MCP 服务与 Skills 技能管理。

## 项目架构

![Synova 系统架构](docs/assets/architecture.svg)

- **交互层**：IM 入口（微信 / QQ）、Electron 桌面客户端与本机回环管理后台，覆盖远程消息与审批、桌面对话、受控 UI 渲染及知识库治理。
- **主进程编排层**：由对话与会话核心（`SessionHub` + `RouterLoop`）、任务与沙箱、记忆与知识库三部分组成，统一托管多端会话、权限审批与检索增强。
- **能力与数据层**：对外接入 OpenAI Compatible 模型接口与 MCP / Skills 扩展，对内通过 SQLite、会话日志与 Markdown 完成本地持久化。

## 快速开始

```bash
npm ci
npm run dev
```

启动后在应用内「设置 → 模型」中填入 OpenAI Compatible 接口地址与 API Key 即可使用。构建生产版本运行 `npm run build`。

## 本地开发与检查

Windows CI 使用 Node.js 26 和 Java 25。要运行完整检查，请按 [模型检查说明](formal/README.md) 准备 TLC，并确保终端里的 `bash` 来自 Git for Windows。

- `npm test` 运行自动化测试。
- `npm run ci` 依次检查格式、静态分析、类型与构建、测试和两套 TLC 模型。
- 动效和流式调试面板默认隐藏。在启动开发服务器前设置环境变量 `VITE_SHOW_DEV_TUNERS=true` 即可显示。

## 配置与数据

请在本机配置模型和消息通道，避免将密钥、扫码登录数据或会话文件提交到仓库。启用 IM 前，请确认配对白名单与审批模式。系统密钥存储不可用时，IM 凭据可能仅以可逆编码保存在本地数据库中。
