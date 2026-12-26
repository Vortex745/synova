# 计划：全量换装 glisse（Liquid Glass）

状态：**已退役**（2026-12-05 全量切换到 beUI motion，glisse 已卸载；当前组件来源见 `DESIGN.md`）。以下为历史计划存档。D1 选 B（加蓝白渐变背景），D2 选 C（时间线不上玻璃）。

## 执行结果

| PR | 计划 | 实际 |
| --- | --- | --- |
| PR0 背景层与令牌 | 新增 | 已做。浅色光斑从 `oklch(90% 0.07 245)` 提到 `86% 0.11 245`、渐变截止从 `60%` 提到 `70%`，否则玻璃没东西可折射 |
| PR1 删死代码 | 删 503 行 | 已做。实测 261+242 = 503 行，另删 `index.css` 里零引用的 `--glass-*` 与三个 `@utility glass*` |
| PR2 基础控件 | 删 1095 行 | **部分做**。Button / SegmentedControl / Spinner 已换，删 823 行。`dropdown-menu.tsx` 保留：glisse 的 `.lg-menu-card` 固定 200px、无 `max-height` 无 `overflow`，31 条会话列表要内滚 |
| PR3 输入壳重写 | 删 696 行 | 已做。删 `prompt-input.tsx`(615) + `use-row-cursor.ts`(81) + `menu-item-highlight.tsx`(41)，新增 `composer.tsx`(122) |
| PR4 浮层玻璃 | 删 345 行 | **部分做**。记忆卡与悬停预览换 `Glass`（`popover.tsx` 保留，因为 glisse 无 Popover）。气泡长按菜单不换：90ms 压/420ms 抬、线程变暗、幽灵融出、「菜单必须活过行卸载」都是真机验过的行为，glisse `ContextMenu` 自带长按会与 `rows.tsx` 的 press 处理器打架 |
| PR5 header 上 Toolbar | 做 | **撤销**。`.lg-toolbar` 只有 `display:flex; gap:8px`，无高度无背景；`ToolbarTitle` 15px 违反 DESIGN 第 2 条；`ToolbarItem` 丢掉 `data-test` 与 Tooltip |
| PR6 时间线玻璃 | 可选 | **不执行**（D2 选 C） |
| PR7 收口 | 做 | 已做。DESIGN.md 15 条重写 + glisse 适配小节；HANDOFF.md 状态与踩坑 |

净代码量：删 9 个文件共 2063 行，新增 `composer.tsx` 122 行，`index.css` 净 +8。

体积：主 chunk 3,048.47 → 3,023.78 kB。用了更多 glisse 组件反而更小，因为删掉的 registry 代码比换进来的多。

验收：`tsrs` 双绿、`oxlint` 0/0、`vitest` 210 passed / 1 skipped（40 文件）、`npx electron-vite build` 通过、CDP 真机主回归 24/24 + 记忆卡 9/9、控制台零 error。

## 原计划


## 这一轮要改变什么

把渲染层的通用控件整体换成 glisse，删掉 `components/motion/*` 里被替代的 8 个文件、`agents/prompt-input.tsx` 与 `chat/chat-menu.tsx`，并把 header、输入壳、浮层、后台都放到玻璃表面上。聊天时间线是否上玻璃由决策门 D2 决定。

净代码量：删 2688 行，新增约 220 行，净减约 2470 行。

## 两个决策门（必须先定，否则后面的 PR 都是白做）

### D1 背景层

**事实**：应用背景是纯色（浅色 `oklch(99% 0 0)`，暗色 `#151515`）。`index.css:410-428` 已有的 `@utility glass / glass-strong / glass-thin` 与 `--glass-*` 变量在全仓零引用。Liquid Glass 的价值来自折射背后的内容，纯色上无内容可折射。

**后果**：不上背景层，玻璃只剩霜面与边缘光，视觉收益接近零，而 112 KB CSS 与合成层成本照付。

- 选项 A：不加背景。玻璃只霜不折，全程 `data-glisse-refraction="off"`。零新增资产，收益最小。
- 选项 B：加一层静态低饱和 mesh 渐变作背景。玻璃有内容可折射，收益最大。要接受 DESIGN.md 第 5 条被推翻，且多一层全屏合成。
- 选项 C：加背景但只在 header 与浮层下方，聊天区保持纯色。

**建议 B**，配 `prefers-reduced-transparency` 降级（glisse 自带）。

### D2 时间线是否上玻璃

**事实**：时间线是热路径。流式逐 chunk 改写内容、`chat-flip` 每帧弹簧位移、行级 ResizeObserver。HANDOFF 2026-11-08 记录：气泡撤掉 `backdrop-filter` 是因为 FLIP 每帧省一次全屏重采样。glisse 文档自述「In Chrome, bending is most of what glass costs」，Electron 就是 Chromium。

- 选项 A：时间线保持纯色，只有用户气泡上 `Glass`。
- 选项 B：用户气泡、工具行、任务行、思考行全部包 `Glass`。
- 选项 C：全部不上，玻璃只覆盖 header、输入壳、浮层、后台。

**建议 C 起步，B 作为独立 PR 走 perf 门禁后再定。**

## PR 落地顺序与依赖图

```
D1 ─────────────────────────────┐
                                │
PR1 删死代码 ──┬── PR2 基础控件 ──┼── PR3 输入壳 ──┬── PR5 header ──┬── PR7 收口
（无依赖）      │   统一           │                │                │
               └── PR4 浮层玻璃 ──┘                └── PR6 时间线 ──┘
                    （依赖 PR2）                      （依赖 D1 D2 PR3）
```

- PR1 从 trunk 直接切，无依赖。
- PR2 等 PR1。PR4 等 PR2。PR3 等 PR2。
- PR5 等 PR2 与 D1。PR6 等 D1、D2 与 PR3。
- PR7 等全部。

| PR | 改什么 | 允许碰的文件 |
| --- | --- | --- |
| PR1 | 删死代码 | `motion/input.tsx`、`motion/morphing-modal.tsx`、`main.tsx`、`index.css` |
| PR2 | 基础控件统一 | `motion/button/*`、`motion/tabs.tsx`、`motion/loader.tsx`、`motion/dropdown-menu.tsx`、`App.tsx`、`chat/session-menu.tsx`、`agents/loading-states/reasoning-text.tsx` |
| PR3 | 输入壳重写 | `agents/prompt-input.tsx`、`chat/chat-input.tsx`、`lib/hooks/use-row-cursor.ts`、新 `chat/composer.tsx` |
| PR4 | 浮层玻璃 | `motion/popover.tsx`、`memory/memory-button.tsx`、`memory/memory-card.tsx`、`chat/chat-menu.tsx`、新 `chat/bubble-menu.tsx`、新 `lib/lg-theme.css` |
| PR5 | header 上 Toolbar | `App.tsx`、`index.css`、`main/index.ts` |
| PR6 | 时间线玻璃 | `chat/rows.tsx`、`index.css` |
| PR7 | 收口 | `DESIGN.md`、`HANDOFF.md`、`.tmp/` 探针与基线 |

## PR1 删死代码

- [ ] 依赖：无
- [ ] 文件：`motion/input.tsx`(261)、`motion/morphing-modal.tsx`(242)、`main.tsx:16`、`index.css:44-47,97-100,126-129,410-428`
- [ ] 变更：删两个零引用文件；删 `main.tsx` 的 `morphingModal` 文案键；删 `index.css` 里零引用的 `--glass-*` 变量与三个 `@utility glass*`
- [ ] 结果：产物不含 `morphingModal`、`--glass-bg`、`@utility glass`
- [ ] 验证
  - [ ] 单元：`tsrs` web+node 通过；`oxlint` 0/0；`vitest run` 全绿
  - [ ] 实机：CDP 起 fake 模式，后台页登录、导入按钮、删除确认弹窗、检索框全部可点；控制台零 error
  - [ ] 性能：主 chunk 体积下降，`.tmp/` 记录前后字节数

## PR2 基础控件统一

- [ ] 依赖：PR1
- [ ] 文件：`motion/button/base.tsx`(44)+`index.tsx`(2)、`motion/tabs.tsx`(134)、`motion/loader.tsx`(643)、`motion/dropdown-menu.tsx`(272)、`App.tsx`、`chat/session-menu.tsx`、`agents/loading-states/reasoning-text.tsx`
- [ ] 变更：`Button`→glisse `Button`（5 处调用）；`Tabs`→glisse `SegmentedControl`（`App.tsx:124` 聊天/后台）；`Loader`→glisse `Spinner`（唯一调用点 `reasoning-text.tsx:227` 的 `ascii-line`）；`DropdownMenu`→glisse `Menu`（`session-menu.tsx`）
- [ ] 结果：删 4 个文件共 1095 行；`--lg-*` 在 `index.css` 落地一套对齐项目 oklch 令牌的映射
- [ ] 验证
  - [ ] 单元：`tsrs` 双绿；`oxlint` 0/0；`vitest run` 全绿
  - [ ] 实机：CDP 断言新会话键、聊天/后台切换、历史会话菜单（当前项打勾、31 条列表内滚）、等待首包行、发送键禁用态；明暗两套截图；控制台零 error
  - [ ] 性能：主 chunk 体积记录；FCP 不劣于 PR1 后基线
- [ ] **review-gated**：按钮按下反馈从 CSS `active:scale` 换成 glisse 的按压拉伸，交互手感变化

## PR3 输入壳重写

- [ ] 依赖：PR2
- [ ] 文件：`agents/prompt-input.tsx`(615)、`chat/chat-input.tsx`、`lib/hooks/use-row-cursor.ts`(81)、新 `chat/composer.tsx`
- [ ] 变更：删 `PromptInput`，写 `Composer`（约 130 行）= glisse `Glass` 外壳 + 原生 textarea + glisse `SegmentedControl`（思考档位 low/high/max）+ glisse `Button`（`loading` 自带 Spinner，接管发/停图标切换）
- [ ] 依据：`chat-input.tsx` 未传 `commands`、`actions`、`leadingAction`，斜杠命令列表与添加菜单在本应用不可达；`useRowCursor` 唯一调用点是这条死路径
- [ ] 结果：删 696 行，新增约 130 行。`ContextMeter` 原样保留（glisse 无对应物）
- [ ] 验证
  - [ ] 单元：`tsrs` 双绿；`oxlint` 0/0；`vitest run` 全绿
  - [ ] 实机：CDP 断言中文 IME 输入不被受控回写打断、Enter 发送、Shift+Enter 换行、空草稿发送键禁用、流式期停止键可点且部分回复截断保留、三档切换落 `thinking.tier` 并冷启动还原、长草稿 autosize 到 7 行后内滚；控制台零 error
  - [ ] 性能：2000 字流式场景重测主线程 Script、Layout、p95 帧间隔、>50ms 长帧数
- [ ] **review-gated**：输入壳是每天用的主交互

## PR4 浮层玻璃

- [ ] 依赖：PR2
- [ ] 文件：`motion/popover.tsx`(176)、`memory/memory-button.tsx`、`memory/memory-card.tsx`、`chat/chat-menu.tsx`(169)、新 `chat/bubble-menu.tsx`、新 `lib/lg-theme.css`
- [ ] 变更：记忆悬停预览改 glisse `Glass` 自绘；`MemoryCard` 表面换 `Glass`（拖动与缩放逻辑不动）；气泡长按菜单改 glisse `ContextMenu`（`items` 数组配置，替掉 169 行手写 portal 与离场动画）
- [ ] 结果：删 345 行，新增约 90 行。`motion/overlay.tsx` 保留（`tooltip.tsx` 仍依赖）
- [ ] 验证
  - [ ] 单元：`tsrs` 双绿；`oxlint` 0/0；`vitest run` 全绿
  - [ ] 实机：CDP 断言记忆卡钉住/取消钉住/重新整理/关闭四键用真鼠标点击生效（JS `click()` 不算数）、拖动位置与缩放尺寸落主进程、冷启动回读、气泡长按 420ms 出菜单且四项可点、菜单开着时线程变暗；控制台零 error
  - [ ] 性能：拖动记忆卡时 rAF 间隔记录
- [ ] **review-gated**：记忆卡钉住态曾有 `setPointerCapture` 吃掉按钮 click 的真实缺陷，换表面后必须用真鼠标复验

## PR5 header 上 Toolbar

- [ ] 依赖：PR2、D1
- [ ] 文件：`App.tsx`、`index.css`、`main/index.ts`
- [ ] 变更：header 内容换 glisse `Toolbar` + `ToolbarTitle`；保留 `.titlebar` 拖拽区与 `data-no-drag`；`WINDOW_OVERLAY_COLORS` 跟随新令牌
- [ ] 风险：WCO 标题栏要求 header 精确 48px 与系统 overlay 对齐，Toolbar 自带高度与内边距
- [ ] 结果：header 按钮各自浮在一片玻璃上
- [ ] 验证
  - [ ] 单元：`tsrs` 双绿；`oxlint` 0/0；`vitest run` 全绿
  - [ ] 实机：CDP 断言 header computed drag、控件容器 no-drag、`env(titlebar-area-width)` 实测值、整页「Super Agent」文本恰 1 处、overlay invoke resolve、主题翻转零异常、聊天/后台切换未被拖拽区吞；明暗截图
  - [ ] 人工（OS chrome 进不了 CDP）：拖拽移动、双击最大化、Snap Layouts 悬停、三颗系统按钮、暗色下 overlay 区与 header 色差
  - [ ] 性能：FCP 记录
- [ ] **review-gated**

## PR6 时间线玻璃（仅在 D2 选 B 时执行）

- [ ] 依赖：D1、D2、PR3
- [ ] 文件：`chat/rows.tsx`、`index.css`
- [ ] 变更：用户气泡、工具行、任务行、思考行外包 `Glass`
- [ ] 结果：时间线与 chrome 同一材质
- [ ] 验证
  - [ ] 单元：`tsrs` 双绿；`oxlint` 0/0；`vitest run` 全绿
  - [ ] 实机：CDP 断言思考行展开不触发行上方弹簧位移、钉底长线程回复行亚像素不动（range ≤1px）、长按菜单与删除幽灵仍工作、reduced-motion 无位移；控制台零 error
  - [ ] 性能门禁：先在 PR3 后的 trunk 上测基线（fake 12ms/delta、2000 字首条回复），再测本 PR。**失败条件**：p95 帧间隔 > 基线 1.5 倍，或 >50ms 长帧数 > 0，或 Layout 时间 > 基线 1.5 倍
- [ ] **review-gated**

## PR7 收口

- [ ] 依赖：全部
- [ ] 文件：`DESIGN.md`、`HANDOFF.md`、`.tmp/`
- [ ] 变更：DESIGN.md 第 4、5、6、7、12 条按最终形态改写（胶囊形状语言与玻璃表面并存的关系要写清）；HANDOFF 记本轮踩坑；探针与基线留档
- [ ] 结果：文档与代码一致
- [ ] 验证
  - [ ] 单元：`tsrs` 双绿；`oxlint` 0/0；`vitest run` 全绿；`npm run build` 通过
  - [ ] 实机：全量 CDP 回归一遍
  - [ ] 性能：最终基线留档 `.tmp/glisse-baseline.json`

## 必须保留、glisse 没有对应物的部分

| 组件 | 行数 | 原因 |
| --- | --- | --- |
| `motion/tooltip.tsx` | 230 | glisse 无 Tooltip。8 处调用，且 DESIGN.md 第 7 条要求图标按钮带 Tooltip |
| `motion/alert.tsx` | 256 | glisse 无 Alert。`App.tsx` notice 与后台错误都用它 |
| `motion/overlay.tsx` | 96 | `tooltip.tsx` 的定位与浮层互斥依赖它 |
| `agents/*` 其余 21 个文件 | — | glisse 是通用控件库，没有 AI 对话组件 |
| `chat/rows.tsx` | 429 | 时间线编排，glisse 无对应物 |
| `chat/markdown.tsx` | 89 | streamdown 封装 |
| `agents/context-meter.tsx` | 519 | 上下文计量，glisse 无对应物 |

## 仍未证明的部分

- 玻璃在 Electron 40（Chromium）下的实际合成成本。本计划只有项目历史证据（撤掉气泡 `backdrop-filter` 省一次全屏重采样）与 glisse 文档自述，没有本机实测。PR2 落地后必须先测基线。
- glisse 的 112 KB CSS 走运行时 `<style>` 注入，不进打包产物。首帧是否有 FOUC 未实测。
- `data-glisse-refraction="off"` 能否把成本压到可接受，未实测。
- 背景层（D1 选项 B）在 4K 屏上的合成层开销未实测。
- glisse 无 Tooltip 意味着每个玻璃图标按钮仍要套 beUI Tooltip。beUI Tooltip 简写会给子元素外包 `<button>`，必须用组合式。玻璃按钮与 Tooltip 的 focus/hover 叠加未验证。
- `vitest` 现有 211 条测试里渲染层相关用例对 DOM 结构的假设（`data-test`、`aria-label`、`id=chat-textarea`）在换装后是否仍成立，需逐条复核。
