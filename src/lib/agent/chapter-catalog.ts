import { fileExists, listDirectory, readFile } from "@/commands/fs"
import { countChapterBodyWords } from "@/lib/chapter-word-count"
import { parseFrontmatter } from "@/lib/frontmatter"
import { extractChapterNumber, flattenMdFiles } from "@/lib/novel/chapter-utils"
import { parseChapterNumber } from "@/lib/novel/chapter-meta"
import { normalizePath } from "@/lib/path-utils"

/**
 * 章节目录（给外部 Agent 的「只读目录」）：编号 / 标题 / 字数 / 是否已产出记忆快照。
 * 绝不包含正文。
 */
export interface ChapterCatalogItem {
  chapterNumber: number
  title: string
  words: number
  hasSnapshot: boolean
}

export interface ChapterCatalogFileNode {
  name: string
  path: string
  is_dir: boolean
  children?: ChapterCatalogFileNode[]
}

export interface ChapterCatalogDeps {
  listDirectory: (path: string) => Promise<ChapterCatalogFileNode[]>
  readFile: (path: string) => Promise<string>
  fileExists: (path: string) => Promise<boolean>
}

const defaultDeps: ChapterCatalogDeps = {
  listDirectory: listDirectory as unknown as ChapterCatalogDeps["listDirectory"],
  readFile,
  fileExists,
}

function snapshotJsonPath(projectPath: string, chapterNumber: number): string {
  const prefix = String(Math.abs(chapterNumber)).padStart(3, "0")
  return `${projectPath}/.novel/snapshots/${prefix}.snapshot.json`
}

function resolveTitle(
  frontmatter: Record<string, unknown> | null,
  body: string,
  chapterNumber: number,
): string {
  const fmTitle = frontmatter?.title
  if (typeof fmTitle === "string" && fmTitle.trim()) return fmTitle.trim()
  const heading = body.match(/^#\s+(.+)$/m)?.[1]?.trim()
  if (heading) return heading
  return `第${chapterNumber}章`
}

export async function listChapterCatalog(
  projectPath: string,
  deps: ChapterCatalogDeps = defaultDeps,
): Promise<ChapterCatalogItem[]> {
  if (!projectPath) return []
  const base = normalizePath(projectPath).replace(/\/+$/, "")
  let tree: ChapterCatalogFileNode[] = []
  try {
    tree = await deps.listDirectory(`${base}/wiki/chapters`)
  } catch {
    return []
  }
  const files = flattenMdFiles(tree)
  const items: ChapterCatalogItem[] = []
  for (const file of files) {
    let content = ""
    try {
      content = await deps.readFile(file.path)
    } catch {
      continue
    }
    const { frontmatter, body } = parseFrontmatter(content)
    const chapterNumber =
      parseChapterNumber(frontmatter?.chapter_number) ??
      extractChapterNumber(file.name.replace(/\.md$/, ""))
    if (!chapterNumber) continue
    const hasSnapshot = await deps
      .fileExists(snapshotJsonPath(base, chapterNumber))
      .catch(() => false)
    items.push({
      chapterNumber,
      title: resolveTitle(frontmatter, body, chapterNumber),
      words: countChapterBodyWords(content),
      hasSnapshot,
    })
  }
  return items.sort((a, b) => a.chapterNumber - b.chapterNumber)
}
