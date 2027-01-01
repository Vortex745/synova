---------------------------- MODULE RouterLifecycle ----------------------------
(***************************************************************************)
(* 模型对象：src/main/chat/ipc.ts 的桌面会话切换/新建与 Router 生命周期入口  *)
(* 及 src/main/chat/session-hub-machine.ts 的 desktopLifecycleMachine 归属。 *)
(*                                                                          *)
(* 建模忠实度原则：直接建模 JS 的 microtask 队列，而不是用顺序约束近似它。   *)
(*   - 一个原子步 = 一次同步函数调用 / 一个 microtask 回调（JS 单线程）。    *)
(*   - await 一个 promise：续体注册为 reaction；promise 已 resolve 时立即     *)
(*     入队，pending 时等 resolve 那一刻入队。续体按入队顺序 FIFO 执行。     *)
(*   - 宏任务（IPC handler 入口）只在 microtask 队列清空后才可能开始。       *)
(*                                                                          *)
(* 交付 2 新增建模（对应 ipc.ts 切换确认门与 session-hub-machine.ts 的        *)
(* cancelPending 事件 / beforeReleaseDesktop）：                             *)
(*   - 桌面仍有待处理追问（pendingDesktop # {}）时，切换/新会话入口先进入     *)
(*     confirming：用户放弃则原样返回 idle（pending/draft 不变），用户确认   *)
(*     才仅把桌面追问移入草稿（draft）并清空 pendingDesktop，随后走正常切换。*)
(*   - 无待处理桌面追问（pendingDesktop = {}）时直接入场，不弹确认。         *)
(*   - 任何切换/重建动作都不改变 liveWorkers（切换不取消已派发的 Worker）。   *)
(*   - 若 IM 仍持有 Router，pendingIm 不被桌面取消动作移除。                 *)
(*                                                                          *)
(* 刻意不建模（见 formal/RouterLifecycle.md「边界」）：                      *)
(*   - 会话 id / db current 的读写、new/resumeId 选文件差异                 *)
(*   - run 的真实状态：rebuild 的 isIdle 作为环境非确定性                   *)
(*   - await 之后的 reset/history 推送与附件重新选择                         *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Routers

DesktopMsgs == {1, 2}
ImMsgs == {3}
WIds == {"w1", "w2"}

VARIABLES
  status,
  promiseRef,
  sessionPhase,
  sessionCaptured,
  rebuildPhase,
  rebuildCaptured,
  queue,
  waitOrder,
  pendingDesktop,
  pendingIm,
  draft,
  liveWorkers

pendingVars == <<pendingDesktop, pendingIm, draft, liveWorkers>>

vars == <<status, promiseRef, sessionPhase, sessionCaptured,
          rebuildPhase, rebuildCaptured, queue, waitOrder,
          pendingDesktop, pendingIm, draft, liveWorkers>>

Init ==
    /\ status = [r \in Routers |-> "unborn"]
    /\ promiseRef = "none"
    /\ sessionPhase = "idle"
    /\ sessionCaptured = "none"
    /\ rebuildPhase = "idle"
    /\ rebuildCaptured = "none"
    /\ queue = <<>>
    /\ waitOrder = "none"
    /\ pendingDesktop = {}
    /\ pendingIm = {}
    /\ draft = {}
    /\ liveWorkers = WIds

-----------------------------------------------------------------------------

EnsureRouter ==
    /\ queue = <<>>
    /\ promiseRef = "none"
    /\ sessionPhase = "idle"
    /\ rebuildPhase = "idle"
    /\ \E r \in Routers :
         /\ status[r] = "unborn"
         /\ status' = [status EXCEPT ![r] = "creating"]
         /\ promiseRef' = r
         /\ UNCHANGED <<sessionPhase, sessionCaptured, rebuildPhase, rebuildCaptured,
                        queue, waitOrder>>
    /\ UNCHANGED pendingVars

-----------------------------------------------------------------------------

(*** 无桌面待处理追问时直接入场；有追问须先经过 confirming 确认或放弃 ***)
SessionEnterQueue ==
    /\ queue = <<>>
    /\ sessionPhase = "idle"
    /\ pendingDesktop = {}
    /\ IF promiseRef = "none" THEN TRUE ELSE status[promiseRef] = "live"
    /\ sessionCaptured' = promiseRef
    /\ sessionPhase' = "queued"
    /\ queue' = Append(queue, "S")
    /\ UNCHANGED <<status, promiseRef, rebuildPhase, rebuildCaptured, waitOrder>>
    /\ UNCHANGED pendingVars

SessionEnterWait ==
    /\ queue = <<>>
    /\ sessionPhase = "idle"
    /\ pendingDesktop = {}
    /\ promiseRef # "none"
    /\ status[promiseRef] = "creating"
    /\ sessionCaptured' = promiseRef
    /\ sessionPhase' = "waiting"
    /\ waitOrder' = IF rebuildPhase = "waiting" /\ rebuildCaptured = promiseRef
                    THEN "rebuildFirst" ELSE "none"
    /\ UNCHANGED <<status, promiseRef, rebuildPhase, rebuildCaptured, queue>>
    /\ UNCHANGED pendingVars

(*** ipc.ts 切换/新建确认门与 session-hub cancelPending 转移 ***)
SwitchAskConfirm ==
    /\ queue = <<>>
    /\ sessionPhase = "idle"
    /\ pendingDesktop # {}
    /\ sessionPhase' = "confirming"
    /\ UNCHANGED <<status, promiseRef, sessionCaptured, rebuildPhase, rebuildCaptured, queue, waitOrder>>
    /\ UNCHANGED pendingVars

SwitchAbandonConfirm ==
    /\ sessionPhase = "confirming"
    /\ sessionPhase' = "idle"
    /\ UNCHANGED <<status, promiseRef, sessionCaptured, rebuildPhase, rebuildCaptured, queue, waitOrder>>
    /\ UNCHANGED pendingVars

SwitchConfirmCancelPending ==
    /\ sessionPhase = "confirming"
    /\ sessionPhase' = "idle"
    /\ draft' = draft \cup pendingDesktop
    /\ pendingDesktop' = {}
    /\ UNCHANGED pendingIm
    /\ UNCHANGED liveWorkers
    /\ UNCHANGED <<status, promiseRef, sessionCaptured, rebuildPhase, rebuildCaptured, queue, waitOrder>>

(*** 环境：桌面追问到达 / 被正常回答 / IM 追问到达（有界） ***)
EnvArriveDesktopPending ==
    /\ sessionPhase = "idle"
    /\ \E m \in DesktopMsgs : m \notin pendingDesktop /\ m \notin draft
        /\ pendingDesktop' = pendingDesktop \cup {m}
        /\ UNCHANGED pendingIm
    /\ UNCHANGED draft
    /\ UNCHANGED liveWorkers
    /\ UNCHANGED <<status, promiseRef, sessionPhase, sessionCaptured, rebuildPhase, rebuildCaptured, queue, waitOrder>>

EnvAnswerDesktopPending ==
    /\ sessionPhase = "idle"
    /\ \E m \in pendingDesktop : pendingDesktop' = pendingDesktop \ {m}
    /\ UNCHANGED <<pendingIm, draft, liveWorkers>>
    /\ UNCHANGED <<status, promiseRef, sessionPhase, sessionCaptured, rebuildPhase, rebuildCaptured, queue, waitOrder>>

EnvArriveImPending ==
    /\ \E m \in ImMsgs : m \notin pendingIm /\ pendingIm' = pendingIm \cup {m}
    /\ UNCHANGED <<pendingDesktop, draft, liveWorkers>>
    /\ UNCHANGED <<status, promiseRef, sessionPhase, sessionCaptured, rebuildPhase, rebuildCaptured, queue, waitOrder>>

-----------------------------------------------------------------------------

QueueRebuildEntry ==
    /\ rebuildPhase = "idle"
    /\ \A i \in 1 .. Len(queue) : queue[i] # "E"
    /\ queue' = Append(queue, "E")
    /\ UNCHANGED <<status, promiseRef, sessionPhase, sessionCaptured,
                   rebuildPhase, rebuildCaptured, waitOrder>>
    /\ UNCHANGED pendingVars

DrainRebuildEntry ==
    /\ Len(queue) > 0
    /\ Head(queue) = "E"
    /\ rebuildPhase = "idle"
    /\ queue' = Tail(queue)
    /\ \/ /\ promiseRef = "none"
          /\ rebuildPhase' = "idle"
          /\ rebuildCaptured' = "none"
          /\ UNCHANGED <<status, promiseRef, sessionPhase, sessionCaptured, waitOrder>>
       \/ /\ promiseRef # "none"
          /\ status[promiseRef] = "live"
          /\ rebuildCaptured' = promiseRef
          /\ rebuildPhase' = "queued"
          /\ queue' = Append(Tail(queue), "R")
          /\ UNCHANGED <<status, promiseRef, sessionPhase, sessionCaptured, waitOrder>>
       \/ /\ promiseRef # "none"
          /\ status[promiseRef] = "creating"
          /\ rebuildCaptured' = promiseRef
          /\ rebuildPhase' = "waiting"
          /\ waitOrder' = IF sessionPhase = "waiting" /\ sessionCaptured = promiseRef
                          THEN "sessionFirst" ELSE "none"
          /\ UNCHANGED <<status, promiseRef, sessionPhase, sessionCaptured>>
    /\ UNCHANGED pendingVars

FinishCreate ==
    /\ queue = <<>>
    /\ \E r \in Routers :
         /\ status[r] = "creating"
         /\ LET sessionWaits == sessionPhase = "waiting" /\ sessionCaptured = r
                rebuildWaits == rebuildPhase = "waiting" /\ rebuildCaptured = r
                toAppend == IF sessionWaits /\ rebuildWaits
                            THEN IF waitOrder = "sessionFirst" THEN <<"S", "R">>
                                 ELSE IF waitOrder = "rebuildFirst" THEN <<"R", "S">>
                                 ELSE <<>>
                            ELSE IF sessionWaits THEN <<"S">>
                            ELSE IF rebuildWaits THEN <<"R">>
                            ELSE <<>>
            IN /\ status' = [status EXCEPT ![r] = "live"]
               /\ queue' = queue \o toAppend
               /\ sessionPhase' = IF sessionWaits THEN "queued" ELSE sessionPhase
               /\ rebuildPhase' = IF rebuildWaits THEN "queued" ELSE rebuildPhase
               /\ waitOrder' = IF sessionWaits \/ rebuildWaits THEN "none" ELSE waitOrder
               /\ UNCHANGED <<promiseRef, sessionCaptured, rebuildCaptured>>
    /\ UNCHANGED pendingVars

FinishCreateFail ==
    /\ queue = <<>>
    /\ \E r \in Routers :
         /\ status[r] = "creating"
         /\ promiseRef = r
         /\ status' = [status EXCEPT ![r] = "disposed"]
         /\ promiseRef' = "none"
         /\ LET sessionWaits == sessionPhase = "waiting" /\ sessionCaptured = r
                rebuildWaits == rebuildPhase = "waiting" /\ rebuildCaptured = r
            IN /\ sessionPhase' = IF sessionWaits THEN "idle" ELSE sessionPhase
               /\ sessionCaptured' = IF sessionWaits THEN "none" ELSE sessionCaptured
               /\ rebuildPhase' = IF rebuildWaits THEN "idle" ELSE rebuildPhase
               /\ rebuildCaptured' = IF rebuildWaits THEN "idle" ELSE rebuildPhase
               /\ rebuildCaptured' = IF rebuildWaits THEN "none" ELSE rebuildCaptured
               /\ waitOrder' = IF sessionWaits \/ rebuildWaits THEN "none" ELSE waitOrder
               /\ UNCHANGED queue
    /\ UNCHANGED pendingVars

-----------------------------------------------------------------------------

DrainSession ==
    /\ Len(queue) > 0
    /\ Head(queue) = "S"
    /\ sessionPhase = "queued"
    /\ queue' = Tail(queue)
    /\ IF sessionCaptured = "none"
       THEN \/ /\ promiseRef = "none"
                 /\ \E r \in Routers :
                      /\ status[r] = "unborn"
                      /\ status' = [status EXCEPT ![r] = "creating"]
                      /\ promiseRef' = r
                      /\ sessionPhase' = "idle"
                      /\ sessionCaptured' = "none"
                      /\ UNCHANGED <<rebuildPhase, rebuildCaptured, waitOrder>>
            \/ /\ promiseRef # "none"
                 /\ sessionPhase' = "idle"
                 /\ sessionCaptured' = "none"
                 /\ UNCHANGED <<status, promiseRef, rebuildPhase, rebuildCaptured, waitOrder>>
       ELSE \/ /\ promiseRef # sessionCaptured
                 /\ sessionPhase' = "idle"
                 /\ sessionCaptured' = "none"
                 /\ UNCHANGED <<status, promiseRef, rebuildPhase, rebuildCaptured, waitOrder>>
            \/ /\ promiseRef = sessionCaptured
                 /\ status[sessionCaptured] \in {"live", "disposed"}
                 /\ LET base == IF status[sessionCaptured] = "live"
                                THEN [status EXCEPT ![sessionCaptured] = "disposed"]
                                ELSE status
                    IN \E r \in Routers :
                         /\ base[r] = "unborn"
                         /\ status' = [base EXCEPT ![r] = "creating"]
                         /\ promiseRef' = r
                         /\ sessionPhase' = "idle"
                         /\ sessionCaptured' = "none"
                         /\ UNCHANGED <<rebuildPhase, rebuildCaptured, waitOrder>>
    /\ UNCHANGED pendingVars

DrainRebuild ==
    /\ Len(queue) > 0
    /\ Head(queue) = "R"
    /\ rebuildPhase = "queued"
    /\ queue' = Tail(queue)
    /\ \/ /\ promiseRef # rebuildCaptured
          /\ rebuildPhase' = "idle"
          /\ rebuildCaptured' = "none"
          /\ UNCHANGED <<status, promiseRef, sessionPhase, sessionCaptured, waitOrder>>
       \/ /\ promiseRef = rebuildCaptured
          /\ status[rebuildCaptured] \in {"live", "disposed"}
          /\ \/ /\ rebuildPhase' = "idle"
                /\ rebuildCaptured' = "none"
                /\ UNCHANGED <<status, promiseRef, sessionPhase, sessionCaptured, waitOrder>>
             \/ /\ LET base == IF status[rebuildCaptured] = "live"
                               THEN [status EXCEPT ![rebuildCaptured] = "disposed"]
                               ELSE status
                   IN \E r \in Routers :
                        /\ base[r] = "unborn"
                        /\ status' = [base EXCEPT ![r] = "creating"]
                        /\ promiseRef' = r
                        /\ rebuildPhase' = "idle"
                        /\ rebuildCaptured' = "none"
                        /\ UNCHANGED <<sessionPhase, sessionCaptured, waitOrder>>
    /\ UNCHANGED pendingVars

-----------------------------------------------------------------------------

Next ==
    \/ EnsureRouter
    \/ SessionEnterQueue
    \/ SessionEnterWait
    \/ SwitchAskConfirm
    \/ SwitchAbandonConfirm
    \/ SwitchConfirmCancelPending
    \/ EnvArriveDesktopPending
    \/ EnvAnswerDesktopPending
    \/ EnvArriveImPending
    \/ QueueRebuildEntry
    \/ DrainRebuildEntry
    \/ FinishCreate
    \/ FinishCreateFail
    \/ DrainSession
    \/ DrainRebuild

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------

TypeOK ==
    /\ status \in [Routers -> {"unborn", "creating", "live", "disposed"}]
    /\ promiseRef \in Routers \cup {"none"}
    /\ sessionPhase \in {"idle", "waiting", "queued", "confirming"}
    /\ sessionCaptured \in Routers \cup {"none"}
    /\ rebuildPhase \in {"idle", "waiting", "queued"}
    /\ rebuildCaptured \in Routers \cup {"none"}
    /\ queue \in Seq({"S", "R", "E"})
    /\ waitOrder \in {"none", "sessionFirst", "rebuildFirst"}
    /\ pendingDesktop \in SUBSET DesktopMsgs
    /\ pendingIm \in SUBSET ImMsgs
    /\ draft \in SUBSET DesktopMsgs
    /\ liveWorkers \in SUBSET WIds

PromiseRefNotDisposed ==
    IF promiseRef = "none" THEN TRUE ELSE status[promiseRef] # "disposed"

WaitingOnCreating ==
    /\ (sessionPhase = "waiting") => (status[sessionCaptured] = "creating")
    /\ (rebuildPhase = "waiting") => (status[rebuildCaptured] = "creating")

BothWaitingOrdered ==
    (sessionPhase = "waiting" /\ rebuildPhase = "waiting") => (waitOrder # "none")

AtMostOneLive ==
    Cardinality({r \in Routers : status[r] = "live"}) <= 1

\* 已进入草稿的原追问不残留在待处理队列中（先出队、再写草稿、不双处理）
DraftDisjointFromPending ==
    draft \cap pendingDesktop = {}

\* 桌面取消动作绝不把 IM 等待项移入桌面草稿
ImPendingNotInDesktopDraft ==
    draft \cap pendingIm = {}

\* 切换/重建生命周期动作从不取消已派发的后台 Worker（liveWorkers 恒为 WIds）
WorkersNotCancelledBySwitch ==
    liveWorkers = WIds

=============================================================================
