import { describe, expect, it, vi } from "vitest"
import { agentTasksFilePath, loadAgentTasks, saveAgentTasks, type AgentTaskStoreFs } from "./task-store"
import { AGENT_TASK_HISTORY_LIMIT, type MokeTask } from "./task-types"

function makeTask(index: number): MokeTask {
  return {
    id: `t_${index}`,
    kind: "deep_edit",
    chapterNumber: index,
    status: "done",
    createdAt: "2026-12-22T00:00:00.000Z",
    updatedAt: "2026-12-22T00:00:00.000Z",
  }
}

function fakeFs(initial?: Record<string, string>) {
  const files = new Map<string, string>(Object.entries(initial ?? {}))
  const dirs: string[] = []
  const fs: AgentTaskStoreFs = {
    readFile: vi.fn(async (path: string) => {
      const content = files.get(path)
      if (content === undefined) throw new Error("ENOENT")
      return content
    }),
    writeFile: vi.fn(async (path: string, content: string) => {
      files.set(path, content)
    }),
    createDirectory: vi.fn(async (path: string) => {
      dirs.push(path)
    }),
  }
  return { fs, files, dirs }
}

describe("agent task store", () => {
  it("任务文件固定为 <project>/.qmai/agent-tasks.json", () => {
    expect(agentTasksFilePath("E:/Novel")).toBe("E:/Novel/.qmai/agent-tasks.json")
    expect(agentTasksFilePath("E:\\Novel\\")).toBe("E:/Novel/.qmai/agent-tasks.json")
  })

  it("缺少文件时返回空队列，不抛错", async () => {
    const { fs } = fakeFs()
    await expect(loadAgentTasks("E:/Novel", fs)).resolves.toEqual([])
  })

  it("损坏的任务文件返回空队列", async () => {
    const path = agentTasksFilePath("E:/Novel")
    const { fs } = fakeFs({ [path]: "{ broken json" })
    await expect(loadAgentTasks("E:/Novel", fs)).resolves.toEqual([])
  })

  it("保存后能原样读回，并确保 .qmai 目录存在", async () => {
    const { fs, dirs } = fakeFs()
    const tasks = [makeTask(1), makeTask(2)]
    await saveAgentTasks("E:/Novel", tasks, fs)
    expect(dirs).toEqual(["E:/Novel/.qmai"])
    const loaded = await loadAgentTasks("E:/Novel", fs)
    expect(loaded).toEqual(tasks)
  })

  it("保存时只保留最近 N 条历史", async () => {
    const { fs } = fakeFs()
    const tasks = Array.from({ length: AGENT_TASK_HISTORY_LIMIT + 10 }, (_, index) => makeTask(index))
    await saveAgentTasks("E:/Novel", tasks, fs)
    const loaded = await loadAgentTasks("E:/Novel", fs)
    expect(loaded).toHaveLength(AGENT_TASK_HISTORY_LIMIT)
    expect(loaded[0].id).toBe("t_10")
    expect(loaded[loaded.length - 1].id).toBe(`t_${AGENT_TASK_HISTORY_LIMIT + 9}`)
  })

  it("空项目路径不读不写", async () => {
    const { fs, files } = fakeFs()
    await expect(loadAgentTasks("", fs)).resolves.toEqual([])
    await saveAgentTasks("", [makeTask(1)], fs)
    expect(files.size).toBe(0)
  })
})
