'use strict'

/**
 * dsh-meta-plugin —— 持久技能库（程序记忆）与经验日志（情景记忆）。
 *
 * 目录布局（相对本文件所在目录，即 profile 插件目录下）：
 *   evolved/             进化出的能力定义（每个 .json 一个技能）
 *   evolved/experience.jsonl   经验日志（每个任务片段/反思一行）
 *
 * 纯 Node 实现：静态插件运行在真实 Node 环境，直接使用 node:fs。
 */

const fs = require('node:fs')
const path = require('node:path')

const EVOLVED_DIR = path.join(__dirname, 'evolved')
const EXPERIENCE_FILE = path.join(EVOLVED_DIR, 'experience.jsonl')

function ensureDir() {
  fs.mkdirSync(EVOLVED_DIR, { recursive: true })
}

/** 列出技能库全部技能（带文件名）。损坏条目静默跳过。 */
function listSkills() {
  ensureDir()
  const out = []
  let names
  try {
    names = fs.readdirSync(EVOLVED_DIR)
  } catch {
    return out
  }
  for (const f of names) {
    if (!f.endsWith('.json')) continue
    try {
      const data = JSON.parse(fs.readFileSync(path.join(EVOLVED_DIR, f), 'utf8'))
      if (data && typeof data === 'object' && typeof data.id === 'string' && data.id) {
        out.push({ file: f, ...data })
      }
    } catch {
      /* 跳过损坏条目 */
    }
  }
  return out
}

/** 保存/更新一个技能定义。返回写入的文件名。 */
function saveSkill(skill) {
  ensureDir()
  const file = path.join(EVOLVED_DIR, `${skill.id}.json`)
  fs.writeFileSync(file, JSON.stringify(skill, null, 2), 'utf8')
  return file
}

/** 按 id 删除技能定义。返回是否删除成功。 */
function removeSkill(id) {
  ensureDir()
  const file = path.join(EVOLVED_DIR, `${id}.json`)
  try {
    if (fs.existsSync(file)) {
      fs.unlinkSync(file)
      return true
    }
  } catch {
    /* ignore */
  }
  return false
}

/** 追加一条经验（JSONL 一行）。 */
function appendExperience(entry) {
  ensureDir()
  try {
    fs.appendFileSync(EXPERIENCE_FILE, JSON.stringify(entry) + '\n', 'utf8')
  } catch {
    /* 经验写入失败不致命 */
  }
}

/** 读取最近 limit 条经验。损坏行静默跳过。 */
function loadExperience(limit = 50) {
  ensureDir()
  if (!fs.existsSync(EXPERIENCE_FILE)) return []
  let lines
  try {
    lines = fs.readFileSync(EXPERIENCE_FILE, 'utf8').split('\n').filter(Boolean)
  } catch {
    return []
  }
  return lines
    .slice(-Math.max(1, limit))
    .map((line) => {
      try {
        return JSON.parse(line)
      } catch {
        return null
      }
    })
    .filter(Boolean)
}

module.exports = {
  EVOLVED_DIR,
  EXPERIENCE_FILE,
  listSkills,
  saveSkill,
  removeSkill,
  appendExperience,
  loadExperience,
}
