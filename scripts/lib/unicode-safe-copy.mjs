import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs"
import { join } from "node:path"

/**
 * 递归复制目录（逐项 mkdir/copy，不使用 fs.cpSync）。
 *
 * 原因：Windows 上 Node 的 fs.cpSync 在目标路径含非 ASCII（例如「备份」）时，
 * 会把目录名按错误编码写出乱码目录（实测本机：备份 → 瀋嚔唤）。
 * mkdirSync/readdirSync/copyFileSync 传的是完整 Unicode 路径，不受影响。
 *
 * 语义与原 cpSync(..., { recursive: true, errorOnExist: true, force: false }) 一致：
 * 目标文件已存在时抛错，不覆盖。
 */
export function copyDirUnicodeSafe(sourceDir, destDir) {
  mkdirSync(destDir, { recursive: true })
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    const from = join(sourceDir, entry.name)
    const to = join(destDir, entry.name)
    if (entry.isDirectory()) {
      copyDirUnicodeSafe(from, to)
      continue
    }
    if (!entry.isFile()) continue
    if (existsSync(to)) {
      throw new Error(`目标已存在，拒绝覆盖：${to}`)
    }
    copyFileSync(from, to)
  }
}
