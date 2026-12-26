// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ReviewRewritePreviewDialog, type ReviewRewriteEditState } from "./review-rewrite-dialog"

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const fullIssueText = "案号指涉混乱：前一章说三十九号案已归档，这里又写成三十九号案刚签收，时间线相互矛盾，需要改写为不指名具体案号。"

let host: HTMLDivElement
let root: Root

function baseEdits(): ReviewRewriteEditState[] {
  return [
    {
      id: "issue1:edit-1",
      originalText: "档案袋上的签收栏写着三十九号案。",
      replacementText: "档案袋上的签收栏写着一串模糊的数字。",
      note: "去掉具体案号",
      status: "pending",
      editing: false,
      issueIndex: 1,
      issueMessage: fullIssueText,
    },
    {
      id: "issue3:edit-1",
      originalText: "她盯着那盏灯看了很久。",
      replacementText: "她在灯下站了很久。",
      status: "pending",
      editing: false,
      issueIndex: 3,
      issueMessage: "灯下停留显得重复。",
    },
  ]
}

function renderDialog(overrides: Partial<Parameters<typeof ReviewRewritePreviewDialog>[0]> = {}) {
  return act(async () => {
    root.render(
      <ReviewRewritePreviewDialog
        open
        edits={baseEdits()}
        error={null}
        busy={false}
        busyId={null}
        onReplacementChange={() => {}}
        onIgnoredChange={() => {}}
        onRegenerateOne={() => {}}
        onRegenerateAll={() => {}}
        onIgnoreAll={() => {}}
        onEditAll={() => {}}
        onApply={() => {}}
        onClose={() => {}}
        {...overrides}
      />,
    )
  })
}

describe("ReviewRewritePreviewDialog 批量修改展示", () => {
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

  it("每条修改标注「来自问题 #N」并显示该问题完整文字（不截断）", async () => {
    await renderDialog()

    const text = document.body.textContent ?? ""
    expect(text).toContain("修改 1 · 来自问题 #2")
    expect(text).toContain(fullIssueText)
    expect(text).toContain("修改 2 · 来自问题 #4")
    expect(document.body.innerHTML).toContain(fullIssueText)
  })

  it("生成中显示批量进度 正在生成 N/M", async () => {
    await renderDialog({ busy: true, busyId: "chat-rewrite:msg-1", progress: { done: 1, total: 3 } })

    expect(document.body.textContent ?? "").toContain("正在生成 1/3")
  })

  it("列出来生成修改的失败问题，并可单独重试", async () => {
    const onRetryIssue = vi.fn()
    await renderDialog({
      edits: baseEdits().slice(0, 1),
      failedIssues: [
        { issueIndex: 2, message: "连接中断的问题描述", reason: "连接中断" },
        { issueIndex: 4, message: "模型没返回的问题描述", reason: "AI 没有返回可用的修改项" },
      ],
      onRetryIssue,
    })

    const text = document.body.textContent ?? ""
    expect(text).toContain("以下问题未生成修改")
    expect(text).toContain("问题 #3：连接中断的问题描述")
    expect(text).toContain("问题 #5：模型没返回的问题描述")

    const retryButtons = Array.from(document.body.querySelectorAll("button")).filter(
      (button) => button.textContent?.trim() === "重试",
    )
    expect(retryButtons).toHaveLength(2)
    await act(async () => {
      retryButtons[1].click()
    })
    expect(onRetryIssue).toHaveBeenCalledWith(4)
  })

  it("单条模式（不传批量信息）维持原有「修改 N」标签与按钮组", async () => {
    await renderDialog({
      edits: [
        {
          id: "edit-1",
          originalText: "旧句。",
          replacementText: "新句。",
          status: "pending",
          editing: false,
        },
      ],
    })

    const text = document.body.textContent ?? ""
    expect(text).toContain("修改 1")
    expect(text).not.toContain("来自问题")
    expect(text).not.toContain("正在生成")
    expect(text).toContain("全部重新生成")
    expect(text).toContain("确认修改")
  })
})
