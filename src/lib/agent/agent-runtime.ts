import { isTauri } from "@/lib/platform"
import { loadAgentOperatorConfig } from "@/lib/project-store"
import { resolveNovelModel } from "@/lib/novel/model-resolver"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import { useWikiStore } from "@/stores/wiki-store"
import {
  resolveEffectiveAutoSave,
  useAgentTaskStore,
  type AgentControlStatus,
} from "@/stores/agent-task-store"
import { appendAgentAudit } from "./agent-audit"
import {
  normalizeAgentOperatorConfig,
  type AgentOperatorConfig,
} from "./agent-settings"
import { listChapterCatalog } from "./chapter-catalog"
import { handleControlRequest, type ControlRequest } from "./control-api"
import {
  getAgentTaskService,
  reloadAgentTaskServiceForProject,
} from "./task-service"
import type { MokeTask } from "./task-types"

/**
 * 外部 Agent「操作员模式」的运行时接线：
 * - 启动时读设置 → 同步控制器 autoSave → 拉起 Rust 本地控制服务（仅当允许外部控制）；
 * - 订阅控制器任务变化 → 界面 store（运行横幅）；
 * - 监听 Rust 转发来的控制请求（moke-control-request）→ 控制 API → 回传（moke_control_respond）；
 * - 切换/关闭项目时重新加载任务队列并刷新发现文件里的 projectPath。
 */

const CONTROL_REQUEST_EVENT = "moke-control-request"

let initialized = false
let controlListenerPromise: Promise<void> | null = null

function currentConfig(): AgentOperatorConfig {
  return useWikiStore.getState().agentOperatorConfig
}

function effectiveAutoSave(config: AgentOperatorConfig = currentConfig()): boolean {
  return resolveEffectiveAutoSave(config, useAgentTaskStore.getState().tempAutoSave)
}

async function applyControlService(enabled: boolean): Promise<AgentControlStatus | null> {
  if (!isTauri()) return null
  const { invoke } = await import("@tauri-apps/api/core")
  const projectPath = useWikiStore.getState().project?.path ?? null
  const status = await invoke<AgentControlStatus>("moke_control_apply", { enabled, projectPath })
  useAgentTaskStore.getState().setControlStatus(status)
  return status
}

async function ensureControlListener(): Promise<void> {
  if (!isTauri()) return
  if (controlListenerPromise) return controlListenerPromise
  controlListenerPromise = (async () => {
    const { listen } = await import("@tauri-apps/api/event")
    const { invoke } = await import("@tauri-apps/api/core")
    await listen<{ id: string } & ControlRequest>(CONTROL_REQUEST_EVENT, (event) => {
      const { id, ...request } = event.payload ?? ({} as { id: string } & ControlRequest)
      if (!id) return
      void (async () => {
        let response: { status: number; body: Record<string, unknown> }
        try {
          response = await handleControlRequest(request, buildControlDeps())
        } catch (error) {
          response = {
            status: 500,
            body: { ok: false, error: error instanceof Error ? error.message : String(error) },
          }
        }
        try {
          await invoke("moke_control_respond", { id, response })
        } catch (error) {
          console.warn("[agent] 回传控制响应失败：", error)
        }
      })()
    })
  })()
  return controlListenerPromise
}

export function buildControlDeps() {
  return {
    controller: getAgentTaskService().controller,
    getProjectPath: () => useWikiStore.getState().project?.path ?? null,
    listChapters: listChapterCatalog,
    isLlmUsable: (taskType: "writing" | "review" | "extract") => {
      const state = useWikiStore.getState()
      return hasUsableLlm(resolveNovelModel(state.llmConfig, state.novelConfig, taskType))
    },
    getTempAutoSave: () => useAgentTaskStore.getState().tempAutoSave,
    audit: (entry: { action: string; taskId?: string; detail?: string; ok: boolean }) =>
      appendAgentAudit(useWikiStore.getState().project?.path ?? null, entry),
  }
}

/** 应用启动时调用一次（幂等）：订阅任务变化 + 读取设置 + 启动控制监听。 */
export async function initAgentRuntime(): Promise<void> {
  if (initialized) return
  initialized = true

  const service = getAgentTaskService()
  service.controller.subscribe((tasks) => {
    useAgentTaskStore.getState().setTasks(tasks)
  })
  useAgentTaskStore.getState().setTasks(service.controller.listTasks())

  try {
    const stored = normalizeAgentOperatorConfig(await loadAgentOperatorConfig())
    useWikiStore.getState().setAgentOperatorConfig(stored)
    useAgentTaskStore.getState().setConfig(stored)
    service.controller.setAutoSave(effectiveAutoSave(stored))
  } catch (error) {
    console.warn("[agent] 读取外部 Agent 设置失败：", error)
  }

  await ensureControlListener().catch((error) => {
    console.warn("[agent] 注册控制请求监听失败：", error)
  })

  // 打开应用时若总闸是开的，直接拉起控制服务（发现文件里同步当前项目路径）
  const config = currentConfig()
  if (config.allowControl) {
    await applyControlService(true).catch((error) => {
      console.warn("[agent] 启动本地控制服务失败：", error)
    })
  }
}

/** 打开/切换/关闭项目后调用：重新加载该项目的任务队列，刷新控制服务发现文件。 */
export async function onAgentProjectChanged(): Promise<void> {
  await initAgentRuntime()
  try {
    await reloadAgentTaskServiceForProject()
  } catch (error) {
    console.warn("[agent] 重新加载任务队列失败：", error)
  }
  useAgentTaskStore.getState().setTasks(getAgentTaskService().controller.listTasks())
  if (useWikiStore.getState().agentOperatorConfig.allowControl) {
    await applyControlService(true).catch((error) => {
      console.warn("[agent] 刷新本地控制服务失败：", error)
    })
  }
}

/** 设置页保存时调用：落 store + 同步控制器 autoSave + 启停控制服务。 */
export function applyAgentOperatorConfig(config: AgentOperatorConfig): void {
  const normalized = normalizeAgentOperatorConfig(config)
  useWikiStore.getState().setAgentOperatorConfig(normalized)
  useAgentTaskStore.getState().setConfig(normalized)
  getAgentTaskService().controller.setAutoSave(effectiveAutoSave(normalized))
  void applyControlService(normalized.allowControl).catch((error) => {
    console.warn("[agent] 应用本地控制服务开关失败：", error)
  })
}

/** 运行横幅的临时开关（不写设置；仅本次运行有效）。传 null 恢复跟随常驻设置。 */
export function setAgentTempAutoSave(value: boolean | null): void {
  useAgentTaskStore.getState().setTempAutoSave(value)
  getAgentTaskService().controller.setAutoSave(effectiveAutoSave())
}

export function cancelAgentTask(taskId: string): MokeTask | null {
  try {
    return getAgentTaskService().controller.cancelTask(taskId)
  } catch (error) {
    console.warn("[agent] 取消任务失败：", error)
    return null
  }
}

export function discardAgentTask(taskId: string): MokeTask | null {
  try {
    return getAgentTaskService().controller.discardTask(taskId)
  } catch (error) {
    console.warn("[agent] 放弃任务失败：", error)
    return null
  }
}

export async function confirmAgentTask(taskId: string): Promise<MokeTask | null> {
  try {
    return await getAgentTaskService().controller.confirmSave(taskId)
  } catch (error) {
    console.warn("[agent] 确认保存失败：", error)
    return null
  }
}

/** 测试用：重置运行时状态（不影响控制器里的任务）。 */
export function __resetAgentRuntimeForTest(): void {
  initialized = false
  controlListenerPromise = null
}
