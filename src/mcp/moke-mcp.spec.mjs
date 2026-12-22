import { afterAll, beforeAll, describe, expect, it } from "vitest"
import http from "node:http"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { execFile } from "node:child_process"
import { fileURLToPath } from "node:url"
import {
  DISCOVERY_FILE_NAME,
  MokeBridgeError,
  TOOL_DEFINITIONS,
  callTool,
  handleJsonRpcMessage,
  planToolCall,
  readDiscovery,
  requestControlService,
  resolveDiscoveryPath,
  sanitizeTaskForOutput,
} from "./moke-mcp.mjs"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SCRIPT = path.join(HERE, "moke-mcp.mjs")

/** 记录请求的假控制服务 */
function startFakeControlService(handler) {
  const calls = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on("data", (chunk) => chunks.push(chunk))
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8")
      let body = null
      try {
        body = raw ? JSON.parse(raw) : null
      } catch {
        body = raw
      }
      const record = { method: req.method, url: req.url, headers: req.headers, body }
      calls.push(record)
      const reply = handler(record)
      res.writeHead(reply.status, { "Content-Type": "application/json" })
      res.end(JSON.stringify(reply.body))
    })
  })
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      resolve({
        port: address.port,
        calls,
        close: () => new Promise((done) => server.close(done)),
      })
    })
  })
}

async function writeDiscovery(port, token = "tok-test") {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "moke-mcp-spec-"))
  const file = path.join(dir, DISCOVERY_FILE_NAME)
  await fs.writeFile(
    file,
    JSON.stringify({ pid: 1, app: "Moke", port, token, projectPath: "E:/Novel", startedAt: "2026-12-22T10:00:00+08:00" }),
  )
  return { dir, file }
}

describe("moke-mcp bridge", () => {
  let service
  beforeAll(async () => {
    service = await startFakeControlService((req) => {
      if (req.headers.authorization !== "Bearer tok-test") {
        return { status: 401, body: { ok: false, error: "未授权" } }
      }
      if (req.url === "/v1/status") {
        return { status: 200, body: { ok: true, app: "Moke", autoSave: true, currentTask: null } }
      }
      if (req.url === "/v1/chapters") {
        return {
          status: 200,
          body: { ok: true, chapters: [{ chapterNumber: 1, title: "第一章", words: 1200, hasSnapshot: false }] },
        }
      }
      if (req.url === "/v1/tasks" && req.method === "POST") {
        return {
          status: 200,
          body: {
            ok: true,
            task: {
              id: "t_1",
              kind: req.body?.kind,
              chapterNumber: req.body?.chapterNumber,
              status: "queued",
              content: "SHOULD_NOT_LEAK",
            },
          },
        }
      }
      if (req.url === "/v1/tasks/t_1/wait") {
        return {
          status: 200,
          body: {
            ok: true,
            timedOut: false,
            task: { id: "t_1", kind: "deep_edit", chapterNumber: 1, status: "done", result: { title: "第一章", saved: true } },
          },
        }
      }
      if (req.url === "/v1/tasks/missing" || req.url === "/v1/tasks/missing/confirm") {
        return { status: 404, body: { ok: false, error: "未找到任务：missing" } }
      }
      return { status: 404, body: { ok: false, error: "未知接口" } }
    })
  })
  afterAll(async () => {
    await service?.close()
  })

  it("发现文件路径按平台解析", () => {
    expect(resolveDiscoveryPath({ LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" }, "win32")).toBe(
      path.join("C:\\Users\\me\\AppData\\Local", "Moke", "control.json"),
    )
    expect(resolveDiscoveryPath({ HOME: "/Users/me" }, "darwin")).toBe(
      path.join("/Users/me", "Library", "Application Support", "Moke", "control.json"),
    )
    expect(resolveDiscoveryPath({ HOME: "/home/me" }, "linux")).toBe(
      path.join("/home/me", ".config", "Moke", "control.json"),
    )
    expect(resolveDiscoveryPath({ XDG_CONFIG_HOME: "/x/cfg", HOME: "/home/me" }, "linux")).toBe(
      path.join("/x/cfg", "Moke", "control.json"),
    )
  })

  it("工具清单只含动作/目录类工具，没有读写正文或文件工具", () => {
    const names = TOOL_DEFINITIONS.map((tool) => tool.name)
    expect(names).toEqual([
      "moke_app_status",
      "moke_list_chapters",
      "moke_start_task",
      "moke_wait_task",
      "moke_get_task",
      "moke_list_tasks",
      "moke_cancel_task",
      "moke_confirm_save",
      "moke_discard_task",
      "moke_extract_memory",
      "moke_set_auto_save",
    ])
    for (const name of names) {
      expect(name).not.toMatch(/read_chapter|write_file|raw|content/i)
    }
    for (const tool of TOOL_DEFINITIONS) {
      expect(tool.description).toBeTruthy()
      expect(tool.inputSchema?.type).toBe("object")
    }
  })

  it("planToolCall 映射路径与参数校验", () => {
    expect(planToolCall("moke_app_status", {})).toEqual({ method: "GET", path: "/v1/status" })
    expect(planToolCall("moke_list_chapters", {})).toEqual({ method: "GET", path: "/v1/chapters" })
    expect(
      planToolCall("moke_start_task", { kind: "deep_edit", chapterNumber: 3, request: " 更紧凑 " }),
    ).toEqual({
      method: "POST",
      path: "/v1/tasks",
      body: { kind: "deep_edit", chapterNumber: 3, request: "更紧凑" },
    })
    expect(planToolCall("moke_wait_task", { taskId: "t_1" })).toMatchObject({
      method: "POST",
      path: "/v1/tasks/t_1/wait",
      body: { timeoutMs: 30000 },
      // HTTP 窗口 = wait 时长 + 缓冲，且必须低于 Rust 侧 45s 请求超时
      timeoutMs: 44000,
    })
    expect(planToolCall("moke_wait_task", { taskId: "t_1", timeoutMs: 999999 }).body).toEqual({
      timeoutMs: 30000,
    })
    expect(planToolCall("moke_wait_task", { taskId: "t_1", timeoutMs: 999999 }).timeoutMs).toBe(44000)
    expect(planToolCall("moke_wait_task", { taskId: "t_1", timeoutMs: 1000 }).timeoutMs).toBe(15000)
    expect(planToolCall("moke_confirm_save", { taskId: "t_1" }).path).toBe("/v1/tasks/t_1/confirm")
    expect(planToolCall("moke_discard_task", { taskId: "t_1" }).path).toBe("/v1/tasks/t_1/discard")
    expect(planToolCall("moke_cancel_task", { taskId: "t_1" }).path).toBe("/v1/tasks/t_1/cancel")
    expect(planToolCall("moke_start_task", { kind: "write_chapter", chapterNumber: 5 }).body).toEqual({
      kind: "write_chapter",
      chapterNumber: 5,
    })
    expect(planToolCall("moke_extract_memory", { chapterNumber: 2 }).body).toEqual({
      kind: "extract_memory",
      chapterNumber: 2,
    })
    expect(planToolCall("moke_set_auto_save", { enabled: false })).toEqual({
      method: "POST",
      path: "/v1/config/auto-save",
      body: { enabled: false },
    })

    expect(() => planToolCall("moke_start_task", { kind: "generate_outline", chapterNumber: 1 })).toThrow(
      MokeBridgeError,
    )
    expect(() => planToolCall("moke_start_task", { kind: "deep_edit", chapterNumber: 0 })).toThrow(/chapterNumber/)
    expect(() => planToolCall("moke_confirm_save", {})).toThrow(/taskId/)
    expect(() => planToolCall("moke_set_auto_save", { enabled: "yes" })).toThrow(/布尔/)
    expect(() => planToolCall("moke_read_chapter", {})).toThrow(/未知工具/)
  })

  it("调用控制服务：带 Bearer 头、映射结果并过滤多余字段", async () => {
    const { dir, file } = await writeDiscovery(service.port)
    try {
      const status = JSON.parse(await callTool("moke_app_status", {}, { discoveryPath: file }))
      expect(status).toMatchObject({ ok: true, app: "Moke", autoSave: true })
      expect(service.calls[service.calls.length - 1].headers.authorization).toBe("Bearer tok-test")

      const started = JSON.parse(
        await callTool("moke_start_task", { kind: "deep_edit", chapterNumber: 1 }, { discoveryPath: file }),
      )
      expect(started.task).toEqual({
        id: "t_1",
        kind: "deep_edit",
        chapterNumber: 1,
        status: "queued",
      })
      expect(JSON.stringify(started)).not.toContain("SHOULD_NOT_LEAK")

      const waited = JSON.parse(
        await callTool("moke_wait_task", { taskId: "t_1", timeoutMs: 5000 }, { discoveryPath: file }),
      )
      expect(waited.task.status).toBe("done")
      expect(waited.task.result).toEqual({ title: "第一章", saved: true })
      const waitCall = service.calls[service.calls.length - 1]
      expect(waitCall.url).toBe("/v1/tasks/t_1/wait")
      expect(waitCall.body).toEqual({ timeoutMs: 5000 })
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it("控制服务报错原样转成中文错误", async () => {
    const { dir, file } = await writeDiscovery(service.port)
    try {
      await expect(callTool("moke_confirm_save", { taskId: "missing" }, { discoveryPath: file })).rejects.toThrow(
        "未找到任务：missing",
      )
      await expect(callTool("moke_list_chapters", {}, { discoveryPath: file })).resolves.toContain("chapters")
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }

    const wrongToken = await writeDiscovery(service.port, "tok-wrong")
    try {
      await expect(callTool("moke_app_status", {}, { discoveryPath: wrongToken.file })).rejects.toMatchObject({
        message: "未授权",
        status: 401,
      })
    } finally {
      await fs.rm(wrongToken.dir, { recursive: true, force: true })
    }
  })

  it("发现文件缺失 / 损坏 / 连不上时给出明确中文提示", async () => {
    const { dir, file } = await writeDiscovery(service.port)
    try {
      await expect(callTool("moke_app_status", {}, { discoveryPath: path.join(dir, "nope.json") })).rejects.toThrow(
        /请先打开 Moke 桌面应用/,
      )

      await fs.writeFile(file, "{not json")
      expect(await readDiscovery(file)).toBeNull()
      await expect(callTool("moke_app_status", {}, { discoveryPath: file })).rejects.toThrow(
        /请先打开 Moke 桌面应用/,
      )

      // 指向一个已关闭的端口
      const dead = await writeDiscovery(1)
      try {
        await expect(callTool("moke_app_status", {}, { discoveryPath: dead.file })).rejects.toThrow(
          /连不上 Moke 本地控制服务/,
        )
      } finally {
        await fs.rm(dead.dir, { recursive: true, force: true })
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it("requestControlService 拒绝非 JSON / 非 2xx 响应", async () => {
    const weird = await new Promise((resolve) => {
      const server = http.createServer((_req, res) => {
        res.writeHead(500, { "Content-Type": "text/plain" })
        res.end("boom")
      })
      server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }))
    })
    try {
      await expect(
        requestControlService({ port: weird.port, token: "t" }, { method: "GET", path: "/v1/status" }),
      ).rejects.toThrow(/非法响应/)
    } finally {
      await new Promise((done) => weird.server.close(done))
    }
  })

  it("sanitizeTaskForOutput 丢弃正文类字段", () => {
    const cleaned = sanitizeTaskForOutput({
      id: "t_9",
      kind: "deep_edit",
      chapterNumber: 2,
      status: "done",
      content: "正文章节内容",
      modifiedContent: "改写后的正文",
      result: { title: "第二章", words: 100, saved: true, message: "完成", content: "内鬼字段" },
    })
    expect(cleaned.id).toBe("t_9")
    expect(cleaned.result).toEqual({
      title: "第二章",
      words: 100,
      checks: undefined,
      saved: true,
      message: "完成",
    })
    expect(JSON.stringify(cleaned)).not.toContain("正文")
    expect(JSON.stringify(cleaned)).not.toContain("内鬼")
  })

  it("JSON-RPC：initialize / tools/list / tools/call / 未知方法", async () => {
    const init = await handleJsonRpcMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" },
    })
    expect(init).toMatchObject({
      id: 1,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "moke-mcp" },
      },
    })
    expect(await handleJsonRpcMessage({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeNull()
    expect(await handleJsonRpcMessage({ jsonrpc: "2.0", id: 2, method: "ping" })).toEqual({
      jsonrpc: "2.0",
      id: 2,
      result: {},
    })

    const listed = await handleJsonRpcMessage({ jsonrpc: "2.0", id: 3, method: "tools/list" })
    expect(listed.result.tools).toHaveLength(TOOL_DEFINITIONS.length)

    const ok = await handleJsonRpcMessage(
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "moke_app_status", arguments: {} } },
      { call: async () => '{"ok":true}' },
    )
    expect(ok.result).toEqual({ content: [{ type: "text", text: '{"ok":true}' }] })

    const failed = await handleJsonRpcMessage(
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "moke_confirm_save", arguments: {} } },
      {
        call: async () => {
          throw new MokeBridgeError("未找到任务：x", 404)
        },
      },
    )
    expect(failed.result.isError).toBe(true)
    expect(failed.result.content[0].text).toBe("未找到任务：x")

    const unknown = await handleJsonRpcMessage({ jsonrpc: "2.0", id: 6, method: "resources/list" })
    expect(unknown.error.code).toBe(-32601)
  })

  it("stdio 协议：initialize + tools/list 往返（直接 spawn 脚本）", async () => {
    const child = execFile(process.execPath, [SCRIPT], () => {})
    const lines = []
    let buffer = ""
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (chunk) => {
      buffer += chunk
      let index
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (line) lines.push(JSON.parse(line))
      }
    })
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", clientInfo: { name: "spec", version: "0" } },
      })}\n`,
    )
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`)
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`)

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`stdio 超时，已收到 ${lines.length} 条`)), 10_000)
      const check = setInterval(() => {
        if (lines.length >= 2) {
          clearInterval(check)
          clearTimeout(timer)
          resolve()
        }
      }, 20)
    })
    child.kill()

    const init = lines.find((message) => message.id === 1)
    expect(init?.result?.serverInfo).toEqual({ name: "moke-mcp", version: "2.2.21" })
    const list = lines.find((message) => message.id === 2)
    expect(list?.result?.tools?.map((tool) => tool.name)).toEqual(TOOL_DEFINITIONS.map((tool) => tool.name))
    // 初始化通知不应产生响应
    expect(lines.some((message) => message.id === undefined && message.id !== null)).toBe(false)
  }, 20_000)

  it("CLI 薄壳：缺少运行信息时报错并以非 0 退出", async () => {
    const emptyDir = await fs.mkdtemp(path.join(os.tmpdir(), "moke-mcp-cli-"))
    try {
      const result = await new Promise((resolve) => {
        execFile(
          process.execPath,
          [SCRIPT, "--cli", "moke_app_status", "--json"],
          { env: { ...process.env, LOCALAPPDATA: emptyDir, XDG_CONFIG_HOME: emptyDir } },
          (error, stdout, stderr) => {
            resolve({ code: error?.code ?? 0, stdout, stderr })
          },
        )
      })
      expect(result.code).toBe(1)
      expect(result.stdout).toContain("请先打开 Moke 桌面应用")
      expect(result.stderr).toContain("请先打开 Moke 桌面应用")
    } finally {
      await fs.rm(emptyDir, { recursive: true, force: true })
    }
  }, 20_000)
})
