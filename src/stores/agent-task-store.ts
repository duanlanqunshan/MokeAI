import { create } from "zustand"
import {
  DEFAULT_AGENT_OPERATOR_CONFIG,
  type AgentOperatorConfig,
} from "@/lib/agent/agent-settings"
import type { MokeTask } from "@/lib/agent/task-types"

/** Rust 本地控制服务的运行状态（moke_control_apply / moke_control_status 的返回） */
export interface AgentControlStatus {
  enabled: boolean
  running: boolean
  port: number | null
  discoveryPath: string
}

interface AgentTaskUiState {
  /** 当前项目最近的任务（来自任务控制器；不含正文） */
  tasks: MokeTask[]
  /** 常驻设置（设置 → 小说 → 外部 Agent） */
  config: AgentOperatorConfig
  /** 运行横幅上的临时覆盖；null = 跟随常驻设置 */
  tempAutoSave: boolean | null
  controlStatus: AgentControlStatus | null
  setTasks: (tasks: MokeTask[]) => void
  setConfig: (config: AgentOperatorConfig) => void
  setTempAutoSave: (value: boolean | null) => void
  setControlStatus: (status: AgentControlStatus | null) => void
}

export const useAgentTaskStore = create<AgentTaskUiState>((set) => ({
  tasks: [],
  config: { ...DEFAULT_AGENT_OPERATOR_CONFIG },
  tempAutoSave: null,
  controlStatus: null,
  setTasks: (tasks) => set({ tasks }),
  setConfig: (config) => set({ config }),
  setTempAutoSave: (tempAutoSave) => set({ tempAutoSave }),
  setControlStatus: (controlStatus) => set({ controlStatus }),
}))

/** 有效自动保存值：横幅临时覆盖优先，其次常驻设置 */
export function resolveEffectiveAutoSave(
  config: AgentOperatorConfig,
  tempAutoSave: boolean | null,
): boolean {
  return typeof tempAutoSave === "boolean" ? tempAutoSave : config.autoSave
}

/** 横幅要展示的任务：优先运行中/待确认，其次排队中 */
export function selectBannerTask(tasks: MokeTask[]): MokeTask | null {
  return (
    tasks.find((task) => task.status === "running" || task.status === "awaiting_confirm") ??
    tasks.find((task) => task.status === "queued") ??
    null
  )
}

export const AGENT_TASK_KIND_LABEL: Record<string, string> = {
  deep_edit: "深度改稿",
  review_chapter: "审稿",
  extract_memory: "提取记忆",
  write_chapter: "写新章",
  generate_outline: "生成大纲",
}
