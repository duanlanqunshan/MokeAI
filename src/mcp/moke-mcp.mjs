// 由 node 启动（node src/mcp/moke-mcp.mjs，或 npm run mcp）；不写 shebang，
// 因为测试模块转换会把首行 shebang 留在模块包装内部，导致 V8 解析失败。
/**
 * Moke MCP 桥（零依赖）。
 *
 * 让外部 Agent（Claude Code / OpenCode 等）通过 MCP 工具驱动正在运行的 Moke
 * 桌面应用里的「操作员模式」：
 *
 *   MCP 客户端(stdio) → 本文件 → 本地 HTTP 127.0.0.1:<port>（Bearer token）
 *     → Moke Rust 控制服务 → 前端任务控制器
 *
 * 发现文件（Moke 启动控制服务时写入，退出即删除）：
 *   Windows: %LOCALAPPDATA%\Moke\control.json
 *   macOS:   ~/Library/Application Support/Moke/control.json
 *   Linux:   $XDG_CONFIG_HOME/Moke/control.json 或 ~/.config/Moke/control.json
 *
 * 约束：
 * - 只暴露「动作/目录」类工具；没有读正文、写任意文件、按路径访问的工具。
 * - 任务返回只有状态 + 短摘要（标题/字数/校验/成败一句话），不含章节正文。
 * - 不依赖 @modelcontextprotocol/sdk（项目未安装该依赖），手写 JSON-RPC over stdio。
 */
import http from "node:http"
import path from "node:path"
import os from "node:os"
import fs from "node:fs/promises"
import { fileURLToPath, pathToFileURL } from "node:url"

export const MOKE_MCP_VERSION = "2.2.22"
export const DISCOVERY_FILE_NAME = "control.json"
export const APP_DIR_NAME = "Moke"

const DEFAULT_TIMEOUT_MS = 15_000
const WAIT_TIMEOUT_MAX_MS = 30_000
/** wait 请求在 wait 时长之上的额外 HTTP 缓冲（覆盖转发与排队开销） */
const WAIT_HTTP_BUFFER_MS = 14_000
/** HTTP 超时上限必须低于 Rust 控制服务的 45s 请求超时，否则桥会先被 504 掐断 */
const WAIT_HTTP_TIMEOUT_MAX_MS = 44_000

/** @typedef {{ method: string, path: string, body?: unknown, timeoutMs?: number }} HttpPlan */

/**
 * 解析发现文件路径（纯函数，便于测试）。
 * @param {Record<string, string | undefined>} env
 * @param {string} platform
 */
export function resolveDiscoveryPath(env = process.env, platform = process.platform) {
  if (platform === "win32") {
    const base = env.LOCALAPPDATA || path.join(env.USERPROFILE || os.homedir(), "AppData", "Local")
    return path.join(base, APP_DIR_NAME, DISCOVERY_FILE_NAME)
  }
  if (platform === "darwin") {
    const home = env.HOME || os.homedir()
    return path.join(home, "Library", "Application Support", APP_DIR_NAME, DISCOVERY_FILE_NAME)
  }
  const base = env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), ".config")
  return path.join(base, APP_DIR_NAME, DISCOVERY_FILE_NAME)
}

/**
 * 读取 Moke 运行信息；缺失/损坏返回 null。
 * @param {string} discoveryPath
 */
export async function readDiscovery(discoveryPath) {
  try {
    const raw = await fs.readFile(discoveryPath, "utf8")
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object") return null
    if (typeof parsed.port !== "number" || typeof parsed.token !== "string" || !parsed.token) {
      return null
    }
    return parsed
  } catch {
    return null
  }
}

const APP_NOT_RUNNING_HINT =
  "未找到 Moke 运行信息：请先打开 Moke 桌面应用（并打开小说项目），再在 设置 → 小说 → 外部 Agent（操作员模式）里打开「允许外部 Agent 控制」。"
const APP_UNREACHABLE_HINT =
  "连不上 Moke 本地控制服务：请确认 Moke 桌面窗口正在运行，且 设置 → 小说 → 外部 Agent（操作员模式）→「允许外部 Agent 控制」已打开。"

export class MokeBridgeError extends Error {
  /** @param {string} message @param {number} [status] */
  constructor(message, status) {
    super(message)
    this.name = "MokeBridgeError"
    this.status = status
  }
}

/**
 * 发一个 HTTP 请求到 Moke 本地控制服务。
 * @param {{ port: number, token: string }} discovery
 * @param {HttpPlan} plan
 * @returns {Promise<Record<string, unknown>>}
 */
export function requestControlService(discovery, plan) {
  return new Promise((resolve, reject) => {
    const payload =
      plan.body === undefined || plan.body === null ? null : JSON.stringify(plan.body)
    const req = http.request(
      {
        host: "127.0.0.1",
        port: discovery.port,
        path: plan.path,
        method: plan.method,
        headers: {
          Authorization: `Bearer ${discovery.token}`,
          ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        const chunks = []
        res.on("data", (chunk) => chunks.push(chunk))
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8")
          let parsed = null
          try {
            parsed = text ? JSON.parse(text) : null
          } catch {
            parsed = null
          }
          const status = res.statusCode ?? 0
          if (parsed && typeof parsed === "object") {
            if (parsed.ok === true && status >= 200 && status < 300) {
              resolve(parsed)
              return
            }
            const message =
              typeof parsed.error === "string" && parsed.error
                ? parsed.error
                : `Moke 控制服务返回 ${status}`
            reject(new MokeBridgeError(message, status))
            return
          }
          reject(new MokeBridgeError(`Moke 控制服务返回非法响应（HTTP ${status}）`, status))
        })
      },
    )
    req.setTimeout(plan.timeoutMs ?? DEFAULT_TIMEOUT_MS, () => {
      req.destroy(new MokeBridgeError("请求 Moke 超时（界面可能正忙或窗口被挂起）", 504))
    })
    req.on("error", (error) => {
      if (error instanceof MokeBridgeError) {
        reject(error)
        return
      }
      const code = /** @type {NodeJS.ErrnoException} */ (error).code
      if (code === "ECONNREFUSED" || code === "ECONNRESET" || code === "EHOSTUNREACH") {
        reject(new MokeBridgeError(APP_UNREACHABLE_HINT, 0))
        return
      }
      reject(new MokeBridgeError(`请求 Moke 失败：${error.message}`, 0))
    })
    if (payload) req.write(payload)
    req.end()
  })
}

function requireString(args, key, label = key) {
  const value = args?.[key]
  if (typeof value !== "string" || !value.trim()) {
    throw new MokeBridgeError(`缺少参数 ${label}（非空字符串）`, 400)
  }
  return value.trim()
}

function requireChapterNumber(args, key = "chapterNumber") {
  const value = args?.[key]
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new MokeBridgeError("chapterNumber 必须是正整数（章节号）", 400)
  }
  return value
}

function optionalTimeout(args) {
  const raw = args?.timeoutMs
  if (typeof raw !== "number" || !Number.isFinite(raw)) return WAIT_TIMEOUT_MAX_MS
  return Math.min(WAIT_TIMEOUT_MAX_MS, Math.max(1000, Math.round(raw)))
}

/** 任务序列化：只保留安全字段，明确丢弃任何疑似正文的字段。 */
export function sanitizeTaskForOutput(task) {
  if (!task || typeof task !== "object") return task ?? null
  const result = task.result && typeof task.result === "object" ? task.result : undefined
  return {
    id: task.id,
    kind: task.kind,
    chapterNumber: task.chapterNumber,
    status: task.status,
    stage: task.stage,
    error: task.error,
    request: task.request,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    ...(result
      ? {
          result: {
            title: result.title,
            words: result.words,
            checks: result.checks,
            saved: result.saved,
            message: result.message,
          },
        }
      : {}),
  }
}

/**
 * 工具定义（MCP tools/list）。
 * 注意：这里刻意不提供读正文 / 写文件 / 按路径访问的工具。
 */
export const TOOL_DEFINITIONS = [
  {
    name: "moke_app_status",
    description:
      "查看 Moke 桌面应用当前状态：是否已打开项目、任务自动保存开关、模型是否可用、当前正在跑的任务（只含状态，不含正文）、任务总数。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "moke_list_chapters",
    description:
      "列出当前小说项目的章节目录：章节号、标题、字数、是否已产出记忆快照。绝不返回章节正文。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "moke_start_task",
    description:
      "在 Moke 里排入一个任务。kind=write_chapter（写全新章节，需章节号且该章必须不存在，完成后按自动保存设置写回）、deep_edit（深度改稿，需章节号，可选 request 说明改写要求）、review_chapter（审稿）、extract_memory（提取章节记忆，需章节号且章节须为定稿 final）。返回任务 id 与状态；之后用 moke_wait_task 等完成。",
    inputSchema: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: ["write_chapter", "deep_edit", "review_chapter", "extract_memory"],
          description: "任务类型",
        },
        chapterNumber: { type: "integer", minimum: 1, description: "章节号（正整数；write_chapter 时=要写的章号，该章必须尚不存在）" },
        request: { type: "string", description: "给写作/改稿/审稿的简短要求（可选）" },
      },
      required: ["kind", "chapterNumber"],
      additionalProperties: false,
    },
  },
  {
    name: "moke_wait_task",
    description:
      "等待任务结束（完成/失败/取消/待确认保存）或超时。默认最多等 30 秒；返回任务状态与短摘要（标题/字数/校验/成败一句话）。若停在 awaiting_confirm 且未开启自动保存，需要 moke_confirm_save 或 moke_discard_task。",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "moke_start_task 返回的任务 id" },
        timeoutMs: {
          type: "integer",
          minimum: 1000,
          maximum: WAIT_TIMEOUT_MAX_MS,
          description: "最长等待毫秒数（1000–30000，默认 30000）",
        },
      },
      required: ["taskId"],
      additionalProperties: false,
    },
  },
  {
    name: "moke_get_task",
    description: "查询单个任务当前状态与短摘要（不含正文）。",
    inputSchema: {
      type: "object",
      properties: { taskId: { type: "string" } },
      required: ["taskId"],
      additionalProperties: false,
    },
  },
  {
    name: "moke_list_tasks",
    description: "列出当前项目的任务队列（最多 50 条，含状态与短摘要，不含正文）。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "moke_cancel_task",
    description: "取消排队中/运行中的任务（正在写盘的操作已确认的部分不会写到一半）。",
    inputSchema: {
      type: "object",
      properties: { taskId: { type: "string" } },
      required: ["taskId"],
      additionalProperties: false,
    },
  },
  {
    name: "moke_confirm_save",
    description: "任务停在「待确认保存（awaiting_confirm）」时，确认把改写写回章节文件（写前自动备份）。",
    inputSchema: {
      type: "object",
      properties: { taskId: { type: "string" } },
      required: ["taskId"],
      additionalProperties: false,
    },
  },
  {
    name: "moke_discard_task",
    description: "任务停在「待确认保存」时放弃本次修改，原章节文件不动；其他状态等同取消任务。",
    inputSchema: {
      type: "object",
      properties: { taskId: { type: "string" } },
      required: ["taskId"],
      additionalProperties: false,
    },
  },
  {
    name: "moke_extract_memory",
    description: "为指定章节排队一次「提取章节记忆」（章节需为最终稿 final，模型需可用）。",
    inputSchema: {
      type: "object",
      properties: { chapterNumber: { type: "integer", minimum: 1 } },
      required: ["chapterNumber"],
      additionalProperties: false,
    },
  },
  {
    name: "moke_set_auto_save",
    description:
      "临时切换任务完成后是否自动保存（只对当前 Moke 运行有效，不改设置页的常驻开关，也不持久化）。",
    inputSchema: {
      type: "object",
      properties: { enabled: { type: "boolean" } },
      required: ["enabled"],
      additionalProperties: false,
    },
  },
]

/** @param {string} name @param {Record<string, unknown>} args @returns {HttpPlan} */
export function planToolCall(name, args = {}) {
  switch (name) {
    case "moke_app_status":
      return { method: "GET", path: "/v1/status" }
    case "moke_list_chapters":
      return { method: "GET", path: "/v1/chapters" }
    case "moke_start_task": {
      const kind = requireString(args, "kind")
      if (!["write_chapter", "deep_edit", "review_chapter", "extract_memory"].includes(kind)) {
        throw new MokeBridgeError(
          `不支持的 kind：${kind}（可选 write_chapter / deep_edit / review_chapter / extract_memory）`,
          400,
        )
      }
      const chapterNumber = requireChapterNumber(args)
      const request = typeof args.request === "string" && args.request.trim() ? args.request.trim() : undefined
      return {
        method: "POST",
        path: "/v1/tasks",
        body: { kind, chapterNumber, ...(request ? { request } : {}) },
      }
    }
    case "moke_wait_task": {
      const taskId = requireString(args, "taskId")
      const waitTimeoutMs = optionalTimeout(args)
      return {
        method: "POST",
        path: `/v1/tasks/${encodeURIComponent(taskId)}/wait`,
        body: { timeoutMs: waitTimeoutMs },
        timeoutMs: Math.min(WAIT_HTTP_TIMEOUT_MAX_MS, waitTimeoutMs + WAIT_HTTP_BUFFER_MS),
      }
    }
    case "moke_get_task":
      return { method: "GET", path: `/v1/tasks/${encodeURIComponent(requireString(args, "taskId"))}` }
    case "moke_list_tasks":
      return { method: "GET", path: "/v1/tasks" }
    case "moke_cancel_task":
      return {
        method: "POST",
        path: `/v1/tasks/${encodeURIComponent(requireString(args, "taskId"))}/cancel`,
      }
    case "moke_confirm_save":
      return {
        method: "POST",
        path: `/v1/tasks/${encodeURIComponent(requireString(args, "taskId"))}/confirm`,
      }
    case "moke_discard_task":
      return {
        method: "POST",
        path: `/v1/tasks/${encodeURIComponent(requireString(args, "taskId"))}/discard`,
      }
    case "moke_extract_memory":
      return {
        method: "POST",
        path: "/v1/tasks",
        body: { kind: "extract_memory", chapterNumber: requireChapterNumber(args) },
      }
    case "moke_set_auto_save": {
      if (typeof args.enabled !== "boolean") {
        throw new MokeBridgeError("enabled 必须是布尔值（true/false）", 400)
      }
      return { method: "POST", path: "/v1/config/auto-save", body: { enabled: args.enabled } }
    }
    default:
      throw new MokeBridgeError(`未知工具：${name}`, 404)
  }
}

/**
 * 执行一个工具调用，返回要展示给模型的纯 JSON 文本。
 * @param {string} name
 * @param {Record<string, unknown>} args
 * @param {{ discoveryPath?: string }} [options]
 * @returns {Promise<string>}
 */
export async function callTool(name, args = {}, options = {}) {
  const plan = planToolCall(name, args)
  const discoveryPath = options.discoveryPath || resolveDiscoveryPath()
  const discovery = await readDiscovery(discoveryPath)
  if (!discovery) {
    throw new MokeBridgeError(APP_NOT_RUNNING_HINT, 0)
  }
  const response = await requestControlService(discovery, plan)

  // 输出统一后处理：任何任务对象只保留安全字段
  const output = { ...response }
  if (output.task) output.task = sanitizeTaskForOutput(output.task)
  if (Array.isArray(output.tasks)) output.tasks = output.tasks.map(sanitizeTaskForOutput)
  if (output.currentTask) output.currentTask = sanitizeTaskForOutput(output.currentTask)
  return JSON.stringify(output, null, 2)
}

/** @param {unknown} error */
function errorText(error) {
  if (error instanceof MokeBridgeError) return error.message
  if (error instanceof Error) return error.message || "未知错误"
  return String(error ?? "未知错误")
}

/**
 * 处理一条 JSON-RPC 消息（纯函数，便于测试）。返回要写回的响应对象；通知返回 null。
 * @param {any} message
 * @param {{ call?: (name: string, args: Record<string, unknown>) => Promise<string> }} [deps]
 */
export async function handleJsonRpcMessage(message, deps = {}) {
  if (!message || typeof message !== "object") {
    return { jsonrpc: "2.0", id: null, error: { code: -32700, message: "无法解析的 JSON-RPC 消息" } }
  }
  const id = message.id
  const method = message.method
  const isNotification = id === undefined || id === null

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion:
          typeof message.params?.protocolVersion === "string"
            ? message.params.protocolVersion
            : "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "moke-mcp", version: MOKE_MCP_VERSION },
        instructions:
          "Moke 外部 Agent 操作员模式：通过 Moke 桌面应用发起任务。没有读写章节正文的工具，任务的完成信号只包含状态与短摘要。开始前可先调用 moke_app_status 与 moke_list_chapters。",
      },
    }
  }
  if (method === "notifications/initialized" || method === "initialized") {
    return null
  }
  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} }
  }
  if (method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: TOOL_DEFINITIONS } }
  }
  if (method === "tools/call") {
    const name = message.params?.name
    const args = message.params?.arguments ?? {}
    if (typeof name !== "string" || !name) {
      return {
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "缺少工具名" }], isError: true },
      }
    }
    try {
      const call = deps.call ?? callTool
      const text = await call(name, args)
      return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } }
    } catch (error) {
      return {
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: errorText(error) }], isError: true },
      }
    }
  }
  if (isNotification) return null
  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `未知方法：${String(method)}` },
  }
}

function writeMessage(message) {
  if (!message) return
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

async function startStdioServer() {
  process.stdin.setEncoding("utf8")
  let buffer = ""
  const queue = []
  let processing = false

  const pump = async () => {
    if (processing) return
    processing = true
    try {
      while (queue.length > 0) {
        const message = queue.shift()
        try {
          const response = await handleJsonRpcMessage(message)
          writeMessage(response)
        } catch (error) {
          writeMessage({
            jsonrpc: "2.0",
            id: message?.id ?? null,
            error: { code: -32603, message: errorText(error) },
          })
        }
      }
    } finally {
      processing = false
    }
  }

  process.stdin.on("data", (chunk) => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (!line) continue
      try {
        queue.push(JSON.parse(line))
      } catch {
        writeMessage({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "无效的 JSON 行" },
        })
      }
    }
    void pump()
  })
  process.stdin.on("end", () => {
    void pump()
  })
}

async function runCli(argv) {
  const rest = argv.slice(2).filter((item) => item !== "--cli")
  const useJson = rest.includes("--json")
  const args = rest.filter((item) => item !== "--json")
  const tool = args[0]
  if (!tool || tool === "--help" || tool === "-h") {
    process.stdout.write(
      [
        "用法：node moke-mcp.mjs                      （作为 MCP stdio 服务器运行）",
        "      node moke-mcp.mjs --cli <工具名> [JSON参数] [--json]",
        "",
        "工具：",
        ...TOOL_DEFINITIONS.map((tools) => `  ${tools.name} — ${tools.description}`),
        "",
      ].join("\n"),
    )
    return 0
  }
  const rawArgs = args[1] && !args[1].startsWith("--") ? args[1] : "{}"
  let parsedArgs
  try {
    parsedArgs = JSON.parse(rawArgs)
  } catch {
    process.stderr.write(`参数不是合法 JSON：${rawArgs}\n`)
    return 2
  }
  try {
    const text = await callTool(tool, parsedArgs)
    process.stdout.write(`${text}\n`)
    return 0
  } catch (error) {
    const payload = { ok: false, error: errorText(error) }
    process.stdout.write(`${JSON.stringify(payload, null, useJson ? 2 : 0)}\n`)
    process.stderr.write(`${errorText(error)}\n`)
    return 1
  }
}

async function main() {
  if (process.argv.includes("--cli")) {
    const code = await runCli(process.argv)
    process.exitCode = code
    return
  }
  await startStdioServer()
}

const invokedDirectly =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href

if (invokedDirectly) {
  main().catch((error) => {
    process.stderr.write(`[moke-mcp] 启动失败：${errorText(error)}\n`)
    process.exitCode = 1
  })
}

export const __filename = fileURLToPath(import.meta.url)
