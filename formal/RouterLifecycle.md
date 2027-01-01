# Router 生命周期与切换确认门的 TLA+ 模型检查

用 TLC 穷举 `src/main/chat/ipc.ts` 与 `src/main/chat/session-hub-machine.ts` 中 Router 创建/销毁入口、桌面会话切换/新建确认门与记忆重建入口的所有交错顺序，机器验证「同一时刻至多一个 Router 存活」以及「切换确认与桌面追问草稿」语义。模型直接建模 JS 的 microtask 队列：**一个原子步 = 一次同步函数调用或一个 microtask 回调**；宏任务（IPC 入口）只在 microtask 队列清空后开始。

规格：`formal/RouterLifecycle.tla`。主门禁：`formal/RouterLifecycle.cfg`，全部 8 条不变量通过。

## 运行

```bash
npm run tlc:lifecycle
```

输出 `Model checking completed. No error has been found.` 才算绿。TLC 违例非零退出（不变量 12 / 活性 13），可接 CI。jar、版本、SHA-256 与 Java 依赖见 `formal/README.md`（同一个 `formal/vendor/tla2tools.jar`）。`-deadlock` 是 TLC 的「**不**检查死锁」开关，有界模型里的死锁不是本验证的性质。

## 代码映射（动作 = 一个同步块或一个 microtask 回调）

| 模型动作 | 代码 |
|---|---|
| `EnsureRouter` | `ipc.ts` `getRouter`：桌面生命周期未加载/失败时发 `ENSURE` 并 `waitForDesktopReady` |
| `SwitchAskConfirm` | `ipc.ts` `CHAT_SWITCH_SESSION_CHANNEL` / `CHAT_NEW_SESSION_CHANNEL`：`sessionHub.getPendingDesktopInputCount(prevId) > 0` 且未确认时返回 `{ switched: false, pendingCount }`（不发送切换事件） |
| `SwitchAbandonConfirm` | 用户不确认（关闭/忽略确认 toast），留在当前会话；`pendingDesktop`、`draft`、`liveWorkers` 不变 |
| `SwitchConfirmCancelPending` | 确认后发送 `SWITCH_SESSION` / `NEW_SESSION`（`cancelPending: true`）→ `session-hub-machine.ts` `beginSwitchAcquire` / `beginNewAcquire` 调 `beforeReleaseDesktop` → `sessionHub.cancelDesktopPendingInputs`（只移除桌面缓冲追问并按序写入内存草稿，IM 缓冲项保留） |
| `SessionEnterQueue` / `SessionEnterWait` | `desktopActor` 进入 `acquiring` 并 `acquireDesktopRouter`：空闲/就绪立即推进，创建中挂起等待完成 |
| `QueueRebuildEntry` / `DrainRebuildEntry` | `ipc.ts` `rebuildIdleRouter` 与 `desktopLifecycleMachine` 的 `REBUILD_IF_IDLE`（`canRebuildIdle` 守卫） |
| `FinishCreate` | `session-hub-machine.ts` `acquiring.onDone`：`hasQueuedMatchingOutput` / `hasQueuedDifferentTarget` 合流与 `commitReady` |
| `FinishCreateFail` | `session-hub-machine.ts` `acquiring.onError`：清 `inflightTarget` 并回 `failed`（可重试），`hasQueuedTarget` 时转交 `queuedTarget` |
| `DrainSession` | `desktopLifecycleMachine` `ready` 的 `SWITCH_SESSION` / `NEW_SESSION` 与 `promoteQueuedAfterDiscard`：被取代的旧目标释放桌面持有权（`releaseDesktopHolder`），归属指针同步替换 |
| `DrainRebuild` | `desktopLifecycleMachine` `beginRebuildAcquire`（仅 `isActiveIdle()` 为真时执行） |

## 验证的性质（白话）

| 性质 | 白话 | 结果 |
|---|---|---|
| `TypeOK` | 状态变量都在定义域内（含 `sessionPhase = "confirming"` 与四个新集合） | 绿 |
| `PromiseRefNotDisposed` | 归属指针永不指向已 dispose 的 Router | 绿 |
| `WaitingOnCreating` | waiter 只挂在创建中的 Router 上 | 绿 |
| `BothWaitingOrdered` | 两个入口同时等待时记录了恢复顺序 | 绿 |
| `AtMostOneLive` | 同一时刻至多一个 Router 存活 | 绿 |
| `DraftDisjointFromPending` | 已进入草稿的原追问不残留在待处理队列（先移出缓冲再写草稿，不双处理） | 绿 |
| `ImPendingNotInDesktopDraft` | 桌面切换确认取消只处理桌面来源项，不把 IM 等待项混进桌面草稿 | 绿 |
| `WorkersNotCancelledBySwitch` | 切换/重建生命周期动作从不取消已派发的后台 Worker（`liveWorkers` 在切换动作中恒不变） | 绿 |

## 基线结果（2026-12-29，交付 2）

`Routers = {r1, r2, r3}`，`DesktopMsgs = {1, 2}`，`ImMsgs = {3}`：

9,921 states generated / 3,264 distinct states found / 深度 17 / 0 剩余队列，约 1 秒完成，`Model checking completed. No error has been found.`，8 条不变量全部通过。

覆盖说明：`-coverage 1` 下 `SwitchAskConfirm` 有 200 个独占归属转移、`SwitchConfirmCancelPending` 有 120 个；`SwitchAbandonConfirm` 的 `confirming -> idle` 同余转移被 TLC 归到同一求值槽位显示 0 独占归属，用隔离 `Next = EnvArriveDesktopPending \/ SwitchAskConfirm \/ SwitchAbandonConfirm` 探针实测生成 7 个可达状态（4 个非确认 idle 态 + 3 个 confirming 态，3 个 confirming 态全部经 `SwitchAbandonConfirm` 原样退回 idle，因为探针中不含其它离开 confirming 的动作）。

## 回归记录（已修复）

历史缺陷（pre-PR-3 的 `routerPromise` / `router-slot.ts` 时期）：Router 创建未完成时两个生命周期入口挂在同一个 pending promise 上，后恢复的入口无条件清空指针并 dispose，把另一个入口刚创建的 Router 丢出引用（同时存活两个 Router，MCP stdio 子进程泄漏、写错会话文件）。

当前修复：PR-3 将桌面生命周期收进 `session-hub-machine.ts` 的 `desktopLifecycleMachine`（单状态机串行 `acquiring`，`queuedTarget` 只保留最新目标，`releaseDesktopHolder` 在状态转换里成对释放，`acquiring.onError` 复位可重试）。本规格沿用 `promiseRef` 指针抽象与 `status` 存活计数建模同一不变量 `AtMostOneLive`，原回归路径由 `ML1` 变异持续防回归。

## 变异记录（证明检查器能抓到真回归）

2026-12-29 在交付 2 规格上实测（原始 JSON 记录见 `.tmp/async-dispatch/tlc-lifecycle-mutations.json`）：

| 变异 | 镜像的代码回归 | TLC 实测结果 |
|---|---|---|
| ML1 删除身份校验（`promiseRef = sessionCaptured` 改为恒真） | `DrainSession` 回到无条件 dispose 当前 Router，把别的新创建丢出引用 | `AtMostOneLive` 违例（exit 12） |
| ML2 确认切换把草稿与缓冲双写（`pendingDesktop' = pendingDesktop`） | `cancelPending` 只写草稿不移出队列，导致追问稍后又被回答一次 | `DraftDisjointFromPending` 违例（exit 12） |
| ML3 确认切换顺带杀后台 Worker（`liveWorkers' = {}`） | 切会话误中止已派发任务 | `WorkersNotCancelledBySwitch` 违例（exit 12） |

三个变异跑完后还原原文件，复跑 `npm run tlc:lifecycle` exit 0 全绿（9,921 / 3,264 不变）。旧记录 M2 的覆盖等价于本规格 `PromiseRefNotDisposed` 分支守卫。

## 边界与假设（诚实声明）

- **有界模型**：`Routers = {r1, r2, r3}` 三个 Router 实例；`DesktopMsgs = {1, 2}` 与 `ImMsgs = {3}` 用不相交标号区分桌面追问与 IM 等待项；`liveWorkers` 在模型中保持为全部已派发 Worker 集合，用来证明生命周期转换从不修改它（Worker 自身完成任务结束不在本规格范围）。
- **一个会话槽位**：新会话与切会话在确认门与生命周期上结构同构（`NEW_SESSION` 也带 `cancelPending`），模型统一在 `sessionPhase` 上演化。
- **`isIdle` 作为环境非确定性**：`DrainRebuild` 的 isIdle skip/do 两支都允许。
- **不建模**：会话 id 与 db `current` 的读写（`session-hub-machine.ts` 在 `acquire` 后写 `CHAT_CURRENT_SESSION_KEY`）；`draft` 拼成多行字符串的格式细节；附件重新选择与渲染层 `draftInjection` DOM 写入；MCP 子进程本体。

## 覆盖记录

- sync commit：`5b86116`（交付 2 切换确认门、cancelPending 与草稿内存保留；已人工核对 `session-hub-machine.ts` / `ipc.ts` 与规格语义一致）
- 覆盖文件/函数：`src/main/chat/session-hub-machine.ts`（`desktopLifecycleMachine` 的 `SWITCH_SESSION` / `NEW_SESSION` `cancelPending` 事件与 `beforeReleaseDesktop` 钩子）、`src/main/chat/session-hub.ts`（`cancelDesktopPendingInputs` / `consumeSessionDraft`）与 `src/main/chat/ipc.ts` 切换/新建确认门接线。
- 改动上述代码后：重跑 `npm run tlc:lifecycle`；语义有意变化时先改规格再让 TLC 裁决，确认规格如实描述新代码后才前移 sync commit。

## 读结果

TLC 报违例时会打印最短反例轨迹。优先用 `pstack statechart` skill 按代码语义读取；没有该命令时直接按 `sessionPhase` / `promiseRef` / `queue` 变化逐状态比对 `ipc.ts` 与 `session-hub-machine.ts` 的同步块。
