/**
 * Moke 外部 Agent「操作员模式」任务类型。
 *
 * 约定（已与用户对齐）：
 * - 任务结果只允许「状态 + 短摘要」（标题/字数/校验/成败一句话），绝不携带正文。
 * - 待写入的正文只留在应用内存里，不入队到 .qmai/agent-tasks.json，也不交给外部 Agent。
 */

export type MokeTaskKind =
  | "deep_edit"
  | "review_chapter"
  | "extract_memory"
  | "write_chapter"
  | "generate_outline"

export const MOKE_TASK_KINDS: readonly MokeTaskKind[] = [
  "deep_edit",
  "review_chapter",
  "extract_memory",
  "write_chapter",
  "generate_outline",
]

/** 当前版本已接通的种类；其余明确拒绝，避免静默什么都不做。 */
export const SUPPORTED_TASK_KINDS: readonly MokeTaskKind[] = [
  "deep_edit",
  "review_chapter",
  "extract_memory",
  "write_chapter",
]

export function isMokeTaskKind(value: string): value is MokeTaskKind {
  return (MOKE_TASK_KINDS as readonly string[]).includes(value)
}

export function isSupportedTaskKind(value: string): value is MokeTaskKind {
  return (SUPPORTED_TASK_KINDS as readonly string[]).includes(value)
}

export function taskKindNeedsChapter(kind: MokeTaskKind): boolean {
  return (
    kind === "deep_edit" ||
    kind === "review_chapter" ||
    kind === "extract_memory" ||
    kind === "write_chapter"
  )
}

export type MokeTaskStatus =
  | "queued"
  | "running"
  | "awaiting_confirm"
  | "done"
  | "failed"
  | "cancelled"
  | "interrupted"

export const TERMINAL_TASK_STATUSES: readonly MokeTaskStatus[] = [
  "done",
  "failed",
  "cancelled",
  "interrupted",
]

export function isTerminalTaskStatus(status: MokeTaskStatus): boolean {
  return (TERMINAL_TASK_STATUSES as readonly string[]).includes(status)
}

export const TASK_STATUS_TEXT: Record<MokeTaskStatus, string> = {
  queued: "排队中",
  running: "进行中",
  awaiting_confirm: "待确认保存",
  done: "已完成",
  failed: "失败",
  cancelled: "已取消",
  interrupted: "已中断",
}

/** 短摘要：外部 Agent 能看到的全部结果信息。 */
export interface MokeTaskSummary {
  title?: string
  words?: number
  checks?: string[]
  saved?: boolean
  message?: string
}

export interface MokeTask {
  id: string
  kind: MokeTaskKind
  chapterNumber?: number
  request?: string
  status: MokeTaskStatus
  /** 运行中的阶段短文案（如「分析阶段」「补丁阶段」「正在提取章节记忆」） */
  stage?: string
  result?: MokeTaskSummary
  /** 一句话中文原因 */
  error?: string
  createdAt: string
  updatedAt: string
}

export interface MokeTaskSnapshot {
  version: 1
  tasks: MokeTask[]
}

export const AGENT_TASKS_FILE_RELATIVE_PATH = ".qmai/agent-tasks.json"
export const AGENT_TASK_HISTORY_LIMIT = 50

export const SUMMARY_MESSAGE_MAX_CHARS = 200
export const SUMMARY_CHECK_MAX_CHARS = 120
export const SUMMARY_CHECKS_LIMIT = 8
export const ERROR_MAX_CHARS = 200
const SUMMARY_TITLE_MAX_CHARS = 80

function clampText(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars - 1)}…` : trimmed
}

/**
 * 只保留白名单字段的短摘要。
 * 任何额外字段（尤其是正文/长文本）在这里被丢弃，保证任务结果不会携带小说正文。
 */
export function sanitizeTaskSummary(input: unknown): MokeTaskSummary {
  if (!input || typeof input !== "object") return {}
  const source = input as Record<string, unknown>
  const summary: MokeTaskSummary = {}

  const title = clampText(source.title, SUMMARY_TITLE_MAX_CHARS)
  if (title) summary.title = title

  if (typeof source.words === "number" && Number.isFinite(source.words) && source.words >= 0) {
    summary.words = Math.round(source.words)
  }

  if (Array.isArray(source.checks)) {
    const checks = source.checks
      .map((item) => clampText(item, SUMMARY_CHECK_MAX_CHARS))
      .filter((item): item is string => Boolean(item))
      .slice(0, SUMMARY_CHECKS_LIMIT)
    if (checks.length > 0) summary.checks = checks
  }

  if (typeof source.saved === "boolean") summary.saved = source.saved

  const message = clampText(source.message, SUMMARY_MESSAGE_MAX_CHARS)
  if (message) summary.message = message

  return summary
}

export function sanitizeTaskError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? "")
  return clampText(raw, ERROR_MAX_CHARS) ?? "未知错误"
}

export function cloneMokeTask(task: MokeTask): MokeTask {
  return {
    ...task,
    result: task.result
      ? {
          ...task.result,
          checks: task.result.checks ? [...task.result.checks] : undefined,
        }
      : undefined,
  }
}

/** 解析持久化文件；坏数据按空处理，不阻塞应用启动。 */
export function parseTaskSnapshot(raw: string): MokeTask[] {
  if (!raw.trim()) return []
  try {
    const parsed = JSON.parse(raw) as Partial<MokeTaskSnapshot> | null
    const tasks = Array.isArray(parsed?.tasks) ? parsed.tasks : []
    return tasks
      .filter((item): item is MokeTask => Boolean(item && typeof item === "object"))
      .map((item) => normalizeStoredTask(item))
      .filter((item): item is MokeTask => Boolean(item))
  } catch {
    return []
  }
}

function normalizeStoredTask(item: MokeTask): MokeTask | null {
  if (typeof item.id !== "string" || !item.id) return null
  if (typeof item.kind !== "string" || !isMokeTaskKind(item.kind)) return null
  const status = typeof item.status === "string" && item.status in TASK_STATUS_TEXT
    ? (item.status as MokeTaskStatus)
    : "failed"
  return {
    id: item.id,
    kind: item.kind,
    chapterNumber: typeof item.chapterNumber === "number" ? item.chapterNumber : undefined,
    request: typeof item.request === "string" ? item.request : undefined,
    status,
    stage: typeof item.stage === "string" ? item.stage : undefined,
    result: item.result ? sanitizeTaskSummary(item.result) : undefined,
    error: typeof item.error === "string" ? item.error : undefined,
    createdAt: typeof item.createdAt === "string" ? item.createdAt : new Date(0).toISOString(),
    updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : new Date(0).toISOString(),
  }
}
