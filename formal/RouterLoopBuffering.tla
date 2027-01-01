------------------------------- MODULE RouterLoopBuffering -------------------------------
(***************************************************************************)
(* 模型对象：src/main/chat/router-machine.ts 的 RouterLoop 状态机与          *)
(* router.ts 的 RouterLoop 壳层（桌面逐条、非桌面同来源合批、失败保留缓冲）。*)
(*                                                                          *)
(* 建模忠实度原则：一个原子步 = 一次同步函数调用 / 一次 XState 宏步（JS 单   *)
(* 线程语义）。SEND / pump / FAIL_RUN(含 raise PUMP) / compaction_end(含      *)
(* pump) / CANCEL_PENDING / message_end 各为一个动作。                       *)
(*                                                                          *)
(* 刻意不建模（见 formal/README.md「边界」）：                              *)
(*   - stopReason=toolUse 的 message_end（currentIds 保持，状态无变化）     *)
(*   - DeltaBatcher 的 16ms 定时与 512 字符冲刷（独立规格，扩展点）         *)
(*   - 错误文本与 stop/aborted/error 的 kind 差异（对 doneIds 与后续泵出同效）*)
(*   - 消息正文（FIFO 顺序由 pendingBuffer 序列与 TakeBatch 前缀语义保证）  *)
(*                                                                          *)
(* 消息 id 取 1..MaxSends 中最小未用 id；来源类别 srcKind 在 Send 时非确定   *)
(* 取 {"desktop", "qq", "wechat", "legacy"} 之一，覆盖跨源交错组合。        *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS MaxSends

Messages == 1 .. MaxSends
SourceKinds == {"desktop", "qq", "wechat", "legacy"}

BufSet(p) == {p[i] : i \in 1 .. Len(p)}

VARIABLES
  runActive,
  compacting,
  disposed,
  currentIds,
  pendingBuffer,
  doneIds,
  errorSeen,
  phase,
  finalCount,
  sentIds,
  \* 每条已发送消息的来源类别（BufferedItem.source 的抽象：desktop / qq / wechat / legacy=省略 source）
  srcKind

vars == << runActive, compacting, disposed, currentIds, pendingBuffer, doneIds, errorSeen, phase, finalCount, sentIds, srcKind >>

Init ==
    /\ runActive = FALSE
    /\ compacting = FALSE
    /\ disposed = FALSE
    /\ currentIds = {}
    /\ pendingBuffer = <<>>
    /\ doneIds = {}
    /\ errorSeen = FALSE
    /\ phase = "idle"
    /\ finalCount = [id \in Messages |-> 0]
    /\ sentIds = {}
    /\ srcKind = [id \in Messages |-> "legacy"]

Busy == runActive \/ compacting \/ (pendingBuffer # <<>>)

CompleteAll(S) ==
    LET newly == S \ doneIds
    IN  /\ doneIds' = doneIds \cup newly
        /\ finalCount' = [id \in Messages |-> IF id \in newly THEN finalCount[id] + 1 ELSE finalCount[id]]

TakePrefix(p, k) == [i \in 1 .. k |-> p[i]]
DropPrefix(p, k) == [i \in 1 .. (Len(p) - k) |-> p[i + k]]

\* router-machine.ts takeNextBatch：desktop 只取队首 1 条；其余取与队首同来源的最长连续前缀
TakeBatch(p) ==
    IF Len(p) = 0 THEN <<>>
    ELSE
      LET h == Head(p)
          okPrefix(k) == /\ k >= 1
                         /\ k <= Len(p)
                         /\ IF srcKind[h] = "desktop"
                              THEN k = 1
                              ELSE \A j \in 1 .. k : srcKind[p[j]] = srcKind[h]
      IN TakePrefix(p, CHOOSE k \in 1 .. Len(p) :
            /\ okPrefix(k)
            /\ \A m \in (k + 1) .. Len(p) : ~okPrefix(m))

(*** router-machine.ts SEND：idle 且缓冲空且不压缩时直接开 run；否则入 pendingBuffer ***)
Send ==
    /\ ~disposed
    /\ sentIds # Messages
    /\ \E kind \in SourceKinds :
       LET id == CHOOSE x \in Messages : x \notin sentIds
       IN
         \/ /\ Busy
            /\ pendingBuffer' = Append(pendingBuffer, id)
            /\ srcKind' = [srcKind EXCEPT ![id] = kind]
            /\ sentIds' = sentIds \cup {id}
            /\ UNCHANGED <<runActive, compacting, disposed, currentIds, doneIds, errorSeen, phase, finalCount>>
         \/ /\ ~Busy
            /\ sentIds' = sentIds \cup {id}
            /\ currentIds' = {id}
            /\ runActive' = TRUE
            /\ errorSeen' = FALSE
            /\ phase' = "running"
            /\ srcKind' = [srcKind EXCEPT ![id] = kind]
            /\ UNCHANGED <<compacting, disposed, pendingBuffer, doneIds, finalCount>>

MessageEndStop ==
    /\ ~disposed
    /\ phase = "running"
    /\ currentIds # {}
    /\ CompleteAll(currentIds)
    /\ currentIds' = {}
    /\ phase' = "ended"
    /\ UNCHANGED <<runActive, compacting, disposed, pendingBuffer, errorSeen, sentIds, srcKind>>

MessageEndError ==
    /\ ~disposed
    /\ phase = "running"
    /\ currentIds # {}
    /\ errorSeen' = TRUE
    /\ CompleteAll(currentIds)
    /\ currentIds' = {}
    /\ phase' = "ended"
    /\ UNCHANGED <<runActive, compacting, disposed, pendingBuffer, sentIds, srcKind>>

StreamError ==
    /\ ~disposed
    /\ phase = "running"
    /\ currentIds # {}
    /\ ~errorSeen
    /\ errorSeen' = TRUE
    /\ UNCHANGED <<runActive, compacting, disposed, currentIds, pendingBuffer, doneIds, finalCount, phase, sentIds, srcKind>>

(*** router-machine.ts failCurrentRunKeepBuffer：只错误终结 currentIds，保留 pendingBuffer，
 *** 同步 raise PUMP（同宏步泵出下一批，受 compacting 守卫约束不跨压缩启动） ***)
FailRun ==
    /\ ~disposed
    /\ runActive
    /\ phase \in {"running", "ended"}
    /\ CompleteAll(currentIds)
    /\ IF ~compacting /\ (pendingBuffer # <<>>)
         THEN LET batch == TakeBatch(pendingBuffer)
              IN /\ currentIds' = BufSet(batch)
                 /\ pendingBuffer' = DropPrefix(pendingBuffer, Len(batch))
                 /\ runActive' = TRUE
                 /\ phase' = "running"
         ELSE /\ currentIds' = {}
              /\ pendingBuffer' = pendingBuffer
              /\ runActive' = FALSE
              /\ phase' = "idle"
    /\ errorSeen' = FALSE
    /\ UNCHANGED <<compacting, disposed, sentIds, srcKind>>

(*** router-machine.ts AGENT_SETTLED：settle 当前轮并泵出下一批（takeNextBatch） ***)
AgentSettled ==
    /\ ~disposed
    /\ runActive
    /\ CompleteAll(currentIds)
    /\ IF ~compacting /\ (pendingBuffer # <<>>)
         THEN LET batch == TakeBatch(pendingBuffer)
              IN /\ currentIds' = BufSet(batch)
                 /\ pendingBuffer' = DropPrefix(pendingBuffer, Len(batch))
                 /\ runActive' = TRUE
                 /\ phase' = "running"
         ELSE /\ currentIds' = {}
              /\ runActive' = FALSE
              /\ phase' = "idle"
              /\ UNCHANGED pendingBuffer
    /\ errorSeen' = FALSE
    /\ UNCHANGED <<compacting, disposed, sentIds, srcKind>>

CompactionStart ==
    /\ ~disposed
    /\ runActive
    /\ ~compacting
    /\ compacting' = TRUE
    /\ UNCHANGED <<runActive, currentIds, pendingBuffer, doneIds, finalCount, errorSeen, phase, sentIds, disposed, srcKind>>

(*** router-machine.ts finishCompaction：清除 compacting 并 raise PUMP，按批泵出 ***)
CompactionEnd ==
    /\ ~disposed
    /\ compacting
    /\ compacting' = FALSE
    /\ IF ~runActive /\ (pendingBuffer # <<>>)
         THEN LET batch == TakeBatch(pendingBuffer)
              IN /\ currentIds' = BufSet(batch)
                 /\ pendingBuffer' = DropPrefix(pendingBuffer, Len(batch))
                 /\ runActive' = TRUE
                 /\ phase' = "running"
                 /\ errorSeen' = FALSE
         ELSE /\ UNCHANGED <<runActive, currentIds, pendingBuffer, errorSeen, phase>>
    /\ UNCHANGED <<doneIds, finalCount, srcKind, disposed, sentIds>>

(*** router-machine.ts cancelPendingBySource（CANCEL_PENDING source='desktop'）：
 *** 仅移除缓冲中的桌面来源项并 abort 终结它们，其他来源与 currentIds 原样保留 ***)
CancelDesktopPending ==
    /\ ~disposed
    /\ \E x \in BufSet(pendingBuffer) : srcKind[x] = "desktop"
    /\ CompleteAll({x \in BufSet(pendingBuffer) : srcKind[x] = "desktop"})
    /\ pendingBuffer' = SelectSeq(pendingBuffer, LAMBDA x : srcKind[x] # "desktop")
    /\ UNCHANGED <<runActive, compacting, disposed, currentIds, errorSeen, phase, sentIds, srcKind>>

Dispose ==
    /\ ~disposed
    /\ disposed' = TRUE
    /\ UNCHANGED <<runActive, compacting, currentIds, pendingBuffer, doneIds, finalCount, errorSeen, phase, sentIds, srcKind>>

Next ==
    \/ Send
    \/ MessageEndStop
    \/ MessageEndError
    \/ StreamError
    \/ FailRun
    \/ AgentSettled
    \/ CompactionStart
    \/ CompactionEnd
    \/ CancelDesktopPending
    \/ Dispose

RunProgress ==
    \/ MessageEndStop
    \/ MessageEndError
    \/ StreamError
    \/ FailRun

Spec ==
    /\ Init
    /\ [][Next]_vars
    /\ WF_vars(RunProgress)
    /\ WF_vars(AgentSettled)
    /\ WF_vars(CompactionEnd)

-----------------------------------------------------------------------------

TypeOK ==
    /\ runActive \in BOOLEAN
    /\ compacting \in BOOLEAN
    /\ disposed \in BOOLEAN
    /\ errorSeen \in BOOLEAN
    /\ currentIds \subseteq Messages
    /\ doneIds \subseteq Messages
    /\ pendingBuffer \in Seq(Messages)
    /\ finalCount \in [Messages -> Nat]
    /\ phase \in {"idle", "running", "ended"}
    /\ sentIds \subseteq Messages
    /\ srcKind \in [Messages -> SourceKinds]

NoDoubleFinal ==
    \A id \in Messages : finalCount[id] <= 1

IdleNoPumpGap ==
    (pendingBuffer # <<>>) => (runActive \/ compacting \/ disposed)

CurrentIdsUnfinalized == currentIds \cap doneIds = {}

BufferIdsUnfinalized == BufSet(pendingBuffer) \cap doneIds = {}

\* 每次进入运行的批次必须来源一致；桌面批次最多 1 条（禁止跨来源合并、桌面逐条）
SourceBatchDiscipline ==
    /\ \A a, b \in currentIds : srcKind[a] = srcKind[b]
    /\ \A id \in currentIds : (srcKind[id] = "desktop" => Cardinality(currentIds) = 1)

LivenessAllSettled ==
    \A id \in Messages : ((id \in sentIds) ~> ((id \in doneIds) \/ disposed))

NoFinalAfterDispose ==
    \A id \in Messages : ((disposed /\ finalCount[id] = 0) ~> [](finalCount[id] = 0))

=============================================================================
