import {
  cloneMokeTask,
  isSupportedTaskKind,
  isTerminalTaskStatus,
  sanitizeTaskError,
  sanitizeTaskSummary,
  taskKindNeedsChapter,
  type MokeTask,
  type MokeTaskKind,
  type MokeTaskSummary,
} from "./task-types"

/** 待写回的章节修改。只在应用内存中保存，绝不持久化、绝不返回给外部 Agent。 */
export interface PendingChapterWrite {
  chapterNumber: number
  chapterPath: string
  originalContent: string
  modifiedContent: string
  addedLines?: number
  removedLines?: number
}

export interface AgentTaskRunResult {
  summary?: MokeTaskSummary
  /** 有值表示本次运行产出了章节修改，需要写盘（待确认或自动保存） */
  pendingWrites?: PendingChapterWrite[]
  /**
   * 是否必须等用户确认才写盘。默认：有 pendingWrites 且未开启 autoSave 时必须确认。
   * 置 false 表示即便未开 autoSave 也直接写盘。
   */
  requiresConfirm?: boolean
}

export interface AgentTaskRunContext {
  signal: AbortSignal
  onStage: (stage: string) => void
}

export type AgentTaskRunner = (task: MokeTask, ctx: AgentTaskRunContext) => Promise<AgentTaskRunResult>

export type ApplyWritesResult = { ok: true } | { ok: false; message: string }
export type ApplyWrites = (task: MokeTask, writes: PendingChapterWrite[]) => Promise<ApplyWritesResult>

export interface AgentTaskControllerDeps {
  runner: AgentTaskRunner
  applyWrites: ApplyWrites
  /** 每次状态变化后调用，传当前全量任务（克隆）。可异步，错误被吞掉只记日志。 */
  persist?: (tasks: MokeTask[]) => Promise<void> | void
  /** 启动时加载已持久化任务 */
  loadPersisted?: () => Promise<MokeTask[]> | MokeTask[]
  now?: () => Date
  createId?: () => string
  initialAutoSave?: boolean
}

export interface SubmitTaskInput {
  kind: MokeTaskKind | string
  chapterNumber?: number
  request?: string
}

export interface WaitForTaskOptions {
  /** 默认 60 秒；超时返回当前任务快照（不抛错），调用方看状态决定是否继续等 */
  timeoutMs?: number
  /** 自定义结束条件；默认等待「待确认保存」或终态 */
  until?: (task: MokeTask) => boolean
}

const DEFAULT_WAIT_TIMEOUT_MS = 60_000

function defaultIsSettled(task: MokeTask): boolean {
  return task.status === "awaiting_confirm" || isTerminalTaskStatus(task.status)
}

interface Waiter {
  check: (task: MokeTask) => boolean
  finish: () => void
}

export class AgentTaskController {
  private tasks: MokeTask[] = []
  private readonly pendingWrites = new Map<string, PendingChapterWrite[]>()
  private readonly waiters = new Map<string, Set<Waiter>>()
  private readonly listeners = new Set<(tasks: MokeTask[]) => void>()
  private readonly deps: AgentTaskControllerDeps
  private readonly now: () => Date
  private readonly createId: () => string
  private autoSave: boolean
  private activeAbort: AbortController | null = null
  private activeTaskId: string | null = null
  private pumping = false
  private persistChain: Promise<void> = Promise.resolve()
  private initialized = false

  constructor(deps: AgentTaskControllerDeps) {
    this.deps = deps
    this.now = deps.now ?? (() => new Date())
    this.createId = deps.createId ?? defaultTaskId
    this.autoSave = deps.initialAutoSave ?? false
  }

  /** 加载持久化任务，并把上次未走完的任务标成 interrupted（内存中的待写正文已丢失）。 */
  async init(): Promise<void> {
    if (this.initialized) return
    this.initialized = true
    const loaded = (await Promise.resolve(this.deps.loadPersisted?.() ?? []).catch(() => [])) ?? []
    this.tasks = []
    let changed = false
    for (const item of loaded) {
      const task = cloneMokeTask(item)
      if (task.status === "running" || task.status === "queued" || task.status === "awaiting_confirm") {
        const previous = task.status
        task.status = "interrupted"
        task.error =
          previous === "awaiting_confirm"
            ? "应用已重启，未保存的修改已丢失，请重新发起任务"
            : "应用已重启，未完成的任务已中断"
        task.stage = undefined
        task.updatedAt = this.timestamp()
        changed = true
      }
      this.tasks.push(task)
    }
    if (changed) this.schedulePersist()
    this.notify()
  }

  /**
   * 切换项目后重新加载任务队列：中止在跑的任务、丢弃内存里的待写正文，
   * 再从当前项目的 .qmai/agent-tasks.json 读取并修正中断状态。
   */
  async reload(): Promise<void> {
    const abort = this.activeAbort
    if (abort) abort.abort()
    this.pendingWrites.clear()
    for (const set of [...this.waiters.values()]) {
      for (const waiter of [...set]) waiter.finish()
    }
    this.waiters.clear()
    this.tasks = []
    this.initialized = false
    this.notify()
    await this.init()
  }

  /** 订阅任务列表变化（界面横幅 / 状态展示用）。返回取消订阅函数。 */
  subscribe(listener: (tasks: MokeTask[]) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private notify(): void {
    if (this.listeners.size === 0) return
    for (const listener of [...this.listeners]) {
      try {
        listener(this.tasks.map(cloneMokeTask))
      } catch (error) {
        console.warn("[agent] 任务订阅回调失败：", error)
      }
    }
  }

  isAutoSaveEnabled(): boolean {
    return this.autoSave
  }

  setAutoSave(enabled: boolean): void {
    const next = Boolean(enabled)
    if (this.autoSave === next) return
    this.autoSave = next
    this.notify()
  }

  listTasks(): MokeTask[] {
    return this.tasks.map(cloneMokeTask)
  }

  getTask(taskId: string): MokeTask | undefined {
    const task = this.tasks.find((item) => item.id === taskId)
    return task ? cloneMokeTask(task) : undefined
  }

  hasPendingWrite(taskId: string): boolean {
    return (this.pendingWrites.get(taskId)?.length ?? 0) > 0
  }

  submit(input: SubmitTaskInput): MokeTask {
    if (!isSupportedTaskKind(input.kind)) {
      throw new Error(`当前版本不支持的任务类型：${String(input.kind)}`)
    }
    const kind = input.kind
    const chapterNumber = typeof input.chapterNumber === "number" ? input.chapterNumber : undefined
    if (taskKindNeedsChapter(kind)) {
      if (!chapterNumber || !Number.isInteger(chapterNumber) || chapterNumber <= 0) {
        throw new Error("该任务必须指定有效的章节号（正整数）")
      }
    }
    const timestamp = this.timestamp()
    const task: MokeTask = {
      id: this.createId(),
      kind,
      chapterNumber,
      request: input.request?.trim() || undefined,
      status: "queued",
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    const snapshot = cloneMokeTask(task)
    this.tasks.push(task)
    this.schedulePersist()
    this.notify()
    void this.pump()
    return snapshot
  }

  waitForTask(taskId: string, options: WaitForTaskOptions = {}): Promise<MokeTask> {
    const task = this.find(taskId)
    if (!task) return Promise.reject(new Error(`未找到任务：${taskId}`))
    const check = options.until ?? defaultIsSettled
    if (check(task)) return Promise.resolve(cloneMokeTask(task))

    return new Promise<MokeTask>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null
      const waiter: Waiter = {
        check,
        finish: () => {
          if (timer) clearTimeout(timer)
          set.delete(waiter)
          if (set.size === 0) this.waiters.delete(taskId)
          const current = this.find(taskId)
          if (!current) {
            reject(new Error(`任务已不存在：${taskId}`))
            return
          }
          resolve(cloneMokeTask(current))
        },
      }
      const set = this.waiters.get(taskId) ?? new Set<Waiter>()
      set.add(waiter)
      this.waiters.set(taskId, set)
      timer = setTimeout(() => waiter.finish(), options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS)
    })
  }

  cancelTask(taskId: string): MokeTask {
    const task = this.require(taskId)
    if (isTerminalTaskStatus(task.status)) return cloneMokeTask(task)
    if (task.status === "awaiting_confirm") {
      this.pendingWrites.delete(taskId)
      this.mutate(task, { status: "cancelled", error: "用户已取消，未写入章节文件" })
      return cloneMokeTask(task)
    }
    this.mutate(task, { status: "cancelled", error: "用户已取消任务", stage: undefined })
    if (this.activeAbort && this.activeTaskId === taskId) {
      this.activeAbort.abort()
    }
    return cloneMokeTask(task)
  }

  async confirmSave(taskId: string): Promise<MokeTask> {
    const task = this.require(taskId)
    if (task.status !== "awaiting_confirm") {
      throw new Error("任务当前不在「待确认保存」状态")
    }
    const writes = this.pendingWrites.get(taskId)
    if (!writes || writes.length === 0) {
      throw new Error("待写入的章节内容已失效，请重新发起任务")
    }
    const summary = sanitizeTaskSummary(task.result ?? {})
    const outcome = await this.deps.applyWrites(
      cloneMokeTask(task),
      writes.map((item) => ({ ...item })),
    )
    if (!outcome.ok) {
      this.pendingWrites.delete(taskId)
      this.mutate(task, {
        status: "failed",
        stage: undefined,
        result: { ...summary, saved: false },
        error: outcome.message,
      })
      return cloneMokeTask(task)
    }
    this.pendingWrites.delete(taskId)
    this.mutate(task, {
      status: "done",
      stage: undefined,
      result: { ...summary, saved: true, message: summary.message ?? "已写入章节文件" },
      error: undefined,
    })
    return cloneMokeTask(task)
  }

  discardTask(taskId: string): MokeTask {
    const task = this.require(taskId)
    if (isTerminalTaskStatus(task.status)) return cloneMokeTask(task)
    if (task.status !== "awaiting_confirm") return this.cancelTask(taskId)
    const writes = this.pendingWrites.get(taskId)
    this.pendingWrites.delete(taskId)
    const summary = sanitizeTaskSummary(task.result ?? {})
    this.mutate(task, {
      status: "cancelled",
      stage: undefined,
      result:
        writes && writes.length > 0
          ? { ...summary, saved: false, message: "已放弃本次修改，原章节文件未改动" }
          : summary,
      error: undefined,
    })
    return cloneMokeTask(task)
  }

  /** 等待当前队列全部跑完（测试用）。 */
  async drain(): Promise<void> {
    while (this.pumping || this.tasks.some((item) => item.status === "queued")) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    }
    await this.flushPersist()
  }

  /** 等待所有待落盘的持久化写入完成（测试用）。 */
  async flushPersist(): Promise<void> {
    await this.persistChain.catch(() => {})
  }

  private find(taskId: string): MokeTask | undefined {
    return this.tasks.find((item) => item.id === taskId)
  }

  private require(taskId: string): MokeTask {
    const task = this.find(taskId)
    if (!task) throw new Error(`未找到任务：${taskId}`)
    return task
  }

  private timestamp(): string {
    return this.now().toISOString()
  }

  private mutate(task: MokeTask, patch: Partial<MokeTask>): void {
    Object.assign(task, patch, { updatedAt: this.timestamp() })
    this.schedulePersist()
    this.notify()
    this.settleWaiters(task)
  }

  private settleWaiters(task: MokeTask): void {
    const set = this.waiters.get(task.id)
    if (!set || set.size === 0) return
    for (const waiter of [...set]) {
      if (waiter.check(task)) waiter.finish()
    }
  }

  private schedulePersist(): void {
    if (!this.deps.persist) return
    const snapshot = this.tasks.map(cloneMokeTask)
    this.persistChain = this.persistChain
      .then(() => this.deps.persist?.(snapshot))
      .then(() => undefined)
      .catch((error) => {
        console.warn("[agent-task] 持久化任务队列失败：", error)
      })
  }

  private async pump(): Promise<void> {
    if (this.pumping) return
    this.pumping = true
    try {
      for (;;) {
        const next = this.tasks.find((item) => item.status === "queued")
        if (!next) break
        await this.runTask(next)
      }
    } finally {
      this.pumping = false
    }
  }

  private async runTask(task: MokeTask): Promise<void> {
    const abort = new AbortController()
    this.activeAbort = abort
    this.activeTaskId = task.id
    this.mutate(task, { status: "running", stage: "正在准备", error: undefined })

    try {
      const result = await this.deps.runner(cloneMokeTask(task), {
        signal: abort.signal,
        onStage: (stage: string) => {
          if (this.find(task.id)?.status !== "running") return
          const trimmed = String(stage ?? "").trim()
          if (!trimmed) return
          this.mutate(task, { stage: trimmed })
        },
      })
      if (isTerminalTaskStatus(task.status)) return
      const summary = sanitizeTaskSummary(result.summary ?? {})
      const writes = result.pendingWrites ?? []
      if (writes.length === 0) {
        this.mutate(task, { status: "done", stage: undefined, result: summary, error: undefined })
        return
      }
      const mustConfirm = result.requiresConfirm !== false && !this.autoSave
      if (mustConfirm) {
        this.pendingWrites.set(task.id, writes.map((item) => ({ ...item })))
        this.mutate(task, {
          status: "awaiting_confirm",
          stage: undefined,
          result: { ...summary, saved: false },
          error: undefined,
        })
        return
      }
      const outcome = await this.deps.applyWrites(
        cloneMokeTask(task),
        writes.map((item) => ({ ...item })),
      )
      if (isTerminalTaskStatus(task.status)) return
      if (!outcome.ok) {
        this.mutate(task, {
          status: "failed",
          stage: undefined,
          result: { ...summary, saved: false },
          error: outcome.message,
        })
        return
      }
      this.mutate(task, {
        status: "done",
        stage: undefined,
        result: { ...summary, saved: true, message: summary.message ?? "已写入章节文件" },
        error: undefined,
      })
    } catch (error) {
      if (isTerminalTaskStatus(task.status)) return
      const aborted = abort.signal.aborted
      this.mutate(task, {
        status: aborted ? "cancelled" : "failed",
        stage: undefined,
        error: aborted ? "用户已取消任务" : sanitizeTaskError(error),
      })
    } finally {
      if (this.activeTaskId === task.id) {
        this.activeTaskId = null
        this.activeAbort = null
      }
      this.schedulePersist()
      this.settleWaiters(task)
    }
  }
}

function defaultTaskId(): string {
  const random = Math.random().toString(36).slice(2, 8)
  return `t_${Date.now().toString(36)}_${random}`
}
