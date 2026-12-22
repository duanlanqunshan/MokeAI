import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { copyDirUnicodeSafe } from "./lib/unicode-safe-copy.mjs"

const created = []

function makeBase() {
  const base = mkdtempSync(join(tmpdir(), "moke-copy-"))
  created.push(base)
  return base
}

afterEach(() => {
  for (const dir of created.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("copyDirUnicodeSafe", () => {
  it("copies nested files into a Chinese destination path without mangling the folder name", () => {
    const base = makeBase()
    const src = join(base, "src")
    mkdirSync(join(src, "nested"), { recursive: true })
    writeFileSync(join(src, "a.txt"), "A", "utf8")
    writeFileSync(join(src, "nested", "b.txt"), "B", "utf8")

    const dest = join(base, "备份目录", "副本")
    copyDirUnicodeSafe(src, dest)

    expect(existsSync(join(dest, "a.txt"))).toBe(true)
    expect(readFileSync(join(dest, "a.txt"), "utf8")).toBe("A")
    expect(readFileSync(join(dest, "nested", "b.txt"), "utf8")).toBe("B")
    // 关键断言：目标父目录的中文名没有被写成乱码目录
    expect(readdirSync(base).sort()).toEqual(["src", "备份目录"].sort())
    expect(readdirSync(join(base, "备份目录"))).toEqual(["副本"])
  })

  it("refuses to overwrite an existing destination file", () => {
    const base = makeBase()
    const src = join(base, "src")
    mkdirSync(src, { recursive: true })
    writeFileSync(join(src, "a.txt"), "new", "utf8")
    const dest = join(base, "dest")
    mkdirSync(dest, { recursive: true })
    writeFileSync(join(dest, "a.txt"), "old", "utf8")

    expect(() => copyDirUnicodeSafe(src, dest)).toThrow(/目标已存在/)
    expect(readFileSync(join(dest, "a.txt"), "utf8")).toBe("old")
  })
})
