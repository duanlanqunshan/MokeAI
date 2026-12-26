import skillMarkdown from "./human-writing/SKILL.md?raw"

// 保留原技能资源，仅向模型发送正文文风章节；工程协议、比例示例和固定配额不注入。
// 2026-12-26 修复（用户核查反馈）：第 10 节「小说模式」此前被整节排除，小说专用规则
// （人物画像法/主人公不是移动摄像机/科技设定后置/四层质量门禁）全部缺失。现按子节
// 精选注入：保留 10.3/10.4/10.5；剔除 10.1/10.2 OpenCode 工程链说明（novel-ralph、
// human-profile.json 配置在应用内无对应机制，其第一人称视角示例还会误导）；并剔除与
// 「项目适配边界」冲突的固定配额（文化升维每章至少 1 处、独立成段至少 3 处、画像法
// 至少 1 次）及对未注入文档的引用（novel-writing §0），保持「不强行加入、不机械凑数」。
const INJECTED_SECTION_NUMBERS = [1, 2, 3, 4, 5, 7, 8, 9, 10, 12]

/** 第 10 节小说模式：只注入对正文生成有直接效力的子节，剔除工程链与固定配额。 */
function extractNovelModeSection(section: string): string {
  const subsections = section.split(/(?=^### 10\.)/m).slice(1)
  const kept = subsections
    .filter((sub) => /^### 10\.[345]/m.test(sub))
    .map((sub) => sub
      .split(/\r?\n/)
      .filter((line) => !line.includes("每章至少") && !line.includes("novel-writing"))
      .map((line) => line
        .replace("；至少 3 处一句话独立成段", "")
        .replace("；至少 1 次画像法描写；有文化升维", ""))
      .join("\n")
      .trimEnd())
    .join("\n\n")
    .replace(/\n*-{3,}\s*$/, "")
    .trim()
  return kept ? `## 10. 小说模式\n\n${kept}` : ""
}

const coreSections = skillMarkdown.split(/(?=^## \d+\.)/m)
  .map((section) => {
    const number = Number(section.match(/^## (\d+)\./)?.[1])
    if (number === 10) return extractNovelModeSection(section)
    return INJECTED_SECTION_NUMBERS.includes(number) ? section.trim() : ""
  })
  .filter(Boolean)
  .join("\n")
  .trim()

export function buildHumanWritingDirective(customSkill?: string): string {
  const customRules = customSkill?.trim()
  const directive = [
    "## Human Writing — 正文写作与改稿默认文风",
    coreSections,
    "### 项目适配边界（优先于文风示例）",
    "只应用于文章、小说、续写、改稿、润色的正文；不要改动事实抽取、JSON、代码、纯排版或 SEARCH 原文。",
    "保留用户指定的作者人格、语言、叙事视角、项目灵魂、角色声线、事实、人物关系、时间线、伏笔、标题和字数要求。",
    "新稿先定内容骨架与叙述人格，再在同一次生成内执行 Humanization、Anti-AI 和 Human Editor 自检；只输出任务要求的结果，不展示自检过程。",
    "改稿先识别原意与作者人格，只在用户指定范围内改善表达；局部修改不得自动升级为整篇重写。",
    "小说不强行加入作者插话或文化升维，不按固定比例删句，不凑短句和独立段落数量，不机械禁词。必要的背景解释与有效剧情容量必须保留。",
    "知识与历史文章区分已证事实和作者判断；不得为活人感编造亲历、引语、证据或人物细节。正式文章保持其正式程度，不强制口语化。",
    "使用 SEARCH/REPLACE 时，真人感规则只作用于 REPLACE；SEARCH 必须逐字复制原文，补丁格式优先。",
  ].filter(Boolean).join("\n\n")
  return customRules && customRules !== directive
    ? `${directive}\n\n### 项目自定义写作规则\n${customRules}`
    : directive
}

export function isProseWritingRequest(request: string): boolean {
  if (/只(?:输出|返回).*(?:JSON|代码)|(?:抽取|提取).*(?:事实|实体|JSON)|仅(?:排版|格式化)/i.test(request)) return false
  return /(?:写|创作|续写|改写|重写|修改|润色|去\s*AI\s*味|人味化|自然化).*(?:文章|正文|稿|文案|小说|章节|段落|片段)|(?:文章|正文|稿|文案|小说|章节|段落|片段).*(?:续写|改写|重写|修改|润色)|去\s*AI\s*味|写得像人/i.test(request)
}
