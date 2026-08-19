import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'

const require = createRequire(import.meta.url)
const store = require('../store.js')

test('store: save / list / remove skills', () => {
  const skill = {
    id: 'conv-test123',
    name: '批量转码器',
    purpose: 'md 批量转 txt',
    idPrefix: 'conv',
    toolName: 'batch_convert',
    codeHost: 'return { apply(ctx) {} }',
    createdAt: Date.now(),
    lastUsedAt: null,
  }
  store.saveSkill(skill)
  const listed = store.listSkills().filter((s) => s.id === skill.id)
  assert.equal(listed.length, 1)
  assert.equal(listed[0].toolName, 'batch_convert')
  assert.equal(store.removeSkill(skill.id), true)
  assert.equal(store.listSkills().filter((s) => s.id === skill.id).length, 0)
})

test('store: append / load experience (last N)', () => {
  for (let i = 0; i < 5; i += 1) store.appendExperience({ time: i, summary: `exp-${i}` })
  const loaded = store.loadExperience(3)
  assert.equal(loaded.length, 3)
  assert.deepEqual(loaded.map((e) => e.summary), ['exp-2', 'exp-3', 'exp-4'])
})

test.after(() => {
  // 清理测试产物
  try {
    const dir = store.EVOLVED_DIR
    if (fs.existsSync(dir)) {
      for (const f of fs.readdirSync(dir)) {
        if (f === 'experience.jsonl') continue
        fs.unlinkSync(path.join(dir, f))
      }
    }
  } catch { /* ignore */ }
})
