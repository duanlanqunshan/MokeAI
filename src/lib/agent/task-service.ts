import { listDirectory, readFile, writeFile } from "@/commands/fs"
import { countChapterBodyWords } from "@/lib/chapter-word-count"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import { normalizePath } from "@/lib/path-utils"
import { resolveNovelModel, type NovelTaskType } from "@/lib/novel/model-resolver"
import {
  runDeepChapterEdit,
  type DeepChapterEditDeps,
  type DeepChapterEditInput,
  type DeepChapterEditResult,
  type DeepChapterEditStageStatus,
} from "@/lib/novel/deep-chapter-edit"
import {
  runDeepChapterGeneration,
  type DeepChapterGenerationCallbacks,
  type DeepChapterGenerationDeps,
  type DeepChapterGenerationInput,
  type DeepChapterGenerationResult,
} from "@/lib/novel/deep-chapter-generation"
import { cleanGeneratedChapterContentForSave } from "@/lib/novel/chapter-content-cleanup"
import { normalizeChapterEditFile } from "@/lib/novel/chapter-edit-file"
import { validateChapterEdit } from "@/lib/novel/chapter-edit-validation"
import { backupChapterFile } from "@/lib/novel/chapter-backup"
import { findChapterFileByNumber } from "@/lib/novel/chapter-utils"
import {
  ingestChapter,
  type IngestFailReason,
  type IngestResult,
} from "@/lib/novel/chapter-ingest"
import {
  reviewChapter,
  type NovelReviewCallbacks,
  type NovelReviewResult,
} from "@/lib/novel/review-adapter"
import { useWikiStore, type LlmConfig } from "@/stores/wiki-store"
import {
  collectDeepEditContext,
  type CollectDeepEditContextInput,
  type CollectedDeepEditContext,
} from "./context-collector"
import {
  AgentTaskController,
  type AgentTaskRunContext,
  type AgentTaskRunResult,
  type ApplyWritesResult,
  type PendingChapterWrite,
} from "./task-controller"
import { loadAgentTasks, saveAgentTasks } from "./task-store"
import type { MokeTask } from "./task-types"

export interface AgentTaskServiceDeps {
  getProjectPath: () => string | null
  resolveLlmConfig: (taskType: NovelTaskType) => LlmConfig
  readFile: (path: string) => Promise<string>
  writeFile: (path: string, content: string) => Promise<void>
  listDirectory: (path: string) => Promise<unknown>
  backupChapterFile: typeof backupChapterFile
  findChapterFileByNumber: typeof findChapterFileByNumber
  runDeepChapterEdit: (
    input: DeepChapterEditInput,
    signal?: AbortSignal,
    deps?: Partial<DeepChapterEditDeps>,
  ) => Promise<DeepChapterEditResult>
  runDeepChapterGeneration: (
    input: DeepChapterGenerationInput,
    callbacks?: DeepChapterGenerationCallbacks,
    deps?: DeepChapterGenerationDeps,
    signal?: AbortSignal,
  ) => Promise<DeepChapterGenerationResult>
  collectContext: (input: CollectDeepEditContextInput) => Promise<CollectedDeepEditContext>
  normalizeChapterEditFile: typeof normalizeChapterEditFile
  validateChapterEdit: typeof validateChapterEdit
  ingestChapter: (
    projectPath: string,
    chapterPath: string,
    options?: { onStatus?: (message: string) => void },
  ) => Promise<IngestResult>
  reviewChapter: (
    projectPath: string,
    chapterContent: string,
    chapterNumber?: number,
    callbacks?: NovelReviewCallbacks,
    signal?: AbortSignal,
  ) => Promise<NovelReviewResult[]>
  countWords: (markdown: string) => number
  afterChapterWrite: (info: { projectPath: string; chapterPaths: string[] }) => Promise<void> | void
  afterMemoryExtract: (info: { projectPath: string; chapterNumber: number }) => Promise<void> | void
  /** 保存成功后自动再排一次章节记忆提取（默认关） */
  isAutoExtractMemoryEnabled: () => boolean
  loadTasks: (projectPath: string) => Promise<MokeTask[]>
  saveTasks: (projectPath: string, tasks: MokeTask[]) => Promise<void>
}

const defaultDeps: AgentTaskServiceDeps = {
  getProjectPath: () => useWikiStore.getState().project?.path ?? null,
  resolveLlmConfig: (taskType) => {
    const state = useWikiStore.getState()
    return resolveNovelModel(state.llmConfig, state.novelConfig, taskType)
  },
  readFile,
  writeFile,
  listDirectory,
  backupChapterFile,
  findChapterFileByNumber,
  runDeepChapterEdit,
  runDeepChapterGeneration,
  collectContext: collectDeepEditContext,
  normalizeChapterEditFile,
  validateChapterEdit,
  ingestChapter,
  reviewChapter,
  countWords: countChapterBodyWords,
  afterChapterWrite: async ({ projectPath, chapterPaths }) => {
    const tree = await listDirectory(projectPath)
    const store = useWikiStore.getState()
    store.setFileTree(tree as Parameters<typeof store.setFileTree>[0])
    store.bumpDataVersion()
    // 写回后通知预览面板从磁盘重载，避免编辑器内存滞留旧内容
    store.bumpChapterFileReload()
    if (chapterPaths[0]) store.setSelectedFile(chapterPaths[0])
  },
  afterMemoryExtract: ({ chapterNumber }) => {
    console.log(`[agent] 已提取第${chapterNumber}章记忆`)
  },
  isAutoExtractMemoryEnabled: () => useWikiStore.getState().agentOperatorConfig.autoExtractMemory,
  loadTasks: loadAgentTasks,
  saveTasks: saveAgentTasks,
}

const STAGE_PHASE_TITLE: Record<string, string> = {
  analysis: "分析阶段",
  patch: "补丁阶段",
}

function describeStage(status: DeepChapterEditStageStatus): string {
  const phase = STAGE_PHASE_TITLE[status.stage] ?? status.stage
  if (status.event === "start") return phase
  if (status.event === "end") return `${phase}已完成`
  if (status.event === "retry") return `${phase}重试中`
  if (status.event === "progress") return `${phase}·${status.detail?.trim() || "进行中"}`.slice(0, 60)
  if (status.event === "timeout") return `${phase}超时`
  return `${phase}异常`
}

const INGEST_FAIL_TEXT: Record<IngestFailReason, string> = {
  no_llm: "提取记忆的模型未配置或不可用",
  not_chapter: "章节文件不是有效章节页（缺少 type: chapter / chapter_number）",
  not_final: "章节尚未标记为定稿（final），无法提取记忆",
  invalid_chapter_number: "章节号无效，无法提取记忆",
  extract_failed: "模型未返回有效的记忆提取结果",
}

const SEVERITY_TEXT: Record<string, string> = {
  error: "严重",
  warning: "警告",
  info: "提示",
}

export class AgentTaskService {
  readonly controller: AgentTaskController
  private readonly deps: AgentTaskServiceDeps

  constructor(deps: AgentTaskServiceDeps) {
    this.deps = deps
    this.controller = new AgentTaskController({
      runner: (task, ctx) => this.runTask(task, ctx),
      applyWrites: (task, writes) => this.applyWrites(task, writes),
      persist: async (tasks) => {
        const projectPath = this.deps.getProjectPath()
        if (!projectPath) return
        await this.deps.saveTasks(projectPath, tasks)
      },
      loadPersisted: async () => {
        const projectPath = this.deps.getProjectPath()
        if (!projectPath) return []
        return this.deps.loadTasks(projectPath)
      },
    })
  }

  init(): Promise<void> {
    return this.controller.init()
  }

  private requireProjectPath(): string {
    const projectPath = this.deps.getProjectPath()
    if (!projectPath) throw new Error("尚未打开项目，无法执行任务")
    return normalizePath(projectPath)
  }

  private requireUsableLlm(taskType: NovelTaskType, label: string): LlmConfig {
    const llmConfig = this.deps.resolveLlmConfig(taskType)
    if (!hasUsableLlm(llmConfig)) {
      throw new Error(`${label}模型未配置或不可用，请先在设置中配置模型`)
    }
    return llmConfig
  }

  private async runTask(task: MokeTask, ctx: AgentTaskRunContext): Promise<AgentTaskRunResult> {
    const projectPath = this.requireProjectPath()
    if (task.kind === "deep_edit") return this.runDeepEdit(task, projectPath, ctx)
    if (task.kind === "review_chapter") return this.runReview(task, projectPath, ctx)
    if (task.kind === "extract_memory") return this.runExtractMemory(task, projectPath, ctx)
    if (task.kind === "write_chapter") return this.runWriteChapter(task, projectPath, ctx)
    throw new Error(`当前版本不支持的任务类型：${String(task.kind)}`)
  }

  private async runWriteChapter(
    task: MokeTask,
    projectPath: string,
    ctx: AgentTaskRunContext,
  ): Promise<AgentTaskRunResult> {
    const chapterNumber = task.chapterNumber
    if (!chapterNumber) throw new Error("写新章任务缺少章节号")
    // 防覆盖：目标章必须不存在，改已有章节请走 deep_edit
    const existing = await this.deps.findChapterFileByNumber(projectPath, chapterNumber).catch(() => null)
    if (existing) {
      throw new Error(`第${chapterNumber}章已存在，写新章会覆盖已有内容；如需修改请使用深度改稿（deep_edit）。`)
    }
    const llmConfig = this.requireUsableLlm("writing", "写作")
    const request = task.request?.trim() || `按本项目设定与章节大纲撰写第${chapterNumber}章正文。`

    ctx.onStage("准备生成上下文")
    const result = await this.deps.runDeepChapterGeneration(
      {
        projectPath,
        userRequest: request,
        chapterNumber,
        llmConfig,
      },
      {
        onStageOutput: (_stage, title) => ctx.onStage(`生成阶段：${title}`),
      },
      undefined,
      ctx.signal,
    )

    ctx.onStage("校验生成结果")
    const cleaned = cleanGeneratedChapterContentForSave(result.finalContent)
    const normalized = this.deps.normalizeChapterEditFile({
      content: cleaned,
      targetChapterNumber: chapterNumber,
    })
    if (!normalized.ok) throw new Error(normalized.message)
    const validation = this.deps.validateChapterEdit({
      chapterNumber,
      originalContent: "",
      modifiedContent: normalized.content,
    })
    if (!validation.ok) throw new Error(validation.message)

    const chapterPath = `${normalizePath(projectPath)}/wiki/chapters/第${chapterNumber}章.md`
    const pendingWrites: PendingChapterWrite[] = [
      {
        chapterNumber,
        chapterPath,
        originalContent: "",
        modifiedContent: normalized.content,
        addedLines: validation.addedLines,
        removedLines: validation.removedLines,
      },
    ]

    const quality = result.qualityStatus
    const checks: string[] = ["新增章节"]
    if (quality) {
      checks.push(`审稿 ${quality.initialReview}/${quality.finalReview}${quality.requiresManualReview ? " · 需人工复核" : ""}`)
    }
    if (result.revised) checks.push("经修订")

    return {
      summary: {
        title: `第${chapterNumber}章`,
        words: this.deps.countWords(normalized.content),
        checks,
      },
      pendingWrites,
    }
  }

  private async runDeepEdit(
    task: MokeTask,
    projectPath: string,
    ctx: AgentTaskRunContext,
  ): Promise<AgentTaskRunResult> {
    const chapterNumber = task.chapterNumber
    if (!chapterNumber) throw new Error("深度改稿任务缺少章节号")
    const request = task.request?.trim() || "润色并提升本章文笔，保持剧情与设定不变"
    const llmConfig = this.requireUsableLlm("writing", "写作")

    ctx.onStage("正在收集章节上下文")
    const context = await this.deps.collectContext({
      projectPath,
      chapterNumbers: [chapterNumber],
      request,
      llmConfig,
    })
    const target = context.chapters.find((item) => item.chapterNumber === chapterNumber)
    if (!target) throw new Error(`未找到第${chapterNumber}章章节文件`)

    ctx.onStage("分析阶段")
    const result = await this.deps.runDeepChapterEdit(
      {
        userRequest: request,
        chapters: [
          {
            chapterNumber: target.chapterNumber,
            content: target.content,
            title: target.title,
          },
        ],
        llmConfig,
        adjacentChapters: context.adjacentChapters,
        usedDocuments: context.usedDocuments,
        referenceContext: context.referenceContext || undefined,
        customWritingSkill: context.customWritingSkill,
      },
      ctx.signal,
      {
        onStage: (status) => ctx.onStage(describeStage(status)),
      },
    )

    ctx.onStage("校验修改结果")
    const pendingWrites: PendingChapterWrite[] = []
    for (const chapter of result.chapters) {
      const num = chapter.chapterNumber
      const chapterPath =
        num === chapterNumber
          ? target.chapterPath
          : (await this.deps.findChapterFileByNumber(projectPath, num).catch(() => null)) ??
            target.chapterPath
      const originalContent =
        num === chapterNumber ? target.content : await this.deps.readFile(chapterPath).catch(() => "")
      const normalized = this.deps.normalizeChapterEditFile({
        content: chapter.content,
        targetChapterNumber: num,
        originalContent,
      })
      if (!normalized.ok) throw new Error(normalized.message)
      const validation = this.deps.validateChapterEdit({
        chapterNumber: num,
        originalContent,
        modifiedContent: normalized.content,
      })
      if (!validation.ok) throw new Error(validation.message)
      pendingWrites.push({
        chapterNumber: num,
        chapterPath,
        originalContent,
        modifiedContent: normalized.content,
        addedLines: validation.addedLines,
        removedLines: validation.removedLines,
      })
    }

    const first = pendingWrites[0]
    const checks: string[] = []
    if (first) {
      checks.push(`新增 ${first.addedLines ?? 0} 行 / 删除 ${first.removedLines ?? 0} 行`)
    }
    checks.push(result.rewriteMode ? "整章重写" : "局部补丁")
    if (context.usedDocuments.length > 0) checks.push(`参考资料 ${context.usedDocuments.length} 篇`)

    return {
      summary: {
        title: target.title?.trim() || `第${chapterNumber}章`,
        words: first ? this.deps.countWords(first.modifiedContent) : 0,
        checks,
      },
      pendingWrites,
    }
  }

  private async runReview(
    task: MokeTask,
    projectPath: string,
    ctx: AgentTaskRunContext,
  ): Promise<AgentTaskRunResult> {
    const chapterNumber = task.chapterNumber
    if (!chapterNumber) throw new Error("审稿任务缺少章节号")
    const chapterPath = await this.deps.findChapterFileByNumber(projectPath, chapterNumber).catch(() => null)
    if (!chapterPath) throw new Error(`未找到第${chapterNumber}章章节文件`)
    this.requireUsableLlm("review", "审稿")

    ctx.onStage("正在审稿")
    const content = await this.deps.readFile(chapterPath)
    const issues = await this.deps.reviewChapter(projectPath, content, chapterNumber, {}, ctx.signal)
    const checks = issues.map(
      (issue) =>
        `[${SEVERITY_TEXT[issue.severity] ?? issue.severity}] ${issue.type}：${issue.message}`,
    )
    return {
      summary: {
        title: `第${chapterNumber}章`,
        words: this.deps.countWords(content),
        checks,
        message: issues.length > 0 ? `共发现 ${issues.length} 个问题` : "未发现问题，本章通过审稿",
      },
    }
  }

  private async runExtractMemory(
    task: MokeTask,
    projectPath: string,
    ctx: AgentTaskRunContext,
  ): Promise<AgentTaskRunResult> {
    const chapterNumber = task.chapterNumber
    if (!chapterNumber) throw new Error("提取记忆任务缺少章节号")
    const chapterPath = await this.deps.findChapterFileByNumber(projectPath, chapterNumber).catch(() => null)
    if (!chapterPath) throw new Error(`未找到第${chapterNumber}章章节文件`)
    this.requireUsableLlm("extract", "提取记忆")

    ctx.onStage("正在提取章节记忆")
    const result = await this.deps.ingestChapter(projectPath, chapterPath, {
      onStatus: (message) => ctx.onStage(message),
    })
    if (!result.snapshot) {
      const reason = result.failReason
      throw new Error((reason && INGEST_FAIL_TEXT[reason]) || "章节记忆提取失败")
    }
    const snapshot = result.snapshot
    await this.deps.afterMemoryExtract({ projectPath, chapterNumber })

    return {
      summary: {
        title: snapshot.chapterTitle?.trim() || `第${chapterNumber}章`,
        checks: [
          `快照版本 v${snapshot.revision ?? 1}`,
          `角色 ${snapshot.characters.length} / 地点 ${snapshot.locations.length} / 事件 ${snapshot.events.length}`,
          `伏笔变动 ${snapshot.foreshadowingChanges.length} 项`,
        ],
        message: "章节记忆已提取并同步",
      },
    }
  }

  private async applyWrites(task: MokeTask, writes: PendingChapterWrite[]): Promise<ApplyWritesResult> {
    try {
      const projectPath = this.requireProjectPath()
      const writtenPaths: string[] = []
      for (const item of writes) {
        const currentContent = await this.deps.readFile(item.chapterPath).catch(() => "")
        await this.deps.backupChapterFile({
          projectPath,
          chapterPath: item.chapterPath,
          chapterNumber: item.chapterNumber,
          content: currentContent || item.originalContent,
        })
        // 确认期间章节可能被编辑器规范化迁移到新路径，按章号重新定位
        const livePath = await this.deps
          .findChapterFileByNumber(projectPath, item.chapterNumber)
          .catch(() => null)
        const targetPath = livePath ?? item.chapterPath
        await this.deps.writeFile(targetPath, item.modifiedContent)
        writtenPaths.push(targetPath)
      }
      await this.deps.afterChapterWrite({ projectPath, chapterPaths: writtenPaths })
      if (task.kind === "deep_edit" && this.deps.isAutoExtractMemoryEnabled()) {
        for (const item of writes) {
          this.controller.submit({ kind: "extract_memory", chapterNumber: item.chapterNumber })
        }
      }
      return { ok: true }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { ok: false, message: `写盘失败：${message}` }
    }
  }

  /** 便捷方法：提交任务并等待它落到「待确认保存」或终态。 */
  async startAndWait(
    input: Parameters<AgentTaskController["submit"]>[0],
    options?: { timeoutMs?: number },
  ): Promise<MokeTask> {
    const task = this.controller.submit(input)
    return this.controller.waitForTask(task.id, { timeoutMs: options?.timeoutMs })
  }
}

let defaultService: AgentTaskService | null = null
let initPromise: Promise<void> | null = null

export function createAgentTaskService(deps: Partial<AgentTaskServiceDeps> = {}): AgentTaskService {
  return new AgentTaskService({ ...defaultDeps, ...deps })
}

export function getAgentTaskService(): AgentTaskService {
  if (!defaultService) defaultService = createAgentTaskService()
  return defaultService
}

/** 应用启动/切项目后调用：从当前项目加载任务队列并修正中断状态。重复调用安全。 */
export function ensureAgentTaskServiceReady(): Promise<void> {
  if (!initPromise) {
    initPromise = getAgentTaskService()
      .init()
      .catch((error) => {
        console.warn("[agent] 初始化任务队列失败：", error)
      })
  }
  return initPromise
}

/** 切换/关闭项目后调用：丢掉上一个项目的内存任务，重新加载当前项目的队列。 */
export function reloadAgentTaskServiceForProject(): Promise<void> {
  initPromise = getAgentTaskService()
    .controller.reload()
    .catch((error) => {
      console.warn("[agent] 重新加载任务队列失败：", error)
    })
  return initPromise
}
