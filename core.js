'use strict'

/**
 * dsh-meta-plugin — 纯逻辑核心（无运行时依赖，可独立单元测试）。
 *
 * 职责：从会话事件提取文本、维护滑动窗口、启发式信号检测、
 *       LLM 输出（JSON）解析与规格校验。
 * 约定：这里不触碰任何 Cordis/DSH 运行时对象，只处理标量与普通 JSON。
 */

// ── 文本提取 ────────────────────────────────────────────────────────────────

/** 从 ContentBlock[] 中取出全部 text 块文本。 */
function blocksToText(blocks) {
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter((b) => b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
}

/**
 * 从一条会话事件中提取对话文本。
 * @param {object} event 一条 SessionEvent（仅读取标量字段）
 * @returns {{role:'user'|'assistant', text:string}|null}
 *   - user/message：返回用户消息文本（跳过 source.kind === 'plugin' 的注入消息，防止死循环）
 *   - assistant/message：返回助手消息文本
 *   - 其他类型或无可提取文本：null
 */
function extractEventText(event) {
  if (!event || typeof event !== 'object') return null
  const data = event.data
  if (!data || typeof data !== 'object') return null
  switch (event.type) {
    case 'user/message': {
      if (data.source && data.source.kind === 'plugin') return null
      const text = blocksToText(data.content).trim()
      return text ? { role: 'user', text } : null
    }
    case 'assistant/message': {
      const message = data.message
      if (!message || typeof message !== 'object') return null
      const text = blocksToText(message.content).trim()
      return text ? { role: 'assistant', text } : null
    }
    default:
      return null
  }
}

/**
 * 从一条会话事件中提取"AI 调用了哪个工具"（进化经验：工具使用频率）。
 * @param {object} event 一条 SessionEvent
 * @returns {{role:'tool', name:string}|null}
 *   - tool/call：返回工具名（不携带 arguments，避免大载荷）
 *   - 其他类型：null
 */
function extractToolCall(event) {
  if (!event || typeof event !== 'object') return null
  if (event.type !== 'tool/call') return null
  const data = event.data
  if (!data || typeof data !== 'object') return null
  const name = typeof data.name === 'string' ? data.name.trim() : ''
  if (!name) return null
  return { role: 'tool', name }
}

/** 窗口内是否出现"同一工具被高频反复调用"的能力缺口信号。 */
function hasToolRepeatPattern(toolNames, threshold) {
  if (!Array.isArray(toolNames) || toolNames.length < threshold) return false
  const counts = new Map()
  for (const name of toolNames) counts.set(name, (counts.get(name) || 0) + 1)
  for (const count of counts.values()) if (count >= threshold) return true
  return false
}

// ── 滑动窗口 ────────────────────────────────────────────────────────────────

/** 向窗口推入一条记录，保留最近 max 条。返回新数组（不修改入参）。 */
function pushWindow(window, entry, max) {
  const next = window ? window.concat([entry]) : [entry]
  return next.length > max ? next.slice(next.length - max) : next
}

// ── 启发式信号 ──────────────────────────────────────────────────────────────

/** 显式"请做成插件/工具/自动化"信号。注意：中文关键词不能用 `\b`（CJK 无单词边界）。 */
const EXPLICIT_PATTERNS = [
  /插件/,
  /\bplugin\b/i,
  /做成工具/,
  /写个插件/,
  /写一个插件/,
  /做个插件/,
  /自动化/,
  /自动完成/,
  /以后都/,
  /每次都/,
  /每次都要/,
  /重复(的)?(操作|工作|劳动)/,
  /\bautomate\b/i,
  /\brecurring\b/i,
  /\brepetitive\b/i,
  /\bmake this a tool\b/i,
  /\bturn this into a (tool|plugin)\b/i,
  /\bcreate a plugin\b/i,
  /\bplugin for\b/i,
]

/** 用户文本中是否出现显式"插件化"信号。 */
function hasExplicitSignal(text) {
  if (typeof text !== 'string' || !text) return false
  return EXPLICIT_PATTERNS.some((re) => re.test(text))
}

/** 文本归一化：小写、非字母数字/汉字折叠为空格。 */
function normalizeText(s) {
  return String(s)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

/** 词袋 Jaccard 相似度（0~1）。 */
function similarity(a, b) {
  const sa = new Set(normalizeText(a).split(/\s+/).filter(Boolean))
  const sb = new Set(normalizeText(b).split(/\s+/).filter(Boolean))
  if (!sa.size || !sb.size) return 0
  let inter = 0
  for (const w of sa) if (sb.has(w)) inter += 1
  return inter / (sa.size + sb.size - inter)
}

/**
 * 重复模式检测：最新一条用户消息与窗口内更早的用户消息相似（≥ minSimilarity）
 * 的次数达到 repeatCalls 次（含自身）即认为存在重复任务模式。
 * @returns {boolean}
 */
function hasRepeatPattern(window, repeatCalls, minSimilarity = 0.55) {
  const users = (window || []).filter((e) => e && e.role === 'user').map((e) => e.text)
  if (users.length < repeatCalls) return false
  const latest = users[users.length - 1]
  let similar = 0
  for (let i = 0; i < users.length; i += 1) {
    if (i === users.length - 1) { similar += 1; continue }
    if (similarity(users[i], latest) >= minSimilarity) similar += 1
  }
  return similar >= repeatCalls
}

// ── 用户确认 / 拒绝 ─────────────────────────────────────────────────────────
// 注意：`\b` 单词边界只对 ASCII 有效，中文词后加 `\b` 会永远不匹配（CJK 字符
// 两侧没有单词边界）。中文确认词用 `(?=$|[\s,，。!！?？；;])` 收尾，英文保留 `\b`。

const CONFIRM_PATTERNS = [
  /^(好|好的|可以|行|同意|确认|嗯|批准|创建吧|做吧)(?=$|[\s,，。!！?？；;])/i,
  /^(ok|yes|y|sure|go ahead)\b/i,
  /^好[的呀]?[,，]?/,
  /确认创建/,
  /同意/,
  /就这么办/,
  // 动词组宽松匹配（"制作并安装""创建一下"等开头即确认；"不…"由拒绝词表先拦）
  /^(创建|制作|安装|装上|做吧|建吧)/,
  /^(要|要的|要制作|要创建|要安装)/,
]
const REJECT_PATTERNS = [
  /^(不|别|算了|不要|拒绝|不用)(?=$|[\s,，。!！?？；;])/i,
  /^(no|nope|cancel)\b/i,
  /^不[要了行]?[,，]?/,
  /不需要/,
  /别创建/,
  /^(不制作|不创建|不安装|跳过|算了)(?=$|[\s,，。!！?？；;])/,
]

/** 用户回复是否构成对"待确认插件创建"的确认。 */
function isConfirmReply(text) {
  const t = String(text || '').trim()
  if (!t) return false
  if (REJECT_PATTERNS.some((re) => re.test(t))) return false
  return CONFIRM_PATTERNS.some((re) => re.test(t))
}

/** 用户回复是否明确拒绝。 */
function isRejectReply(text) {
  return REJECT_PATTERNS.some((re) => re.test(String(text || '').trim()))
}

// ── LLM 输出解析 ────────────────────────────────────────────────────────────

/**
 * 从模型文本中提取第一个 JSON 对象（支持 ```json 代码块）。
 * 用"花括号平衡扫描"定位对象边界：正确跳过字符串字面量（含转义）内部的
 * 花括号，避免 codeHost 等字段值里的 `{}` 干扰 lastIndexOf 式截断。
 */
function extractJsonObject(text) {
  if (typeof text !== 'string') return null
  const candidates = []
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/)
  if (fenced) candidates.push(fenced[1])
  candidates.push(text)
  for (const candidate of candidates) {
    const trimmed = candidate.trim()
    const start = trimmed.indexOf('{')
    if (start < 0) continue
    let depth = 0
    let inStr = false
    let esc = false
    for (let i = start; i < trimmed.length; i += 1) {
      const ch = trimmed[i]
      if (inStr) {
        if (esc) esc = false
        else if (ch === '\\') esc = true
        else if (ch === '"') inStr = false
        continue
      }
      if (ch === '"') inStr = true
      else if (ch === '{') depth += 1
      else if (ch === '}') {
        depth -= 1
        if (depth === 0) {
          try {
            return JSON.parse(trimmed.slice(start, i + 1))
          } catch {
            break // 该候选不完整/非法，尝试下一个
          }
        }
      }
    }
  }
  return null
}

/** 3–6 个小写英文字母前缀。 */
const ID_PREFIX_RE = /^[a-z]{3,6}$/

/**
 * 把 LLM 输出解析并校验为插件规格。
 * @returns {null|{verdict:'create', confidence:number, name:string, purpose:string,
 *                 idPrefix:string, codeHost:string, codeClient?:string,
 *                 toolName?:string, trigger?:string}}
 */
function parseVerdict(text) {
  const obj = extractJsonObject(text)
  if (!obj || typeof obj !== 'object') return null
  if (obj.verdict !== 'create') {
    return { verdict: 'skip', confidence: typeof obj.confidence === 'number' ? obj.confidence : 0, reason: String(obj.reason || '') }
  }
  const name = typeof obj.name === 'string' ? obj.name.trim() : ''
  const purpose = typeof obj.purpose === 'string' ? obj.purpose.trim() : ''
  const idPrefix = typeof obj.idPrefix === 'string' ? obj.idPrefix.trim() : ''
  const codeHost = typeof obj.codeHost === 'string' ? obj.codeHost.trim() : ''
  const codeClient = typeof obj.codeClient === 'string' && obj.codeClient.trim() ? obj.codeClient.trim() : undefined
  const toolName = typeof obj.toolName === 'string' && obj.toolName.trim() ? obj.toolName.trim() : undefined
  const trigger = typeof obj.trigger === 'string' && obj.trigger.trim() ? obj.trigger.trim() : undefined
  const confidence = typeof obj.confidence === 'number' ? obj.confidence : 0
  if (!name || !purpose || !idPrefix || !codeHost) return null
  if (!ID_PREFIX_RE.test(idPrefix)) return null
  return { verdict: 'create', confidence, name, purpose, idPrefix, codeHost, codeClient, toolName, trigger }
}

/** 截断长文本（按字符）。 */
function truncate(text, maxChars) {
  const s = String(text || '')
  return s.length > maxChars ? s.slice(0, maxChars) + '…' : s
}

// ── 轻量检索（Hermes"动态图书馆"式 top-k 注入；无向量库，关键词 BM25）──────

/**
 * 分词：英文单词/数字/下划线 + 中文字符 2-gram（bigram）。
 * 中文无空格分词，2-gram 是零依赖下检索效果与成本的最佳折中。
 */
function tokenize(text) {
  const s = String(text || '').toLowerCase()
  const tokens = []
  for (const m of s.matchAll(/[a-z0-9_]+/g)) tokens.push(m[0])
  const cjk = s.replace(/[^\u4e00-\u9fff]/g, '')
  for (let i = 0; i < cjk.length - 1; i += 1) tokens.push(cjk.slice(i, i + 2))
  return tokens
}

/**
 * BM25 简化版检索：按 query 与文档的 token 相关性打分，返回最相关的 topK 个文档。
 * @param {string} query 检索查询（通常为最近对话/任务文本）
 * @param {Array} docs 候选文档（技能/经验条目等）
 * @param {object} [opts] { topK, getText(doc)->string, k1, b }
 * @returns {Array} 排序后的文档子集（原始引用，不修改原数组）
 */
function retrieve(query, docs, opts = {}) {
  const { topK = 5, getText = (d) => String(d), k1 = 1.5, b = 0.75 } = opts
  if (!Array.isArray(docs) || docs.length === 0) return []
  const n = docs.length
  const qTokens = tokenize(query)
  if (qTokens.length === 0) return docs.slice(0, topK)
  const docTokens = docs.map((d) => tokenize(getText(d)))
  // 文档频率（IDF）
  const df = new Map()
  for (const toks of docTokens) {
    for (const t of new Set(toks)) df.set(t, (df.get(t) || 0) + 1)
  }
  const idf = (t) => Math.log(1 + (n - (df.get(t) || 0) + 0.5) / ((df.get(t) || 0) + 0.5))
  // 平均长度（BM25 长度归一）
  const avgLen = docTokens.reduce((a, t) => a + t.length, 0) / n || 1
  const scored = docs.map((doc, i) => {
    const toks = docTokens[i]
    const tf = new Map()
    for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1)
    const len = toks.length
    let score = 0
    for (const t of new Set(qTokens)) {
      const f = tf.get(t) || 0
      if (!f) continue
      score += idf(t) * ((f * (k1 + 1)) / (f + k1 * (1 - b + b * (len / avgLen))))
    }
    return { doc, score }
  })
  scored.sort((a, b) => b.score - a.score)
  return scored.slice(0, Math.max(0, topK)).map((s) => s.doc)
}

module.exports = {
  blocksToText,
  extractEventText,
  extractToolCall,
  hasToolRepeatPattern,
  pushWindow,
  hasExplicitSignal,
  normalizeText,
  similarity,
  hasRepeatPattern,
  isConfirmReply,
  isRejectReply,
  extractJsonObject,
  parseVerdict,
  truncate,
  tokenize,
  retrieve,
  ID_PREFIX_RE,
}
