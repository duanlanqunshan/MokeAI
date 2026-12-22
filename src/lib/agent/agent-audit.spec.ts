import { describe, expect, it, vi } from "vitest"
import {
  AGENT_AUDIT_MAX_LINES,
  agentAuditFilePath,
  appendAgentAudit,
  formatAgentAuditLine,
  type AgentAuditFs,
} from "./agent-audit"

function memoryFs(initial?: string) {
  const files = new Map<string, string>()
  if (initial !== undefined) files.set(agentAuditFilePath("E:/Novel"), initial)
  const fs: AgentAuditFs = {
    readFile: vi.fn(async (path: string) => {
      const content = files.get(path)
      if (content === undefined) throw new Error("ENOENT")
      return content
    }),
    writeFile: vi.fn(async (path: string, content: string) => {
      files.set(path, content)
    }),
    createDirectory: vi.fn(async () => undefined),
  }
  return { fs, files }
}

describe("agent-audit", () => {
  it("日志路径在项目 .qmai 下", () => {
    expect(agentAuditFilePath("E:\\Novel\\")).toBe("E:/Novel/.qmai/agent-audit.log")
  })

  it("单行格式包含时间、动作、任务 id、成败，且压掉换行", () => {
    const line = formatAgentAuditLine(
      { action: "start_task", taskId: "t_1", detail: "deep_edit#3\n注入", ok: true },
      new Date("2026-12-22T10:00:00.000Z"),
    )
    expect(line).toBe("2026-12-22T10:00:00.000Z action=start_task taskId=t_1 detail=deep_edit#3 注入 ok=true")
    expect(line).not.toContain("\n")
  })

  it("追加写入：已有行保留，自动建目录", async () => {
    const { fs, files } = memoryFs()
    await appendAgentAudit(
      "E:/Novel",
      { action: "start_task", taskId: "t_1", ok: true },
      { fs, now: new Date("2026-12-22T10:00:00.000Z") },
    )
    await appendAgentAudit(
      "E:/Novel",
      { action: "cancel_task", taskId: "t_1", ok: true },
      { fs, now: new Date("2026-12-22T10:00:05.000Z") },
    )
    const content = files.get(agentAuditFilePath("E:/Novel"))!
    const lines = content.trimEnd().split("\n")
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain("action=start_task")
    expect(lines[1]).toContain("action=cancel_task")
    expect(fs.createDirectory).toHaveBeenCalled()
  })

  it("超过上限按最旧行裁掉，且超长字段被截断", async () => {
    const existing = Array.from({ length: AGENT_AUDIT_MAX_LINES + 5 }, (_, i) => `line-${i}`).join("\n")
    const { fs, files } = memoryFs(`${existing}\n`)
    await appendAgentAudit(
      "E:/Novel",
      { action: "start_task", detail: "x".repeat(500), ok: true },
      { fs, now: new Date("2026-12-22T10:00:00.000Z") },
    )
    const lines = files.get(agentAuditFilePath("E:/Novel"))!.trimEnd().split("\n")
    expect(lines).toHaveLength(AGENT_AUDIT_MAX_LINES)
    expect(lines[0]).toBe("line-6")
    expect(lines[lines.length - 1].length).toBeLessThan(400)
  })

  it("缺少项目路径时什么都不做；写入失败不抛错", async () => {
    const { fs, files } = memoryFs()
    await appendAgentAudit(null, { action: "start_task", ok: true }, { fs })
    expect(files.size).toBe(0)

    const failing: AgentAuditFs = {
      readFile: async () => {
        throw new Error("ENOENT")
      },
      writeFile: async () => {
        throw new Error("磁盘只读")
      },
      createDirectory: async () => undefined,
    }
    await expect(
      appendAgentAudit("E:/Novel", { action: "start_task", ok: true }, { fs: failing }),
    ).resolves.toBeUndefined()
  })
})
