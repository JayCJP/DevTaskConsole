import type {
  AgentBilledTokens,
  AgentCreditStatus,
  AgentSessionUsage,
  AgentUsageByCategory,
} from '@devtask/shared'
import type { Message } from '@tencent-ai/agent-sdk'

const ZERO_BILLED_TOKENS: AgentBilledTokens = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadInputTokens: 0,
  cacheCreationInputTokens: 0,
}

/** 保留 4 位小数以兼容低单价模型的亚分积分，同时消除浮点累加误差 */
function roundCredit(value: number): number {
  return Math.round(value * 10_000) / 10_000
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  return Math.trunc(value)
}

function toPositiveInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  return Math.trunc(value)
}

function toNonNegativeNumber(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  return value
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function parseTokenUsage(raw: unknown): AgentBilledTokens | undefined {
  if (!isRecord(raw)) return undefined
  const inputTokens = toNonNegativeInt(raw.input_tokens ?? raw.inputTokens) ?? 0
  const outputTokens = toNonNegativeInt(raw.output_tokens ?? raw.outputTokens) ?? 0
  const cacheReadInputTokens =
    toNonNegativeInt(
      raw.cache_read_input_tokens ?? raw.cacheReadInputTokens ?? raw.cacheReadTokens,
    ) ?? 0
  const cacheCreationInputTokens =
    toNonNegativeInt(
      raw.cache_creation_input_tokens ?? raw.cacheCreationInputTokens ?? raw.cacheWriteTokens,
    ) ?? 0
  return {
    inputTokens,
    outputTokens,
    cacheReadInputTokens,
    cacheCreationInputTokens,
  }
}

function parseUsageByCategory(raw: unknown): AgentUsageByCategory | undefined {
  if (!isRecord(raw)) return undefined
  const systemPrompt = toNonNegativeInt(raw.systemPrompt)
  const conversation = toNonNegativeInt(raw.conversation)
  const tools = toNonNegativeInt(raw.tools)
  const mcp = toNonNegativeInt(raw.mcp)
  const skills = toNonNegativeInt(raw.skills)
  if (
    systemPrompt === undefined ||
    conversation === undefined ||
    tools === undefined ||
    mcp === undefined ||
    skills === undefined
  ) {
    return undefined
  }
  return { systemPrompt, conversation, tools, mcp, skills }
}

function parseCreditStatus(raw: unknown): AgentCreditStatus | undefined {
  if (raw === 'known' || raw === 'partial' || raw === 'unknown') return raw
  return undefined
}

function mergeCreditStatus(a: AgentCreditStatus, b: AgentCreditStatus): AgentCreditStatus {
  if (a === 'known' && b === 'known') return 'known'
  if (a === 'unknown' && b === 'unknown') return 'unknown'
  return 'partial'
}

interface ParsedTurnSnapshot {
  requestId: string
  stageIds: string[]
  totalUsage: AgentBilledTokens
  totalCredits?: number
  creditStatus: AgentCreditStatus
  lastModelId?: string
}

function parseTurnUsageSnapshot(raw: unknown): ParsedTurnSnapshot | undefined {
  if (!isRecord(raw)) return undefined
  const requestId = nonEmptyString(raw.requestId) ?? 'default'
  const totalRaw = isRecord(raw.total) ? raw.total : undefined
  if (!totalRaw) return undefined
  const totalUsage = parseTokenUsage(totalRaw.usage) ?? { ...ZERO_BILLED_TOKENS }
  const creditStatus = parseCreditStatus(totalRaw.creditStatus) ?? 'unknown'
  const totalCredits =
    creditStatus === 'unknown' ? undefined : toNonNegativeNumber(totalRaw.credits)

  const stageIds: string[] = []
  let lastModelId: string | undefined

  if (isRecord(raw.stage)) {
    const stageId = nonEmptyString(raw.stage.id)
    if (stageId) stageIds.push(stageId)
    const model = nonEmptyString(raw.stage.model)
    if (model) lastModelId = model
  }
  if (Array.isArray(raw.stages)) {
    for (const item of raw.stages) {
      if (!isRecord(item)) continue
      const stageId = nonEmptyString(item.id)
      if (stageId) stageIds.push(stageId)
      const model = nonEmptyString(item.model)
      if (model) lastModelId = model
    }
  }

  return {
    requestId,
    stageIds,
    totalUsage,
    ...(totalCredits !== undefined ? { totalCredits } : {}),
    creditStatus,
    ...(lastModelId ? { lastModelId } : {}),
  }
}

interface ParsedSessionCost {
  credits?: number
  hasCredits: boolean
  usage: AgentBilledTokens
  modelCalls: number
}

function parseSessionCost(raw: unknown): ParsedSessionCost | undefined {
  if (!isRecord(raw) || !isRecord(raw.total)) return undefined
  const total = raw.total
  const hasCredits = Boolean(total.hasCredits)
  const credits = hasCredits ? toNonNegativeNumber(total.credits) : undefined
  const usage = parseTokenUsage(total.usage) ?? { ...ZERO_BILLED_TOKENS }
  const modelCalls = toNonNegativeInt(total.modelCalls) ?? 0
  return {
    ...(credits !== undefined ? { credits } : {}),
    hasCredits,
    usage,
    modelCalls,
  }
}

/** 构造 `TurnUsageTracker` 的上下文选项 */
export interface TurnUsageTrackerOptions {
  /** 会话配置的默认模型 ID（未在消息中观测到具体模型时回退） */
  defaultModelId?: string
  /** 按模型 ID 查询上下文窗口上限（例如从 SDK `getAvailableModelsRaw` 缓存读取） */
  lookupContextWindow?: (modelId?: string) => number | undefined
  /** 本轮是否从失效 `sdkSessionId` 降级重建了全新 SDK 会话 */
  sdkSessionReset?: boolean
  /** 本轮是否以手动 `/compact` 压缩态启动 */
  initialCompacting?: boolean
  /** 时钟函数，测试可注入确定时间 */
  now?: () => string
}

/**
 * 负责在单轮 SDK 流式消费期间实时追踪上下文容量、5 类目拆解、积分与计费 token，
 * 并与会话历史基线安全合并（支持工具循环实时更新、`ExecutionError` 前置留存、`resume` 重建不丢累计）。
 */
export class TurnUsageTracker {
  private readonly priorUsage?: AgentSessionUsage
  private readonly defaultModelId?: string
  private readonly lookupContextWindow?: (modelId?: string) => number | undefined
  private readonly sdkSessionReset: boolean
  private readonly now: () => string

  private lastModelId?: string
  private liveContextUsed?: number
  private metaContextUsed?: number
  private metaContextWindow?: number
  private modelUsageContextWindow?: number
  private usageByCategory?: AgentUsageByCategory
  private compacting = false
  private sawCompactBoundary = false

  /** 协议 `usage_update` / `result._meta['codebuddy.ai/turnUsage']` 快照（按阶段 ID 去重计数） */
  private turnStageIds = new Set<string>()
  private turnTotal?: {
    usage: AgentBilledTokens
    credits?: number
    creditStatus: AgentCreditStatus
  }

  /** 兜底：`AssistantMessage.message.usage`（按生成 ID 去重） */
  private assistantUsageByMsgId = new Map<string, AgentBilledTokens>()

  /** 兜底：`ResultMessage` 的 `sessionCost` / `usage` */
  private resultSessionCost?: ParsedSessionCost
  private resultUsageFallback?: AgentBilledTokens

  private lastSerializedFingerprint = ''

  constructor(priorUsage?: AgentSessionUsage, options: TurnUsageTrackerOptions = {}) {
    this.priorUsage = priorUsage
    this.defaultModelId = nonEmptyString(options.defaultModelId)
    this.lookupContextWindow = options.lookupContextWindow
    this.sdkSessionReset = Boolean(options.sdkSessionReset)
    this.compacting = Boolean(options.initialCompacting)
    this.now = options.now ?? (() => new Date().toISOString())
  }

  /**
   * 消费一条 SDK `Message`；若会话级对外展示快照发生变化则返回 `true`。
   * @param msg SDK 流式消息
   * @returns 展示快照是否有变更
   */
  observe(msg: Message): boolean {
    let touched = false

    const meta = isRecord(msg._meta) ? msg._meta : undefined
    if (meta) {
      if (this.observeContextMeta(meta)) touched = true
    }

    if (msg.type === 'system') {
      const subtype: string | undefined =
        'subtype' in msg && typeof msg.subtype === 'string' ? msg.subtype : undefined
      if (subtype === 'init') {
        const initModel = nonEmptyString((msg as { model?: unknown }).model)
        if (initModel && initModel !== 'unknown' && initModel !== this.lastModelId) {
          this.lastModelId = initModel
          touched = true
        }
      } else if (subtype === 'status') {
        const nextCompacting = (msg as { status?: unknown }).status === 'compacting'
        if (nextCompacting !== this.compacting) {
          this.compacting = nextCompacting
          touched = true
        }
      } else if (subtype === 'compact_boundary') {
        this.sawCompactBoundary = true
        if (this.compacting) {
          this.compacting = false
        }
        touched = true
      } else if (subtype === 'usage_update' && meta) {
        const turnSnap = parseTurnUsageSnapshot(meta['codebuddy.ai/turnUsage'])
        if (turnSnap) {
          for (const stageId of turnSnap.stageIds) {
            this.turnStageIds.add(`${turnSnap.requestId}:${stageId}`)
          }
          if (turnSnap.lastModelId) this.lastModelId = turnSnap.lastModelId
          this.turnTotal = {
            usage: turnSnap.totalUsage,
            ...(turnSnap.totalCredits !== undefined ? { credits: turnSnap.totalCredits } : {}),
            creditStatus: turnSnap.creditStatus,
          }
          touched = true
        }
      }
    } else if (msg.type === 'assistant') {
      const parentToolUseId = 'parent_tool_use_id' in msg ? msg.parent_tool_use_id : null
      const inner = isRecord(msg.message) ? msg.message : undefined
      if (inner) {
        const msgModel = nonEmptyString(inner.model)
        if (parentToolUseId === null && msgModel) {
          this.lastModelId = msgModel
        }
        if (parentToolUseId === null && this.compacting) {
          this.compacting = false
        }
        const parsedUsage = parseTokenUsage(inner.usage)
        if (parsedUsage) {
          const msgKey = nonEmptyString(inner.id) ?? nonEmptyString(msg.uuid)
          if (msgKey && parentToolUseId === null) {
            this.assistantUsageByMsgId.set(msgKey, parsedUsage)
          }
          if (parentToolUseId === null && parsedUsage.inputTokens > 0) {
            this.liveContextUsed = parsedUsage.inputTokens
            // 主会话新一步模型响应到达时，若之前无同轮更晚的 meta contextUsed，优先显示新步占用
            this.metaContextUsed = undefined
          }
          touched = true
        }
      }
    } else if (msg.type === 'result') {
      if (this.compacting) {
        this.compacting = false
        touched = true
      }

      if (meta) {
        const turnSnap = parseTurnUsageSnapshot(meta['codebuddy.ai/turnUsage'])
        if (turnSnap) {
          for (const stageId of turnSnap.stageIds) {
            this.turnStageIds.add(`${turnSnap.requestId}:${stageId}`)
          }
          if (turnSnap.lastModelId) this.lastModelId = turnSnap.lastModelId
          this.turnTotal = {
            usage: turnSnap.totalUsage,
            ...(turnSnap.totalCredits !== undefined ? { credits: turnSnap.totalCredits } : {}),
            creditStatus: turnSnap.creditStatus,
          }
          touched = true
        }
        const sessionCost = parseSessionCost(meta['codebuddy.ai/sessionCost'])
        if (sessionCost) {
          this.resultSessionCost = sessionCost
          touched = true
        }
      }

      const modelUsageRaw = (msg as { modelUsage?: unknown }).modelUsage
      if (isRecord(modelUsageRaw)) {
        const cw = this.extractModelUsageContextWindow(modelUsageRaw)
        if (cw !== undefined) {
          this.modelUsageContextWindow = cw
          touched = true
        }
      }

      const resultUsage = parseTokenUsage((msg as { usage?: unknown }).usage)
      if (resultUsage) {
        this.resultUsageFallback = resultUsage
        touched = true
      }
    }

    if (!touched) return false
    const snap = this.buildSnapshot()
    const fingerprint = JSON.stringify({ ...snap, updatedAt: '' })
    if (fingerprint === this.lastSerializedFingerprint) return false
    this.lastSerializedFingerprint = fingerprint
    return true
  }

  /**
   * 构造当前会话最新的上下文容量与积分消耗快照（不产生副作用）。
   * @returns `AgentSessionUsage` 对象
   */
  buildSnapshot(): AgentSessionUsage {
    const effectiveModelId =
      this.lastModelId ??
      this.priorUsage?.lastModelId ??
      (this.defaultModelId !== 'auto' ? this.defaultModelId : undefined)

    const contextUsed =
      this.metaContextUsed ?? this.liveContextUsed ?? this.priorUsage?.contextUsed ?? 0

    const sameModelAsPrior = Boolean(
      effectiveModelId &&
      this.priorUsage?.lastModelId &&
      effectiveModelId === this.priorUsage.lastModelId,
    )
    const contextWindow =
      this.metaContextWindow ??
      this.modelUsageContextWindow ??
      this.lookupContextWindow?.(effectiveModelId ?? this.defaultModelId) ??
      (sameModelAsPrior ? this.priorUsage?.contextWindow : undefined)

    const usageByCategory =
      this.usageByCategory ??
      (this.metaContextUsed === undefined && this.liveContextUsed === undefined
        ? this.priorUsage?.usageByCategory
        : undefined)

    const { billedTokens, credits, creditStatus, lastTurnCredits, modelCalls } =
      this.computeTotals()

    const hasFreshContextUsed =
      this.metaContextUsed !== undefined || this.liveContextUsed !== undefined
    const compactedPending =
      !this.compacting &&
      !hasFreshContextUsed &&
      (this.sawCompactBoundary || Boolean(this.priorUsage?.compactedPending))

    return {
      contextUsed,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(usageByCategory ? { usageByCategory } : {}),
      ...(credits !== undefined ? { credits } : {}),
      creditStatus,
      ...(lastTurnCredits !== undefined ? { lastTurnCredits } : {}),
      billedTokens,
      modelCalls,
      ...(this.compacting ? { compacting: true } : {}),
      ...(compactedPending ? { compactedPending: true } : {}),
      ...(effectiveModelId ? { lastModelId: effectiveModelId } : {}),
      updatedAt: this.now(),
    }
  }

  /** 判断本轮是否观察到了任何用量或状态信号（无任何信号且无历史基线时可不写回） */
  hasAnyObservation(): boolean {
    return Boolean(
      this.priorUsage ||
      this.turnTotal ||
      this.assistantUsageByMsgId.size > 0 ||
      this.resultSessionCost ||
      this.resultUsageFallback ||
      this.metaContextUsed !== undefined ||
      this.liveContextUsed !== undefined ||
      this.metaContextWindow !== undefined ||
      this.modelUsageContextWindow !== undefined ||
      this.compacting ||
      this.sawCompactBoundary,
    )
  }

  private observeContextMeta(meta: Record<string, unknown>): boolean {
    let changed = false
    const ctxUsed = toNonNegativeInt(meta['codebuddy.ai/contextUsed'])
    if (ctxUsed !== undefined) {
      this.metaContextUsed = ctxUsed
      changed = true
    }
    const ctxWindow = toPositiveInt(meta['codebuddy.ai/contextWindow'])
    if (ctxWindow !== undefined) {
      this.metaContextWindow = ctxWindow
      changed = true
    }
    const byCat = parseUsageByCategory(meta['codebuddy.ai/usageByCategory'])
    if (byCat) {
      this.usageByCategory = byCat
      changed = true
    }
    return changed
  }

  private extractModelUsageContextWindow(modelUsage: Record<string, unknown>): number | undefined {
    const preferredIds = [this.lastModelId, this.defaultModelId].filter((id): id is string =>
      Boolean(id && id !== 'auto'),
    )
    for (const id of preferredIds) {
      const entry = modelUsage[id]
      if (isRecord(entry)) {
        const cw = toPositiveInt(entry.contextWindow)
        if (cw !== undefined) return cw
      }
    }
    for (const entry of Object.values(modelUsage)) {
      if (isRecord(entry)) {
        const cw = toPositiveInt(entry.contextWindow)
        if (cw !== undefined) return cw
      }
    }
    return undefined
  }

  private computeTotals(): {
    billedTokens: AgentBilledTokens
    credits?: number
    creditStatus: AgentCreditStatus
    lastTurnCredits?: number
    modelCalls: number
  } {
    const priorBilled = this.priorUsage?.billedTokens ?? ZERO_BILLED_TOKENS
    const priorCalls = this.priorUsage?.modelCalls ?? 0
    const priorStatus: AgentCreditStatus = this.priorUsage?.creditStatus ?? 'unknown'
    const priorCredits = this.priorUsage?.credits

    // 1. 优先使用本轮精确 `turnUsage`（支持阶段覆盖与积分完整度）
    if (this.turnTotal) {
      const turnCalls =
        this.turnStageIds.size > 0 ? this.turnStageIds.size : this.assistantUsageByMsgId.size
      const turnTokens = this.turnTotal.usage
      const turnStatus = this.turnTotal.creditStatus
      const turnCredits = this.turnTotal.credits

      const billedTokens: AgentBilledTokens = {
        inputTokens: priorBilled.inputTokens + turnTokens.inputTokens,
        outputTokens: priorBilled.outputTokens + turnTokens.outputTokens,
        cacheReadInputTokens: priorBilled.cacheReadInputTokens + turnTokens.cacheReadInputTokens,
        cacheCreationInputTokens:
          priorBilled.cacheCreationInputTokens + turnTokens.cacheCreationInputTokens,
      }
      const modelCalls = priorCalls + turnCalls

      if (turnCalls === 0 && priorCalls > 0) {
        return {
          billedTokens,
          ...(priorCredits !== undefined ? { credits: priorCredits } : {}),
          creditStatus: priorStatus,
          modelCalls,
        }
      }

      if (priorCalls === 0) {
        return {
          billedTokens,
          ...(turnStatus !== 'unknown' && turnCredits !== undefined
            ? { credits: roundCredit(turnCredits) }
            : {}),
          creditStatus: turnStatus,
          ...(turnStatus !== 'unknown' && turnCredits !== undefined
            ? { lastTurnCredits: roundCredit(turnCredits) }
            : {}),
          modelCalls,
        }
      }

      const combinedStatus = mergeCreditStatus(priorStatus, turnStatus)
      const combinedCredits =
        combinedStatus !== 'unknown'
          ? roundCredit((priorCredits ?? 0) + (turnCredits ?? 0))
          : undefined
      return {
        billedTokens,
        ...(combinedCredits !== undefined ? { credits: combinedCredits } : {}),
        creditStatus: combinedStatus,
        ...(turnStatus !== 'unknown' && turnCredits !== undefined
          ? { lastTurnCredits: roundCredit(turnCredits) }
          : {}),
        modelCalls,
      }
    }

    // 2. 次选：本轮 `AssistantMessage.message.usage` 兜底汇总（无积分信息）
    if (this.assistantUsageByMsgId.size > 0) {
      let input = 0
      let output = 0
      let cacheRead = 0
      let cacheWrite = 0
      for (const item of this.assistantUsageByMsgId.values()) {
        input += item.inputTokens
        output += item.outputTokens
        cacheRead += item.cacheReadInputTokens
        cacheWrite += item.cacheCreationInputTokens
      }
      const combinedStatus: AgentCreditStatus =
        priorCalls > 0 ? mergeCreditStatus(priorStatus, 'unknown') : 'unknown'
      return {
        billedTokens: {
          inputTokens: priorBilled.inputTokens + input,
          outputTokens: priorBilled.outputTokens + output,
          cacheReadInputTokens: priorBilled.cacheReadInputTokens + cacheRead,
          cacheCreationInputTokens: priorBilled.cacheCreationInputTokens + cacheWrite,
        },
        ...(combinedStatus !== 'unknown' && priorCredits !== undefined
          ? { credits: priorCredits }
          : {}),
        creditStatus: combinedStatus,
        modelCalls: priorCalls + this.assistantUsageByMsgId.size,
      }
    }

    // 3. 最后兜底：仅收到 `result`（如极简测试替身）
    if (this.resultSessionCost) {
      const sc = this.resultSessionCost
      const scStatus: AgentCreditStatus = sc.hasCredits ? 'known' : 'unknown'
      if (!this.priorUsage || (!this.sdkSessionReset && priorCalls === 0)) {
        return {
          billedTokens: sc.usage,
          ...(sc.hasCredits && sc.credits !== undefined
            ? { credits: roundCredit(sc.credits), lastTurnCredits: roundCredit(sc.credits) }
            : {}),
          creditStatus: scStatus,
          modelCalls: sc.modelCalls,
        }
      }
      if (!this.sdkSessionReset) {
        return {
          billedTokens: sc.usage,
          ...(sc.hasCredits && sc.credits !== undefined
            ? { credits: roundCredit(sc.credits) }
            : {}),
          creditStatus: scStatus,
          modelCalls: Math.max(priorCalls, sc.modelCalls),
        }
      }
      const combinedStatus = mergeCreditStatus(priorStatus, scStatus)
      return {
        billedTokens: {
          inputTokens: priorBilled.inputTokens + sc.usage.inputTokens,
          outputTokens: priorBilled.outputTokens + sc.usage.outputTokens,
          cacheReadInputTokens: priorBilled.cacheReadInputTokens + sc.usage.cacheReadInputTokens,
          cacheCreationInputTokens:
            priorBilled.cacheCreationInputTokens + sc.usage.cacheCreationInputTokens,
        },
        ...(combinedStatus !== 'unknown'
          ? { credits: roundCredit((priorCredits ?? 0) + (sc.credits ?? 0)) }
          : {}),
        creditStatus: combinedStatus,
        ...(sc.hasCredits && sc.credits !== undefined
          ? { lastTurnCredits: roundCredit(sc.credits) }
          : {}),
        modelCalls: priorCalls + sc.modelCalls,
      }
    }

    if (this.resultUsageFallback) {
      const ru = this.resultUsageFallback
      const combinedStatus: AgentCreditStatus =
        priorCalls > 0 ? mergeCreditStatus(priorStatus, 'unknown') : 'unknown'
      const useCumulativeDirectly = !this.priorUsage || (!this.sdkSessionReset && priorCalls === 0)
      return {
        billedTokens: useCumulativeDirectly
          ? ru
          : {
              inputTokens: priorBilled.inputTokens + ru.inputTokens,
              outputTokens: priorBilled.outputTokens + ru.outputTokens,
              cacheReadInputTokens: priorBilled.cacheReadInputTokens + ru.cacheReadInputTokens,
              cacheCreationInputTokens:
                priorBilled.cacheCreationInputTokens + ru.cacheCreationInputTokens,
            },
        ...(combinedStatus !== 'unknown' && priorCredits !== undefined
          ? { credits: priorCredits }
          : {}),
        creditStatus: combinedStatus,
        modelCalls: priorCalls + 1,
      }
    }

    // 尚无新用量（例如空占位/极早期阶段）
    return {
      billedTokens: { ...priorBilled },
      ...(priorCredits !== undefined ? { credits: priorCredits } : {}),
      creditStatus: priorStatus,
      modelCalls: priorCalls,
    }
  }
}
