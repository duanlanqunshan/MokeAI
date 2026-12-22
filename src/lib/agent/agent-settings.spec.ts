import { describe, expect, it } from "vitest"
import {
  DEFAULT_AGENT_OPERATOR_CONFIG,
  normalizeAgentOperatorConfig,
} from "./agent-settings"

describe("agent-settings", () => {
  it("默认值：总开关关、自动保存开、自动提取记忆关", () => {
    expect(DEFAULT_AGENT_OPERATOR_CONFIG).toEqual({
      allowControl: false,
      autoSave: true,
      autoExtractMemory: false,
    })
  })

  it("缺失/坏值回落到默认值，合法布尔值保留", () => {
    expect(normalizeAgentOperatorConfig(null)).toEqual(DEFAULT_AGENT_OPERATOR_CONFIG)
    expect(normalizeAgentOperatorConfig(undefined)).toEqual(DEFAULT_AGENT_OPERATOR_CONFIG)
    expect(
      normalizeAgentOperatorConfig({
        allowControl: "yes" as unknown as boolean,
        autoSave: 0 as unknown as boolean,
      }),
    ).toEqual(DEFAULT_AGENT_OPERATOR_CONFIG)
    expect(
      normalizeAgentOperatorConfig({
        allowControl: true,
        autoSave: false,
        autoExtractMemory: true,
      }),
    ).toEqual({ allowControl: true, autoSave: false, autoExtractMemory: true })
  })
})
