# GPUI 迁移技术报告

更新时间：2026-12-23

## 目标与迁移边界

本报告按“用 Rust + GPUI 替换 Electron/React 桌面壳，并尽量保留现有产品行为与数据”的目标整理。GPUI 不是 React 的直接替代品，因此迁移涉及 UI 组件、状态管理、窗口系统和 IPC 的重做。项目目前的模型运行时依赖 Pi Coding Agent、pi-subagents 与 TypeScript 扩展，迁移到 Rust 时没有已确认的等价实现。本报告将它们视为独立的 Agent 运行时边界，需在迁移立项时决定保留 Node sidecar，或替换为 Rust 实现。

## 项目概况

- 桌面壳：Electron 40，electron-vite 构建。
- UI：React 19、TypeScript、Zustand、Tailwind CSS 4。聊天、后台管理、记忆卡和自定义交互控件在渲染进程。
- 主进程：TypeScript，持有模型 Router、Worker、RAG 管线、记忆整理和窗口生命周期。
- 数据：SQLite（Drizzle 查询与 schema 描述），另有 Pi Agent 会话 JSONL 和记忆文件。
- IPC：`src/shared/protocol.ts` 定义通道与 payload。preload 通过 `contextBridge` 暴露窄 API。请求使用 invoke/response，流式更新使用独立事件通道。
- 质量资产：Vitest 单元/属性测试，`formal/` 中 RouterLoop 与 RouterLifecycle 的 TLA+ 模型，真机 CDP 探针记录在 HANDOFF。

## 运行架构

```text
React Renderer
  ├─ App / chat timeline / sidebar / admin / memory card
  ├─ Zustand stores
  └─ window.api (preload API)
          │ Electron IPC invoke + events
Preload (typed bridge)
          │
Electron Main
  ├─ Window/bootstrap + IPC validation
  ├─ Chat Router (Pi Agent session, tools, streaming)
  ├─ Task Dispatcher → Worker sessions
  ├─ RAG import/retrieval/answer
  ├─ Memory consolidation
  └─ SQLite settings/tasks/RAG metadata
          ├─ Pi Agent JSONL sessions
          └─ userData files / Worker workspaces
```

GPUI 目标形态建议把 Renderer、Zustand 和 preload 合并成一个 Rust UI 层，由 Rust 应用服务直接调用领域服务。IPC 通道可转为 Rust trait/消息接口，但应保留消息语义、事件顺序和背压策略。若 Node Agent Runtime 暂时保留，则建议将其放在明确的 sidecar 边界，通过本地 IPC 继续提供 Router/Worker API，而不要让 GPUI UI 直接依赖 Electron preload 概念。

## 模块清单

### Electron 启动与窗口

`src/main/index.ts` 在应用 ready 后打开数据库、播种 Pi provider 配置、注册 Chat/RAG/Memory IPC，再创建主窗口。Windows 使用隐藏标题栏和 title bar overlay，窗口在 `ready-to-show` 后显示。页面加载完成时补发启动期缓冲的部分事件。外链交给系统浏览器，窗口关闭行为按 macOS 与其他平台区分。

迁移关注点：GPUI 接管窗口创建、标题栏、平台差异、启动顺序和应用退出策略。启动顺序有依赖，provider seed 必须先于 Router 创建。窗口重建或前端重载不能被误当作进程重启。

### IPC schema 与共享协议

`src/shared/protocol.ts` 是目前的跨进程契约中心，覆盖 Chat、Task、RAG、Memory、Window 的请求、状态与事件类型。`src/main/ipc-schemas.ts` 使用 Zod 在外部输入入口校验。preload `src/preload/index.ts` 只暴露命名 API 和退订函数，不把 `ipcRenderer` 直接交给 UI。

迁移关注点：把协议类型迁移为 Rust enum/struct，外部 payload 入口校验一次，再向内传递强类型值。高频内容 delta、thinking、低频工具生命周期、任务状态和持久化查询目前分通道，合并成单一事件流会改变节奏和更新成本。

主要事件包括 `chat:chunk`（文本 delta 与终态）、`chat:thinking`（思考块）、`chat:stream`（工具 start/end）、`chat:task-activity`（有界实时活动摘要）、`chat:task-event`（任务状态）、`chat:compaction`、`chat:history`、`chat:context`、`chat:notice` 与 `rag:import-event`、`memory:event`。

### Chat Router 与 Pi Agent

`src/main/chat/router.ts` 是主 Agent 适配层，负责创建/恢复 Pi Session、发送用户输入、停止/重生成、思考档位、上下文状态、事件转发和扩展装配。`router-slot.ts` 管理延迟创建、复用、释放与重建。`chat/ipc.ts` 负责 IPC 编排，并连接任务 Dispatcher、RAG 检索和 ACP 熔断器。

Router 模式默认 real，测试或离线验收可用 fake。Router 使用 Pi 会话文件持久化对话，当前 session ID 另存 SQLite setting 作为启动恢复依据。当前思考档位也持久化在 settings。模型配置来自 Pi provider 配置与应用设置。

扩展包括 MCP 配置与连接、Pi Subagents（仅 Worker）、Billion Context Pi（仅 real Router，负责上下文压缩接入）。MCP 配置在 Router 扩展侧生效。ACP 有 breaker，失败后下一个会话跳过扩展并使用 Pi 内置压缩，冷却后重试。

迁移关注点：Router 是外部运行时适配器，建议先保留清晰的 `AgentRuntime` 接口，拆开 UI 与 Pi SDK。Rust 重写前要核对 Pi Session 格式、工具调用生命周期、流式增量、thinking、压缩 hook、MCP 和扩展隔离能力。仅重写 UI 不要求迁移 JSONL 数据。

### Worker 与任务

`src/main/tasks/dispatcher.ts` 同步创建 queued 任务并马上返回 taskId，之后异步运行 Worker。Worker 使用隔离 Session 和 `userData/workspace/<taskId>` 工作目录。Worker 内可使用 subagent，Router 本身不直接挂 subagent。Worker 的工具活动以单行、有界的预览事件发给 UI，完整执行细节保留在 Worker session。

任务状态写入 SQLite `tasks` 表。Dispatcher 是运行期单一写者。`running` 与 `queued` 在进程重启后标记 `interrupted`，因为 Worker 不跨进程存活。完成或失败报告会注入 Router；中止任务不注入。任务终态通过 finalized 集合保证一次性落账。

迁移关注点：保持 Router 与 Worker 分层、异步派发、Abort 语义、单任务活动序号、任务报告回注顺序及重启恢复行为。当前 workspace 是 Worker cwd，不是文件系统沙箱；报告路径校验只覆盖任务目录，已有 ADR 记录了绝对路径写出边界。

### SQLite 与持久化

`src/main/db.ts`、`db/client.ts`、`node-sqlite-driver.ts`、`schema.ts` 管理 app.db。表包括：

- `settings`：键值设置，含当前会话 ID、模型/思考档位相关项、记忆卡位置状态、ACP breaker 等。
- `tasks`：任务 ID、标题、状态、报告和时间戳。
- `rag_documents`：文档元信息、状态、切块版本和格式问题。
- `rag_passages`：文档段落内容及序号/标题。
- `rag_embeddings`：段落向量、模型、维度和二进制向量。
- `rag_imports`：导入任务状态、阶段和消息。

Schema 文件提供类型和查询构建支持，运行时建表使用幂等建表逻辑，老库无需按 Drizzle migration 自动迁移即可继续读写。Agent 会话和记忆主体不在 SQLite：会话在 `userData/pi-agent`，记忆在同一 Agent 目录下的文件，Worker 会话分目录落盘。

迁移关注点：先定义 Rust 存储接口并原样读取既有 SQLite。保持表、状态字符串、向量二进制格式和旧库兼容。Pi JSONL 与记忆文件要作为独立持久化格式处理，避免把“数据库迁移完成”误认为完整数据迁移。

### RAG 知识库

`src/main/rag/` 包含配置、认证、导入、PDF 文本提取、切块、向量化、检索、答案生成、存储、Pi seed 和 IPC。主要路径为后台登录 → 选择 PDF → 导入队列 → 文本提取（PyMuPDF Python helper）→ chunk → embedding → SQLite 文档/段落/向量写入 → 查询时 embedding、候选检索/重排 → 生成回答。

RAG 设置管理后台使用 token 认证；检索工具也供 Router 查询知识。SiliconFlow client 同时提供 embedding/重排和回答模型能力。导入状态通过事件发出，文档元数据和导入记录落库。当前后台没有导入历史列表 UI，`rag_imports` 已记录但尚未展示。

迁移关注点：保留 Python helper 的启动与错误语义、模型 API 请求形状、分段版本重切、向量量化格式、检索候选数/预算和失败回落顺序。若改 Rust PDF 提取或向量实现，需要用现有属性测试数据验证结果等价。

### Memory 整理

`src/main/memory/consolidator.ts` 读取 Agent 会话新内容并调用模型整理记忆文件；`memory/ipc.ts` 管理 idle/summarizing/error 状态、手动运行、启动时静默运行和 Router 空闲时重建。用户可固定记忆卡，并持久化卡片位置和尺寸。记忆文件及更新时间元数据在 Agent 目录，pin/position 在 SQLite。

迁移关注点：整理互斥、无新增内容短路、失败状态、事件与全量状态查询的关系，以及成功后仅在 Router 空闲时重建。拖动与缩放位置尺寸的合并规则要保留。

### React Renderer 与 UI 状态

`src/renderer/src/App.tsx` 汇总订阅事件、选择视图、呈现 Sidebar、聊天时间线或 AdminView，并处理首屏历史未加载时避免空会话闪现。`stores/chat-store.ts` 聚合消息按 ID 存储、timeline refs、流式更新、任务行、thinking、compaction、会话列表/切换、notice、context、awaiting reply 等状态。`rag-store.ts` 与 `memory-store.ts` 分别管理后台知识库视图/导入事件和记忆卡状态。

组件按职责分组：

- `components/chat/`：输入框、空会话英雄区、消息行/任务行、长按菜单、Markdown 展示。
- `components/agents/`：消息内容、工具结果、思考内容、加载态、上下文进度、滚动容器和代码块。
- `components/layout/`：会话侧栏、导航和会话搜索。
- `components/admin/`：RAG 登录、文档管理及检索验证界面。
- `components/memory/`：记忆入口与可固定、拖动、缩放的记忆卡。
- `components/motion/` 与 `lib/`：控件、手势、浮层、滚动跟随、FLIP 动画、层级和触摸行为。

迁移关注点：GPUI 中重做 widget tree、焦点/输入法、可访问性、键盘行为、拖动缩放、窗口装饰、滚动锚定和流式更新。长会话目前全量挂载 Markdown 行，虚拟化是 HANDOFF 记录的 UI 性能上限。不可只照搬静态页面，需要逐项保留交互时序。

## 隐式状态机清单

这些状态机分散在局部变量、Store、数据库行和事件协议里。迁移前应把状态与转移整理为显式 Rust enum/transition 函数，避免用多个 bool 拼出非法组合。

| 状态机 | 状态/转移摘要 | 当前承载处 |
|---|---|---|
| 应用窗口生命周期 | app ready → 初始化依赖 → 窗口创建/加载 → ready-to-show → 显示；窗口关闭后按平台退出或等待 activate 重开 | `main/index.ts` |
| Renderer 就绪与事件补发 | renderer 未就绪时 notice/task/compaction 有界缓冲；页面加载完成 flush 后转为直发；task activity 未就绪时丢弃 | `chat/ipc.ts` |
| Router slot | empty → creating promise → ready；release/dispose 后重新创建；并发 ensure 共享创建 promise | `router-slot.ts` |
| Router 会话目标 | default resume current → new session 或 resume 指定 ID；创建成功后 current ID 落 settings | `chat/ipc.ts`、`router.ts` |
| Chat 回合 | idle → awaiting response → streaming → done/error/aborted；发送、stop、regenerate 和 session switch 之间有忙碌约束 | `router.ts`、`chat-store.ts` |
| 文本流行 | 新 assistant 行 → chunk 增量追加 → done/error/aborted 终态；高频 delta 单独合批 | `protocol.ts`、`chat-store.ts` |
| Thinking 块 | start → 多个 delta → end；按稳定 key 与锚点消息绑定 | `router.ts`、`chat-store.ts` |
| 工具行 | tool start → tool end（稳定 key），参数不送 UI，只送格式化摘要 | `router.ts`、`protocol.ts` |
| 历史恢复 | 启动等待 history → merge 或 reset → historyLoaded；只有加载完成且 timeline 空才显示空会话布局 | `App.tsx`、`chat-store.ts` |
| 会话切换/新建 | 当前会话 no-op；目标存在则释放旧 Router、恢复指定 session；新建则创建空 session 并 reset timeline | `chat/ipc.ts`、`router-slot.ts` |
| Worker 任务 | queued → running → done/failed/aborted；重启遗留 queued/running → interrupted；finalize 仅一次 | `dispatcher.ts`、`tasks/store.ts` |
| Worker 活动预览 | 每任务 seq 单调增加；渲染层丢弃过期 seq；收到任务终态清除预览 | `dispatcher.ts`、`chat-store.ts` |
| RouterLoop 注入缓冲 | Router 忙碌/压缩时 Worker 报告排队，agent settled 后按到达顺序合并/注入；TLA+ 有模型 | `router.ts`、`formal/RouterLoopBuffering.tla` |
| ACP breaker | closed → 连续失败/加载失败后 open → 冷却期结束 half-open → 成功 closed 或失败 open | `acp-extension.ts`、SQLite settings |
| RAG 导入 | queued → 各处理 stage → done/failed；事件显示进度，SQLite 保存导入及文档结果 | `rag/importer.ts`、`rag/store.ts` |
| RAG 管理登录 | 未认证 → token 有效 → token 校验失败/调用拒绝；后台 API 每次携 token | `rag/auth.ts`、`rag/ipc.ts`、`rag-store.ts` |
| Memory 整理 | idle → summarizing → idle 或 error；启动自动整理只在检测到新内容时运行，手动运行允许无新增短路 | `memory/ipc.ts`、`consolidator.ts` |
| Memory 卡片 | unpinned/ pinned，位置与尺寸持久化；拖动更新位置，缩放更新尺寸，取消 pin 会关闭卡片 | `memory-store.ts`、memory UI |
| Thinking 档位 | low/high/max 产品档位映射 SDK level；设置落库，SDK 按模型能力 clamp，状态回报以实际值校准 UI | `protocol.ts`、`chat/ipc.ts` |
| 会话空态布局 | history 未完成 → 常规加载布局；history 完成且无条目 → EmptyHero；有条目 → timeline/composer | `App.tsx` |

## GPUI 迁移建议

### 先定义边界

建议把产品迁移拆成三层决策：

1. **GPUI UI 壳**：替换 React、CSS、Zustand、Electron Window/preload，迁移窗口和控件行为。
2. **本地应用服务**：决定 SQLite、RAG、Memory、Task Dispatcher 是否同步改写 Rust，还是短期作为服务进程保留。
3. **Agent Runtime**：明确 Pi Coding Agent 与扩展是否继续由 Node 运行。此项是最大的不确定性，影响工具、模型兼容和会话格式。

建议先采用“GPUI UI + 明确的 Rust service traits + 现有 Node Agent Runtime sidecar”做可运行切片，再逐模块替换 sidecar 能力。若目标是彻底移除 Node，需先对 Pi Runtime、ACP、MCP、Worker、PDF helper 和 provider 适配进行可行性验证。

### 推荐迁移顺序

1. **基线与契约**：从 `protocol.ts` 导出事件/请求清单，固定当前 SQLite schema、Pi 文件布局和主要行为探针。将 formal 模型的状态作为设计输入。
2. **GPUI Shell**：窗口、标题栏、主题、Sidebar、视图切换和基础错误提示。先用假服务验证生命周期与键盘/焦点行为。
3. **Chat 最小垂直切片**：加载历史、发送、chunk 流、停止、会话新建/切换、重启恢复。保留独立 thinking/tool/compaction 事件。
4. **任务**：接入异步任务行、活动摘要、interrupt、进程恢复和 Router 回注。
5. **RAG 与管理页**：认证、PDF 导入、后台进度、文档删除、检索验证。
6. **Memory**：整理状态、卡片固定/拖动/缩放、空闲 Router 重建。
7. **运行时替换**：在行为基线和持久化兼容明确后，再评估逐步替换 Node Agent Runtime。

## 风险与未决项

- **Agent Runtime 的 Rust 等价性未确认**：Pi SDK 扩展是 TS 模块，Node sidecar 是最小风险迁移路径，但会保留 Node 运行时依赖。
- **GPUI 平台与构建环境**：需确认目标 OS 范围、Windows 窗口装饰/输入法/多窗口能力，以及 GPUI 版本和许可证适配。尚未做外部库调研或 PoC。
- **数据兼容**：SQLite 相对直接，Pi JSONL、ACP 扩展目录、记忆文件和 Worker session 需要单独兼容策略。
- **流式性能与背压**：现有多事件通道区分高低频。GPUI 应验证跨线程消息频率、合批、markdown 渲染和滚动跟随，不要每个 token 都触发全时间线重绘。
- **UI 交互密度**：现有长按菜单、FLIP、记忆卡拖缩、IME、多行输入和窗口拖拽依赖浏览器事件模型，迁移需要实际交互验证。
- **线程与取消**：Rust 任务取消应等价于 AbortController + Worker 完整停止后确认；SQLite 写入和 UI 事件发送要避免阻塞渲染线程。
- **测试基线**：保留单元/属性测试与 TLA+ 不变量。CDP 探针需改为 GPUI 可驱动的自动化方式，单元测试通过并不能验证焦点、IME、窗口和拖动行为。

## 关键源码入口

- 启动与窗口：`src/main/index.ts`
- 共享协议：`src/shared/protocol.ts`
- preload bridge：`src/preload/index.ts`
- Chat IPC/Router：`src/main/chat/ipc.ts`、`src/main/chat/router.ts`、`src/main/chat/router-slot.ts`
- Worker：`src/main/tasks/dispatcher.ts`、`src/main/tasks/worker.ts`
- 数据库：`src/main/db.ts`、`src/main/db/schema.ts`
- RAG：`src/main/rag/`
- Memory：`src/main/memory/`
- UI 状态与入口：`src/renderer/src/App.tsx`、`src/renderer/src/stores/`
- 形式化规格：`formal/RouterLoopBuffering.tla`、`formal/RouterLifecycle.tla`
- 已确认架构决策：`docs/adr/0003-worker-layer-restore.md`
- 项目踩坑与已知限制：`HANDOFF.md`
