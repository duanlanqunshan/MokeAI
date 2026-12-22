import { readFile } from "@/commands/fs"
import { computeContextBudget } from "@/lib/context-budget"
import { buildRetrievalGraph, getRelatedNodes, type RetrievalGraph } from "@/lib/graph-relevance"
import { searchWiki } from "@/lib/search"
import { getFileName, getRelativePath, normalizePath } from "@/lib/path-utils"
import { buildEditSearchQuery } from "@/lib/novel/chat-edit-mode"
import { findChapterFileByNumber, readChapterOutlineTitle } from "@/lib/novel/chapter-utils"
import { loadCustomDeAiSkill } from "@/lib/novel/de-ai-adapter"
import { useWikiStore, type LlmConfig } from "@/stores/wiki-store"

/**
 * 为「深度改稿」任务收集上下文（目标章节 / 邻章 / 资料页 / 自定义去AI化技能）。
 * 逻辑从 chat-panel.tsx 的 Phase R 抽出，保持同一套预算与截断规则。
 * 全部依赖可注入，便于测试；检索失败只降级不影响主流程。
 */
export interface CollectedChapter {
  chapterNumber: number
  chapterPath: string
  content: string
  title?: string
}

export interface ContextCollectorDeps {
  readFile: (path: string) => Promise<string>
  findChapterFileByNumber: (projectPath: string, chapterNumber: number) => Promise<string | null>
  readChapterOutlineTitle: (projectPath: string, chapterNumber: number) => Promise<string>
  loadCustomDeAiSkill: (projectPath?: string | null) => Promise<string | null>
  searchWiki: typeof searchWiki
  getDataVersion: () => number
  buildRetrievalGraph: (projectPath: string, dataVersion: number) => Promise<RetrievalGraph>
  getRelatedNodes: (
    nodeId: string,
    graph: RetrievalGraph,
    limit: number,
  ) => ReadonlyArray<{ node: { id: string; title: string; path: string }; relevance: number }>
}

export interface CollectDeepEditContextInput {
  projectPath: string
  chapterNumbers: number[]
  request: string
  llmConfig: LlmConfig
  deps?: Partial<ContextCollectorDeps>
}

export interface CollectedDeepEditContext {
  chapters: CollectedChapter[]
  missingChapterNumbers: number[]
  adjacentChapters: { chapterNumber: number; content: string }[]
  referenceContext: string
  usedDocuments: { title: string; path: string }[]
  customWritingSkill?: string
}

const MAX_ADJACENT_CHARS = 4000
const REF_SEARCH_TOP_K = 10
const REF_RELATED_LIMIT = 3
const REF_RELATED_MIN_RELEVANCE = 2.0

const defaultDeps: ContextCollectorDeps = {
  readFile,
  findChapterFileByNumber,
  readChapterOutlineTitle,
  loadCustomDeAiSkill,
  searchWiki,
  getDataVersion: () => useWikiStore.getState().dataVersion,
  buildRetrievalGraph,
  getRelatedNodes,
}

export async function collectDeepEditContext(
  input: CollectDeepEditContextInput,
): Promise<CollectedDeepEditContext> {
  const deps: ContextCollectorDeps = { ...defaultDeps, ...input.deps }
  const pp = normalizePath(input.projectPath)

  const chapters: CollectedChapter[] = []
  const missingChapterNumbers: number[] = []
  for (const chapterNumber of input.chapterNumbers) {
    const chapterPath = await deps.findChapterFileByNumber(pp, chapterNumber).catch(() => null)
    if (!chapterPath) {
      missingChapterNumbers.push(chapterNumber)
      continue
    }
    const content = await deps.readFile(chapterPath).catch(() => "")
    const title = await deps.readChapterOutlineTitle(pp, chapterNumber).catch(() => undefined)
    chapters.push({ chapterNumber, chapterPath, content, title })
  }

  const adjacentChapters: { chapterNumber: number; content: string }[] = []
  for (const chapter of chapters) {
    for (const offset of [-1, 1]) {
      const adjN = chapter.chapterNumber + offset
      if (adjN <= 0) continue
      if (adjacentChapters.some((item) => item.chapterNumber === adjN)) continue
      if (chapters.some((item) => item.chapterNumber === adjN)) continue
      try {
        const adjPath = await deps.findChapterFileByNumber(pp, adjN)
        if (!adjPath) continue
        const adjContent = await deps.readFile(adjPath).catch(() => "")
        if (!adjContent.trim()) continue
        const trimmed =
          adjContent.length > MAX_ADJACENT_CHARS
            ? `${adjContent.slice(0, Math.floor(MAX_ADJACENT_CHARS * 0.3))}\n\n[...中段省略...]\n\n${adjContent.slice(-Math.floor(MAX_ADJACENT_CHARS * 0.3))}`
            : adjContent
        adjacentChapters.push({ chapterNumber: adjN, content: trimmed })
      } catch {
        /* 邻章读不到就跳过 */
      }
    }
  }

  const refs = await collectReferenceContext(pp, input, deps).catch((error) => {
    console.warn("[agent-context] 收集参考资料失败（降级为空）：", error)
    return { referenceContext: "", usedDocuments: [] as { title: string; path: string }[] }
  })

  const customWritingSkill = await deps.loadCustomDeAiSkill(pp).catch(() => null)

  return {
    chapters,
    missingChapterNumbers,
    adjacentChapters,
    referenceContext: refs.referenceContext,
    usedDocuments: refs.usedDocuments,
    customWritingSkill: customWritingSkill || undefined,
  }
}

async function collectReferenceContext(
  pp: string,
  input: CollectDeepEditContextInput,
  deps: ContextCollectorDeps,
): Promise<{ referenceContext: string; usedDocuments: { title: string; path: string }[] }> {
  const { pageBudget: PAGE_BUDGET, maxPageSize: MAX_PAGE_SIZE } = computeContextBudget(
    input.llmConfig.maxContextSize,
  )
  const query = buildEditSearchQuery(input.request)
  const searchResults = await deps.searchWiki(pp, query, {
    rerank: true,
    topK: REF_SEARCH_TOP_K,
    rerankPurpose: "用于改章节时挑选最值得注入上下文的知识页面。",
  })
  const topSearchResults = searchResults.slice(0, REF_SEARCH_TOP_K)

  const graphExpansions: { title: string; path: string; relevance: number }[] = []
  try {
    const graph = await deps.buildRetrievalGraph(pp, deps.getDataVersion())
    const searchHitPaths = new Set(topSearchResults.map((item) => item.path))
    const expandedIds = new Set<string>()
    for (const result of topSearchResults) {
      const nodeId = getFileName(result.path).replace(/\.md$/, "")
      const related = deps.getRelatedNodes(nodeId, graph, REF_RELATED_LIMIT)
      for (const { node, relevance } of related) {
        if (relevance < REF_RELATED_MIN_RELEVANCE) continue
        if (searchHitPaths.has(node.path) || expandedIds.has(node.id)) continue
        expandedIds.add(node.id)
        graphExpansions.push({ title: node.title, path: node.path, relevance })
      }
    }
    graphExpansions.sort((a, b) => b.relevance - a.relevance)
  } catch {
    /* 图相关扩展失败不影响基础检索 */
  }

  // 参考资料独立预算（≤ 页面预算的 40%），避免挤占章节正文 prompt 空间
  const REF_CONTEXT_BUDGET = Math.max(2048, Math.floor(PAGE_BUDGET * 0.4))
  let refUsedChars = 0
  let usedChars = 0
  const refSections: string[] = []
  const usedDocuments: { title: string; path: string }[] = []

  const tryCollect = async (title: string, filePath: string): Promise<void> => {
    if (usedChars >= PAGE_BUDGET) return
    try {
      const raw = await deps.readFile(filePath)
      const truncated =
        raw.length > MAX_PAGE_SIZE ? `${raw.slice(0, MAX_PAGE_SIZE)}\n\n[...truncated...]` : raw
      if (usedChars + truncated.length > PAGE_BUDGET) return
      usedChars += truncated.length
      usedDocuments.push({ title, path: getRelativePath(filePath, pp) })
      if (refUsedChars < REF_CONTEXT_BUDGET) {
        const remaining = REF_CONTEXT_BUDGET - refUsedChars
        const body =
          truncated.length <= remaining
            ? truncated
            : `${truncated.slice(0, remaining - 16)}\n[...truncated...]`
        refSections.push(`## ${title}\n${body}`)
        refUsedChars += body.length
      }
    } catch {
      /* 文件不存在则跳过 */
    }
  }

  for (const result of topSearchResults.filter((item) => item.titleMatch)) {
    await tryCollect(result.title, result.path)
  }
  for (const result of topSearchResults.filter((item) => !item.titleMatch)) {
    await tryCollect(result.title, result.path)
  }
  for (const expansion of graphExpansions) {
    await tryCollect(expansion.title, expansion.path)
  }
  if (usedDocuments.length === 0) {
    await tryCollect("Overview", `${pp}/wiki/overview.md`)
  }

  return { referenceContext: refSections.join("\n\n"), usedDocuments }
}
