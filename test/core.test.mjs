import { createRequire } from 'node:module'
import test from 'node:test'
import assert from 'node:assert/strict'

const require = createRequire(import.meta.url)
const core = require('../core.js')

test('extractEventText: user message', () => {
  const entry = core.extractEventText({
    type: 'user/message',
    data: { content: [{ type: 'text', text: '把每天的报告做成自动化' }], source: { kind: 'human' } },
  })
  assert.deepEqual(entry, { role: 'user', text: '把每天的报告做成自动化' })
})

test('extractEventText: skips plugin-injected messages (anti-loop)', () => {
  const entry = core.extractEventText({
    type: 'user/message',
    data: { content: [{ type: 'text', text: 'anything' }], source: { kind: 'plugin', plugin: 'dsh-meta-plugin' } },
  })
  assert.equal(entry, null)
})

test('extractEventText: assistant message content', () => {
  const entry = core.extractEventText({
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '好的，我做了' }] } },
  })
  assert.deepEqual(entry, { role: 'assistant', text: '好的，我做了' })
})

test('extractEventText: ignores tool events and empty content', () => {
  assert.equal(core.extractEventText({ type: 'tool/call', data: { name: 'x' } }), null)
  assert.equal(core.extractEventText({ type: 'user/message', data: { content: [] } }), null)
  assert.equal(core.extractEventText(null), null)
})

test('extractToolCall: tool/call yields tool name', () => {
  assert.deepEqual(core.extractToolCall({ type: 'tool/call', data: { name: 'pwsh', arguments: '{}' } }), { role: 'tool', name: 'pwsh' })
  assert.equal(core.extractToolCall({ type: 'user/message', data: { content: [] } }), null)
  assert.equal(core.extractToolCall({ type: 'tool/call', data: { name: '' } }), null)
  assert.equal(core.extractToolCall(null), null)
})

test('hasToolRepeatPattern detects high-frequency tool usage', () => {
  assert.equal(core.hasToolRepeatPattern(['read', 'read', 'read', 'read', 'write'], 4), true)
  assert.equal(core.hasToolRepeatPattern(['read', 'write', 'read', 'write'], 4), false)
  assert.equal(core.hasToolRepeatPattern(['read', 'read'], 4), false)
  assert.equal(core.hasToolRepeatPattern([], 4), false)
})

test('pushWindow keeps latest N', () => {
  let w = []
  for (let i = 0; i < 5; i += 1) w = core.pushWindow(w, { role: 'user', text: `m${i}` }, 3)
  assert.equal(w.length, 3)
  assert.deepEqual(w.map((e) => e.text), ['m2', 'm3', 'm4'])
})

test('hasExplicitSignal', () => {
  assert.equal(core.hasExplicitSignal('帮我写个插件处理日志'), true)
  assert.equal(core.hasExplicitSignal('以后都帮我查插件列表'), true)
  assert.equal(core.hasExplicitSignal('帮我查插件列表'), true)
  assert.equal(core.hasExplicitSignal('把这个做成工具'), true)
  assert.equal(core.hasExplicitSignal('以后都帮我自动汇总'), true)
  assert.equal(core.hasExplicitSignal('please automate this'), true)
  assert.equal(core.hasExplicitSignal('帮我查一下天气'), false)
  assert.equal(core.hasExplicitSignal(''), false)
})

test('hasRepeatPattern detects repeated similar user requests', () => {
  const window = [
    { role: 'user', text: '把 assets 目录下所有 md 文件转成 txt' },
    { role: 'assistant', text: '好的，已完成' },
    { role: 'user', text: '把 reports 目录下所有 md 文件转成 txt' },
    { role: 'assistant', text: '好的，已完成' },
    { role: 'user', text: '把 docs 目录下所有 md 文件转成 txt' },
  ]
  assert.equal(core.hasRepeatPattern(window, 3), true)
  assert.equal(core.hasRepeatPattern(window, 4), false)
})

test('isConfirmReply / isRejectReply', () => {
  // 中文确认词（\b 边界 bug 回归：\b 对中文无效）
  assert.equal(core.isConfirmReply('好'), true)
  assert.equal(core.isConfirmReply('可以'), true)
  assert.equal(core.isConfirmReply('行'), true)
  assert.equal(core.isConfirmReply('同意'), true)
  assert.equal(core.isConfirmReply('确认'), true)
  assert.equal(core.isConfirmReply('批准'), true)
  assert.equal(core.isConfirmReply('好的，创建吧'), true)
  assert.equal(core.isConfirmReply('yes'), true)
  assert.equal(core.isConfirmReply('创建'), true)
  assert.equal(core.isConfirmReply('制作并安装'), true)
  assert.equal(core.isConfirmReply('安装'), true)
  assert.equal(core.isConfirmReply('不用了'), false)
  assert.equal(core.isConfirmReply('不行'), false)
  assert.equal(core.isConfirmReply('不可以'), false)
  // 中文拒绝词
  assert.equal(core.isRejectReply('不用了'), true)
  assert.equal(core.isRejectReply('不'), true)
  assert.equal(core.isRejectReply('不要'), true)
  assert.equal(core.isRejectReply('算了'), true)
  assert.equal(core.isRejectReply('不制作'), true)
  assert.equal(core.isRejectReply('跳过'), true)
  assert.equal(core.isRejectReply('no'), true)
  assert.equal(core.isRejectReply('好'), false)
})

test('extractJsonObject handles fenced and bare JSON', () => {
  const fenced = '```json\n{"a":1}\n```'
  assert.deepEqual(core.extractJsonObject(fenced), { a: 1 })
  const bare = '前缀 {"b": 2} 后缀'
  assert.deepEqual(core.extractJsonObject(bare), { b: 2 })
  assert.equal(core.extractJsonObject('没有json'), null)
})

test('extractJsonObject: brace-balanced scan survives braces inside string values', () => {
  // codeHost 函数体含大量花括号，且后面还有字段
  const json = '{"verdict":"create","codeHost":"return { apply(ctx) { ctx.on(\\"a\\", () => {}) } }","codeClient":"return { apply(ctx) {} }"}'
  const parsed = core.extractJsonObject(json)
  assert.equal(parsed.verdict, 'create')
  assert.ok(parsed.codeHost.includes('apply(ctx)'))
  assert.equal(parsed.codeClient, 'return { apply(ctx) {} }')
  // JSON 之后跟含花括号的说明文本也不受影响
  const withTail = json + ' 说明：这很复杂 } 结尾'
  assert.equal(core.extractJsonObject(withTail).verdict, 'create')
  // 转义引号内的花括号不算结构（用 JSON.stringify 构造，避免手写转义歧义）
  const escapedObj = { s: 'a"}{"b"', n: 2 }
  const escaped = core.extractJsonObject(JSON.stringify(escapedObj))
  assert.deepEqual(escaped, escapedObj)
})

test('parseVerdict: valid create spec', () => {
  const v = core.parseVerdict(JSON.stringify({
    verdict: 'create',
    confidence: 0.9,
    name: '批量转码器',
    purpose: '把 md 批量转 txt',
    idPrefix: 'conv',
    codeHost: 'return { apply(ctx) {} }',
  }))
  assert.equal(v.verdict, 'create')
  assert.equal(v.idPrefix, 'conv')
  assert.equal(v.codeClient, undefined)
  assert.equal(v.toolName, undefined)
})

test('parseVerdict: carries toolName and trigger', () => {
  const v = core.parseVerdict(JSON.stringify({
    verdict: 'create',
    confidence: 0.9,
    name: '批量转码器',
    purpose: '把 md 批量转 txt',
    idPrefix: 'conv',
    toolName: 'batch_convert_md_txt',
    trigger: '用户要求批量转换文档格式时',
    codeHost: 'return { apply(ctx) {} }',
  }))
  assert.equal(v.toolName, 'batch_convert_md_txt')
  assert.equal(v.trigger, '用户要求批量转换文档格式时')
})

test('parseVerdict: rejects invalid idPrefix / missing codeHost', () => {
  assert.equal(core.parseVerdict(JSON.stringify({ verdict: 'create', confidence: 1, name: 'x', purpose: 'y', idPrefix: 'TOO_LONG', codeHost: 'x' })), null)
  assert.equal(core.parseVerdict(JSON.stringify({ verdict: 'create', confidence: 1, name: 'x', purpose: 'y', idPrefix: 'abc' })), null)
})

test('parseVerdict: skip verdict', () => {
  const v = core.parseVerdict(JSON.stringify({ verdict: 'skip', confidence: 0.2, reason: '一次性' }))
  assert.equal(v.verdict, 'skip')
})

test('truncate', () => {
  assert.equal(core.truncate('abcdef', 3), 'abc…')
  assert.equal(core.truncate('ab', 5), 'ab')
})

test('tokenize: english words + chinese bigrams', () => {
  const tokens = core.tokenize('批量转换文件 convert files')
  assert.ok(tokens.includes('convert'))
  assert.ok(tokens.includes('files'))
  assert.ok(tokens.includes('批量')) // 中文 2-gram
  assert.ok(tokens.includes('量转'))
  assert.ok(tokens.includes('转换'))
  assert.ok(tokens.includes('换文'))
})

test('retrieve: ranks relevant docs first (BM25 style)', () => {
  const docs = [
    { id: 'a', text: '把 md 文件批量转换成 txt 格式' },
    { id: 'b', text: '查询天气并生成穿衣建议' },
    { id: 'c', text: '批量重命名图片文件' },
  ]
  const hits = core.retrieve('批量转换文件', docs, { topK: 2, getText: (d) => d.text })
  assert.equal(hits.length, 2)
  assert.equal(hits[0].id, 'a')
})

test('retrieve: fallback on empty query / empty docs', () => {
  const docs = [{ id: 'x', text: '任意内容' }]
  assert.equal(core.retrieve('', docs, { topK: 5 }).length, 1)
  assert.deepEqual(core.retrieve('anything', [], { topK: 5 }), [])
})

test('retrieve: topK truncation and relevance threshold effect', () => {
  const docs = [
    { id: '1', text: '批量转换 md 为 txt' },
    { id: '2', text: '批量转换 csv 为 json' },
    { id: '3', text: '绘制折线图' },
  ]
  const hits = core.retrieve('批量转换文档格式', docs, { topK: 1, getText: (d) => d.text })
  assert.equal(hits.length, 1)
  assert.ok(hits[0].id === '1' || hits[0].id === '2')
})
