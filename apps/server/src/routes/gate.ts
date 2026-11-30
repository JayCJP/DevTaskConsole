import type { Snapshot } from '@devtask/shared'
import { RouteError } from './support.js'

/** Harness Phase 4-6：由发布助手负责的阶段，站点禁止一切发布写操作 */
const GATED_PHASE_MIN = 4
const GATED_PHASE_MAX = 6

/**
 * Harness 阶段门控拒绝错误。
 * 继承 RouteError 以复用统一的 409 映射；额外携带 phase，
 * 前端据此展示具体是哪个阶段在占用发布权。
 */
export class HarnessGateError extends RouteError {
  /**
   * @param phase 正在执行的受限阶段号
   * @param action 动作名，用于错误文案（"触发构建" / "批量发布"）
   */
  constructor(
    readonly phase: number,
    action: string,
  ) {
    super(
      409,
      'HARNESS_PHASE_GATE',
      `Harness 正在执行 Phase ${phase}，由发布助手负责；该阶段站点禁止${action}。`,
    )
    this.name = 'HarnessGateError'
  }
}

/**
 * 从快照中找出正在执行的受限 Harness 阶段（Phase 4-6）。
 * @param snapshot 当前快照
 * @returns 受限阶段号；无受限阶段时返回 undefined
 */
function findGatedPhase(snapshot: Snapshot): number | undefined {
  return snapshot.harnessActive
    .map((active) => active.phase)
    .find(
      (phase): phase is number =>
        typeof phase === 'number' && phase >= GATED_PHASE_MIN && phase <= GATED_PHASE_MAX,
    )
}

/**
 * 校验 Harness Phase 4-6 门控。
 * 该阶段发布写操作由发布助手负责，站点必须拒绝，避免与助手抢同一操作。
 * @param snapshot 当前快照
 * @param action 动作名，用于错误文案（"触发构建" / "批量发布"）
 * @returns 无返回表示放行
 * @throws HarnessGateError 处于受限阶段
 */
export function assertHarnessGate(snapshot: Snapshot, action: string): void {
  const gatePhase = findGatedPhase(snapshot)
  if (gatePhase !== undefined) throw new HarnessGateError(gatePhase, action)
}

/** 门控结果：放行，或附带一个应直接返回给客户端的错误 */
export type GateResult =
  { ok: true } | { ok: false; status: number; body: Record<string, unknown>; cause?: unknown }

/**
 * 读取快照并执行门控的完整流程。
 * 把"取快照 → 判阶段 → 失败即拒绝"收口，路由只需处理 GateResult。
 * 不可乐观：无法确认阶段时同样拒绝（宁可让用户重试，也不冒竞态风险）。
 * @param getSnapshot 返回当前快照的函数（通常为 snapshotProvider(false)）
 * @param action 动作名，用于错误文案
 * @returns 放行，或带 HTTP 状态码、响应体与原始错误（仅读快照失败时）的拒绝结果
 */
export async function checkHarnessGate(
  getSnapshot: () => Promise<Snapshot>,
  action: string,
): Promise<GateResult> {
  let snapshot: Snapshot
  try {
    snapshot = await getSnapshot()
  } catch (error) {
    return {
      ok: false,
      status: 502,
      body: {
        error: {
          code: 'GATE_CHECK_FAILED',
          message: `无法确认 Harness 流程阶段，已拒绝${action}以避免竞态。`,
        },
      },
      cause: error,
    }
  }
  try {
    assertHarnessGate(snapshot, action)
    return { ok: true }
  } catch (error) {
    if (error instanceof HarnessGateError) {
      return {
        ok: false,
        status: error.status,
        body: { error: { code: error.code, message: error.message, phase: error.phase } },
      }
    }
    throw error
  }
}
