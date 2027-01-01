# formal — RouterLoop 消息缓冲状态机的 TLA+ 模型检查

用 TLC（TLA+ 模型检查器）穷举 `src/main/chat/router-machine.ts` 与 `src/main/chat/router.ts` RouterLoop 的缓冲、泵出、失败、取消等待与销毁的所有消息交错顺序，机器验证手工论证过的并发不变量。规格建模原则：**一个原子步 = 一次同步函数调用 / 一次 XState 宏步**（JS 单线程语义）。

## 运行

```bash
npm run tlc          # 主门禁：6 条不变量 + 2 条活性，预期全绿
cd formal && java -cp vendor/tla2tools.jar tlc2.TLC -deadlock -cleanup \
  -config RouterLoopBuffering-findings.cfg RouterLoopBuffering.tla
                     # 发现 #1 回归性质 NoFinalAfterDispose 单跑（在 formal/ 目录内执行），现预期绿
```

TLC 违例时非零退出（不变量 12 / 活性 13），可接 CI。`formal/vendor/` 不入库。

## 工具

- tla2tools.jar **v1.8.0**（tlaplus/tlaplus release；仓库已从 `tla2tools` 改名 `tlaplus`）
- 下载：`curl -fL --create-dirs -o formal/vendor/tla2tools.jar https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar`
- SHA-256：`9b36e67cd0e1200c7c9cb7cb33ee3b23ace9df55d15e90a9a939f04a5a771ea1`（2026-12-24 更新的 release 资产）
- 运行时依赖系统 Java（本机 Eclipse Adoptium 25）

## 验证的性质（白话）

| 性质 | 白话 | 对应代码 |
|---|---|---|
| `NoDoubleFinal` | 每条消息至多收尾一次（done 唯一且是该 id 最后一个事件） | `router-machine.ts` `splitUnfinalized` 的 `doneIds` 守卫 |
| `IdleNoPumpGap` | 不存在「缓冲非空但没人管」的死等——排着队时系统必然忙碌、压缩中或已放弃 | `router-machine.ts` `AGENT_SETTLED` 同宏步 `pumpBufferToRun`、`FAIL_RUN` 与 `finishCompaction` 同步 raise `PUMP` |
| `CurrentIdsUnfinalized` | 本次 run 认领的消息都是没终结过的 | `splitUnfinalized` + 终态后清空 `currentIds` |
| `BufferIdsUnfinalized` | 缓冲里都是未终结的消息 | 入缓冲未终结，终结后移出缓冲 |
| `SourceBatchDiscipline` | 每次进入运行的批次必须同一来源，且桌面批次至多 1 条 | `router-machine.ts` `takeNextBatch`（desktop 取队首 1 条；非桌面取同来源连续前缀） |
| `LivenessAllSettled` | 每条已发消息最终要么收到终结（含取消等待项的 aborted 终结）、要么因 dispose 被放弃 | send→缓冲→按批泵出→终结/失败续泵/取消终结全链 |
| `NoFinalAfterDispose` | dispose 后不再发生任何终结 | `router-machine.ts` 顶层 `disposed` final 态 |

## 基线结果（2026-12-29，交付 2 桌面连发语义，MaxSends=3）

4 种来源类别（`desktop` / `qq` / `wechat` / `legacy`）下：15,110 状态生成 / 4,906 可达状态全遍历 / 深度 9 / 约 4 秒完成，`Model checking completed. No error has been found.`。

动作覆盖核验：TLC `-coverage 1` 顶层计数为 `Send=112`、`MessageEndStop=196`、`MessageEndError=196`、`StreamError=240`、`FailRun=452`、`CompactionStart=872`、`CancelDesktopPending=384`、`Dispose=2453`。`AgentSettled` 与 `CompactionEnd` 在忽略错误文本后分别与 `FailRun`/泵出分支产生同构后继状态，被 TLC 首命中分支归属为 0 独占转移；用隔离 `Next` 探针实测 `Send \/ AgentSettled` 达 325 个可达状态、`Send \/ CompactionStart \/ CompactionEnd` 达 169 个可达状态，确认两动作真实参与状态生成。

## 发现 #1（已在 PR-1 修复）

**原缺陷：failRun 没有 disposed 守卫，dispose 与流错误竞态时旧 Router 会向新时间线发终结 chunk。**

修复方式：PR-1 将 `RouterLoop` 控制面迁入 `src/main/chat/router-machine.ts`（XState v5 并行状态机 `active(run × compaction)` + 顶层 `disposed` final 态）。进入 `disposed` 后 Actor 自动停止并忽略后续 `FAIL_RUN`，`FailRun` 同步补齐 `/\ ~disposed`，`NoFinalAfterDispose` 已移回 `RouterLoopBuffering.cfg` 主门禁并保持全绿。

## 变异记录（证明检查器能抓到真回归）

每个变异镜像一种真实会犯的代码回归，TLC 必须变红。2026-12-29 在交付 2 规格上实测结果（原始记录见 `.tmp/async-dispatch/tlc-delivery2-mutations.json`）：

| 变异 | 镜像的代码回归 | TLC 实测结果 |
|---|---|---|
| M5 failRun 丢弃缓冲未答消息（`pendingBuffer' = <<>>`） | 失败分支把后续追问直接丢掉（本交付要防的回归） | `LivenessAllSettled` 违例（exit 13） |
| M6 桌面整批取走（`TakeBatch` 桌面分支 `k = Len(p)`） | 桌面连发退回合并批处理、共用同一段回复 | `SourceBatchDiscipline` 违例（exit 12） |
| M7 非桌面忽略来源边界（`srcKind[p[j]] = srcKind[h]` 改成 `TRUE`） | IM/自动化与桌面跨源混批 | `SourceBatchDiscipline` 违例（exit 12） |
| M8 压缩结束不泵出（`CompactionEnd` 泵出条件改为 `FALSE`） | `finishCompaction` 不再泵出压缩期间收到的消息 | `IdleNoPumpGap` 违例（exit 12） |

四个变异跑完后还原原文件，复跑主门禁 exit 0 全绿。旧规格 M1–M4 针对全量清空缓冲语义，自交付 2 起由 M5–M8 取代。

## 边界与假设（诚实声明）

- **有界模型**：`MaxSends=3`。消息 id 取最小未用 id；来源类别 `srcKind` 在 `Send` 时非确定取 `{"desktop", "qq", "wechat", "legacy"}`，覆盖跨源交错组合。
- **来源抽象**：`legacy` 对应 `BufferedItem.source` 省略（兼容合批入口）；`desktop` 逐条；`qq`/`wechat` 代表非桌面来源，只允许同来源连续段合批。
- **不建模**：stopReason=toolUse 的 message_end（`currentIds` 保持，状态无变化）；`STOP_RUN` 的暂停存档点参数（`stop` 与 `aborted` 对缓冲泵出和终结次数同效，归并到 `MessageEndStop`）；DeltaBatcher 的 16ms/512 字符窗口；错误文本与 stop/aborted/error 的 kind 差异；消息正文（FIFO 顺序由 `pendingBuffer` 序列与 `TakeBatch` 前缀语义保证）。
- **failRun 守卫**：代码中 `streaming`、`toolExecuting`、`stopping`、`awaitingSettle` 均可接收 `FAIL_RUN`，对应模型 `runActive` 且 `phase ∈ {"running", "ended"}`；`FailRun` 只错误终结 `currentIds`、保留缓冲并同宏步尝试泵出（`compacting` 时不跨压缩启动，等 `CompactionEnd` 泵出）。
- **pass 覆盖模型而非全部实现**：规格与代码的同步性靠人工比对维护，见下方覆盖记录。

## 覆盖记录

- sync commit：`32ad720`（交付 2 桌面逐条、失败保留缓冲、`CANCEL_PENDING`；已人工核对 `router-machine.ts` 与规格语义一致）
- 覆盖文件：`src/main/chat/router-machine.ts`（控制面状态机）与 `src/main/chat/router.ts` 的 `RouterLoop` 壳层
- 改动 RouterLoop 的缓冲/收尾/settle/dispose/取消等待逻辑后：重跑 `npm run tlc`；若语义有意变化，先改规格再让 TLC 重新裁决，并按纪律前移 sync commit。更详细的操作指引见 `.zcode/skills/verify-router-buffering/SKILL.md`

## 扩展点（未做）

- DeltaBatcher 合批器（I1 每 id delta 拼接恒等、I2 done 唯一且最后）——独立规格
- 任务生命周期（dispatcher 的 queued/running/done/failed/aborted/interrupted + 叫停竞态 + recoverInterruptedTasks）
- 渲染层 chat-store 的懒 upsert 与 `chat:history` 去重合并
