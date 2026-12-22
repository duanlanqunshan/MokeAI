import { createDirectory, readFile, writeFile } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import {
  AGENT_TASKS_FILE_RELATIVE_PATH,
  AGENT_TASK_HISTORY_LIMIT,
  MokeTask,
  MokeTaskSnapshot,
  parseTaskSnapshot,
} from "./task-types"

/**
 * 任务队列持久化：<project>/.qmai/agent-tasks.json
 *
 * 只存状态/短摘要，绝不存正文（待写入正文只活在应用内存里）。
 * 坏文件/缺失文件都按空队列处理，不阻塞应用启动。
 */
export function agentTasksFilePath(projectPath: string): string {
  const base = normalizePath(projectPath).replace(/\/+$/, "")
  return `${base}/${AGENT_TASKS_FILE_RELATIVE_PATH}`
}

export interface AgentTaskStoreFs {
  readFile: (path: string) => Promise<string>
  writeFile: (path: string, content: string) => Promise<void>
  createDirectory: (path: string) => Promise<void>
}

const defaultFs: AgentTaskStoreFs = { readFile, writeFile, createDirectory }

export async function loadAgentTasks(
  projectPath: string,
  fs: AgentTaskStoreFs = defaultFs,
): Promise<MokeTask[]> {
  if (!projectPath) return []
  try {
    const raw = await fs.readFile(agentTasksFilePath(projectPath))
    return parseTaskSnapshot(typeof raw === "string" ? raw : "")
  } catch {
    return []
  }
}

export async function saveAgentTasks(
  projectPath: string,
  tasks: MokeTask[],
  fs: AgentTaskStoreFs = defaultFs,
): Promise<void> {
  if (!projectPath) return
  const dir = `${normalizePath(projectPath).replace(/\/+$/, "")}/.qmai`
  const snapshot: MokeTaskSnapshot = {
    version: 1,
    tasks: tasks.slice(-AGENT_TASK_HISTORY_LIMIT),
  }
  await fs.createDirectory(dir)
  await fs.writeFile(agentTasksFilePath(projectPath), `${JSON.stringify(snapshot, null, 2)}\n`)
}
