import {
  createBashToolDefinition,
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  defineTool,
  type BashSpawnHook,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent'

const SENSITIVE_ENV_KEY_PATTERNS: readonly RegExp[] = [
  /^OPENAI_API_KEY$/i,
  /^ANTHROPIC_(?:API_KEY|AUTH_TOKEN|OAUTH_TOKEN)$/i,
  /^GEMINI_API_KEY$/i,
  /^GOOGLE_API_KEY$/i,
  /^SILICONFLOW_API_KEY$/i,
  /^DEEPSEEK_API_KEY$/i,
  /^OPENROUTER_API_KEY$/i,
  /^AZURE_OPENAI_API_KEY$/i,
  /^MISTRAL_API_KEY$/i,
  /^GROQ_API_KEY$/i,
  /^XAI_API_KEY$/i,
  /^AWS_SECRET_ACCESS_KEY$/i,
  /^AWS_SESSION_TOKEN$/i,
  /^GITHUB_TOKEN$/i,
  /^GH_TOKEN$/i,
]

export function sanitizeSandboxEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (SENSITIVE_ENV_KEY_PATTERNS.some((pattern) => pattern.test(key))) continue
    sanitized[key] = value
  }
  return sanitized
}

export function createSanitizedBashSpawnHook(): BashSpawnHook {
  return ({ command, cwd, env }) => ({
    command,
    cwd,
    env: sanitizeSandboxEnv(env),
  })
}

export interface SandboxBackend {
  readonly kind: 'local'
  createWorkerBuiltinTools: () => ToolDefinition[]
  createRouterBashTool: (promptSnippet: string) => ToolDefinition
  dispose: () => Promise<void> | void
}

export function createLocalSandboxBackend(cwd: string): SandboxBackend {
  const spawnHook = createSanitizedBashSpawnHook()
  return {
    kind: 'local',
    createWorkerBuiltinTools: () => [
      defineTool(createReadToolDefinition(cwd)),
      defineTool(createEditToolDefinition(cwd)),
      defineTool(createWriteToolDefinition(cwd)),
      defineTool(createBashToolDefinition(cwd, { spawnHook })),
    ],
    createRouterBashTool: (promptSnippet: string) =>
      defineTool({
        ...createBashToolDefinition(cwd, { spawnHook }),
        promptSnippet,
        promptGuidelines: [],
      }),
    dispose: () => {},
  }
}
