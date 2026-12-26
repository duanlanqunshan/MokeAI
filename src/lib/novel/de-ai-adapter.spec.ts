import { describe, expect, it } from "vitest"
import type { LlmConfig } from "@/stores/wiki-store"
import {
  computeWholeChapterDeAiOverrides,
  DE_AI_WHOLE_CHAPTER_TIMEOUT_MS,
  estimateDeAiOutputTokens,
} from "./de-ai-adapter"

const config = {
  provider: "custom",
  model: "z-ai/glm-5.3-flash",
  apiKey: "k",
  apiMode: "chat_completions",
  customEndpoint: "https://integrate.api.nvidia.com/v1",
} as unknown as LlmConfig

describe("computeWholeChapterDeAiOverrides（整章去AI味的输出预算适配）", () => {
  it("短文本也保底 16384 输出额度（思考余量 + 正文都装得下）", () => {
    const overrides = computeWholeChapterDeAiOverrides("只有一句话", config)!
    expect(overrides.max_tokens).toBeGreaterThanOrEqual(16384)
  })

  it("长正文按长度动态加码：4350 字章节至少给正文 + 思考余量", () => {
    const chapter = "字".repeat(4350)
    const overrides = computeWholeChapterDeAiOverrides(chapter, config)!
    const est = estimateDeAiOutputTokens(chapter)
    expect(overrides.max_tokens).toBeGreaterThanOrEqual(est)
    // 4350 字 ≈ 6500 token，加思考余量应明显高于默认 4096（此前事故的触发条件）
    expect(overrides.max_tokens).toBeGreaterThan(12288)
  })

  it("上限不超过 32768（对齐深度生成管线的思考预算 ceiling）", () => {
    const huge = "字".repeat(50000)
    const overrides = computeWholeChapterDeAiOverrides(huge, config)!
    expect(overrides.max_tokens).toBeLessThanOrEqual(32768)
  })

  it("思考无法关闭的 NIM GLM：初始额度直接给 32768（实测其单次思考固定 22k+ token，16384 起步注定截断）", () => {
    const chapter = "字".repeat(4350)
    const overrides = computeWholeChapterDeAiOverrides(chapter, config)!
    expect(overrides.max_tokens).toBe(32768)
  })

  it("可关闭思考的普通模型：保持按长度起步的渐进预算", () => {
    const chapter = "字".repeat(4350)
    const normalConfig = {
      provider: "custom",
      model: "deepseek-chat",
      apiKey: "k",
      customEndpoint: "https://api.example.com/v1",
    } as unknown as LlmConfig
    const overrides = computeWholeChapterDeAiOverrides(chapter, normalConfig)!
    expect(overrides.max_tokens).toBeLessThan(32768)
  })

  it("空内容返回 null（调用方应在发起前拦截）", () => {
    expect(computeWholeChapterDeAiOverrides("", config)).toBeNull()
    expect(computeWholeChapterDeAiOverrides("   ", config)).toBeNull()
  })

  it("整章超时为 5 分钟（介于选区版 2 分钟与底稿 8 分钟之间）", () => {
    expect(DE_AI_WHOLE_CHAPTER_TIMEOUT_MS).toBe(5 * 60 * 1000)
  })
})
