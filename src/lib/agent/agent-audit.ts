import { createDirectory, readFile, writeFile } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"

/**
 * 外部 Agent 操作审计日志：<project>/.qmai/agent-audit.log
 *
 * 只记「谁在什么时候做了什么动作、成没成」，绝不写章节正文或任务请求全文。
 * 单行文本、追加式；超过上限按最旧的行裁掉。
 */
export const AGENT_AUDIT_FILE_RELATIVE_PATH = ".qmai/agent-audit.log"
export const AGENT_AUDIT_MAX_LINES = 500

export interface AgentAuditEntry {
  /** 动作名，例如 start_task / confirm_save / set_auto_save */
  action: string
  taskId?: string
  /** 短标签，例如 deep_edit#3；不要放正文 */
  detail?: string
  ok: boolean
}

export function agentAuditFilePath(projectPath: string): string {
  const base = normalizePath(projectPath).replace(/\/+$/, "")
  return `${base}/${AGENT_AUDIT_FILE_RELATIVE_PATH}`
}

function sanitizeField(value: string, maxChars = 160): string {
  const flat = String(value ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  return flat.length > maxChars ? `${flat.slice(0, maxChars - 1)}…` : flat
}

export function formatAgentAuditLine(entry: AgentAuditEntry, now: Date = new Date()): string {
  const parts = [`${now.toISOString()}`, `action=${sanitizeField(entry.action, 60)}`]
  if (entry.taskId) parts.push(`taskId=${sanitizeField(entry.taskId, 80)}`)
  if (entry.detail) parts.push(`detail=${sanitizeField(entry.detail)}`)
  parts.push(`ok=${entry.ok ? "true" : "false"}`)
  return parts.join(" ")
}

export interface AgentAuditFs {
  readFile: (path: string) => Promise<string>
  writeFile: (path: string, content: string) => Promise<void>
  createDirectory: (path: string) => Promise<void>
}

const defaultFs: AgentAuditFs = { readFile, writeFile, createDirectory }

/**
 * 追加一行审计日志。失败只打日志、不抛错（审计不能拖垮控制接口）。
 */
export async function appendAgentAudit(
  projectPath: string | null | undefined,
  entry: AgentAuditEntry,
  options: { now?: Date; fs?: AgentAuditFs } = {},
): Promise<void> {
  if (!projectPath) return
  const fs = options.fs ?? defaultFs
  const line = formatAgentAuditLine(entry, options.now)
  const filePath = agentAuditFilePath(projectPath)
  const dir = filePath.slice(0, filePath.lastIndexOf("/"))
  try {
    let existing = ""
    try {
      existing = (await fs.readFile(filePath)) ?? ""
    } catch {
      existing = ""
    }
    const lines = existing
      .split(/\r?\n/)
      .map((item) => item.trimEnd())
      .filter((item) => item.length > 0)
    lines.push(line)
    const kept = lines.slice(-AGENT_AUDIT_MAX_LINES)
    await fs.createDirectory(dir)
    await fs.writeFile(filePath, `${kept.join("\n")}\n`)
  } catch (error) {
    console.warn("[agent-audit] 写入审计日志失败：", error)
  }
}
