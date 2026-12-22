import { describe, expect, it, vi } from "vitest"
import type { LlmConfig } from "@/stores/wiki-store"
import type { DeepChapterEditResult } from "@/lib/novel/deep-chapter-edit"
import type { DeepChapterGenerationResult } from "@/lib/novel/deep-chapter-generation"
import type { IngestResult } from "@/lib/novel/chapter-ingest"
import type { NovelReviewResult } from "@/lib/novel/review-adapter"
import { createAgentTaskService, type AgentTaskServiceDeps } from "./task-service"
import type { CollectedDeepEditContext } from "./context-collector"
import type { MokeTask } from "./task-types"

const CHAPTER_PATH = "E:/Novel/wiki/chapters/第3章.md"
const ORIGINAL_CHAPTER = [
  "---",
  "type: chapter",
  "chapter_number: 3",
  'title: "第3章 旧题"',
  "---",
  "",
  "# 第3章 旧题",
  "",
  "原来的正文内容。",
  "",
].join("\n")

const REWRITTEN_BODY = "改写后的正文内容，这一句绝不应该出现在任务结果或持久化文件里。"

const GENERATED_BODY = "新写章节的正文内容，这一句同样绝不应该出现在任务结果或持久化文件里。"

const EMPTY_GENERATION_RESULT: DeepChapterGenerationResult = {
  finalContent: "   ",
  taskBrief: "",
  draftContent: "",
  reviewResults: [],
  revised: false,
  qualityStatus: {
    initialReview: "skipped",
    finalReview: "skipped",
    initialReviewMode: "not-run",
    finalReviewMode: "not-run",
    requiresManualReview: false,
  },
}

function usableLlm(): LlmConfig {
  return { provider: "custom", model: "test-model", apiKey: "", baseUrl: "http://127.0.0.1:1" } as unknown as LlmConfig
}

function harness(overrides: Partial<AgentTaskServiceDeps> = {}) {
  const written: { path: string; content: string }[] = []
  const backups: { chapterNumber: number | null; content: string }[] = []
  const savedSnapshots: MokeTask[][] = []
  const afterWriteCalls: string[][] = []
  const afterExtractCalls: number[] = []

  const context: CollectedDeepEditContext = {
    chapters: [
      {
        chapterNumber: 3,
        chapterPath: CHAPTER_PATH,
        content: ORIGINAL_CHAPTER,
        title: "第3章 雪夜",
      },
    ],
    missingChapterNumbers: [],
    adjacentChapters: [{ chapterNumber: 2, content: "上一章正文" }],
    referenceContext: "## 设定\n相关资料",
    usedDocuments: [{ title: "设定", path: "wiki/设定.md" }],
  }

  const deepEditResult: DeepChapterEditResult = {
    analysis: "分析",
    chapters: [{ chapterNumber: 3, content: `# 第3章 旧题\n\n${REWRITTEN_BODY}` }],
    usedDocuments: [{ title: "设定", path: "wiki/设定.md" }],
    rewriteMode: true,
  }

  const generationResult: DeepChapterGenerationResult = {
    finalContent: `# 第5章 新篇\n\n${GENERATED_BODY}`,
    taskBrief: "任务书",
    draftContent: "初稿",
    reviewResults: [],
    revised: false,
    qualityStatus: {
      initialReview: "completed",
      finalReview: "skipped",
      initialReviewMode: "compact",
      finalReviewMode: "not-run",
      requiresManualReview: false,
    },
  }

  const snapshot = {
    chapterNumber: 3,
    chapterTitle: "雪夜",
    revision: 2,
    characters: ["甲", "乙"],
    locations: ["渡口"],
    events: ["夜战"],
    foreshadowingChanges: ["旧伏笔回收"],
  }

  const deps: Partial<AgentTaskServiceDeps> = {
    getProjectPath: () => "E:/Novel",
    resolveLlmConfig: () => usableLlm(),
    readFile: vi.fn(async (path: string) => {
      if (path === CHAPTER_PATH) return ORIGINAL_CHAPTER
      throw new Error("ENOENT")
    }) as AgentTaskServiceDeps["readFile"],
    writeFile: vi.fn(async (path: string, content: string) => {
      written.push({ path, content })
    }),
    listDirectory: vi.fn(async () => []) as unknown as AgentTaskServiceDeps["listDirectory"],
    backupChapterFile: vi.fn(async (input) => {
      backups.push({ chapterNumber: input.chapterNumber, content: input.content })
      return "E:/Novel/.qmai/chapter-backups/chapter-003-20261222-100000.md"
    }) as unknown as AgentTaskServiceDeps["backupChapterFile"],
    findChapterFileByNumber: vi.fn(async (_pp: string, num: number) =>
      num === 3 ? CHAPTER_PATH : null,
    ) as unknown as AgentTaskServiceDeps["findChapterFileByNumber"],
    runDeepChapterEdit: vi.fn(async () => deepEditResult) as unknown as AgentTaskServiceDeps["runDeepChapterEdit"],
    runDeepChapterGeneration: vi.fn(async () => generationResult) as unknown as AgentTaskServiceDeps["runDeepChapterGeneration"],
    collectContext: vi.fn(async () => context),
    ingestChapter: vi.fn(
      async (): Promise<IngestResult> => ({ snapshot: snapshot as unknown as IngestResult["snapshot"] }),
    ) as unknown as AgentTaskServiceDeps["ingestChapter"],
    reviewChapter: vi.fn(
      async (): Promise<NovelReviewResult[]> => [
        {
          severity: "error",
          type: "continuity",
          message: "主角伤势前后矛盾",
          evidence: "…",
          relatedMemory: "…",
          suggestion: "…",
        },
        {
          severity: "info",
          type: "style",
          message: "用词重复",
          evidence: "…",
          relatedMemory: "…",
          suggestion: "…",
        },
      ],
    ) as unknown as AgentTaskServiceDeps["reviewChapter"],
    afterChapterWrite: vi.fn(async ({ chapterPaths }: { chapterPaths: string[] }) => {
      afterWriteCalls.push(chapterPaths)
    }),
    afterMemoryExtract: vi.fn(async ({ chapterNumber }: { chapterNumber: number }) => {
      afterExtractCalls.push(chapterNumber)
    }),
    loadTasks: async () => [],
    saveTasks: vi.fn(async (_pp: string, tasks: MokeTask[]) => {
      savedSnapshots.push(tasks)
    }),
    ...overrides,
  }

  const service = createAgentTaskService(deps)
  return {
    service,
    deps,
    written,
    backups,
    savedSnapshots,
    afterWriteCalls,
    afterExtractCalls,
  }
}

describe("AgentTaskService deep_edit", () => {
  it("默认停在待确认，不写盘；确认后备份、写回并通知预览重载", async () => {
    const h = harness()
    const task = h.service.controller.submit({
      kind: "deep_edit",
      chapterNumber: 3,
      request: "润色第3章",
    })
    const pending = await h.service.controller.waitForTask(task.id, { timeoutMs: 2000 })

    expect(pending.status).toBe("awaiting_confirm")
    expect(pending.result).toMatchObject({
      title: "第3章 雪夜",
      saved: false,
      checks: expect.arrayContaining(["整章重写", "参考资料 1 篇"]),
    })
    expect(pending.result?.words).toBeGreaterThan(0)
    expect(pending.result?.checks?.[0]).toMatch(/^新增 \d+ 行 \/ 删除 \d+ 行$/)
    expect(h.written).toHaveLength(0)
    expect(h.backups).toHaveLength(0)
    // 结果里没有正文
    expect(JSON.stringify(pending)).not.toContain(REWRITTEN_BODY)

    // 传给深度改稿的上下文来自 collector
    expect(h.deps.collectContext).toHaveBeenCalledWith(
      expect.objectContaining({ projectPath: "E:/Novel", chapterNumbers: [3], request: "润色第3章" }),
    )

    const done = await h.service.controller.confirmSave(task.id)
    expect(done.status).toBe("done")
    expect(done.result?.saved).toBe(true)
    expect(h.backups).toEqual([{ chapterNumber: 3, content: ORIGINAL_CHAPTER }])
    expect(h.written).toHaveLength(1)
    expect(h.written[0].path).toBe(CHAPTER_PATH)
    expect(h.written[0].content).toContain(REWRITTEN_BODY)
    // 规范化后仍保留 frontmatter 与章节标题
    expect(h.written[0].content).toMatch(/^---\n/)
    expect(h.written[0].content).toContain("chapter_number: 3")
    expect(h.written[0].content).toMatch(/# 第3章/)
    expect(h.afterWriteCalls).toEqual([[CHAPTER_PATH]])

    // 持久化里没有任何正文
    const persistedJson = JSON.stringify(h.savedSnapshots)
    expect(persistedJson).not.toContain(REWRITTEN_BODY)
    expect(persistedJson).not.toContain("原来的正文内容")
  })

  it("开启自动保存后无需确认直接写盘", async () => {
    const h = harness()
    h.service.controller.setAutoSave(true)
    const task = h.service.controller.submit({ kind: "deep_edit", chapterNumber: 3 })
    const done = await h.service.controller.waitForTask(task.id, { timeoutMs: 2000 })
    expect(done.status).toBe("done")
    expect(done.result?.saved).toBe(true)
    expect(done.result?.message).toBe("已写入章节文件")
    expect(h.written).toHaveLength(1)
  })

  it("放弃任务不会写盘", async () => {
    const h = harness()
    const task = h.service.controller.submit({ kind: "deep_edit", chapterNumber: 3 })
    await h.service.controller.waitForTask(task.id, { timeoutMs: 2000 })
    const discarded = h.service.controller.discardTask(task.id)
    expect(discarded.status).toBe("cancelled")
    expect(h.written).toHaveLength(0)
    expect(h.backups).toHaveLength(0)
  })

  it("改稿结果没有正文时校验失败，不写盘", async () => {
    const h = harness({
      runDeepChapterEdit: vi.fn(async () => ({
        analysis: "",
        chapters: [{ chapterNumber: 3, content: "   " }],
        usedDocuments: [],
        rewriteMode: false,
      })) as unknown as AgentTaskServiceDeps["runDeepChapterEdit"],
    })
    const task = h.service.controller.submit({ kind: "deep_edit", chapterNumber: 3 })
    const failed = await h.service.controller.waitForTask(task.id, { timeoutMs: 2000 })
    expect(failed.status).toBe("failed")
    expect(failed.error).toBeTruthy()
    expect(h.written).toHaveLength(0)
  })

  it("模型调用抛错时任务失败并保留原因", async () => {
    const h = harness({
      runDeepChapterEdit: vi.fn(async () => {
        throw new Error("模型调用失败：HTTP 500")
      }) as unknown as AgentTaskServiceDeps["runDeepChapterEdit"],
    })
    const task = h.service.controller.submit({ kind: "deep_edit", chapterNumber: 3 })
    const failed = await h.service.controller.waitForTask(task.id, { timeoutMs: 2000 })
    expect(failed.status).toBe("failed")
    expect(failed.error).toContain("HTTP 500")
  })

  it("找不到目标章节时失败，不调用模型", async () => {
    const h = harness({
      collectContext: vi.fn(async () => ({
        chapters: [],
        missingChapterNumbers: [3],
        adjacentChapters: [],
        referenceContext: "",
        usedDocuments: [],
      })) as unknown as AgentTaskServiceDeps["collectContext"],
    })
    const task = h.service.controller.submit({ kind: "deep_edit", chapterNumber: 3 })
    const failed = await h.service.controller.waitForTask(task.id, { timeoutMs: 2000 })
    expect(failed.status).toBe("failed")
    expect(failed.error).toContain("未找到第3章")
    expect(h.deps.runDeepChapterEdit).not.toHaveBeenCalled()
  })

  it("写作模型不可用时直接失败，给出中文提示", async () => {
    const h = harness({
      resolveLlmConfig: () =>
        ({ provider: "openai", model: "", apiKey: "" }) as unknown as LlmConfig,
    })
    const task = h.service.controller.submit({ kind: "deep_edit", chapterNumber: 3 })
    const failed = await h.service.controller.waitForTask(task.id, { timeoutMs: 2000 })
    expect(failed.status).toBe("failed")
    expect(failed.error).toContain("写作模型未配置或不可用")
  })
})

describe("AgentTaskService extract_memory", () => {
  it("提取成功返回短摘要，不返回正文", async () => {
    const h = harness()
    const task = h.service.controller.submit({ kind: "extract_memory", chapterNumber: 3 })
    const done = await h.service.controller.waitForTask(task.id, { timeoutMs: 2000 })
    expect(done.status).toBe("done")
    expect(done.result).toMatchObject({
      title: "雪夜",
      message: "章节记忆已提取并同步",
      checks: expect.arrayContaining([
        "快照版本 v2",
        "角色 2 / 地点 1 / 事件 1",
        "伏笔变动 1 项",
      ]),
    })
    expect(h.afterExtractCalls).toEqual([3])
    expect(h.written).toHaveLength(0)
  })

  it("章节不是定稿时给出明确失败原因", async () => {
    const h = harness({
      ingestChapter: vi.fn(
        async (): Promise<IngestResult> => ({ snapshot: null, failReason: "not_final" }),
      ) as unknown as AgentTaskServiceDeps["ingestChapter"],
    })
    const task = h.service.controller.submit({ kind: "extract_memory", chapterNumber: 3 })
    const failed = await h.service.controller.waitForTask(task.id, { timeoutMs: 2000 })
    expect(failed.status).toBe("failed")
    expect(failed.error).toContain("定稿")
  })

  it("找不到章节文件时失败", async () => {
    const h = harness({
      findChapterFileByNumber: vi.fn(async () => null) as unknown as AgentTaskServiceDeps["findChapterFileByNumber"],
    })
    const task = h.service.controller.submit({ kind: "extract_memory", chapterNumber: 9 })
    const failed = await h.service.controller.waitForTask(task.id, { timeoutMs: 2000 })
    expect(failed.status).toBe("failed")
    expect(failed.error).toContain("未找到第9章")
  })
})

describe("AgentTaskService review_chapter", () => {
  it("把审稿问题放进短摘要，不写盘", async () => {
    const h = harness()
    const task = h.service.controller.submit({ kind: "review_chapter", chapterNumber: 3 })
    const done = await h.service.controller.waitForTask(task.id, { timeoutMs: 2000 })
    expect(done.status).toBe("done")
    expect(done.result?.message).toContain("共发现 2 个问题")
    expect(done.result?.checks?.[0]).toContain("严重")
    expect(done.result?.checks?.[1]).toContain("提示")
    expect(h.written).toHaveLength(0)
  })

  it("没有问题时的结论", async () => {
    const h = harness({
      reviewChapter: vi.fn(async () => []) as unknown as AgentTaskServiceDeps["reviewChapter"],
    })
    const task = h.service.controller.submit({ kind: "review_chapter", chapterNumber: 3 })
    const done = await h.service.controller.waitForTask(task.id, { timeoutMs: 2000 })
    expect(done.status).toBe("done")
    expect(done.result?.message).toBe("未发现问题，本章通过审稿")
  })
})

describe("AgentTaskService 通用行为", () => {
  it("未打开项目时提交的任务失败", async () => {
    const h = harness({ getProjectPath: () => null })
    const task = h.service.controller.submit({ kind: "deep_edit", chapterNumber: 3 })
    const failed = await h.service.controller.waitForTask(task.id, { timeoutMs: 2000 })
    expect(failed.status).toBe("failed")
    expect(failed.error).toContain("尚未打开项目")
  })

  it("startAndWait 提交并等待到待确认", async () => {
    const h = harness()
    const pending = await h.service.startAndWait(
      { kind: "deep_edit", chapterNumber: 3, request: "润色" },
      { timeoutMs: 2000 },
    )
    expect(pending.status).toBe("awaiting_confirm")
  })
})

describe("AgentTaskService write_chapter", () => {
  it("默认停在待确认；确认后写入新章节文件并通知预览重载", async () => {
    const h = harness()
    const task = h.service.controller.submit({
      kind: "write_chapter",
      chapterNumber: 5,
      request: "按大纲写第5章",
    })
    const pending = await h.service.controller.waitForTask(task.id, { timeoutMs: 2000 })

    expect(pending.status).toBe("awaiting_confirm")
    expect(pending.result).toMatchObject({ title: "第5章", saved: false })
    expect(pending.result?.checks).toEqual(expect.arrayContaining(["新增章节"]))
    expect(pending.result?.words).toBeGreaterThan(0)
    expect(h.written).toHaveLength(0)
    // 结果里没有正文
    expect(JSON.stringify(pending)).not.toContain(GENERATED_BODY)
    // 走深度生成管线：带章号 / 请求 / 信号
    expect(h.deps.runDeepChapterGeneration).toHaveBeenCalledWith(
      expect.objectContaining({ projectPath: "E:/Novel", chapterNumber: 5, userRequest: "按大纲写第5章" }),
      expect.objectContaining({ onStageOutput: expect.any(Function) }),
      undefined,
      expect.anything(),
    )

    const done = await h.service.controller.confirmSave(task.id)
    expect(done.status).toBe("done")
    expect(done.result?.saved).toBe(true)
    expect(h.written).toHaveLength(1)
    expect(h.written[0].path).toBe("E:/Novel/wiki/chapters/第5章.md")
    expect(h.written[0].content).toContain(GENERATED_BODY)
    // 规范化后带 frontmatter 与章号
    expect(h.written[0].content).toMatch(/^---\n/)
    expect(h.written[0].content).toContain("chapter_number: 5")
    expect(h.afterWriteCalls).toEqual([["E:/Novel/wiki/chapters/第5章.md"]])

    // 持久化里没有正文
    expect(JSON.stringify(h.savedSnapshots)).not.toContain(GENERATED_BODY)
  })

  it("开启自动保存后直接写盘", async () => {
    const h = harness()
    h.service.controller.setAutoSave(true)
    const task = h.service.controller.submit({ kind: "write_chapter", chapterNumber: 5 })
    const done = await h.service.controller.waitForTask(task.id, { timeoutMs: 2000 })
    expect(done.status).toBe("done")
    expect(done.result?.saved).toBe(true)
    expect(done.result?.message).toBe("已写入章节文件")
    expect(h.written).toHaveLength(1)
  })

  it("目标章节已存在时拒绝写新章（防覆盖），不调用生成管线", async () => {
    const h = harness()
    const task = h.service.controller.submit({ kind: "write_chapter", chapterNumber: 3 })
    const failed = await h.service.controller.waitForTask(task.id, { timeoutMs: 2000 })
    expect(failed.status).toBe("failed")
    expect(failed.error).toContain("第3章已存在")
    expect(failed.error).toContain("deep_edit")
    expect(h.deps.runDeepChapterGeneration).not.toHaveBeenCalled()
  })

  it("生成内容为空时校验失败，不写盘", async () => {
    const h = harness({
      runDeepChapterGeneration: vi.fn(async () => EMPTY_GENERATION_RESULT) as unknown as AgentTaskServiceDeps["runDeepChapterGeneration"],
    })
    const task = h.service.controller.submit({ kind: "write_chapter", chapterNumber: 5 })
    const failed = await h.service.controller.waitForTask(task.id, { timeoutMs: 2000 })
    expect(failed.status).toBe("failed")
    expect(h.written).toHaveLength(0)
  })

  it("生成管线抛错时任务失败并保留原因", async () => {
    const h = harness({
      runDeepChapterGeneration: vi.fn(async () => {
        throw new Error("初稿阶段无法连接到模型端点")
      }) as unknown as AgentTaskServiceDeps["runDeepChapterGeneration"],
    })
    const task = h.service.controller.submit({ kind: "write_chapter", chapterNumber: 5 })
    const failed = await h.service.controller.waitForTask(task.id, { timeoutMs: 2000 })
    expect(failed.status).toBe("failed")
    expect(failed.error).toContain("初稿阶段")
  })
})
