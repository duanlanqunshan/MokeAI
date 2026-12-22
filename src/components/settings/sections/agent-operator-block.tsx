import { useTranslation } from "react-i18next"
import { Info } from "lucide-react"
import { Label } from "@/components/ui/label"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { useAgentTaskStore } from "@/stores/agent-task-store"
import type { SettingsDraft, DraftSetter } from "../settings-types"

interface Props {
  draft: SettingsDraft
  setDraft: DraftSetter
}

/**
 * 设置 → 小说 →「外部 Agent（操作员模式）」
 *
 * 三个全局开关（随「保存」写入 app-state.json）：
 * - 允许外部 Agent 控制（默认关）：打开后才启动本地控制服务；
 * - 任务完成后自动保存章节（默认开）：关掉则任务停在「待确认保存」；
 * - 保存后自动提取章节记忆（默认关）。
 */
export function AgentOperatorBlock({ draft, setDraft }: Props) {
  const { t } = useTranslation()
  const controlStatus = useAgentTaskStore((s) => s.controlStatus)

  const tooltip = (key: string) => (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            className="inline-flex h-4 w-4 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-accent-foreground"
            aria-label={t("agent.settings.title", { defaultValue: "外部 Agent（操作员模式）" })}
          >
            <Info className="h-3.5 w-3.5" />
          </button>
        }
      />
      <TooltipContent side="top" className="max-w-xs text-xs">
        {t(`agent.settings.${key}`)}
      </TooltipContent>
    </Tooltip>
  )

  const statusText = () => {
    if (!controlStatus) return t("agent.settings.controlStatusUnknown", { defaultValue: "控制服务：未启动" })
    if (controlStatus.running) {
      return t("agent.settings.controlStatusRunning", {
        defaultValue: "控制服务：运行中（127.0.0.1:{{port}}）",
        port: controlStatus.port ?? "-",
      })
    }
    if (controlStatus.enabled) {
      return t("agent.settings.controlStatusPending", { defaultValue: "控制服务：启动中…" })
    }
    return t("agent.settings.controlStatusStopped", { defaultValue: "控制服务：未启动" })
  }

  return (
    <TooltipProvider>
      <div className="space-y-2">
        <Label>{t("agent.settings.title", { defaultValue: "外部 Agent（操作员模式）" })}</Label>
        <div className="grid gap-4 rounded-lg border p-4">
          <p className="text-xs leading-5 text-muted-foreground">
            {t("agent.settings.description", {
              defaultValue:
                "开着 Moke 窗口时，外部 Agent（Claude Code / OpenCode 等）可以通过 MCP 发起「深度改稿 / 审稿 / 提取记忆」任务并按完成信号推进；不给读写正文的接口。",
            })}
          </p>

          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-1.5">
              <Label>{t("agent.settings.allowControl", { defaultValue: "允许外部 Agent 控制" })}</Label>
              {tooltip("allowControlHint")}
            </div>
            <button
              type="button"
              aria-label={t("agent.settings.allowControl", { defaultValue: "允许外部 Agent 控制" })}
              onClick={() => setDraft("agentAllowControl", !draft.agentAllowControl)}
              className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors ${
                draft.agentAllowControl ? "bg-primary" : "bg-input"
              }`}
            >
              <span
                className={`pointer-events-none inline-block h-5 w-5 rounded-full bg-background shadow-lg ring-0 transition-transform ${
                  draft.agentAllowControl ? "translate-x-5" : "translate-x-0"
                }`}
              />
            </button>
          </div>
          <p className="-mt-2 text-xs text-muted-foreground">{statusText()}</p>

          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-1.5">
              <Label>{t("agent.settings.autoSave", { defaultValue: "任务完成后自动保存章节" })}</Label>
              {tooltip("autoSaveHint")}
            </div>
            <button
              type="button"
              aria-label={t("agent.settings.autoSave", { defaultValue: "任务完成后自动保存章节" })}
              onClick={() => setDraft("agentAutoSave", !draft.agentAutoSave)}
              className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors ${
                draft.agentAutoSave ? "bg-primary" : "bg-input"
              }`}
            >
              <span
                className={`pointer-events-none inline-block h-5 w-5 rounded-full bg-background shadow-lg ring-0 transition-transform ${
                  draft.agentAutoSave ? "translate-x-5" : "translate-x-0"
                }`}
              />
            </button>
          </div>

          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-1.5">
              <Label>
                {t("agent.settings.autoExtractMemory", { defaultValue: "保存后自动提取章节记忆" })}
              </Label>
              {tooltip("autoExtractMemoryHint")}
            </div>
            <button
              type="button"
              aria-label={t("agent.settings.autoExtractMemory", {
                defaultValue: "保存后自动提取章节记忆",
              })}
              onClick={() => setDraft("agentAutoExtractMemory", !draft.agentAutoExtractMemory)}
              className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors ${
                draft.agentAutoExtractMemory ? "bg-primary" : "bg-input"
              }`}
            >
              <span
                className={`pointer-events-none inline-block h-5 w-5 rounded-full bg-background shadow-lg ring-0 transition-transform ${
                  draft.agentAutoExtractMemory ? "translate-x-5" : "translate-x-0"
                }`}
              />
            </button>
          </div>

          <p className="text-xs leading-5 text-muted-foreground">
            {t("agent.settings.auditHint", {
              defaultValue:
                "所有外部动作会记到项目目录 .qmai/agent-audit.log（动作 / 任务 id / 成败，不含正文）；任务状态记到 .qmai/agent-tasks.json。",
            })}
          </p>
        </div>
      </div>
    </TooltipProvider>
  )
}
