import type { ChatMessage } from "@/lib/llm-providers"
import type { RequestOverrides } from "@/lib/llm-providers"
import { isAlwaysThinkingNimGlm } from "@/lib/llm-providers"
import type { LlmConfig } from "@/stores/wiki-store"
import { readFile } from "@/commands/fs"
import { join } from "@tauri-apps/api/path"
import { buildHumanWritingDirective } from "@/lib/writing/human-writing"
import { resolveGenerationBudget } from "@/lib/generation-budget"

export async function loadCustomDeAiSkill(projectPath?: string | null): Promise<string | null> {
  if (!projectPath) return null
  try {
    const skillPath = await join(projectPath, "de-ai-skill.txt")
    const content = await readFile(skillPath)
    const trimmed = content.trim()
    return trimmed || null
  } catch {
    return null
  }
}

export function buildQmQuaiSystemPrompt(customSkill?: string): string {
  return buildHumanWritingDirective(customSkill)
}

export function buildDeAiSystemPrompt(customSkill?: string): string {
  return buildQmQuaiSystemPrompt(customSkill)
}

export function buildQmQuaiRewriteMessages(content: string, customSkill?: string): ChatMessage[] {
  if (!content.trim()) throw new Error("去AI味内容为空，无法处理")
  return [
    { role: "system", content: buildQmQuaiSystemPrompt(customSkill) },
    {
      role: "user",
      content: "请按照 Human Writing 规则处理下面正文，保留原意、事实和作者文风。\n\n输出仅返回改写后的正文，不要解释。\n\n正文如下：\n\n" + content,
    },
  ]
}

export function buildDeAiRewriteMessages(content: string, customSkill?: string): ChatMessage[] {
  return buildQmQuaiRewriteMessages(content, customSkill)
}

const DIRECTIVE_PREFIX = [
  "请保持剧情一致，并用更自然、更像真人网文作者的方式输出。",
  "减少套话、总结腔和机械解释。",
  "注意中文小说适配：保留角色声线、对白毛边、叙事节奏和必要停顿，不要按非虚构文章规则硬删副词或压缩到固定字数。",
  "",
  "任务内容：",
  "",
].join("\n")

// ---------------------------------------------------------------------------
// 整章去AI味的输出预算适配（2026-12-25 修复）：
// 思考型模型（NVIDIA 端点 GLM-5.3 思考无法关闭、DeepSeek 必思考）在整章
// 改写时会把默认 4096 的输出额度全部烧在思考上，正文 0 字并触发
// ReasoningOnlyResponseError。这里不赌"关思考"是否被端点支持，而是按
// 正文长度给足「思考 + 正文」预算（对齐深度生成管线的预算模型），并
// 配一个明确的整章超时。
// ---------------------------------------------------------------------------

/** 中文 ≈ 1.5 token/字 的保守估计，用于改写输出（输出≈输入长度） */
const DE_AI_TOKENS_PER_CHAR = 1.5
/** 思考余量：与深度生成管线同源的"思考占额度"经验值 */
const DE_AI_THINKING_RESERVE_TOKENS = 8192
/** 输出额度下限：短章也保底（含思考余量） */
const DE_AI_MIN_OUTPUT_TOKENS = 16384
/** 输出额度上限：多数 OpenAI 兼容端点的 max_tokens 顶格值 */
const DE_AI_MAX_OUTPUT_TOKENS = 32768

/** 整章去AI味超时：正文改写比选区（2 分钟）慢、比深度初稿（8 分钟）快，取中间值 */
export const DE_AI_WHOLE_CHAPTER_TIMEOUT_MS = 5 * 60 * 1000

export function estimateDeAiOutputTokens(content: string): number {
  return Math.ceil(content.length * DE_AI_TOKENS_PER_CHAR)
}

/**
 * 整章去AI味的请求级适配：按正文长度计算 max_tokens。
 * 思考无法关闭的模型（NVIDIA 端点 GLM-5.3 实测单次思考固定 22k~24k token）
 * 初始额度直接给 ceiling——16384 起步注定被思考烧光、正文 0~极少量字符
 * 且以 finish=length 截断（2026-12-26 实测），"渐进起步再重试"纯浪费一轮。
 * 内容为空返回 null（调用方应在发起前拦截）。
 */
export function computeWholeChapterDeAiOverrides(
  content: string,
  llmConfig: LlmConfig,
): RequestOverrides | null {
  if (!content.trim()) return null
  if (isAlwaysThinkingNimGlm(llmConfig)) {
    return { max_tokens: DE_AI_MAX_OUTPUT_TOKENS }
  }
  const requested = Math.max(
    DE_AI_MIN_OUTPUT_TOKENS,
    estimateDeAiOutputTokens(content) + DE_AI_THINKING_RESERVE_TOKENS,
  )
  const initial = Math.min(
    DE_AI_MAX_OUTPUT_TOKENS,
    Math.max(requested, resolveGenerationBudget(llmConfig, requested).initial),
  )
  return { max_tokens: initial }
}

export function injectDeAiDirective(content: string, enabled: boolean): string {
  if (!enabled) return content
  return DIRECTIVE_PREFIX + content
}
