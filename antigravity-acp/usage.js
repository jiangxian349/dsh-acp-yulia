import { native } from './native.js'

// JS owns ACP aliases and Number coercion. The meter owns per-prompt state,
// monotonic deltas, duplicate suppression and occupancy scaling.
export function observeUsage(meter, raw) {
  if (!raw || typeof raw !== 'object') return false
  meter.observe(Number(raw.inputTokens), Number(raw.outputTokens),
    Number(raw.cachedReadTokens ?? raw.cacheReadTokens), Number(raw.cachedWriteTokens ?? raw.cacheWriteTokens),
    Number(raw.thoughtTokens ?? raw.reasoningTokens))
  return true
}

export function emitUsage(meter, usedCeiling, finalUsage) {
  if (finalUsage != null && typeof finalUsage !== 'object') return undefined
  const ceiling = Number.isFinite(usedCeiling) ? usedCeiling : 0
  const result = finalUsage == null ? meter.take(ceiling)
    : meter.finish(Number(finalUsage.inputTokens), Number(finalUsage.outputTokens),
        Number(finalUsage.cachedReadTokens ?? finalUsage.cacheReadTokens),
        Number(finalUsage.cachedWriteTokens ?? finalUsage.cacheWriteTokens),
        Number(finalUsage.thoughtTokens ?? finalUsage.reasoningTokens), ceiling)
  if (!result) return undefined
  const [inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens, totalTokens] = result
  return { type: 'usage', usage: { inputTokens, outputTokens, totalTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens } }
}

function toSafeCount(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return 0
  return Math.min(Number.MAX_SAFE_INTEGER, Math.round(n))
}

export function normalizeRawUsage(raw) {
  if (!raw || typeof raw !== 'object') return undefined
  const inputTokens = toSafeCount(raw.inputTokens)
  const outputTokens = toSafeCount(raw.outputTokens)
  const cacheReadTokens = toSafeCount(raw.cachedReadTokens ?? raw.cacheReadTokens)
  const cacheWriteTokens = toSafeCount(raw.cachedWriteTokens ?? raw.cacheWriteTokens)
  const reasoningTokens = toSafeCount(raw.thoughtTokens ?? raw.reasoningTokens)
  const rawTotal = raw.totalTokens !== undefined ? toSafeCount(raw.totalTokens) : undefined
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    ...(rawTotal !== undefined ? { totalTokens: rawTotal } : {}),
  }
}

/** Scale prompt-side token buckets proportionally so their sum equals `targetSum`. */
function scalePromptBuckets(inputTokens, cacheReadTokens, cacheWriteTokens, targetSum) {
  const sum = inputTokens + cacheReadTokens + cacheWriteTokens
  if (targetSum <= 0 || sum <= 0) return { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
  const ratio = targetSum / sum
  const parts = [
    { key: 'inputTokens', val: Math.floor(inputTokens * ratio), orig: inputTokens },
    { key: 'cacheReadTokens', val: Math.floor(cacheReadTokens * ratio), orig: cacheReadTokens },
    { key: 'cacheWriteTokens', val: Math.floor(cacheWriteTokens * ratio), orig: cacheWriteTokens },
  ]
  let rem = targetSum - (parts[0].val + parts[1].val + parts[2].val)
  parts.sort((a, b) => b.orig - a.orig)
  for (let i = 0; i < parts.length && rem > 0; i += 1) {
    if (parts[i].orig > 0) { parts[i].val += 1; rem -= 1 }
  }
  const out = { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
  for (const p of parts) out[p.key] = p.val
  return out
}

/**
 * Convert an agy usage payload into a DSH single-step `usage` chunk.
 *
 * agy's `session/prompt` result and `usage_update._meta.antigravity.turnUsage` report
 * cumulative totals across every internal tool-call step within the same prompt, whereas
 * DSH's token meter treats each emitted `usage` chunk as one LLM call (and uses the last
 * step's `inputTokens + cacheReadTokens + cacheWriteTokens` as live context pressure).
 * Subtracting the previously emitted cumulative snapshot yields exact per-step counts;
 * when no prior snapshot exists, `usedCeiling` (from `usage_update.used`) bounds prompt
 * pressure so multi-step billing totals never trigger false 100% overflow/compaction.
 */
export function toDshUsageChunk(raw, { prevCumulative = undefined, usedCeiling = undefined } = {}) {
  if (native) {
    const meter = new native.AcpUsage()
    if (observeUsage(meter, prevCumulative)) meter.take(0)
    return emitUsage(meter, usedCeiling, raw)
  }
  const cur = normalizeRawUsage(raw)
  if (!cur) return undefined
  let inputTokens = cur.inputTokens
  let outputTokens = cur.outputTokens
  let cacheReadTokens = cur.cacheReadTokens
  let cacheWriteTokens = cur.cacheWriteTokens
  let reasoningTokens = cur.reasoningTokens
  if (prevCumulative) {
    const prev = normalizeRawUsage(prevCumulative)
    if (prev) {
      const monotonic = cur.inputTokens >= prev.inputTokens
        && cur.outputTokens >= prev.outputTokens
        && cur.cacheReadTokens >= prev.cacheReadTokens
        && cur.cacheWriteTokens >= prev.cacheWriteTokens
      if (monotonic) {
        inputTokens = cur.inputTokens - prev.inputTokens
        outputTokens = cur.outputTokens - prev.outputTokens
        cacheReadTokens = cur.cacheReadTokens - prev.cacheReadTokens
        cacheWriteTokens = cur.cacheWriteTokens - prev.cacheWriteTokens
        reasoningTokens = Math.max(0, cur.reasoningTokens - prev.reasoningTokens)
        if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheWriteTokens === 0) {
          return undefined
        }
      }
    }
  }
  const promptSum = inputTokens + cacheReadTokens + cacheWriteTokens
  const ceiling = Number.isFinite(usedCeiling) && usedCeiling > 0 ? Math.round(usedCeiling) : undefined
  if (ceiling !== undefined && promptSum > ceiling) {
    const targetPrompt = ceiling > outputTokens ? ceiling - outputTokens : ceiling
    const scaled = scalePromptBuckets(inputTokens, cacheReadTokens, cacheWriteTokens, targetPrompt)
    inputTokens = scaled.inputTokens
    cacheReadTokens = scaled.cacheReadTokens
    cacheWriteTokens = scaled.cacheWriteTokens
  }
  // DSH turn-usage validation requires reasoningTokens <= outputTokens and exact totalTokens.
  if (reasoningTokens > outputTokens) reasoningTokens = outputTokens
  const totalTokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens
  return {
    type: 'usage',
    usage: {
      inputTokens,
      outputTokens,
      totalTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens,
    },
  }
}
