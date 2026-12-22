import type { AgentAuditEntry } from "./agent-audit"
import type { ChapterCatalogItem } from "./chapter-catalog"
import type { AgentTaskController } from "./task-controller"
import {
  isSupportedTaskKind,
  isTerminalTaskStatus,
  type MokeTask,
  type MokeTaskKind,
} from "./task-types"

/**
 * Moke 本地控制服务的请求分发（纯函数，方便测试）。
 *
 * Rust 侧只负责绑 127.0.0.1 + 校验 token + 经 Tauri event 把请求送进前端，
 * 这里把 `/v1/*` 路由映射到任务控制器 / 章节目录 / 开关。
 * 只暴露「动作型」接口：不给读正文、不给按路径读写文件。
 */

export interface ControlRequest {
  method: string
  path: string
  body?: unknown
}

export interface ControlResponse {
  status: number
  body: Record<string, unknown>
}

export type ControlLlmTask = "writing" | "review" | "extract"

export interface ControlApiDeps {
  controller: Pick<
    AgentTaskController,
    | "listTasks"
    | "getTask"
    | "submit"
    | "waitForTask"
    | "cancelTask"
    | "confirmSave"
    | "discardTask"
    | "setAutoSave"
    | "isAutoSaveEnabled"
  >
  getProjectPath: () => string | null
  listChapters: (projectPath: string) => Promise<ChapterCatalogItem[]>
  isLlmUsable: (taskType: ControlLlmTask) => boolean
  /** 横幅临时覆盖（null = 跟随常驻设置） */
  getTempAutoSave?: () => boolean | null
  audit?: (entry: AgentAuditEntry) => Promise<void> | void
  now?: () => Date
}

const WAIT_DEFAULT_MS = 30_000
const WAIT_MIN_MS = 1_000
const WAIT_MAX_MS = 30_000

function ok(body: Record<string, unknown>, status = 200): ControlResponse {
  return { status, body: { ok: true, ...body } }
}

function fail(status: number, error: string): ControlResponse {
  return { status, body: { ok: false, error } }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? "")
}

function asRecord(body: unknown): Record<string, unknown> {
  return body && typeof body === "object" && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : {}
}

function describeTask(task: Pick<MokeTask, "kind" | "chapterNumber">): string {
  return task.chapterNumber ? `${task.kind}#${task.chapterNumber}` : String(task.kind)
}

async function audit(deps: ControlApiDeps, entry: AgentAuditEntry): Promise<void> {
  if (!deps.audit) return
  try {
    await deps.audit(entry)
  } catch {
    // 审计失败不影响控制请求
  }
}

function currentTaskOf(tasks: MokeTask[]): MokeTask | null {
  const live = tasks.find((task) => task.status === "running" || task.status === "awaiting_confirm")
  if (live) return live
  const queued = tasks.find((task) => task.status === "queued")
  return queued ?? null
}

export async function handleControlRequest(
  request: ControlRequest,
  deps: ControlApiDeps,
): Promise<ControlResponse> {
  const method = String(request.method ?? "").toUpperCase()
  const rawPath = String(request.path ?? "").split("?")[0]
  const path = rawPath.length > 1 ? rawPath.replace(/\/+$/, "") : rawPath

  if (!path.startsWith("/v1/")) return fail(404, "未知接口（只开放 /v1/*）")
  if (!method) return fail(400, "缺少请求方法")

  try {
    if (path === "/v1/health") {
      if (method !== "GET") return fail(405, "只支持 GET /v1/health")
      return ok({ app: "Moke" })
    }

    if (path === "/v1/status") {
      if (method !== "GET") return fail(405, "只支持 GET /v1/status")
      const tasks = deps.controller.listTasks()
      return ok({
        app: "Moke",
        projectPath: deps.getProjectPath(),
        autoSave: deps.controller.isAutoSaveEnabled(),
        tempAutoSave: deps.getTempAutoSave?.() ?? null,
        llm: {
          writing: deps.isLlmUsable("writing"),
          review: deps.isLlmUsable("review"),
          extract: deps.isLlmUsable("extract"),
        },
        currentTask: currentTaskOf(tasks),
        taskCount: tasks.length,
      })
    }

    if (path === "/v1/chapters") {
      if (method !== "GET") return fail(405, "只支持 GET /v1/chapters")
      const projectPath = deps.getProjectPath()
      if (!projectPath) return fail(409, "尚未打开项目，请先在 Moke 中打开小说项目")
      const chapters = await deps.listChapters(projectPath)
      return ok({ projectPath, chapters })
    }

    if (path === "/v1/tasks") {
      if (method === "GET") return ok({ tasks: deps.controller.listTasks() })
      if (method !== "POST") return fail(405, "只支持 GET / POST /v1/tasks")
      return submitTask(asRecord(request.body), deps)
    }

    if (path === "/v1/config/auto-save") {
      if (method !== "POST") return fail(405, "只支持 POST /v1/config/auto-save")
      const body = asRecord(request.body)
      if (typeof body.enabled !== "boolean") return fail(400, "enabled 必须是布尔值")
      deps.controller.setAutoSave(body.enabled)
      await audit(deps, {
        action: "set_auto_save",
        detail: `enabled=${body.enabled}`,
        ok: true,
      })
      return ok({ autoSave: deps.controller.isAutoSaveEnabled() })
    }

    const taskRoute = path.match(/^\/v1\/tasks\/([^/]+)(?:\/(wait|cancel|confirm|discard))?$/)
    if (!taskRoute) return fail(404, `未知接口：${path}`)
    const taskId = decodeURIComponent(taskRoute[1])
    const action = taskRoute[2]

    if (!action) {
      if (method !== "GET") return fail(405, "只支持 GET /v1/tasks/:id")
      const task = deps.controller.getTask(taskId)
      if (!task) return fail(404, `未找到任务：${taskId}`)
      return ok({ task })
    }

    if (method !== "POST") return fail(405, `只支持 POST /v1/tasks/:id/${action}`)

    if (action === "wait") {
      const task = deps.controller.getTask(taskId)
      if (!task) return fail(404, `未找到任务：${taskId}`)
      const body = asRecord(request.body)
      const requested = typeof body.timeoutMs === "number" ? body.timeoutMs : WAIT_DEFAULT_MS
      const timeoutMs = Math.min(WAIT_MAX_MS, Math.max(WAIT_MIN_MS, Math.round(requested)))
      const settled = await deps.controller.waitForTask(taskId, { timeoutMs })
      return ok({ task: settled, timedOut: !isTerminalTaskStatus(settled.status) && settled.status !== "awaiting_confirm" })
    }

    const existing = deps.controller.getTask(taskId)
    if (!existing) return fail(404, `未找到任务：${taskId}`)

    if (action === "cancel") {
      const task = deps.controller.cancelTask(taskId)
      await audit(deps, { action: "cancel_task", taskId, detail: describeTask(existing), ok: true })
      return ok({ task })
    }

    if (action === "discard") {
      const task = deps.controller.discardTask(taskId)
      await audit(deps, { action: "discard_task", taskId, detail: describeTask(existing), ok: true })
      return ok({ task })
    }

    if (action === "confirm") {
      try {
        const task = await deps.controller.confirmSave(taskId)
        await audit(deps, {
          action: "confirm_save",
          taskId,
          detail: describeTask(existing),
          ok: task.status === "done",
        })
        return ok({ task })
      } catch (error) {
        await audit(deps, {
          action: "confirm_save",
          taskId,
          detail: describeTask(existing),
          ok: false,
        })
        return fail(409, errorMessage(error))
      }
    }

    return fail(404, `未知接口：${path}`)
  } catch (error) {
    return fail(500, errorMessage(error) || "控制接口内部错误")
  }
}

async function submitTask(
  body: Record<string, unknown>,
  deps: ControlApiDeps,
): Promise<ControlResponse> {
  const kind = typeof body.kind === "string" ? body.kind.trim() : ""
  const chapterNumber = typeof body.chapterNumber === "number" ? body.chapterNumber : undefined
  const request = typeof body.request === "string" ? body.request : undefined
  const detail = chapterNumber ? `${kind}#${chapterNumber}` : kind

  if (!kind || !isSupportedTaskKind(kind)) {
    await audit(deps, { action: "start_task", detail, ok: false })
    return fail(
      400,
      `不支持的任务类型：${kind || "(空)"}（当前支持 deep_edit / review_chapter / extract_memory）`,
    )
  }
  try {
    const task = deps.controller.submit({
      kind: kind as MokeTaskKind,
      chapterNumber,
      request,
    })
    await audit(deps, {
      action: "start_task",
      taskId: task.id,
      detail: describeTask(task),
      ok: true,
    })
    return ok({ task })
  } catch (error) {
    await audit(deps, { action: "start_task", detail, ok: false })
    return fail(400, errorMessage(error))
  }
}
