import { describe, expect, it, vi } from "vitest"
import { AgentTaskController, type PendingChapterWrite } from "./task-controller"
import type { AgentAuditEntry } from "./agent-audit"
import { handleControlRequest, type ControlApiDeps } from "./control-api"

const SECRET_TEXT = "这是绝对不能外泄的章节正文"

const WRITE: PendingChapterWrite = {
  chapterNumber: 3,
  chapterPath: "E:/Novel/wiki/chapters/第3章.md",
  originalContent: "原正文",
  modifiedContent: `${SECRET_TEXT}（改写后）`,
}

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function setup(options: {
  autoSave?: boolean
  projectPath?: string | null
  llmUsable?: boolean
  tempAutoSave?: boolean | null
  gate?: Promise<unknown>
} = {}) {
  const audits: AgentAuditEntry[] = []
  const applied = vi.fn(async () => ({ ok: true as const }))
  const controller = new AgentTaskController({
    runner: async () => {
      if (options.gate) await options.gate
      return {
        summary: { title: "第3章 夜行", words: 4321, checks: ["新增 2 行 / 删除 1 行"], message: "已完成改写" },
        pendingWrites: [WRITE],
      }
    },
    applyWrites: applied,
    now: () => new Date("2026-12-22T10:00:00.000Z"),
    initialAutoSave: options.autoSave ?? false,
    createId: (() => {
      let n = 0
      return () => `t_${++n}`
    })(),
  })
  const listChapters = vi.fn(async () => [
    { chapterNumber: 3, title: "第3章 夜行", words: 1200, hasSnapshot: false },
  ])
  const deps: ControlApiDeps = {
    controller,
    getProjectPath: () => (options.projectPath === undefined ? "E:/Novel" : options.projectPath),
    listChapters,
    isLlmUsable: () => options.llmUsable ?? true,
    getTempAutoSave: () => options.tempAutoSave ?? null,
    audit: (entry) => {
      audits.push(entry)
    },
    now: () => new Date("2026-12-22T10:00:00.000Z"),
  }
  return { controller, deps, audits, applied, listChapters }
}

describe("handleControlRequest", () => {
  it("只开放 /v1/*，未知路径 404", async () => {
    const { deps } = setup()
    expect((await handleControlRequest({ method: "GET", path: "/v1/../secret" }, deps)).status).toBe(404)
    expect((await handleControlRequest({ method: "GET", path: "/files" }, deps)).status).toBe(404)
    expect((await handleControlRequest({ method: "GET", path: "/v1/nope" }, deps)).status).toBe(404)
    const health = await handleControlRequest({ method: "GET", path: "/v1/health" }, deps)
    expect(health.status).toBe(200)
    expect(health.body).toMatchObject({ ok: true, app: "Moke" })
  })

  it("/v1/status 汇总自动保存、模型可用性与当前任务，不带正文", async () => {
    const gate = deferred()
    const { deps, controller } = setup({ autoSave: true, tempAutoSave: false, llmUsable: false, gate: gate.promise })
    const task = controller.submit({ kind: "review_chapter", chapterNumber: 3 })
    await vi.waitFor(() => expect(controller.getTask(task.id)?.status).toBe("running"))

    const res = await handleControlRequest({ method: "GET", path: "/v1/status" }, deps)
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      ok: true,
      app: "Moke",
      projectPath: "E:/Novel",
      autoSave: true,
      tempAutoSave: false,
      llm: { writing: false, review: false, extract: false },
      taskCount: 1,
    })
    expect((res.body.currentTask as { id: string }).id).toBe(task.id)
    expect(JSON.stringify(res.body)).not.toContain(SECRET_TEXT)
    gate.resolve()
    await controller.waitForTask(task.id, { timeoutMs: 2000 })
  })

  it("/v1/chapters 无项目返回 409，有项目返回章节目录", async () => {
    const noProject = setup({ projectPath: null })
    const failed = await handleControlRequest({ method: "GET", path: "/v1/chapters" }, noProject.deps)
    expect(failed.status).toBe(409)
    expect(failed.body.error).toContain("请先")

    const { deps, listChapters } = setup()
    const res = await handleControlRequest({ method: "GET", path: "/v1/chapters" }, deps)
    expect(res.status).toBe(200)
    expect(listChapters).toHaveBeenCalledWith("E:/Novel")
    expect(res.body).toMatchObject({
      ok: true,
      chapters: [{ chapterNumber: 3, title: "第3章 夜行", words: 1200, hasSnapshot: false }],
    })
  })

  it("POST /v1/tasks 拒绝不支持的种类并记审计", async () => {
    const { deps, audits, controller } = setup()
    const res = await handleControlRequest(
      { method: "POST", path: "/v1/tasks", body: { kind: "generate_outline" } },
      deps,
    )
    expect(res.status).toBe(400)
    expect(res.body.error).toContain("不支持的任务类型")
    expect(controller.listTasks()).toHaveLength(0)
    expect(audits).toEqual([{ action: "start_task", detail: "generate_outline", ok: false }])
  })

  it("POST /v1/tasks 接受 write_chapter（写新章）", async () => {
    const { deps } = setup()
    const res = await handleControlRequest(
      { method: "POST", path: "/v1/tasks", body: { kind: "write_chapter", chapterNumber: 5 } },
      deps,
    )
    expect(res.status).toBe(200)
    expect(res.body.task).toMatchObject({ kind: "write_chapter", chapterNumber: 5 })
  })

  it("autoSave 关：wait 停在待确认，confirm 后才写盘，全程响应不含正文", async () => {
    const { deps, audits, applied } = setup({ autoSave: false })
    const submit = await handleControlRequest(
      { method: "POST", path: "/v1/tasks", body: { kind: "deep_edit", chapterNumber: 3, request: "润色" } },
      deps,
    )
    expect(submit.status).toBe(200)
    const taskId = (submit.body.task as { id: string }).id
    expect(submit.body.task).toMatchObject({ kind: "deep_edit", chapterNumber: 3, status: "queued" })

    const wait = await handleControlRequest(
      { method: "POST", path: `/v1/tasks/${taskId}/wait`, body: { timeoutMs: 2000 } },
      deps,
    )
    expect(wait.status).toBe(200)
    expect(wait.body.task).toMatchObject({ status: "awaiting_confirm", result: { saved: false } })
    expect(wait.body.timedOut).toBe(false)
    expect(applied).not.toHaveBeenCalled()

    const confirm = await handleControlRequest(
      { method: "POST", path: `/v1/tasks/${taskId}/confirm` },
      deps,
    )
    expect(confirm.status).toBe(200)
    expect(confirm.body.task).toMatchObject({ status: "done", result: { saved: true, title: "第3章 夜行" } })
    expect(applied).toHaveBeenCalledTimes(1)

    const serialized = JSON.stringify([submit.body, wait.body, confirm.body])
    expect(serialized).not.toContain(SECRET_TEXT)
    expect(serialized).not.toContain("改写后")
    expect(audits.map((entry) => entry.action)).toEqual(["start_task", "confirm_save"])
    expect(audits.every((entry) => entry.ok)).toBe(true)
  })

  it("autoSave 开：任务完成直接写盘并标 saved", async () => {
    const { deps, applied } = setup({ autoSave: true })
    const submit = await handleControlRequest(
      { method: "POST", path: "/v1/tasks", body: { kind: "deep_edit", chapterNumber: 3 } },
      deps,
    )
    const taskId = (submit.body.task as { id: string }).id
    const wait = await handleControlRequest(
      { method: "POST", path: `/v1/tasks/${taskId}/wait`, body: {} },
      deps,
    )
    expect(wait.body.task).toMatchObject({ status: "done", result: { saved: true } })
    expect(applied).toHaveBeenCalledTimes(1)
  })

  it("GET/POST /v1/tasks 与单任务查询、取消、放弃", async () => {
    const { deps, controller, audits } = setup({ autoSave: false })
    const submit = await handleControlRequest(
      { method: "POST", path: "/v1/tasks", body: { kind: "review_chapter", chapterNumber: 3 } },
      deps,
    )
    const taskId = (submit.body.task as { id: string }).id
    await handleControlRequest({ method: "POST", path: `/v1/tasks/${taskId}/wait` }, deps)

    const list = await handleControlRequest({ method: "GET", path: "/v1/tasks" }, deps)
    expect((list.body.tasks as unknown[]).length).toBe(1)

    const one = await handleControlRequest({ method: "GET", path: `/v1/tasks/${taskId}` }, deps)
    expect(one.status).toBe(200)
    expect(one.body.task).toMatchObject({ id: taskId })

    const discard = await handleControlRequest({ method: "POST", path: `/v1/tasks/${taskId}/discard` }, deps)
    expect(discard.status).toBe(200)
    expect(discard.body.task).toMatchObject({ status: "cancelled" })
    expect(controller.hasPendingWrite(taskId)).toBe(false)
    expect(audits.map((entry) => entry.action)).toEqual(["start_task", "discard_task"])
  })

  it("cancel 接口取消运行中/待确认任务并记审计", async () => {
    const { deps, audits } = setup({ autoSave: false })
    const submit = await handleControlRequest(
      { method: "POST", path: "/v1/tasks", body: { kind: "deep_edit", chapterNumber: 3 } },
      deps,
    )
    const taskId = (submit.body.task as { id: string }).id
    await handleControlRequest({ method: "POST", path: `/v1/tasks/${taskId}/wait` }, deps)
    const cancel = await handleControlRequest({ method: "POST", path: `/v1/tasks/${taskId}/cancel` }, deps)
    expect(cancel.status).toBe(200)
    expect(cancel.body.task).toMatchObject({ status: "cancelled" })
    expect(audits[audits.length - 1]).toMatchObject({ action: "cancel_task", taskId, ok: true })
  })

  it("未知任务 404、方法不符 405、confirm 不在待确认时 409 并记失败审计", async () => {
    const gate = deferred()
    const { deps, audits, controller } = setup({ autoSave: false, gate: gate.promise })
    expect((await handleControlRequest({ method: "GET", path: "/v1/tasks/nope" }, deps)).status).toBe(404)
    expect((await handleControlRequest({ method: "POST", path: "/v1/tasks/nope/wait" }, deps)).status).toBe(404)
    expect((await handleControlRequest({ method: "DELETE", path: "/v1/tasks" }, deps)).status).toBe(405)
    expect((await handleControlRequest({ method: "GET", path: "/v1/health" }, deps)).status).toBe(200)
    expect((await handleControlRequest({ method: "POST", path: "/v1/health" }, deps)).status).toBe(405)

    const submit = await handleControlRequest(
      { method: "POST", path: "/v1/tasks", body: { kind: "deep_edit", chapterNumber: 3 } },
      deps,
    )
    const taskId = (submit.body.task as { id: string }).id
    await vi.waitFor(() => expect(controller.getTask(taskId)?.status).toBe("running"))
    const early = await handleControlRequest({ method: "POST", path: `/v1/tasks/${taskId}/confirm` }, deps)
    expect(early.status).toBe(409)
    expect(audits.some((entry) => entry.action === "confirm_save" && !entry.ok)).toBe(true)
    gate.resolve()
    await handleControlRequest({ method: "POST", path: `/v1/tasks/${taskId}/wait` }, deps)
  })

  it("POST /v1/config/auto-save 切换控制器自动保存并记审计", async () => {
    const { deps, controller, audits } = setup({ autoSave: false })
    const bad = await handleControlRequest(
      { method: "POST", path: "/v1/config/auto-save", body: { enabled: "yes" } },
      deps,
    )
    expect(bad.status).toBe(400)

    const res = await handleControlRequest(
      { method: "POST", path: "/v1/config/auto-save", body: { enabled: true } },
      deps,
    )
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ ok: true, autoSave: true })
    expect(controller.isAutoSaveEnabled()).toBe(true)
    expect(audits).toEqual([{ action: "set_auto_save", detail: "enabled=true", ok: true }])

    const wrongMethod = await handleControlRequest({ method: "GET", path: "/v1/config/auto-save" }, deps)
    expect(wrongMethod.status).toBe(405)
  })
})
