import { describe, expect, it, vi } from "vitest"
import {
  AgentTaskController,
  type AgentTaskRunResult,
  type AgentTaskRunner,
  type PendingChapterWrite,
} from "./task-controller"
import type { MokeTask } from "./task-types"

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const WRITE: PendingChapterWrite = {
  chapterNumber: 5,
  chapterPath: "E:/Novel/wiki/chapters/第5章.md",
  originalContent: "原正文",
  modifiedContent: "改写后的正文内容",
  addedLines: 3,
  removedLines: 1,
}

function setup(overrides: {
  runner?: AgentTaskRunner
  applyWrites?: Parameters<typeof createController>[0]["applyWrites"]
  persisted?: MokeTask[]
  initialAutoSave?: boolean
} = {}) {
  const persisted: MokeTask[][] = []
  let counter = 0
  const applyWrites =
    overrides.applyWrites ?? vi.fn(async () => ({ ok: true as const }))
  const runner: AgentTaskRunner =
    overrides.runner ??
    (async () => ({
      summary: { title: "第5章 风起", words: 1234, checks: ["新增 3 行 / 删除 1 行", "局部补丁"] },
      pendingWrites: [WRITE],
    }))
  const controller = createController({
    runner,
    applyWrites,
    persisted: overrides.persisted,
    initialAutoSave: overrides.initialAutoSave,
    persist: async (tasks) => {
      persisted.push(tasks)
    },
    createId: () => `t_${++counter}`,
  })
  return { controller, applyWrites: applyWrites as ReturnType<typeof vi.fn>, runner, persisted }
}

function createController(input: {
  runner: AgentTaskRunner
  applyWrites: (task: MokeTask, writes: PendingChapterWrite[]) => Promise<{ ok: true } | { ok: false; message: string }>
  persisted?: MokeTask[]
  initialAutoSave?: boolean
  persist?: (tasks: MokeTask[]) => Promise<void>
  createId?: () => string
}) {
  return new AgentTaskController({
    runner: input.runner,
    applyWrites: input.applyWrites,
    persist: input.persist,
    loadPersisted: input.persisted ? () => input.persisted! : undefined,
    now: () => new Date("2026-12-22T10:00:00.000Z"),
    createId: input.createId,
    initialAutoSave: input.initialAutoSave,
  })
}

describe("AgentTaskController", () => {
  it("未开启自动保存时，任务停在待确认，不写盘", async () => {
    const { controller, applyWrites } = setup()
    const task = controller.submit({ kind: "deep_edit", chapterNumber: 5, request: "润色第5章" })
    expect(task.status).toBe("queued")

    const settled = await controller.waitForTask(task.id, { timeoutMs: 2000 })
    expect(settled.status).toBe("awaiting_confirm")
    expect(settled.result).toEqual({
      title: "第5章 风起",
      words: 1234,
      checks: ["新增 3 行 / 删除 1 行", "局部补丁"],
      saved: false,
    })
    expect(applyWrites).not.toHaveBeenCalled()
    expect(controller.hasPendingWrite(task.id)).toBe(true)
    // 结果里绝不能出现正文
    expect(JSON.stringify(settled)).not.toContain("改写后的正文内容")
    expect(JSON.stringify(settled)).not.toContain("原正文")
  })

  it("confirmSave 后才写盘，成功即完成并标记 saved", async () => {
    const { controller, applyWrites } = setup()
    const task = controller.submit({ kind: "deep_edit", chapterNumber: 5 })
    await controller.waitForTask(task.id, { timeoutMs: 2000 })

    const done = await controller.confirmSave(task.id)
    expect(done.status).toBe("done")
    expect(done.result?.saved).toBe(true)
    expect(done.result?.message).toBe("已写入章节文件")
    expect(applyWrites).toHaveBeenCalledTimes(1)
    const passedWrites = applyWrites.mock.calls[0][1]
    expect(passedWrites).toEqual([WRITE])
    expect(controller.hasPendingWrite(task.id)).toBe(false)
  })

  it("写盘失败时任务失败且 saved=false", async () => {
    const { controller } = setup({
      applyWrites: vi.fn(async () => ({ ok: false as const, message: "写盘失败：磁盘只读" })),
    })
    const task = controller.submit({ kind: "deep_edit", chapterNumber: 5 })
    await controller.waitForTask(task.id, { timeoutMs: 2000 })
    const failed = await controller.confirmSave(task.id)
    expect(failed.status).toBe("failed")
    expect(failed.result?.saved).toBe(false)
    expect(failed.error).toBe("写盘失败：磁盘只读")
  })

  it("开启自动保存时直接写盘完成，不停在待确认", async () => {
    const { controller, applyWrites } = setup({ initialAutoSave: true })
    const task = controller.submit({ kind: "deep_edit", chapterNumber: 5 })
    const done = await controller.waitForTask(task.id, { timeoutMs: 2000 })
    expect(done.status).toBe("done")
    expect(done.result?.saved).toBe(true)
    expect(applyWrites).toHaveBeenCalledTimes(1)
  })

  it("discardTask 放弃修改且不写盘", async () => {
    const { controller, applyWrites } = setup()
    const task = controller.submit({ kind: "deep_edit", chapterNumber: 5 })
    await controller.waitForTask(task.id, { timeoutMs: 2000 })

    const discarded = controller.discardTask(task.id)
    expect(discarded.status).toBe("cancelled")
    expect(discarded.result?.saved).toBe(false)
    expect(discarded.result?.message).toContain("放弃")
    expect(applyWrites).not.toHaveBeenCalled()
    expect(controller.hasPendingWrite(task.id)).toBe(false)
    await expect(controller.confirmSave(task.id)).rejects.toThrow(/待确认保存/)
  })

  it("取消运行中的任务会中止 signal，且迟到结果被丢弃", async () => {
    const gate = deferred<AgentTaskRunResult>()
    let capturedSignal: AbortSignal | null = null
    const { controller, applyWrites } = setup({
      runner: async (_task, ctx) => {
        capturedSignal = ctx.signal
        ctx.onStage("分析阶段")
        return gate.promise
      },
    })
    const task = controller.submit({ kind: "deep_edit", chapterNumber: 5 })
    // 等 runner 真正开始
    await vi.waitFor(() => expect(capturedSignal).not.toBeNull())
    const running = controller.getTask(task.id)!
    expect(running.status).toBe("running")
    expect(running.stage).toBe("分析阶段")

    const cancelled = controller.cancelTask(task.id)
    expect(cancelled.status).toBe("cancelled")
    expect(capturedSignal!.aborted).toBe(true)

    gate.resolve({ summary: { title: "迟到结果" }, pendingWrites: [WRITE] })
    await new Promise((resolve) => setTimeout(resolve, 10))
    const final = controller.getTask(task.id)!
    expect(final.status).toBe("cancelled")
    expect(controller.hasPendingWrite(task.id)).toBe(false)
    expect(applyWrites).not.toHaveBeenCalled()
  })

  it("任务串行执行：第二个任务等第一个结束后才运行", async () => {
    const order: string[] = []
    const gates = [deferred<AgentTaskRunResult>(), deferred<AgentTaskRunResult>()]
    let index = 0
    const { controller } = setup({
      runner: async (task, ctx) => {
        const mine = index++
        order.push(`start-${task.chapterNumber}`)
        const result = await gates[mine].promise
        order.push(`end-${task.chapterNumber}`)
        void ctx
        return result
      },
    })
    const first = controller.submit({ kind: "deep_edit", chapterNumber: 1 })
    const second = controller.submit({ kind: "deep_edit", chapterNumber: 2 })
    await vi.waitFor(() => expect(order).toEqual(["start-1"]))

    gates[0].resolve({ summary: { title: "第1章" }, pendingWrites: [WRITE] })
    await vi.waitFor(() => expect(order).toEqual(["start-1", "end-1", "start-2"]))
    gates[1].resolve({ summary: { title: "第2章" }, pendingWrites: [WRITE] })
    const done2 = await controller.waitForTask(second.id, { timeoutMs: 2000 })
    expect(done2.status).toBe("awaiting_confirm")
    expect(controller.getTask(first.id)!.status).toBe("awaiting_confirm")
  })

  it("取消排队中的任务：不会执行", async () => {
    const gate = deferred<AgentTaskRunResult>()
    const ran: number[] = []
    const { controller } = setup({
      runner: async (task) => {
        ran.push(task.chapterNumber ?? 0)
        if (task.chapterNumber === 1) return gate.promise
        return { summary: {}, pendingWrites: [WRITE] }
      },
    })
    const first = controller.submit({ kind: "deep_edit", chapterNumber: 1 })
    const second = controller.submit({ kind: "deep_edit", chapterNumber: 2 })
    await vi.waitFor(() => expect(ran).toEqual([1]))

    expect(controller.cancelTask(second.id).status).toBe("cancelled")
    gate.resolve({ summary: { title: "第1章" }, pendingWrites: [WRITE] })
    await controller.waitForTask(first.id, { timeoutMs: 2000 })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(ran).toEqual([1])
    expect(controller.getTask(second.id)!.status).toBe("cancelled")
  })

  it("runner 抛错时任务失败并带中文原因", async () => {
    const { controller } = setup({
      runner: async () => {
        throw new Error("模型调用失败：连接中断")
      },
    })
    const task = controller.submit({ kind: "deep_edit", chapterNumber: 5 })
    const failed = await controller.waitForTask(task.id, { timeoutMs: 2000 })
    expect(failed.status).toBe("failed")
    expect(failed.error).toBe("模型调用失败：连接中断")
  })

  it("waitForTask 超时返回当前快照（仍在运行），不抛错", async () => {
    const gate = deferred<AgentTaskRunResult>()
    const { controller } = setup({ runner: async () => gate.promise })
    const task = controller.submit({ kind: "deep_edit", chapterNumber: 5 })
    const snapshot = await controller.waitForTask(task.id, { timeoutMs: 20 })
    expect(snapshot.status).toBe("running")
    gate.resolve({ summary: {}, pendingWrites: [] })
  })

  it("无待写盘结果的任务直接完成", async () => {
    const { controller } = setup({
      runner: async () => ({ summary: { title: "第5章", message: "无需修改" } }),
    })
    const task = controller.submit({ kind: "review_chapter", chapterNumber: 5 })
    const done = await controller.waitForTask(task.id, { timeoutMs: 2000 })
    expect(done.status).toBe("done")
    expect(done.result?.message).toBe("无需修改")
  })

  it("init 把上次遗留的未完成状态标为 interrupted，不发车执行", async () => {
    const persistedTasks: MokeTask[] = [
      {
        id: "old-running",
        kind: "deep_edit",
        chapterNumber: 1,
        status: "running",
        createdAt: "2026-12-21T00:00:00.000Z",
        updatedAt: "2026-12-21T00:00:00.000Z",
      },
      {
        id: "old-awaiting",
        kind: "deep_edit",
        chapterNumber: 2,
        status: "awaiting_confirm",
        createdAt: "2026-12-21T00:00:00.000Z",
        updatedAt: "2026-12-21T00:00:00.000Z",
      },
      {
        id: "old-queued",
        kind: "deep_edit",
        chapterNumber: 3,
        status: "queued",
        createdAt: "2026-12-21T00:00:00.000Z",
        updatedAt: "2026-12-21T00:00:00.000Z",
      },
      {
        id: "old-done",
        kind: "deep_edit",
        chapterNumber: 4,
        status: "done",
        result: { title: "第4章", saved: true },
        createdAt: "2026-12-21T00:00:00.000Z",
        updatedAt: "2026-12-21T00:00:00.000Z",
      },
    ]
    const ran: string[] = []
    const { controller } = setup({
      persisted: persistedTasks,
      runner: async (task) => {
        ran.push(task.id)
        return { summary: {} }
      },
    })
    await controller.init()

    const tasks = controller.listTasks()
    expect(tasks.map((item) => item.status)).toEqual([
      "interrupted",
      "interrupted",
      "interrupted",
      "done",
    ])
    expect(tasks[1].error).toContain("未保存的修改已丢失")
    expect(tasks[0].error).toContain("已中断")
    expect(ran).toEqual([])
    expect(controller.hasPendingWrite("old-awaiting")).toBe(false)
  })

  it("submit 校验：不支持的种类、缺失章节号都拒绝", () => {
    const { controller } = setup()
    expect(() => controller.submit({ kind: "generate_outline" })).toThrow(/不支持的任务类型/)
    expect(() => controller.submit({ kind: "deep_edit" })).toThrow(/章节号/)
    expect(() => controller.submit({ kind: "deep_edit", chapterNumber: 0 })).toThrow(/章节号/)
    expect(() => controller.submit({ kind: "extract_memory", chapterNumber: 1.5 })).toThrow(/章节号/)
  })

  it("非待确认状态调用 confirmSave 会被拒绝", async () => {
    const { controller } = setup()
    const task = controller.submit({ kind: "deep_edit", chapterNumber: 5 })
    await expect(controller.confirmSave(task.id)).rejects.toThrow()

    const doneTask = controller.submit({ kind: "deep_edit", chapterNumber: 6 })
    await controller.waitForTask(doneTask.id, { timeoutMs: 2000 }).catch(() => undefined)
  })

  it("持久化的任务里不含正文，且每次变化都会落盘", async () => {
    const { controller, persisted } = setup()
    const task = controller.submit({ kind: "deep_edit", chapterNumber: 5 })
    await controller.waitForTask(task.id, { timeoutMs: 2000 })
    await controller.drain()
    await controller.flushPersist()

    expect(persisted.length).toBeGreaterThan(0)
    const last = persisted[persisted.length - 1]
    const snapshotJson = JSON.stringify(last)
    expect(snapshotJson).not.toContain("改写后的正文内容")
    expect(snapshotJson).not.toContain("原正文")
    expect(last).toHaveLength(1)
    expect(last[0].status).toBe("awaiting_confirm")
  })

  it("自动保存开关可随时切换", async () => {
    const { controller } = setup()
    expect(controller.isAutoSaveEnabled()).toBe(false)
    controller.setAutoSave(true)
    expect(controller.isAutoSaveEnabled()).toBe(true)
    controller.setAutoSave(false)
    expect(controller.isAutoSaveEnabled()).toBe(false)
  })

  it("subscribe 收到任务变化通知，取消订阅后不再收到", async () => {
    const { controller } = setup()
    const seen: string[][] = []
    const unsubscribe = controller.subscribe((tasks) => seen.push(tasks.map((t) => t.status)))
    const task = controller.submit({ kind: "deep_edit", chapterNumber: 5 })
    await controller.waitForTask(task.id, { timeoutMs: 2000 })
    expect(seen.length).toBeGreaterThan(0)
    expect(seen[seen.length - 1]).toEqual(["awaiting_confirm"])

    const before = seen.length
    unsubscribe()
    controller.cancelTask(task.id)
    expect(seen.length).toBe(before)
  })

  it("reload 会中止运行中任务、丢弃待写正文并重载新项目队列", async () => {
    const gate = deferred<AgentTaskRunResult>()
    let capturedSignal: AbortSignal | null = null
    const loadedBatches: MokeTask[][] = [
      [],
      [
        {
          id: "new-project-task",
          kind: "deep_edit",
          chapterNumber: 2,
          status: "awaiting_confirm",
          createdAt: "2026-12-21T00:00:00.000Z",
          updatedAt: "2026-12-21T00:00:00.000Z",
        },
      ],
    ]
    let loadCalls = 0
    const controller = new AgentTaskController({
      runner: async (_task, ctx) => {
        capturedSignal = ctx.signal
        return gate.promise
      },
      applyWrites: vi.fn(async () => ({ ok: true as const })),
      loadPersisted: async () => loadedBatches[loadCalls++] ?? [],
      now: () => new Date("2026-12-22T10:00:00.000Z"),
      createId: () => "t_1",
    })
    await controller.init()
    const running = controller.submit({ kind: "deep_edit", chapterNumber: 1 })
    await vi.waitFor(() => expect(capturedSignal).not.toBeNull())
    const waiting = controller.waitForTask(running.id, { timeoutMs: 5000 })

    await controller.reload()
    expect(capturedSignal!.aborted).toBe(true)
    await expect(waiting).resolves.toBeTruthy()

    const tasks = controller.listTasks()
    expect(tasks.map((item) => item.id)).toEqual(["new-project-task"])
    expect(tasks[0].status).toBe("interrupted")
    expect(controller.hasPendingWrite(running.id)).toBe(false)

    gate.resolve({ summary: { title: "旧项目结果" }, pendingWrites: [WRITE] })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(controller.listTasks().map((item) => item.id)).toEqual(["new-project-task"])
  })
})
