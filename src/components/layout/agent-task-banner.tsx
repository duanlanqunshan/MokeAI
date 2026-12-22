import { useState } from "react"
import { useTranslation } from "react-i18next"
import { Bot, X } from "lucide-react"
import { useAgentTaskStore, selectBannerTask } from "@/stores/agent-task-store"
import {
  TASK_STATUS_TEXT,
  isTerminalTaskStatus,
  type MokeTask,
} from "@/lib/agent/task-types"
import {
  cancelAgentTask,
  confirmAgentTask,
  discardAgentTask,
  setAgentTempAutoSave,
} from "@/lib/agent/agent-runtime"

function useKindLabel() {
  const { t } = useTranslation()
  return (task: MokeTask) => {
    const fallback: Record<string, string> = {
      deep_edit: "深度改稿",
      review_chapter: "审稿",
      extract_memory: "提取记忆",
      generate_outline: "生成大纲",
    }
    const raw = t(`agent.taskKinds.${task.kind}`, { defaultValue: fallback[task.kind] ?? task.kind })
    return task.chapterNumber ? `${raw}第${task.chapterNumber}章` : raw
  }
}

function switchClass(on: boolean): string {
  return `relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors ${
    on ? "bg-primary" : "bg-input"
  }`
}

function switchKnobClass(on: boolean): string {
  return `pointer-events-none inline-block h-5 w-5 rounded-full bg-background shadow-lg ring-0 transition-transform ${
    on ? "translate-x-5" : "translate-x-0"
  }`
}

/**
 * 外部 Agent 操作员运行横幅：
 * 有任务在跑 / 等待确认时显示在窗口顶部，可中止、确认保存、放弃，并可临时切换自动保存。
 */
export function AgentTaskBanner() {
  const { t } = useTranslation()
  const kindLabel = useKindLabel()
  const tasks = useAgentTaskStore((s) => s.tasks)
  const tempAutoSave = useAgentTaskStore((s) => s.tempAutoSave)
  const config = useAgentTaskStore((s) => s.config)
  const [dismissedResultId, setDismissedResultId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const active = selectBannerTask(tasks)
  const effectiveAutoSave = typeof tempAutoSave === "boolean" ? tempAutoSave : config.autoSave

  if (active) {
    const statusText = TASK_STATUS_TEXT[active.status] ?? active.status
    const detail =
      active.status === "awaiting_confirm"
        ? t("agent.banner.awaitingConfirm", { defaultValue: "等待确认保存" })
        : active.stage
          ? `${statusText} · ${active.stage}`
          : statusText

    return (
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b bg-primary/5 px-4 py-2 text-xs">
        <span className="flex items-center gap-1.5 font-medium">
          <Bot className="h-3.5 w-3.5 text-primary" />
          {t("agent.banner.prefix", { defaultValue: "外部 Agent" })}：
          {kindLabel(active)} · {detail}
        </span>

        <span className="ml-auto flex items-center gap-2">
          <span className="flex items-center gap-1.5 text-muted-foreground">
            {t("agent.banner.autoSave", { defaultValue: "完成后自动保存" })}
            <button
              type="button"
              aria-label={t("agent.banner.autoSave", { defaultValue: "完成后自动保存" })}
              onClick={() => setAgentTempAutoSave(!effectiveAutoSave)}
              className={switchClass(effectiveAutoSave)}
            >
              <span className={switchKnobClass(effectiveAutoSave)} />
            </button>
            {tempAutoSave === null ? null : (
              <>
                <span className="rounded bg-amber-500/15 px-1 py-0.5 text-[10px] text-amber-700 dark:text-amber-300">
                  {t("agent.banner.tempOverride", { defaultValue: "本次临时" })}
                </span>
                <button
                  type="button"
                  className="underline decoration-dotted"
                  onClick={() => setAgentTempAutoSave(null)}
                >
                  {t("agent.banner.followSetting", { defaultValue: "跟随设置" })}
                </button>
              </>
            )}
          </span>

          {active.status === "awaiting_confirm" ? (
            <>
              <button
                type="button"
                disabled={busy}
                className="rounded-md bg-primary px-2.5 py-1 text-primary-foreground disabled:opacity-50"
                onClick={async () => {
                  setBusy(true)
                  try {
                    await confirmAgentTask(active.id)
                  } finally {
                    setBusy(false)
                  }
                }}
              >
                {t("agent.banner.save", { defaultValue: "保存" })}
              </button>
              <button
                type="button"
                disabled={busy}
                className="rounded-md border px-2.5 py-1 disabled:opacity-50"
                onClick={() => discardAgentTask(active.id)}
              >
                {t("agent.banner.discard", { defaultValue: "放弃" })}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="rounded-md border px-2.5 py-1"
              onClick={() => cancelAgentTask(active.id)}
            >
              {t("agent.banner.cancel", { defaultValue: "中止" })}
            </button>
          )}
        </span>
      </div>
    )
  }

  const latestFinished = [...tasks]
    .reverse()
    .find((task) => isTerminalTaskStatus(task.status) && Boolean(task.result?.message || task.error))
  if (!latestFinished || latestFinished.id === dismissedResultId) return null

  const ok = latestFinished.status === "done"
  const summary = ok
    ? [latestFinished.result?.title, latestFinished.result?.message ?? TASK_STATUS_TEXT[latestFinished.status]]
        .filter(Boolean)
        .join(" · ")
    : latestFinished.error ?? TASK_STATUS_TEXT[latestFinished.status]

  return (
    <div className="flex shrink-0 items-center gap-2 border-b bg-muted/40 px-4 py-1.5 text-xs">
      <Bot className="h-3.5 w-3.5 text-muted-foreground" />
      <span className="font-medium">
        {t("agent.banner.prefix", { defaultValue: "外部 Agent" })}：{kindLabel(latestFinished)}
      </span>
      <span className={ok ? "text-muted-foreground" : "text-destructive"}>{summary}</span>
      <button
        type="button"
        className="ml-auto rounded p-0.5 text-muted-foreground hover:bg-accent"
        aria-label={t("agent.banner.dismissResult", { defaultValue: "收起结果" })}
        onClick={() => setDismissedResultId(latestFinished.id)}
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  )
}
