import { describe, expect, it } from "vitest"
import { listChapterCatalog, type ChapterCatalogFileNode } from "./chapter-catalog"

function file(name: string, path: string): ChapterCatalogFileNode {
  return { name, path, is_dir: false }
}

function dir(name: string, path: string, children: ChapterCatalogFileNode[]): ChapterCatalogFileNode {
  return { name, path, is_dir: true, children }
}

describe("chapter-catalog", () => {
  it("列出章节号/标题/字数/快照状态，不返回正文", async () => {
    const files: Record<string, string> = {
      "E:/Novel/wiki/chapters/第1章 风起.md":
        "---\nchapter_number: 1\ntitle: 第一章 风起\n---\n# 第一章 风起\n\n少年推开门，风雪灌了进来。",
      "E:/Novel/wiki/chapters/第2章 夜行.md":
        "---\nchapter_number: 2\n---\n# 第二章 夜行\n\n夜色浓得像墨。",
      "E:/Novel/wiki/chapters/设定.md": "---\ntype: wiki\n---\n# 设定\n\n一些设定",
    }
    const snapshots = new Set(["E:/Novel/.novel/snapshots/001.snapshot.json"])
    const items = await listChapterCatalog("E:/Novel/", {
      listDirectory: async () => [
        dir("chapters", "E:/Novel/wiki/chapters", [
          file("第1章 风起.md", "E:/Novel/wiki/chapters/第1章 风起.md"),
          file("第2章 夜行.md", "E:/Novel/wiki/chapters/第2章 夜行.md"),
          file("设定.md", "E:/Novel/wiki/chapters/设定.md"),
        ]),
      ],
      readFile: async (path) => {
        if (!(path in files)) throw new Error("ENOENT")
        return files[path]
      },
      fileExists: async (path) => snapshots.has(path),
    })

    expect(items).toEqual([
      {
        chapterNumber: 1,
        title: "第一章 风起",
        words: "少年推开门，风雪灌了进来。".length,
        hasSnapshot: true,
      },
      {
        chapterNumber: 2,
        title: "第二章 夜行",
        words: "夜色浓得像墨。".length,
        hasSnapshot: false,
      },
    ])
    const json = JSON.stringify(items)
    expect(json).not.toContain("少年推开门")
    expect(json).not.toContain("夜色浓")
  })

  it("章节目录不存在时返回空数组", async () => {
    const items = await listChapterCatalog("E:/Novel", {
      listDirectory: async () => {
        throw new Error("ENOENT")
      },
      readFile: async () => "",
      fileExists: async () => false,
    })
    expect(items).toEqual([])
  })

  it("标题缺失时退回一级标题，再退回「第N章」", async () => {
    const items = await listChapterCatalog("E:/Novel", {
      listDirectory: async () => [
        dir("chapters", "E:/Novel/wiki/chapters", [
          file("第3章.md", "E:/Novel/wiki/chapters/第3章.md"),
          file("第4章.md", "E:/Novel/wiki/chapters/第4章.md"),
        ]),
      ],
      readFile: async (path) => {
        if (path.endsWith("第3章.md")) return "---\nchapter_number: 3\n---\n# 三章标题\n正文"
        return "---\nchapter_number: 4\n---\n正文没有标题"
      },
      fileExists: async () => false,
    })
    expect(items.map((item) => item.title)).toEqual(["三章标题", "第4章"])
  })
})
