import { describe, expect, it } from "vitest"
import { consolidateReviewIssues } from "./review-issue-consolidation"

const chapter = [
  "# 第4章 家里还留着一个人",
  "",
  "档案袋上的签收栏写着三十九号案。",
  "她盯着那盏灯看了很久，没有说话。",
  "母亲把药瓶悄悄放回了抽屉。",
].join("\n")

function issue(overrides: Partial<{
  severity: "error" | "warning" | "info"
  type: string
  message: string
  evidence: string
  relatedMemory: string
  suggestion: string
}> = {}) {
  return {
    severity: "warning" as const,
    type: "setting",
    message: "问题描述",
    evidence: "",
    relatedMemory: "",
    suggestion: "修改建议",
    ...overrides,
  }
}

describe("consolidateReviewIssues（审稿出问题时把同一处的多条问题归纳成一条）", () => {
  it("同一条证据被两条问题重复引用时合并成一条，严重度取最高、文字去重保留", () => {
    const issues = [
      issue({
        severity: "warning",
        type: "setting",
        message: "案号归属不清",
        evidence: "档案袋上的签收栏写着三十九号案。",
        relatedMemory: "档案袋是第4章核心线索",
        suggestion: "改为不指名具体案号",
      }),
      issue({
        severity: "error",
        type: "timeline",
        message: "案号时间线矛盾",
        evidence: "档案袋上的签收栏写着三十九号案。",
        relatedMemory: "第2章案号已销毁",
        suggestion: "统一案号口径",
      }),
    ]

    const merged = consolidateReviewIssues(issues, chapter)

    expect(merged).toHaveLength(1)
    expect(merged[0].severity).toBe("error")
    expect(merged[0].type).toBe("timeline")
    expect(merged[0].message).toContain("案号归属不清")
    expect(merged[0].message).toContain("案号时间线矛盾")
    expect(merged[0].evidence).toBe("档案袋上的签收栏写着三十九号案。")
    expect(merged[0].suggestion).toContain("改为不指名具体案号")
    expect(merged[0].suggestion).toContain("统一案号口径")
    expect(merged[0].relatedMemory).toContain("档案袋是第4章核心线索")
    expect(merged[0].relatedMemory).toContain("第2章案号已销毁")
  })

  it("两条问题的证据片段在正文里重叠但文字不同，也归纳成一条", () => {
    const issues = [
      issue({
        message: "签收栏案号要打码",
        evidence: "档案袋上的签收栏写着三十九号案",
        suggestion: "打码处理",
      }),
      issue({
        message: "三十九号案属于另一条线",
        evidence: "签收栏写着三十九号案。",
        suggestion: "换案号",
      }),
    ]

    const merged = consolidateReviewIssues(issues, chapter)

    expect(merged).toHaveLength(1)
    expect(merged[0].message).toContain("签收栏案号要打码")
    expect(merged[0].message).toContain("三十九号案属于另一条线")
    // 证据保留两份不同摘录，供后续 AI 修改时定位更全
    expect(merged[0].evidence).toContain("档案袋上的签收栏写着三十九号案")
    expect(merged[0].evidence).toContain("签收栏写着三十九号案。")
  })

  it("不相关位置的问题保持独立并维持首次出现顺序", () => {
    const issues = [
      issue({ message: "签收栏案号", evidence: "档案袋上的签收栏写着三十九号案。" }),
      issue({ message: "灯下没有说话", evidence: "她盯着那盏灯看了很久，没有说话。", type: "style" }),
      issue({ message: "药瓶没交代", evidence: "母亲把药瓶悄悄放回了抽屉。", type: "plot" }),
    ]

    const merged = consolidateReviewIssues(issues, chapter)

    expect(merged).toHaveLength(3)
    expect(merged.map((item) => item.message)).toEqual(["签收栏案号", "灯下没有说话", "药瓶没交代"])
  })

  it("证据为空时只有问题描述相同才归纳，描述不同不硬合并", () => {
    const issues = [
      issue({ message: "节奏拖沓", evidence: "" }),
      issue({ message: "节奏拖沓", evidence: "", severity: "info", suggestion: "压缩过渡段" }),
      issue({ message: "人物动机不足", evidence: "" }),
    ]

    const merged = consolidateReviewIssues(issues, chapter)

    expect(merged).toHaveLength(2)
    expect(merged[0].message).toBe("节奏拖沓")
    expect(merged[0].severity).toBe("warning")
    expect(merged[0].suggestion).toContain("压缩过渡段")
    expect(merged[1].message).toBe("人物动机不足")
  })

  it("单条问题原样返回，不额外改动文字", () => {
    const only = issue({ message: " 前后带空格的原始描述 ", evidence: "不存在的证据片段", suggestion: "" })

    const merged = consolidateReviewIssues([only], chapter)

    expect(merged).toHaveLength(1)
    expect(merged[0]).toEqual(only)
  })
})
