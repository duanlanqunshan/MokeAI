/**
 * 外部 Agent「操作员模式」的全局开关配置。
 *
 * 持久化在 app-state.json（与 clipServerConfig 同级），不跟项目走：
 * - allowControl：是否允许外部 Agent 通过本地控制服务驱动应用（总闸，默认关）。
 * - autoSave：任务完成后是否直接备份 + 写回章节文件（默认开；关掉则停在「待确认」）。
 * - autoExtractMemory：写回成功后是否自动跑一次章节记忆提取（默认关）。
 */
export interface AgentOperatorConfig {
  allowControl: boolean
  autoSave: boolean
  autoExtractMemory: boolean
}

export const DEFAULT_AGENT_OPERATOR_CONFIG: AgentOperatorConfig = {
  allowControl: false,
  autoSave: true,
  autoExtractMemory: false,
}

function pickBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback
}

export function normalizeAgentOperatorConfig(
  input: Partial<AgentOperatorConfig> | null | undefined,
): AgentOperatorConfig {
  return {
    allowControl: pickBoolean(input?.allowControl, DEFAULT_AGENT_OPERATOR_CONFIG.allowControl),
    autoSave: pickBoolean(input?.autoSave, DEFAULT_AGENT_OPERATOR_CONFIG.autoSave),
    autoExtractMemory: pickBoolean(
      input?.autoExtractMemory,
      DEFAULT_AGENT_OPERATOR_CONFIG.autoExtractMemory,
    ),
  }
}
