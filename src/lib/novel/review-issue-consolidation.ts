import { findReviewRewriteAnchors } from "@/lib/review-rewrite-plan"

/**
 * 2026-12-26：审稿出问题时把同一处的多条问题归纳成一条。
 * 批量 AI修改时，若两条问题改到同一处正文，会生成互相冲突的替换片段；
 * 在审稿结果落库前先把「证据定位重叠 / 证据文字相同 / 问题描述相同」的问题合并，
 * 让审稿详情里每个位置只有一条问题可改。
 */
export interface ConsolidatableReviewIssue {
  severity: "error" | "warning" | "info"
  type: string
  message: string
  evidence: string
  relatedMemory: string
  suggestion: string
}

interface IssueLocation {
  anchors: Array<{ start: number; end: number }>
  evidenceKey: string
  messageKey: string
}

const SEVERITY_RANK: Record<ConsolidatableReviewIssue["severity"], number> = {
  info: 1,
  warning: 2,
  error: 3,
}

function normalizeKey(text: string): string {
  return text
    .trim()
    .replace(/[「」“”"'‘’（）()【】\[\]]/g, "")
    .replace(/\s+/g, " ")
    .toLowerCase()
}

function uniqueTrimmed(items: string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of items) {
    const text = raw.trim()
    if (!text || seen.has(text)) continue
    seen.add(text)
    result.push(text)
  }
  return result
}

function buildLocations(issues: ConsolidatableReviewIssue[], chapterContent: string): IssueLocation[] {
  return issues.map((issue) => {
    const anchors = issue.evidence
      ? findReviewRewriteAnchors(chapterContent, [issue.evidence]).map((anchor) => ({
          start: anchor.selection.start,
          end: anchor.selection.end,
        }))
      : []
    return {
      anchors,
      evidenceKey: normalizeKey(issue.evidence),
      messageKey: normalizeKey(issue.message),
    }
  })
}

function anchorsOverlap(a: IssueLocation, b: IssueLocation): boolean {
  for (const left of a.anchors) {
    for (const right of b.anchors) {
      if (left.start < right.end && right.start < left.end) return true
    }
  }
  return false
}

function shouldMerge(a: IssueLocation, b: IssueLocation): boolean {
  if (anchorsOverlap(a, b)) return true
  if (a.evidenceKey.length >= 4 && a.evidenceKey === b.evidenceKey) return true
  if (a.messageKey.length >= 2 && a.messageKey === b.messageKey) return true
  return false
}

function mergeGroup(group: ConsolidatableReviewIssue[]): ConsolidatableReviewIssue {
  if (group.length === 1) return group[0]
  const severity = group.reduce<ConsolidatableReviewIssue["severity"]>(
    (current, item) => (SEVERITY_RANK[item.severity] > SEVERITY_RANK[current] ? item.severity : current),
    group[0].severity,
  )
  const primary = group.find((item) => item.severity === severity) ?? group[0]
  const join = (values: string[], separator: string): string => uniqueTrimmed(values).join(separator)
  return {
    severity,
    type: primary.type || group[0].type,
    message: join(group.map((item) => item.message), "\n"),
    evidence: join(group.map((item) => item.evidence), "\n"),
    relatedMemory: join(group.map((item) => item.relatedMemory), "；"),
    suggestion: join(group.map((item) => item.suggestion), "\n"),
  }
}

export function consolidateReviewIssues<T extends ConsolidatableReviewIssue>(
  issues: T[],
  chapterContent: string,
): T[] {
  if (issues.length <= 1) return issues.slice()
  const locations = buildLocations(issues, chapterContent)
  const parent = issues.map((_, index) => index)
  const find = (index: number): number => {
    let root = index
    while (parent[root] !== root) root = parent[root]
    while (parent[index] !== root) {
      const next = parent[index]
      parent[index] = root
      index = next
    }
    return root
  }
  for (let i = 0; i < issues.length; i += 1) {
    for (let j = i + 1; j < issues.length; j += 1) {
      if (!shouldMerge(locations[i], locations[j])) continue
      const rootI = find(i)
      const rootJ = find(j)
      if (rootI !== rootJ) parent[Math.max(rootI, rootJ)] = Math.min(rootI, rootJ)
    }
  }
  const groups = new Map<number, ConsolidatableReviewIssue[]>()
  for (let i = 0; i < issues.length; i += 1) {
    const root = find(i)
    const group = groups.get(root) ?? []
    group.push(issues[i])
    groups.set(root, group)
  }
  return Array.from(groups.values()).map((group) => mergeGroup(group) as T)
}
