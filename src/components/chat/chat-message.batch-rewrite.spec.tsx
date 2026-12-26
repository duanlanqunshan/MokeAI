// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ChatMessage } from "./chat-message"
import type { DisplayMessage } from "@/stores/chat-store"

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root

function messageWithIssues(): DisplayMessage {
  return {
    id: "quality-batch-rewrite",
    role: "assistant",
    conversationId: "test",
    timestamp: 0,
    content: "# 第4章 家里还留着一个人\n\n正文内容",
    chapterQuality: {
      initialReview: "completed",
      finalReview: "completed",
      initialReviewMode: "full",
      finalReviewMode: "full",
      requiresManualReview: true,
      reviewIssueSource: "independent",
      reviewIssues: [
        { severity: "error", type: "setting", message: "案号混淆", evidence: "旧句", relatedMemory: "", suggestion: "改为不指名" },
        { severity: "warning", type: "timeline", message: "时间线矛盾", evidence: "正文片段", relatedMemory: "前文", suggestion: "补时刻" },
        { severity: "info", type: "style", message: "重复措辞", evidence: "重复句", relatedMemory: "", suggestion: "合并" },
      ],
    },
  } as DisplayMessage
}

function buttonsByText(text: string): HTMLButtonElement[] {
  return Array.from(document.body.querySelectorAll("button")).filter((button) => button.textContent?.trim() === text)
}

function checkboxes(): HTMLInputElement[] {
  return Array.from(document.body.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'))
}

describe("ChatMessage 审稿详情批量 AI修改多选", () => {
  beforeEach(() => {
    host = document.createElement("div")
    document.body.appendChild(host)
    root = createRoot(host)
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    host.remove()
    vi.restoreAllMocks()
  })

  it("默认全选，取消勾选几条后批量按钮只提交勾选的问题（支持跳过不改的）", async () => {
    const onAiRewriteReviewIssue = vi.fn()
    const onAiRewriteReviewIssues = vi.fn()
    await act(async () => {
      root.render(
        <ChatMessage
          message={messageWithIssues()}
          novelMode
          isLastAssistant
          onSaveAsChapter={() => {}}
          onAiRewriteReviewIssue={onAiRewriteReviewIssue}
          onAiRewriteReviewIssues={onAiRewriteReviewIssues}
        />,
      )
    })

    // 默认全选：3 个勾选框全部勾选，批量按钮显示 3
    const boxes = checkboxes()
    expect(boxes).toHaveLength(3)
    expect(boxes.every((box) => box.checked)).toBe(true)
    expect(document.body.textContent).toContain("已选 3/3")
    expect(buttonsByText("批量 AI修改（3）")).toHaveLength(1)
    expect(buttonsByText("取消全选")).toHaveLength(1)

    // 取消第 2 条（跳过不改）
    await act(async () => {
      boxes[1].click()
    })
    expect(checkboxes().map((box) => box.checked)).toEqual([true, false, true])
    expect(document.body.textContent).toContain("已选 2/3")
    expect(buttonsByText("批量 AI修改（2）")).toHaveLength(1)
    expect(buttonsByText("全选")).toHaveLength(1)

    // 点击批量按钮：只带勾选的序号 0 和 2
    await act(async () => {
      buttonsByText("批量 AI修改（2）")[0].click()
    })
    expect(onAiRewriteReviewIssues).toHaveBeenCalledWith([0, 2])
    expect(onAiRewriteReviewIssue).not.toHaveBeenCalled()

    // 单条按钮仍保留：点击第 3 条的单条 AI修改
    const singleButtons = buttonsByText("AI修改")
    expect(singleButtons).toHaveLength(3)
    await act(async () => {
      singleButtons[2].click()
    })
    expect(onAiRewriteReviewIssue).toHaveBeenCalledWith(2)
  })

  it("取消全选后批量按钮禁用，点全选恢复全选", async () => {
    const onAiRewriteReviewIssues = vi.fn()
    await act(async () => {
      root.render(
        <ChatMessage
          message={messageWithIssues()}
          novelMode
          isLastAssistant
          onSaveAsChapter={() => {}}
          onAiRewriteReviewIssue={() => {}}
          onAiRewriteReviewIssues={onAiRewriteReviewIssues}
        />,
      )
    })

    await act(async () => {
      buttonsByText("取消全选")[0].click()
    })
    expect(checkboxes().every((box) => !box.checked)).toBe(true)
    expect(document.body.textContent).toContain("已选 0/3")
    const disabledBatch = buttonsByText("批量 AI修改（0）")
    expect(disabledBatch).toHaveLength(1)
    expect(disabledBatch[0].disabled).toBe(true)

    await act(async () => {
      buttonsByText("全选")[0].click()
    })
    expect(checkboxes().every((box) => box.checked)).toBe(true)
    expect(document.body.textContent).toContain("已选 3/3")
  })

  it("生成进行中时勾选框与批量/单条按钮都禁用", async () => {
    await act(async () => {
      root.render(
        <ChatMessage
          message={messageWithIssues()}
          novelMode
          isLastAssistant
          onSaveAsChapter={() => {}}
          onAiRewriteReviewIssue={() => {}}
          onAiRewriteReviewIssues={() => {}}
          aiRewriteIssueBusy
        />,
      )
    })

    expect(checkboxes().every((box) => box.disabled)).toBe(true)
    const batchBusy = buttonsByText("AI修改中...")
    // 1 个批量按钮 + 3 个单条按钮
    expect(batchBusy).toHaveLength(4)
    expect(batchBusy.every((button) => button.disabled)).toBe(true)
  })

  it("批量工具条吸顶：列表很长时滚到下半段仍可见（sticky 不再被卡片 overflow-hidden 截断）", async () => {
    await act(async () => {
      root.render(
        <ChatMessage
          message={messageWithIssues()}
          novelMode
          isLastAssistant
          onSaveAsChapter={() => {}}
          onAiRewriteReviewIssue={() => {}}
          onAiRewriteReviewIssues={() => {}}
        />,
      )
    })

    // 批量工具条所在容器必须吸顶，并且要有实底与层级，避免正文文字透出来
    const batchBtn = buttonsByText("批量 AI修改（3）")[0]
    const toolbar = batchBtn.parentElement as HTMLElement
    expect(toolbar.className).toContain("sticky")
    expect(toolbar.className).toContain("top-0")
    expect(toolbar.className).toContain("z-10")
    expect(toolbar.className).toContain("bg-background")

    // 工具条到消息卡片之间不能有 overflow-hidden 祖先（否则 sticky 吸在卡片里不动，等于滚走）
    let el: HTMLElement | null = toolbar
    while (el && el.tagName !== "BODY") {
      expect(el.className).not.toContain("overflow-hidden")
      el = el.parentElement
    }
    // 卡片圆角裁剪改用 overflow-clip（不建立滚动容器，才吸得到聊天滚动区）
    expect(host.innerHTML).toContain("overflow-clip")
  })

  it("未提供批量回调时不渲染勾选框（单条入口维持原样）", async () => {
    await act(async () => {
      root.render(
        <ChatMessage
          message={messageWithIssues()}
          novelMode
          isLastAssistant
          onSaveAsChapter={() => {}}
          onAiRewriteReviewIssue={() => {}}
        />,
      )
    })

    expect(checkboxes()).toHaveLength(0)
    expect(buttonsByText("AI修改")).toHaveLength(3)
    expect(document.body.textContent).not.toContain("批量 AI修改")
  })
})
