import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import type { ReviewRewriteEdit } from "@/lib/review-rewrite-plan"

/**
 * AI修改预览对话框（受控组件）：审稿中心与聊天审稿详情共用。
 * 2026-12-26 从 review-view.tsx 抽出——聊天审稿详情要按单条问题直接修改，
 * 与审稿中心共用同一套「原文→替换」逐条编辑/忽略/应用交互。
 */
export interface ReviewRewriteEditState extends ReviewRewriteEdit {
  status: "pending" | "ignored"
  editing: boolean
  /** 批量修改时：该条修改来自的审稿问题序号（0 起始）。审稿中心/单条流程不传。 */
  issueIndex?: number
  /** 该审稿问题的完整文字（不截断），用于「来自问题 #N」标签。 */
  issueMessage?: string
}

/** 2026-12-26：批量 AI修改中未生成修改项（报错或空返回）的审稿问题。 */
export interface ReviewRewriteFailedIssue {
  issueIndex: number
  message: string
  reason?: string
}

export interface ReviewRewriteProgress {
  done: number
  total: number
}

export function ReviewRewritePreviewDialog({
  open,
  edits,
  error,
  busy,
  busyId,
  progress,
  failedIssues,
  onRetryIssue,
  onReplacementChange,
  onIgnoredChange,
  onRegenerateOne,
  onRegenerateAll,
  onIgnoreAll,
  onEditAll,
  onApply,
  onClose,
}: {
  open: boolean
  edits: ReviewRewriteEditState[]
  error: string | null
  busy: boolean
  busyId: string | null
  progress?: ReviewRewriteProgress | null
  failedIssues?: ReviewRewriteFailedIssue[]
  onRetryIssue?: (issueIndex: number) => void
  onReplacementChange: (editId: string, replacementText: string) => void
  onIgnoredChange: (editId: string, ignored: boolean) => void
  onRegenerateOne: (editId: string) => void
  onRegenerateAll: () => void
  onIgnoreAll: () => void
  onEditAll: () => void
  onApply: () => void
  onClose: () => void
}) {
  const activeCount = edits.filter((edit) => edit.status !== "ignored").length
  const hasPendingContent = edits.some((edit) => edit.status !== "ignored" && edit.replacementText.trim())
  const failedList = failedIssues ?? []
  const progressLabel = progress && progress.total > 0
    ? `正在生成 ${progress.done}/${progress.total}…`
    : "正在生成修改内容，请稍候..."

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !busy) onClose() }}>
      <DialogContent className="sm:max-w-5xl">
        <DialogHeader>
          <DialogTitle>AI修改预览</DialogTitle>
          <DialogDescription>
            左侧是需要修改的原文，右侧是 AI 生成的新内容。确认后才会写入原章节。
          </DialogDescription>
        </DialogHeader>

        {error ? (
          <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {error}
          </div>
        ) : null}

        {failedList.length > 0 ? (
          <div className="rounded-md border border-amber-500/40 bg-amber-50/70 px-3 py-2 text-sm text-amber-800 dark:bg-amber-950/20 dark:text-amber-300">
            <div className="font-medium">以下问题未生成修改：</div>
            <ul className="mt-1 space-y-1">
              {failedList.map((item) => (
                <li key={item.issueIndex} className="flex flex-wrap items-start gap-2">
                  <span className="min-w-0 flex-1 whitespace-pre-wrap">
                    问题 #{item.issueIndex + 1}：{item.message}
                    {item.reason ? `（${item.reason}）` : ""}
                  </span>
                  {onRetryIssue ? (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => onRetryIssue(item.issueIndex)}
                      disabled={busy}
                      className="h-6 text-xs"
                    >
                      重试
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={onRegenerateAll} disabled={busy}>
            全部重新生成
          </Button>
          <Button variant="outline" size="sm" onClick={onIgnoreAll} disabled={busy || edits.length === 0}>
            全部忽略
          </Button>
          <Button variant="outline" size="sm" onClick={onEditAll} disabled={busy || edits.length === 0}>
            全部编辑
          </Button>
          {busy && (
            <span className="text-xs text-muted-foreground">{progressLabel}</span>
          )}
        </div>

        <div className="max-h-[60vh] space-y-3 overflow-y-auto pr-1">
          {edits.length === 0 ? (
            <div className="rounded-md border bg-muted/20 p-4 text-sm text-muted-foreground">
              {busy || failedList.length === 0 ? "正在等待 AI 返回修改项。" : "没有生成任何修改项，可重试上方失败的问题。"}
            </div>
          ) : edits.map((edit, index) => {
            const ignored = edit.status === "ignored"
            const rowBusy = busyId === edit.id
            return (
              <div
                key={edit.id}
                className={`rounded-md border p-3 ${ignored ? "bg-muted/40 opacity-60" : "bg-background"}`}
              >
                <div className="mb-2 flex flex-wrap items-center gap-2">
                  <span className="text-xs font-medium text-muted-foreground">
                    {edit.issueIndex != null ? `修改 ${index + 1} · 来自问题 #${edit.issueIndex + 1}` : `修改 ${index + 1}`}
                  </span>
                  {edit.note ? <span className="text-xs text-muted-foreground">{edit.note}</span> : null}
                  <div className="ml-auto flex items-center gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => onRegenerateOne(edit.id)}
                      disabled={busy}
                      className="h-7 text-xs"
                    >
                      {rowBusy ? "生成中..." : "重新生成"}
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => onIgnoredChange(edit.id, !ignored)}
                      disabled={busy}
                      className="h-7 text-xs"
                    >
                      {ignored ? "恢复修改" : "忽略不改"}
                    </Button>
                  </div>
                  {edit.issueIndex != null && edit.issueMessage ? (
                    <div className="basis-full whitespace-pre-wrap rounded bg-muted/30 px-2 py-1 text-xs text-muted-foreground">
                      {edit.issueMessage}
                    </div>
                  ) : null}
                </div>
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  <div className="min-h-0 rounded-md border bg-red-50/70 p-3 text-sm leading-6 whitespace-pre-wrap text-red-900 dark:bg-red-950/25 dark:text-red-200">
                    {edit.originalText}
                  </div>
                  <textarea
                    value={edit.replacementText}
                    onChange={(event) => onReplacementChange(edit.id, event.target.value)}
                    disabled={busy || ignored}
                    className="min-h-32 rounded-md border bg-emerald-50/70 p-3 text-sm leading-6 text-emerald-950 outline-none focus:border-ring disabled:opacity-70 dark:bg-emerald-950/25 dark:text-emerald-100"
                  />
                </div>
              </div>
            )
          })}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>取消</Button>
          <Button onClick={onApply} disabled={busy || !hasPendingContent || activeCount === 0}>
            确认修改
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
