import { describe, expect, it } from "vitest"
import {
  AGENT_TASK_KIND_LABEL,
  resolveEffectiveAutoSave,
  selectBannerTask,
  useAgentTaskStore,
} from "@/stores/agent-task-store"
import type { MokeTask } from "@/lib/agent/task-types"

function task(id: string, status: MokeTask["status"]): MokeTask {
  return {
    id,
    kind: "deep_edit",
    chapterNumber: 1,
    status,
    createdAt: "2026-12-22T10:00:00.000Z",
    updatedAt: "2026-12-22T10:00:00.000Z",
  }
}

describe("agent-task-store", () => {
  it("横幅优先展示运行中/待确认任务，其次排队中，否则不展示", () => {
    expect(selectBannerTask([])).toBeNull()
    expect(selectBannerTask([task("a", "done"), task("b", "cancelled")])).toBeNull()
    expect(selectBannerTask([task("q", "queued"), task("r", "running")])?.id).toBe("r")
    expect(selectBannerTask([task("r", "running"), task("c", "awaiting_confirm")])?.id).toBe("r")
    expect(selectBannerTask([task("q", "queued"), task("c", "awaiting_confirm")])?.id).toBe("c")
    expect(selectBannerTask([task("q", "queued")])?.id).toBe("q")
  })

  it("临时覆盖优先于常驻自动保存设置", () => {
    expect(resolveEffectiveAutoSave({ allowControl: false, autoSave: true, autoExtractMemory: false }, null)).toBe(
      true,
    )
    expect(resolveEffectiveAutoSave({ allowControl: false, autoSave: true, autoExtractMemory: false }, false)).toBe(
      false,
    )
    expect(resolveEffectiveAutoSave({ allowControl: false, autoSave: false, autoExtractMemory: false }, true)).toBe(
      true,
    )
  })

  it("store 初始默认：无任务、临时覆盖为 null、常驻 autoSave 开", () => {
    const state = useAgentTaskStore.getState()
    expect(state.tasks).toEqual([])
    expect(state.tempAutoSave).toBeNull()
    expect(state.config.autoSave).toBe(true)
    expect(state.config.allowControl).toBe(false)
    expect(state.controlStatus).toBeNull()
  })

  it("每种任务类型都有中文标签", () => {
    expect(Object.keys(AGENT_TASK_KIND_LABEL)).toEqual([
      "deep_edit",
      "review_chapter",
      "extract_memory",
      "write_chapter",
      "generate_outline",
    ])
  })
})
