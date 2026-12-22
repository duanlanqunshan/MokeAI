import { describe, expect, it, vi } from "vitest"
import type { RetrievalGraph } from "@/lib/graph-relevance"
import type { LlmConfig } from "@/stores/wiki-store"
import { collectDeepEditContext, type ContextCollectorDeps } from "./context-collector"

const llmConfig = { maxContextSize: 128000 } as LlmConfig

function makeDeps(overrides: Partial<ContextCollectorDeps> = {}) {
  const files = new Map<string, string>()
  const deps: ContextCollectorDeps = {
    readFile: vi.fn(async (path: string) => {
      const content = files.get(path)
      if (content === undefined) throw new Error("ENOENT")
      return content
    }) as ContextCollectorDeps["readFile"],
    findChapterFileByNumber: vi.fn(async (_pp: string, chapterNumber: number) =>
      files.has(`E:/Novel/wiki/chapters/第${chapterNumber}章.md`) ? `E:/Novel/wiki/chapters/第${chapterNumber}章.md` : null,
    ) as ContextCollectorDeps["findChapterFileByNumber"],
    readChapterOutlineTitle: vi.fn(async (_pp: string, chapterNumber: number) => `第${chapterNumber}章 标题`) as ContextCollectorDeps["readChapterOutlineTitle"],
    loadCustomDeAiSkill: vi.fn(async () => "去AI化要求") as ContextCollectorDeps["loadCustomDeAiSkill"],
    searchWiki: vi.fn(async () => []) as unknown as ContextCollectorDeps["searchWiki"],
    getDataVersion: () => 3,
    buildRetrievalGraph: vi.fn(async () => ({ nodes: new Map(), dataVersion: 3 }) as RetrievalGraph),
    getRelatedNodes: vi.fn(() => []),
    ...overrides,
  }
  return { deps, files }
}

describe("collectDeepEditContext", () => {
  it("读取目标章节正文与细纲标题，并记录缺失章节", async () => {
    const { deps, files } = makeDeps()
    files.set("E:/Novel/wiki/chapters/第2章.md", "第二章正文")
    files.set("E:/Novel/wiki/chapters/第1章.md", "第一章正文")
    files.set("E:/Novel/wiki/chapters/第3章.md", "第三章正文")

    const ctx = await collectDeepEditContext({
      projectPath: "E:/Novel",
      chapterNumbers: [2, 9],
      request: "润色第2章",
      llmConfig,
      deps,
    })

    expect(ctx.chapters).toHaveLength(1)
    expect(ctx.chapters[0]).toMatchObject({
      chapterNumber: 2,
      chapterPath: "E:/Novel/wiki/chapters/第2章.md",
      content: "第二章正文",
      title: "第2章 标题",
    })
    expect(ctx.missingChapterNumbers).toEqual([9])
    expect(ctx.customWritingSkill).toBe("去AI化要求")
  })

  it("自动带上前后邻章，并截断超长邻章", async () => {
    const { deps, files } = makeDeps()
    files.set("E:/Novel/wiki/chapters/第2章.md", "第二章正文")
    files.set("E:/Novel/wiki/chapters/第1章.md", "一".repeat(6000))
    files.set("E:/Novel/wiki/chapters/第3章.md", "第三章正文")

    const ctx = await collectDeepEditContext({
      projectPath: "E:/Novel",
      chapterNumbers: [2],
      request: "润色",
      llmConfig,
      deps,
    })

    expect(ctx.adjacentChapters.map((item) => item.chapterNumber).sort()).toEqual([1, 3])
    const adj1 = ctx.adjacentChapters.find((item) => item.chapterNumber === 1)!
    expect(adj1.content).toContain("中段省略")
    expect(adj1.content.length).toBeLessThan(6000)
    const adj3 = ctx.adjacentChapters.find((item) => item.chapterNumber === 3)!
    expect(adj3.content).toBe("第三章正文")
  })

  it("检索命中的资料页进入 referenceContext 与 usedDocuments", async () => {
    const searchWiki = vi.fn(async () => [
      {
        title: "修炼体系",
        path: "E:/Novel/wiki/设定/修炼体系.md",
        titleMatch: true,
        score: 10,
      },
    ]) as unknown as ContextCollectorDeps["searchWiki"]
    const { deps, files } = makeDeps({ searchWiki })
    files.set("E:/Novel/wiki/chapters/第2章.md", "第二章正文")
    files.set("E:/Novel/wiki/设定/修炼体系.md", "炼气、筑基、金丹")

    const ctx = await collectDeepEditContext({
      projectPath: "E:/Novel",
      chapterNumbers: [2],
      request: "润色第2章",
      llmConfig,
      deps,
    })

    expect(ctx.referenceContext).toContain("## 修炼体系")
    expect(ctx.referenceContext).toContain("炼气、筑基、金丹")
    expect(ctx.usedDocuments).toEqual([
      { title: "修炼体系", path: "wiki/设定/修炼体系.md" },
    ])
  })

  it("检索失败时降级为空参考资料，不影响章节读取", async () => {
    const searchWiki = vi.fn(async () => {
      throw new Error("检索服务不可用")
    }) as unknown as ContextCollectorDeps["searchWiki"]
    const { deps, files } = makeDeps({ searchWiki })
    files.set("E:/Novel/wiki/chapters/第2章.md", "第二章正文")

    const ctx = await collectDeepEditContext({
      projectPath: "E:/Novel",
      chapterNumbers: [2],
      request: "润色",
      llmConfig,
      deps,
    })

    expect(ctx.chapters).toHaveLength(1)
    expect(ctx.referenceContext).toBe("")
    expect(ctx.usedDocuments).toEqual([])
  })

  it("没有任何检索结果时回退读取 overview", async () => {
    const { deps, files } = makeDeps()
    files.set("E:/Novel/wiki/chapters/第2章.md", "第二章正文")
    files.set("E:/Novel/wiki/overview.md", "全书概览")

    const ctx = await collectDeepEditContext({
      projectPath: "E:/Novel",
      chapterNumbers: [2],
      request: "润色",
      llmConfig,
      deps,
    })

    expect(ctx.usedDocuments).toEqual([{ title: "Overview", path: "wiki/overview.md" }])
    expect(ctx.referenceContext).toContain("全书概览")
  })
})
