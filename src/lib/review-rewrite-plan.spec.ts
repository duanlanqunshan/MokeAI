import { describe, expect, it, vi } from "vitest"
import type { ChatMessage } from "@/lib/llm-providers"
import type { StreamCallbacks } from "@/lib/llm-client"
import type { LlmConfig } from "@/stores/wiki-store"
import { applyReviewRewriteEditsToMarkdown, generateReviewRewriteEdits, generateReviewRewriteEditsBatch, parseReviewRewritePlan } from "./review-rewrite-plan"

const llmConfig: LlmConfig = {
  provider: "custom",
  apiKey: "test-key",
  model: "test-review-model",
  ollamaUrl: "",
  customEndpoint: "https://example.test/v1",
  maxContextSize: 120000,
}

describe("review rewrite plan", () => {
  it("parses multiple original/replacement pairs from model JSON", () => {
    const raw = `\`\`\`json
[
  {
    "original_text": "手机由杨栋持有",
    "replacement_text": "手机已从杨栋转移到黑玉残镜手中",
    "note": "补足物品转移"
  },
  {
    "original_text": "黑玉残镜并未说明手机来源",
    "replacement_text": "黑玉残镜说明手机来自杨栋，并保留持有者痕迹"
  }
]
\`\`\``

    const edits = parseReviewRewritePlan(raw)

    expect(edits).toHaveLength(2)
    expect(edits[0]).toMatchObject({
      originalText: "手机由杨栋持有",
      replacementText: "手机已从杨栋转移到黑玉残镜手中",
      note: "补足物品转移",
    })
  })

  it("applies multiple edits only when each original text can be located", () => {
    const markdown = [
      "---",
      "type: chapter",
      "---",
      "",
      "# 第1章",
      "",
      "杨栋把手机塞进口袋，黑玉残镜没有解释它从何而来。",
      "孙小晴的病症显得异常。",
    ].join("\n")

    const result = applyReviewRewriteEditsToMarkdown(markdown, [
      {
        id: "a",
        originalText: "杨栋把手机塞进口袋",
        replacementText: "杨栋把手机交给黑玉残镜",
      },
      {
        id: "b",
        originalText: "孙小晴的病症显得异常",
        replacementText: "孙小晴的病症被补充为普通遗传病线索",
      },
    ])

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.markdown).toContain("杨栋把手机交给黑玉残镜")
    expect(result.markdown).toContain("孙小晴的病症被补充为普通遗传病线索")
    expect(result.applied).toHaveLength(2)
  })

  it("reports unapplied edits instead of silently changing the wrong text", () => {
    const result = applyReviewRewriteEditsToMarkdown("# 第1章\n\n正文没有目标片段。", [
      {
        id: "a",
        originalText: "不存在的原文",
        replacementText: "不应该写入",
      },
    ])

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.failed[0].originalText).toBe("不存在的原文")
  })

  it("does not replace a partial evidence fragment when the full original text is missing", () => {
    const markdown = "# 第1章\n\n灶火就在不远处烧着，可她还是冷。她说话时，唇边透出白气。"

    const result = applyReviewRewriteEditsToMarkdown(markdown, [
      {
        id: "a",
        originalText: "灶火就在不远处烧着，可她还是冷。她说话时，缺少的半句并不在正文里。",
        replacementText: "灶火就在不远处烧着，可她还是冷。她说话时，唇边透出一线极淡的白气。",
      },
    ])

    expect(result.ok).toBe(false)
    expect(result.markdown).toBe(markdown)
  })

  it("locates original text when line breaks or spacing differ between the model output and markdown", () => {
    const markdown = [
      "# 第1章",
      "",
      "杨栋把手机塞进口袋，",
      "黑玉残镜没有解释它从何而来。",
      "",
      "孙小晴的病症显得异常。",
    ].join("\r\n")

    const result = applyReviewRewriteEditsToMarkdown(markdown, [
      {
        id: "a",
        originalText: "杨栋把手机塞进口袋， 黑玉残镜没有解释它从何而来。",
        replacementText: "杨栋把手机交给黑玉残镜，黑玉残镜低声说明它来自上一章的失踪现场。",
      },
    ])

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.markdown).toContain("杨栋把手机交给黑玉残镜")
    expect(result.markdown).not.toContain("杨栋把手机塞进口袋")
  })

  it("does not guess when the same original text appears more than once", () => {
    const markdown = "# 第1章\n\n杨栋瑞碗的手顿了顿。\n杨栋瑞碗的手顿了顿。"

    const result = applyReviewRewriteEditsToMarkdown(markdown, [
      {
        id: "a",
        originalText: "杨栋瑞碗的手顿了顿。",
        replacementText: "杨栋瑞端碗的手微微一停。",
      },
    ])

    expect(result.ok).toBe(false)
    expect(result.markdown).toBe(markdown)
  })
})

describe("generateReviewRewriteEdits（聊天/审稿中心共用：按单条审稿问题生成片段修改）", () => {
  it("正常解析模型返回的修改数组，prompt 携带 Human Writing 并关闭思考", async () => {
    const streamChatFn = vi.fn(async (
      _config: LlmConfig,
      messages: ChatMessage[],
      callbacks: StreamCallbacks,
      _signal?: AbortSignal,
      _overrides?: { max_tokens?: number; reasoning?: { mode?: string } },
    ) => {
      expect(String(messages[0].content)).toContain("Human Writing")
      expect(String(messages[1].content)).toContain("审稿问题：时间线矛盾")
      expect(String(messages[1].content)).toContain("当前章节全文")
      callbacks.onToken('[{"original_text":"旧句","replacement_text":"新句","note":"修正案号"}]')
      callbacks.onDone()
    })

    const result = await generateReviewRewriteEdits({
      issue: { message: "时间线矛盾", suggestion: "修正案号", evidence: "旧句" },
      chapterContent: "# 第1章\n\n旧句。其他正文。",
      llmConfig,
      streamChatFn,
    })

    expect(result.edits).toHaveLength(1)
    expect(result.edits[0]).toMatchObject({ originalText: "旧句", replacementText: "新句" })
    expect(result.modelName).toBe("test-review-model")
    // AI修改是 JSON 小任务：关闭思考、8192 预算（与审稿中心现行为一致）
    expect(streamChatFn.mock.calls[0][4]).toMatchObject({ reasoning: { mode: "off" }, max_tokens: 8192 })
  })

  it("单条重新生成（targetOriginalText）时只针对该片段，空 JSON 退化为整段替换", async () => {
    const streamChatFn = vi.fn(async (
      _config: LlmConfig,
      _messages: ChatMessage[],
      callbacks: StreamCallbacks,
      _signal?: AbortSignal,
      _overrides?: { max_tokens?: number; reasoning?: { mode?: string } },
    ) => {
      callbacks.onToken("修改后的新句子，不带 JSON。")
      callbacks.onDone()
    })

    const result = await generateReviewRewriteEdits({
      issue: { message: "时间线矛盾" },
      chapterContent: "# 第1章\n\n旧句。",
      targetOriginalText: "旧句",
      llmConfig,
      streamChatFn,
    })

    expect(result.edits).toHaveLength(1)
    expect(result.edits[0]).toMatchObject({ originalText: "旧句", replacementText: "修改后的新句子，不带 JSON。" })
  })

  it("模型空返回且无定位片段时返回空 edits，供 UI 提示重试", async () => {
    const streamChatFn = vi.fn(async (
      _config: LlmConfig,
      _messages: ChatMessage[],
      callbacks: StreamCallbacks,
      _signal?: AbortSignal,
      _overrides?: { max_tokens?: number; reasoning?: { mode?: string } },
    ) => {
      callbacks.onToken("")
      callbacks.onDone()
    })

    const result = await generateReviewRewriteEdits({
      issue: { message: "问题" },
      chapterContent: "# 第1章\n\n正文。",
      llmConfig,
      streamChatFn,
    })

    expect(result.edits).toHaveLength(0)
  })

  it("项目自定义写作规则追加进 system 提示", async () => {
    let systemPrompt = ""
    const streamChatFn = vi.fn(async (
      _config: LlmConfig,
      messages: ChatMessage[],
      callbacks: StreamCallbacks,
      _signal?: AbortSignal,
      _overrides?: { max_tokens?: number; reasoning?: { mode?: string } },
    ) => {
      systemPrompt = String(messages[0].content)
      callbacks.onToken("[]")
      callbacks.onDone()
    })

    await generateReviewRewriteEdits({
      issue: { message: "问题" },
      chapterContent: "# 第1章\n\n正文。",
      llmConfig,
      customWritingSkill: "保持克制，禁用陈词滥调",
      streamChatFn,
    })

    expect(systemPrompt).toContain("Human Writing")
    expect(systemPrompt).toContain("保持克制，禁用陈词滥调")
  })
})

describe("generateReviewRewriteEditsBatch（审稿详情批量 AI修改：每条问题各调一次，并发受控）", () => {
  it("按问题逐条生成并汇总 edits：带来源 issueIndex、唯一 id、进度回调，并发不超过 2", async () => {
    let active = 0
    let maxActive = 0
    const streamChatFn = vi.fn(async (
      _config: LlmConfig,
      messages: ChatMessage[],
      callbacks: StreamCallbacks,
      _signal?: AbortSignal,
      _overrides?: { max_tokens?: number; reasoning?: { mode?: string } },
    ) => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 10))
      active -= 1
      const userText = String(messages[1].content)
      const label = userText.match(/审稿问题：(.+)/)?.[1] ?? "缺省"
      callbacks.onToken(JSON.stringify([
        { original_text: `旧句-${label}`, replacement_text: `新句-${label}`, note: `修正${label}` },
      ]))
      callbacks.onDone()
    })
    const progress: Array<{ done: number; total: number; issueIndex: number; status: string }> = []

    const result = await generateReviewRewriteEditsBatch({
      items: [
        { issueIndex: 0, issue: { message: "问题甲", suggestion: "改甲", evidence: "旧句-问题甲" } },
        { issueIndex: 2, issue: { message: "问题乙", suggestion: "改乙", evidence: "旧句-问题乙" } },
        { issueIndex: 4, issue: { message: "问题丙", suggestion: "改丙", evidence: "旧句-问题丙" } },
      ],
      chapterContent: "# 第1章\n\n旧句-问题甲。旧句-问题乙。旧句-问题丙。",
      llmConfig,
      streamChatFn,
      onProgress: (item) => progress.push(item),
    })

    expect(streamChatFn).toHaveBeenCalledTimes(3)
    expect(maxActive).toBe(2)
    expect(result.edits).toHaveLength(3)
    expect(result.edits.map((edit) => edit.issueIndex)).toEqual([0, 2, 4])
    expect(new Set(result.edits.map((edit) => edit.id)).size).toBe(3)
    expect(result.edits[0]).toMatchObject({
      issueIndex: 0,
      originalText: "旧句-问题甲",
      replacementText: "新句-问题甲",
      note: "修正问题甲",
    })
    expect(result.failedIssues).toEqual([])
    expect(result.modelName).toBe("test-review-model")
    expect(progress.map((item) => item.done).sort()).toEqual([1, 2, 3])
    expect(progress.every((item) => item.total === 3 && item.status === "done")).toBe(true)
  })

  it("某条问题报错或模型空返回时记入 failedIssues，其他问题照常产出修改", async () => {
    const streamChatFn = vi.fn(async (
      _config: LlmConfig,
      messages: ChatMessage[],
      callbacks: StreamCallbacks,
      _signal?: AbortSignal,
      _overrides?: { max_tokens?: number; reasoning?: { mode?: string } },
    ) => {
      const userText = String(messages[1].content)
      if (userText.includes("审稿问题：连接断了")) {
        callbacks.onError(new Error("连接中断"))
        throw new Error("连接中断")
      }
      if (userText.includes("审稿问题：模型失声")) {
        callbacks.onToken("")
        callbacks.onDone()
        return
      }
      callbacks.onToken('[{"original_text":"旧句","replacement_text":"新句"}]')
      callbacks.onDone()
    })

    const result = await generateReviewRewriteEditsBatch({
      items: [
        { issueIndex: 0, issue: { message: "连接断了", evidence: "旧句" } },
        { issueIndex: 1, issue: { message: "模型失声", evidence: "旧句" } },
        { issueIndex: 3, issue: { message: "可修改", evidence: "旧句" } },
      ],
      chapterContent: "# 第1章\n\n旧句。其他正文。",
      llmConfig,
      streamChatFn,
    })

    expect(result.edits).toHaveLength(1)
    expect(result.edits[0].issueIndex).toBe(3)
    expect(result.failedIssues).toHaveLength(2)
    expect(result.failedIssues.map((item) => item.issueIndex)).toEqual([0, 1])
    expect(result.failedIssues[0].message).toBe("连接断了")
    expect(result.failedIssues[0].reason).toContain("连接中断")
    expect(result.failedIssues[1].message).toBe("模型失声")
    expect(result.failedIssues[1].reason).toContain("没有返回可用的修改项")
  })
})
