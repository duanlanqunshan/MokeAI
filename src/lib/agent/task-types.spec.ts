import { describe, expect, it } from "vitest"
import {
  isSupportedTaskKind,
  isTerminalTaskStatus,
  parseTaskSnapshot,
  sanitizeTaskError,
  sanitizeTaskSummary,
  taskKindNeedsChapter,
} from "./task-types"

describe("agent task types", () => {
  it("仅把已接通的种类视为支持", () => {
    expect(isSupportedTaskKind("deep_edit")).toBe(true)
    expect(isSupportedTaskKind("extract_memory")).toBe(true)
    expect(isSupportedTaskKind("write_chapter")).toBe(true)
    expect(isSupportedTaskKind("generate_outline")).toBe(false)
    expect(isSupportedTaskKind("anything")).toBe(false)
  })

  it("需要章节号的种类判断", () => {
    expect(taskKindNeedsChapter("deep_edit")).toBe(true)
    expect(taskKindNeedsChapter("review_chapter")).toBe(true)
    expect(taskKindNeedsChapter("extract_memory")).toBe(true)
    expect(taskKindNeedsChapter("write_chapter")).toBe(true)
    expect(taskKindNeedsChapter("generate_outline")).toBe(false)
  })

  it("终态判断", () => {
    expect(isTerminalTaskStatus("done")).toBe(true)
    expect(isTerminalTaskStatus("failed")).toBe(true)
    expect(isTerminalTaskStatus("cancelled")).toBe(true)
    expect(isTerminalTaskStatus("interrupted")).toBe(true)
    expect(isTerminalTaskStatus("running")).toBe(false)
    expect(isTerminalTaskStatus("awaiting_confirm")).toBe(false)
    expect(isTerminalTaskStatus("queued")).toBe(false)
  })

  it("短摘要只保留白名单字段，丢弃正文等额外字段", () => {
    const summary = sanitizeTaskSummary({
      title: "第12章 雪夜",
      words: 3456.4,
      checks: ["新增 3 行 / 删除 1 行", "局部补丁"],
      saved: true,
      message: "已写入章节文件",
      content: "这是一整章正文，绝不应该出现在结果里",
      modifiedContent: "同样不应该出现",
      body: "x",
    })

    expect(summary).toEqual({
      title: "第12章 雪夜",
      words: 3456,
      checks: ["新增 3 行 / 删除 1 行", "局部补丁"],
      saved: true,
      message: "已写入章节文件",
    })
    expect("content" in summary).toBe(false)
    expect("modifiedContent" in summary).toBe(false)
  })

  it("超长摘要字段被截断，非法数值被丢弃", () => {
    const longMessage = "长".repeat(400)
    const summary = sanitizeTaskSummary({
      message: longMessage,
      title: "标".repeat(200),
      words: -5,
      checks: Array.from({ length: 20 }, (_, index) => `检查项${index}-${"长".repeat(200)}`),
    })

    expect(summary.message!.length).toBeLessThanOrEqual(200)
    expect(summary.message!.endsWith("…")).toBe(true)
    expect(summary.title!.length).toBeLessThanOrEqual(80)
    expect(summary.words).toBeUndefined()
    expect(summary.checks!.length).toBeLessThanOrEqual(8)
    for (const check of summary.checks!) {
      expect(check.length).toBeLessThanOrEqual(120)
    }
  })

  it("非对象输入返回空摘要", () => {
    expect(sanitizeTaskSummary(null)).toEqual({})
    expect(sanitizeTaskSummary("text")).toEqual({})
  })

  it("错误文案被截断到 200 字", () => {
    const error = sanitizeTaskError(new Error("e".repeat(500)))
    expect(error.length).toBeLessThanOrEqual(200)
    expect(sanitizeTaskError(undefined)).toBe("未知错误")
  })

  it("解析持久化文件：坏数据按空处理，过滤无效条目", () => {
    expect(parseTaskSnapshot("")).toEqual([])
    expect(parseTaskSnapshot("{ not json")).toEqual([])

    const raw = JSON.stringify({
      version: 1,
      tasks: [
        {
          id: "t1",
          kind: "deep_edit",
          chapterNumber: 3,
          request: "润色",
          status: "awaiting_confirm",
          result: { title: "第3章", words: 100, content: "正文不应被保留" },
          createdAt: "2026-12-22T00:00:00.000Z",
          updatedAt: "2026-12-22T00:00:01.000Z",
        },
        { id: "", kind: "deep_edit", status: "done" },
        { id: "t2", kind: "unknown_kind", status: "done" },
        { id: "t3", kind: "review_chapter", status: "weird_status" },
      ],
    })

    const tasks = parseTaskSnapshot(raw)
    expect(tasks).toHaveLength(2)
    expect(tasks[0].id).toBe("t1")
    expect(tasks[0].status).toBe("awaiting_confirm")
    expect(tasks[0].result).toEqual({ title: "第3章", words: 100 })
    expect("content" in (tasks[0].result as object)).toBe(false)
    expect(tasks[1].id).toBe("t3")
    expect(tasks[1].status).toBe("failed")
  })
})
