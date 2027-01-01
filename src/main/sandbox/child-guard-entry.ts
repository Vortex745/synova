import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { DEFAULT_SANDBOX_MODE } from '../../shared/protocol.ts'
import { bindSandboxGuard } from './extension.ts'
import { lookupWorkerGuardBinding } from './guard-registry.ts'

// pi-subagents 子会话必载门禁入口：
// 通过 globalThis Symbol 注册表穿透打包/jiti 模块边界，复用父 Worker 的实时模式与聊天审批桥；
// 未命中注册表时按当前 cwd 与 fail-closed 审查模式兜底，确保子代理无法绕过沙箱门禁。
export default function (pi: ExtensionAPI): void {
  let boundCwd = process.cwd()

  pi.on('session_start', (_event, ctx) => {
    if (ctx.cwd) boundCwd = ctx.cwd
  })

  bindSandboxGuard(pi, {
    profile: 'worker',
    get cwd() {
      return lookupWorkerGuardBinding(boundCwd)?.taskDir ?? boundCwd
    },
    get agentDir() {
      return lookupWorkerGuardBinding(boundCwd)?.agentDir ?? process.env.PI_CODING_AGENT_DIR
    },
    get vaultDir() {
      return lookupWorkerGuardBinding(boundCwd)?.vaultDir
    },
    get taskId() {
      return lookupWorkerGuardBinding(boundCwd)?.taskId
    },
    get taskTitle() {
      return lookupWorkerGuardBinding(boundCwd)?.taskTitle
    },
    getSandboxMode: () => lookupWorkerGuardBinding(boundCwd)?.getSandboxMode() ?? DEFAULT_SANDBOX_MODE,
    requestApproval: async (input) => {
      const binding = lookupWorkerGuardBinding(boundCwd)
      if (!binding?.requestApproval) return 'deny'
      return binding.requestApproval({
        ...input,
        taskId: binding.taskId,
        taskTitle: binding.taskTitle,
        signal: binding.signal,
      })
    },
    get signal() {
      return lookupWorkerGuardBinding(boundCwd)?.signal
    },
  })
}
