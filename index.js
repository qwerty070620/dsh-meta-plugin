'use strict'

/**
 * dsh-meta-plugin —— Hermes 式进化引擎（元插件）。
 *
 * 它不是"任务重复了才造插件"，而是像 Hermes Agent 那样让 AI 自我进化：
 *   1. 经验积累：监听 `session/event`，记录每会话的对话文本与 AI 的
 *      工具调用足迹（哪些工具被反复使用、任务如何完成）；
 *   2. 能力缺口识别：启发式（显式请求 / 重复任务 / 同一工具高频调用）
 *      命中后，用 `ctx.llm.stream` 反思——"AI 缺什么能力？把哪类反复
 *      劳动沉淀成一个新工具最划算？"；
 *   3. 能力设计：模型输出结构化插件规格（含 toolName / code.host，
 *      优先用 harness.defineTool 注册模型工具）；
 *   4. 用户确认：弹出 GUI 确认框（userQuestions），同意后才制作；
 *   5. 制作并安装：`dynamicCordisRunner.define/run` 定义并运行动态插件，
 *      注册的新工具在下一个模型步骤即可用 —— AI 完成一次进化。
 *
 * 平台：Host（静态插件，随 web profile 的 cordis.patch.yml 加载）。
 * 模块：CommonJS（profile 目录无 type:module）。运行在真实 Node 环境（非沙箱）。
 */

// 惰性加载 dsh-llm（ESM 包）。切勿在模块顶层用 require() 同步加载：
// dsh 的 loader 用 Promise.allSettled 并行挂载插件树，同步 require ESM 会与
// dsh-llm 自身的异步 import 竞争，触发 Node.js 24 的
// ERR_INTERNAL_ASSERTION（Unexpected module status 0），导致整个服务启动失败。
let _dshLlmPromise = null
function getDshLlm() {
  if (!_dshLlmPromise) _dshLlmPromise = import('@deepseek-ai/dsh-llm')
  return _dshLlmPromise
}

const {
  extractEventText,
  extractToolCall,
  hasToolRepeatPattern,
  pushWindow,
  hasExplicitSignal,
  hasRepeatPattern,
  isConfirmReply,
  isRejectReply,
  parseVerdict,
  retrieve,
  truncate,
} = require('./core')
const store = require('./store')

const PLUGIN_ID = 'dsh-meta-plugin'
const DEFAULT_CONFIG = {
  enabled: true,
  mode: 'confirm', // 'confirm' 弹窗确认后制作 | 'ask' 消息询问后制作 | 'auto' 自主制作 | 'off' 只观察不动作
  provider: 'deepseek-official',
  model: 'deepseek-v4-flash',
  cooldownMs: 10 * 60 * 1000, // 同一会话两次评估的最小间隔
  maxPluginsPerSession: 3, // 同一会话最多自动创建的插件数
  maxMessagesWindow: 16, // 送入评估的最近消息条数
  toolWindowSize: 40, // 工具调用足迹窗口（最近 N 次工具调用）
  repeatCalls: 3, // 相似用户请求达到该次数视为重复模式
  toolRepeatThreshold: 4, // 同一工具被高频调用达到该次数视为能力缺口信号
  confidenceThreshold: 0.75, // create 判定所需的最低置信度
  maxOutputTokens: 3000, // 评估输出预算（deepseek 是 reasoning 模型，思维链会吃掉一部分预算）
  notifyInChat: true, // 是否把创建结果注入会话
  // ── v3 进化引擎（Hermes 对齐）──
  skillPersistence: true, // 技能库持久化：进化出的能力写入 evolved/，重启后恢复
  restoreOnSession: true, // 新会话创建时自动恢复技能库（AI 带着既有能力）
  experienceWindow: 20, // 反思时注入的经验日志条数（情景记忆）
  staleDays: 30, // 技能超过该天数未使用视为老化，提示清理
  draftActivations: 3, // 新技能为 draft，被调用达到该次数转为 active（Hermes 激活制）
  reviewOnTurnEnd: false, // 可选：turn/end 时也做异步评审（Hermes 慢循环；默认关以省成本）
  skillRetrieveTopK: 5, // 反思时按相关性注入的技能库条目数（Hermes 动态图书馆）
  experienceRetrieveTopK: 5, // 反思时按相关性注入的经验日志条数
  debug: false, // 诊断模式：把每个评估环节（拦截原因/评估结果）注入会话，便于排查
}

/**
 * 系统提示：告诉 LLM 它是一名"进化判断器"（Hermes 式）。
 * 输入：最近对话 + AI 的工具调用足迹 + 现有能力清单。
 * 任务：反思 AI 缺什么能力、把哪类反复劳动沉淀成一个新工具最划算。
 */
function buildSystemPrompt() {
  return [
    '你运行在 DeepSeek Harness 的 Cordis 动态插件系统里，是一名"进化判断器"。',
    '你的任务：基于一段人机对话和 AI 的执行足迹，反思【AI 助手是否缺一个能力】，以及把哪类反复出现的劳动沉淀成一个新工具最划算。',
    '这不是给用户造业务插件，而是让 AI 自我进化：一旦判断通过，系统会生成一个新插件，其中优先用 harness.defineTool 注册一个【模型工具】，AI 在下一个对话步骤就能直接调用它。',
    '',
    '值得进化（verdict: "create"）的信号：',
    '- AI 反复用同一工具/同一串多步操作完成同一类事（如连续多次 read+write 批量改文件、反复跑同一组命令）；',
    '- 用户明确要求"做成插件/工具/自动化/以后每次都自动做"；',
    '- 用户的同一类请求反复出现（格式转换、批量处理、固定步骤、模板生成）；',
    '- AI 在对话中表达受限（"没有工具/没法直接做/每次都要手动"）；',
    '- 某个单一能力能显著减少后续每轮对话的工具步骤。',
    '',
    '不值得进化（verdict: "skip"）的信号：',
    '- 一次性/探索性问题；现有工具已能一步高效完成；',
    '- 对话上下文不足以确定需求；需要外部凭据/安装/网络权限的复杂集成（除非需求非常明确）；',
    '- 现有能力清单里已有等价工具（去重！）；',
    '- 任务反复失败且原因不明——失败回合不沉淀为技能（Hermes 原则：别把错误流程固化）；',
    '- 用户正在探索/试错阶段，需求还没稳定成型。',
    '',
    '如果【已进化的能力库】或【现有模型工具】里已有同类能力：',
    '- 优先输出 verdict: "skip"（避免重复进化、技能膨胀）；',
    '- 除非确有必要升级，才在 reason 中说明"应更新既有技能 X 而非新建"。',
    '',
    '你必须在 codeHost 里提供可直接运行的插件代码。约束（违反即失败）：',
    '- codeHost 是普通 JavaScript"函数体"字符串（会被包进 async 函数在受限沙箱执行），必须 return 一个 Cordis 插件：',
    '  return { apply(ctx) { ... } }  或  return { inject: ["服务名", ...], apply(ctx) { ... } }',
    '- 禁止 import / require / TypeScript / JSX / 装饰器；禁止全局 fetch / setTimeout / setInterval / process / Buffer；',
    '- 首选注册模型工具（这是"进化"的核心交付）：harness 是沙箱内置全局，用法如下：',
    '  const tool = harness.defineTool({',
    '    name: "新工具名_snake_case",',
    '    description: "何时调用、做什么、返回什么（给模型的说明）",',
    '    parameters: { type: "object", properties: { 参数: { type: "string", description: "..." } }, required: ["参数"] },',
    '    output: {',
    '      schema: { type: "object", properties: { ok: { type: "boolean" } } },',
    '      render(args, value) { return [{ type: "text", text: JSON.stringify(value) }] },',
    '    },',
    '    async execute(args, exec) { /* 用 ctx.get("fs")/("bash")/("pwsh")/("web") 等实现 */ return { ok: true, ... } },',
    '  })',
    '  const dispose = harness.registerTool(tool)',
    '  ctx.effect(() => dispose)',
    '- 需要文件/命令/网络时声明服务：inject: ["fs"] 后直接 ctx.fs，或 ctx.get("fs") 并处理 undefined（可用：fs、bash（仅非 Windows）、pwsh（仅 Windows）、web、subprocess、sessions、agents、llm、timer、tools）；',
    '- 监听事件用 ctx.on("事件名", 监听器)（生命周期自动清理）；',
    '- 代码要短小（尽量 < 120 行）、单文件、无外部依赖，只实现这一个能力。',
    '',
    '输出格式（严格 JSON，不要输出其他文字）：',
    '{',
    '  "verdict": "create" 或 "skip",',
    '  "confidence": 0 到 1 的数值,',
    '  "reason": "一句话理由",',
    '  "name": "能力插件简短名称（中文可）",',
    '  "purpose": "一句话用途描述",',
    '  "idPrefix": "3-6个小写英文字母",',
    '  "toolName": "要注册的模型工具名（snake_case，纯服务插件可为 null）",',
    '  "trigger": "AI 在什么情况下调用它（一句话）",',
    '  "codeHost": "插件代码函数体字符串（verdict=create 时必须提供）",',
    '  "codeClient": null 或 "可选的客户端 UI 代码函数体"',
    '}',
  ].join('\n')
}

/** 汇总 AI 当前可见的能力（模型工具），供进化判断去重参考。 */
function summarizeCapabilities(ctx) {
  try {
    const tools = ctx.get('tools')
    const schemas = tools && typeof tools.schemas === 'function' ? tools.schemas() : []
    if (!Array.isArray(schemas) || schemas.length === 0) return '（无法读取）'
    return schemas
      .map((s) => `- ${s.name}: ${truncate(s.description || '', 120)}`)
      .join('\n')
  } catch {
    return '（读取失败）'
  }
}

/** 汇总某个 agent 会话现有的动态插件（供 LLM 去重参考）。 */
function summarizeExistingPlugins(runner, agent) {
  try {
    const plugins = runner.listPlugins ? runner.listPlugins(agent) : []
    if (!Array.isArray(plugins) || plugins.length === 0) return '（无）'
    return plugins
      .map((p) => {
        const names = Array.isArray(p.packages) && p.packages.length
          ? p.packages.map((k) => `${k.name}（${k.purpose}）`).join('；')
          : p.name || p.pluginId
        return `- ${p.pluginId}: ${names}`
      })
      .join('\n')
  } catch {
    return '（读取失败）'
  }
}

/** 把一段文本注入会话，让 AI 在下一轮看到（插件注入的消息会被自己跳过）。 */
async function injectMessage(agent, text) {
  if (!agent || typeof agent.inject !== 'function') return
  try {
    const { createUserMessage } = await getDshLlm()
    agent.inject(createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'plugin', plugin: PLUGIN_ID },
    }))
  } catch (err) {
    // 注入失败不致命
  }
}

module.exports = function metaPlugin(ctx, rawConfig = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...(rawConfig && typeof rawConfig === 'object' ? rawConfig : {}) }
  if (cfg.enabled === false) return

  // 服务在每次使用时动态获取（ctx.get），不要在此缓存：
  // loader 并行挂载条目，apply 时服务可能尚未就绪；动态获取 + patch 的
  // inject 声明（等服务就绪才 apply）双保险，保证晚到的服务也能工作。
  function services() {
    return {
      llm: ctx.get('llm'),
      agents: ctx.get('agents'),
      runner: ctx.get('dynamicCordisRunner'),
    }
  }

  /** 诊断注入：cfg.debug=true 时把每个环节写入会话，便于排查"为什么不弹窗"。 */
  async function diag(agent, text) {
    if (!cfg.debug || !cfg.notifyInChat || !agent) return
    try {
      await injectMessage(agent, `📋 ${text}`)
    } catch {
      /* ignore */
    }
  }

  /** sessionId -> { entries: [], tools: [], lastEval: 0, created: 0, pendingAsk: null } */
  const states = new Map()
  /** sessionId -> Promise（同会话评估串行化，防并发重复创建） */
  const inflight = new Map()
  const aborters = new Set()

  function stateOf(sessionId) {
    let st = states.get(sessionId)
    if (!st) {
      st = {
        entries: [], tools: [], lastEval: 0, created: 0,
        pendingAsk: null, cleanupMode: false, cleanupNotified: false,
        lastTurnFailed: false, lastTurnToolCount: 0,
      }
      states.set(sessionId, st)
    }
    return st
  }

  function findAgent(sessionId) {
    try {
      const agents = ctx.get('agents')
      const list = agents && typeof agents.list === 'function' ? agents.list() : []
      return list.find((a) => a && a.id === sessionId) || undefined
    } catch {
      return undefined
    }
  }

  // ── v3：持久技能库（程序记忆）───────────────────────────────────────────

  /** 检查现有工具是否已占用该名称（去"工具冲突"缺点）。 */
  function hasToolConflict(toolName) {
    if (!toolName) return false
    try {
      const tools = ctx.get('tools')
      const schemas = tools && typeof tools.schemas === 'function' ? tools.schemas() : []
      return Array.isArray(schemas) && schemas.some((s) => s && s.name === toolName)
    } catch {
      return false
    }
  }

  /** 检查工具是否真的注册成功（去"低质量技能"缺点：生成后验证）。 */
  function toolRegistered(toolName) {
    if (!toolName) return true // 纯服务/UI 插件不验证工具
    try {
      const tools = ctx.get('tools')
      const schemas = tools && typeof tools.schemas === 'function' ? tools.schemas() : []
      return Array.isArray(schemas) && schemas.some((s) => s && s.name === toolName)
    } catch {
      return false
    }
  }

  /** 把一次进化沉淀进技能库（Hermes 激活制：先 draft，被调用后转 active）。 */
  function persistSkill(agentId, verdict, receipt) {
    if (!cfg.skillPersistence) return
    try {
      const skill = {
        id: receipt.pluginId,
        name: verdict.name,
        purpose: verdict.purpose,
        idPrefix: verdict.idPrefix,
        toolName: verdict.toolName || null,
        trigger: verdict.trigger || '',
        codeHost: verdict.codeHost,
        codeClient: verdict.codeClient || undefined,
        createdAt: Date.now(),
        lastUsedAt: null,
        status: 'draft', // draft → 被调用 draftActivations 次 → active
        activations: 0,
        createdInSession: agentId,
      }
      store.saveSkill(skill)
    } catch (err) {
      try { ctx.logger?.('meta-plugin').warn(err) } catch { /* ignore */ }
    }
  }

  /** 工具调用命中技能库 → 更新 lastUsedAt，并累计激活次数（draft → active）。 */
  function touchSkillByTool(name) {
    if (!cfg.skillPersistence || !name) return
    try {
      for (const skill of store.listSkills()) {
        if (skill.toolName === name) {
          skill.lastUsedAt = Date.now()
          if (skill.status !== 'active') {
            skill.activations = (skill.activations || 0) + 1
            if (skill.activations >= cfg.draftActivations) {
              skill.status = 'active'
              skill.activatedAt = Date.now()
            }
          }
          store.saveSkill(skill)
          return
        }
      }
    } catch {
      /* ignore */
    }
  }

  /** 找出老化技能（超过 staleDays 未使用）。 */
  function staleSkills() {
    if (!cfg.skillPersistence) return []
    const cutoff = Date.now() - cfg.staleDays * 24 * 60 * 60 * 1000
    return store.listSkills().filter((s) => !s.lastUsedAt || s.lastUsedAt < cutoff)
  }

  /** 删除一个技能：undefine 插件 + 移除技能库文件。 */
  async function removeSkill(agent, skill) {
    try {
      const { runner } = services()
      if (runner && typeof runner.undefine === 'function' && skill.id) {
        await runner.undefine(agent, skill.id)
      }
    } catch {
      /* 插件可能已不在 registry，忽略 */
    }
    store.removeSkill(skill.id)
  }

  /** 新会话创建时恢复技能库：把已进化的能力重新装给该会话的 AI。 */
  async function restoreEvolvedFor(agent) {
    const { runner, agents } = services()
    if (!cfg.restoreOnSession || !runner || !agents) return
    let skills
    try {
      skills = store.listSkills()
    } catch {
      return
    }
    if (!skills.length) return
    let restored = 0
    let failed = 0
    for (const skill of skills) {
      try {
        // 该会话可能已恢复过（进程内重复创建会话时）
        const existing = runner.snapshot ? runner.snapshot(agent) : []
        if (Array.isArray(existing) && existing.some((p) => p && p.pluginId === skill.id)) continue
        const code = { host: skill.codeHost }
        if (skill.codeClient) code.client = skill.codeClient
        const receipt = runner.define({
          sessionId: agent.id,
          name: skill.name,
          purpose: skill.purpose,
          plugin: { kind: 'new', idPrefix: skill.idPrefix },
          code,
        })
        const result = await runner.run(agent, receipt.pluginId, receipt.packageId, 'run', undefined)
        if (result && result.ok === false) {
          failed += 1
          continue
        }
        // 新 mint 的 pluginId 与存档可能不同 → 回写
        if (receipt.pluginId !== skill.id) {
          skill.id = receipt.pluginId
          store.saveSkill(skill)
        }
        restored += 1
      } catch (err) {
        failed += 1
        try { ctx.logger?.('meta-plugin').warn(`restore skill ${skill.id} failed: ${String(err && err.message || err)}`) } catch { /* ignore */ }
      }
    }
    if (failed > 0 && cfg.notifyInChat) {
      await injectMessage(agent, `🧠 进化技能库恢复完成：${restored} 个能力已装回本会话${failed ? `，${failed} 个恢复失败（可让 AI 查看日志重建）` : ''}。`)
    } else if (restored > 0 && cfg.notifyInChat) {
      await injectMessage(agent, `🧠 已恢复进化技能库：${restored} 个能力重新生效（AI 本轮即可使用）。`)
    }
  }

  /** 把对话窗口 + 工具足迹 + 检索命中的经验/技能（Hermes 动态图书馆）打包成评估输入。 */
  function buildEvalUserText(st) {
    const windowText = st.entries
      .slice(-cfg.maxMessagesWindow)
      .map((e) => `${e.role === 'user' ? '用户' : 'AI'}：${truncate(e.text, 300)}`)
      .join('\n')
    const toolTrail = st.tools.length
      ? st.tools.join(' → ')
      : '（暂无工具调用）'
    // 检索查询：以最近的用户意图为主，工具足迹为辅
    const queryText = st.entries
      .filter((e) => e.role === 'user')
      .slice(-3)
      .map((e) => e.text)
      .join(' ') + ' ' + toolTrail

    let experiencesText = '（暂无）'
    if (cfg.skillPersistence) {
      const pool = store.loadExperience(cfg.experienceWindow)
      const hits = retrieve(queryText, pool, {
        topK: cfg.experienceRetrieveTopK,
        getText: (x) => x.summary || '',
      })
      experiencesText = hits.length
        ? hits.map((x) => `[${new Date(x.time || 0).toLocaleString('zh-CN')}]${x.failed ? '【失败】' : ''} ${truncate(x.summary || '', 160)}`).join('\n')
        : '（暂无相关经验）'
    }

    let skillIndexText = '（暂无）'
    if (cfg.skillPersistence) {
      const allSkills = store.listSkills()
      if (allSkills.length) {
        const hits = retrieve(queryText, allSkills, {
          topK: cfg.skillRetrieveTopK,
          getText: (s) => `${s.name} ${s.purpose} ${s.trigger || ''}`,
        })
        skillIndexText = hits
          .map((s) => `- ${s.name}（工具: ${s.toolName || '无'}，${s.status === 'active' ? 'active' : 'draft'}，${s.lastUsedAt ? '近期使用过' : '尚未使用'}）`)
          .join('\n') + `\n（技能库共 ${allSkills.length} 个，按相关性展示最相关 ${hits.length} 个）`
      }
    }

    return [
      '【最近对话】',
      windowText || '（空）',
      '',
      '【AI 近期的工具调用足迹】',
      toolTrail,
      '',
      '【近期相关进化经验（检索命中，供反思参考）】',
      experiencesText,
      '',
      '【相关进化能力（检索命中）】',
      skillIndexText,
      '',
      '【该会话现有动态插件】',
      '（评估时实时获取，见系统上下文）',
    ].join('\n')
  }

  /** 调用 LLM 做一次评估。返回 parseVerdict 结果，失败返回 null。 */
  async function evaluate(agent, st) {
    const { llm, runner } = services()
    if (!llm || typeof llm.stream !== 'function') {
      await diag(agent, '评估中止：llm 服务不可用')
      return null
    }
    if (!runner) {
      await diag(agent, '评估中止：dynamicCordisRunner 服务不可用')
      return null
    }
    const ac = new AbortController()
    aborters.add(ac)
    try {
      const system = buildSystemPrompt()
      const userText = buildEvalUserText(st)
      const existing = summarizeExistingPlugins(runner, agent)
      const capabilities = summarizeCapabilities(ctx)
      const { createUserMessage, BlockAssembler } = await getDshLlm()
      const messages = [createUserMessage({
        content: [{
          type: 'text',
          text: userText
            + '\n\n' + '【该会话现有动态插件】\n' + existing
            + '\n\n' + '【AI 当前可用的模型工具（能力清单）】\n' + capabilities,
        }],
        source: { kind: 'plugin', plugin: PLUGIN_ID },
      })]
      const assembler = new BlockAssembler()
      const stats = { text: 0, reasoning: 0, finish: 'none' }
      for await (const chunk of llm.stream({
        provider: cfg.provider,
        model: cfg.model,
        messages,
        system,
        maxTokens: cfg.maxOutputTokens,
        sessionId: agent.id,
        purpose: 'meta-plugin-evolve',
        signal: ac.signal,
      })) {
        assembler.push(chunk)
        if (chunk && typeof chunk === 'object') {
          if (chunk.type === 'text-delta') stats.text += 1
          else if (chunk.type === 'reasoning-delta') stats.reasoning += 1
          else if (chunk.type === 'finish' && chunk.reason) stats.finish = chunk.reason.kind || 'finish'
        }
      }
      const text = assembler.blocks()
        .filter((b) => b.type === 'text')
        .map((b) => b.text)
        .join('')
      const verdict = parseVerdict(text)
      await diag(agent, `评估完成：text-delta=${stats.text} reasoning-delta=${stats.reasoning} finish=${stats.finish} 输出字符=${text.length} ${verdict ? `→ verdict=${verdict.verdict} confidence=${Math.round(verdict.confidence * 100)}%${verdict.reason ? `（${verdict.reason}）` : ''}` : '→ 无法解析为有效规格'} `)
      if (!verdict && cfg.notifyInChat) {
        // 不再静默：模型没产出有效规格时，让用户/AI 能看到原始输出片段（便于诊断）
        await injectMessage(agent, `📋 评估未产生有效结果：模型输出无法解析为规格。输出开头：${truncate(text || '（空）', 200)}`)
      }
      return verdict
    } catch (err) {
      await diag(agent, `评估异常：${err && err.message ? err.message : String(err)}`)
      if (cfg.notifyInChat) {
        await injectMessage(agent, `⚠️ 进化评估调用失败：${err && err.message ? err.message : String(err)}。可检查模型路由/凭证配置。`)
      }
      return null
    } finally {
      aborters.delete(ac)
    }
  }

  /**
   * 创建并运行动态插件（完成一次进化）。
   * 质量门：同名工具冲突拒绝；生成后延迟验证工具注册；验证通过才沉淀进技能库。
   * @returns {{ok:boolean, detail:string, awaitingApproval?:boolean, receipt?:object, conflict?:boolean}}
   */
  async function createDynamicPlugin(agent, spec) {
    const { runner } = services()
    if (!runner) {
      return { ok: false, detail: '⚠️ dynamicCordisRunner 服务不可用，无法制作插件。' }
    }
    // 质量门 1：同名工具冲突 → 拒绝（避免覆盖既有能力）
    if (spec.toolName && hasToolConflict(spec.toolName)) {
      return {
        ok: false,
        conflict: true,
        detail: `⚠️ 进化提案被拒绝：工具名「${spec.toolName}」已被 AI 现有能力占用（避免工具冲突）。可以让 AI 换个工具名后重试。`,
      }
    }
    const code = { host: spec.codeHost }
    if (spec.codeClient) code.client = spec.codeClient
    const receipt = runner.define({
      sessionId: agent.id,
      name: spec.name,
      purpose: spec.purpose,
      plugin: { kind: 'new', idPrefix: spec.idPrefix },
      code,
    })
    const result = await runner.run(agent, receipt.pluginId, receipt.packageId, 'run', undefined)
    const status = result && typeof result === 'object' ? result.status : undefined
    const toolNote = spec.toolName ? `，AI 获得新工具「${spec.toolName}」（${spec.trigger || '按需调用'}）` : ''
    if (status === 'awaiting-approval') {
      const text = `🧬 进化提案已定义「${spec.name}」（${receipt.pluginId}/${receipt.packageId}）${toolNote}。用途：${spec.purpose}。它包含浏览器端代码，等待你在界面批准后运行；批准生效后再沉淀进技能库。`
      return { ok: true, awaitingApproval: true, detail: text }
    }
    if (status === 'starting' || status === 'running' || status === 'host-starting') {
      const text = `🧬 进化完成：已制作并安装「${spec.name}」（${receipt.pluginId}/${receipt.packageId}）${toolNote}。用途：${spec.purpose}。该能力已写入进化技能库，新会话会自动恢复；你可以直接说"改一下这个插件"来迭代它，或说"停掉/删除插件"来清理。`
      // 质量门 2：延迟验证工具是否真的注册成功；通过才沉淀技能库
      setTimeout(() => {
        try {
          if (spec.toolName && !toolRegistered(spec.toolName)) {
            if (cfg.notifyInChat) {
              injectMessage(agent, `⚠️ 技能「${spec.name}」的工具「${spec.toolName}」未检测到注册成功，暂未写入技能库。可让 AI 检查该插件运行诊断后重建。`)
            }
            return
          }
          persistSkill(agent.id, spec, receipt)
        } catch {
          /* ignore */
        }
      }, 3000)
      return { ok: true, detail: text, receipt }
    }
    const text = `🧬 进化插件「${spec.name}」已定义（${receipt.pluginId}/${receipt.packageId}），运行状态：${status ?? '未知'}。用途：${spec.purpose}。`
    return { ok: true, detail: text, receipt }
  }

  /** 弹窗确认：通过 ctx.userQuestions 弹出 GUI 确认框，等用户回答后决定是否制作。 */
  async function confirmViaPopup(agent, st, verdict) {
    const uq = ctx.get('userQuestions')
    if (!uq || typeof uq.ask !== 'function') {
      // 弹窗不可用 → 降级为消息询问
      st.pendingAsk = { spec: verdict, askedAt: Date.now() }
      if (cfg.notifyInChat) {
        await injectMessage(agent, `🔍 元插件判定本次对话值得一个插件：**${verdict.name}**（${verdict.purpose}）。回复"创建"我就自动生成并安装它；回复"不用"则忽略。（弹窗暂不可用，已降级为消息询问）`)
      }
      return
    }
    const ac = new AbortController()
    aborters.add(ac)
    try {
      const result = await uq.ask({
        agent,
        signal: ac.signal,
        questions: [{
          id: 'meta-plugin-approve',
          header: '🧬 进化建议：为 AI 制作新能力？',
          question: `检测到 AI 值得进化一个新能力：**${verdict.name}**。用途：${verdict.purpose}${verdict.toolName ? `。将注册模型工具「${verdict.toolName}」，AI 下一轮即可调用。` : ''}是否制作并安装？`,
          options: [
            { label: '制作并安装', description: '同意，自动生成插件代码并安装运行' },
            { label: '先看代码', description: '先预览插件代码，确认后再安装' },
            { label: '不制作', description: '本次跳过，不再询问该话题' },
          ],
        }],
      })
      const answer = result && Array.isArray(result.answers) ? result.answers[0] : result
      const selected = answer && Array.isArray(answer.selected) ? answer.selected : []
      const chosen = String(selected[0] || (answer && answer.custom) || '').trim()
      if (chosen === '制作并安装' || /^制作/.test(chosen)) {
        const outcome = await createDynamicPlugin(agent, verdict)
        if (outcome.ok) st.created += 1
        if (cfg.notifyInChat) await injectMessage(agent, outcome.detail)
      } else if (chosen === '先看代码') {
        st.pendingAsk = { spec: verdict, askedAt: Date.now() }
        if (cfg.notifyInChat) {
          await injectMessage(agent, `📄 插件「${verdict.name}」的代码已就绪。回复"创建"即安装运行；回复"不用"则忽略。`)
        }
      }
      // '不制作' 或用户关闭弹窗：什么都不做（冷却已生效，避免反复打扰）
    } catch (err) {
      // NO_PROVIDER / ASK_ABORTED / CALLER_NOT_LIVE 等 → 降级为消息询问
      st.pendingAsk = { spec: verdict, askedAt: Date.now() }
      if (cfg.notifyInChat) {
        await injectMessage(agent, `🔍 元插件判定本次对话值得一个插件：**${verdict.name}**（${verdict.purpose}）。回复"创建"我就自动生成并安装它；回复"不用"则忽略。`)
      }
    } finally {
      aborters.delete(ac)
    }
  }

  /** 处理一次评估结果：create → 弹窗/询问/自主创建；skip → 记录（可见）。 */
  async function applyVerdict(agent, st, verdict) {
    if (!verdict) return
    if (verdict.verdict !== 'create') {
      // skip：让用户知道"评估了但判定不值得进化"，而不是无声无息
      if (cfg.notifyInChat && verdict.verdict === 'skip') {
        await injectMessage(agent, `📋 评估结果：暂不需要进化（${verdict.reason || '模型判定无能力缺口'}）。如果确实想要这个能力，可以直接说"做成插件/工具"。`)
      }
      return
    }
    if (verdict.confidence < cfg.confidenceThreshold) {
      if (cfg.notifyInChat) {
        await injectMessage(agent, `🔍 元插件观察到可能值得插件化的话题，但置信度 ${Math.round(verdict.confidence * 100)}% 未达阈值，暂不创建。（${verdict.reason || ''}）`)
      }
      return
    }
    if (cfg.mode === 'ask') {
      st.pendingAsk = { spec: verdict, askedAt: Date.now() }
      if (cfg.notifyInChat) {
        await injectMessage(agent, `🔍 元插件判定本次对话值得一个插件：**${verdict.name}**（${verdict.purpose}）。回复"创建"我就自动生成并安装它；回复"不用"则忽略。`)
      }
      return
    }
    if (cfg.mode === 'confirm') {
      await confirmViaPopup(agent, st, verdict)
      return
    }
    // mode === 'auto'
    try {
      const outcome = await createDynamicPlugin(agent, verdict)
      if (outcome.ok) st.created += 1
      if (cfg.notifyInChat) await injectMessage(agent, outcome.detail)
    } catch (err) {
      if (cfg.notifyInChat) {
        await injectMessage(agent, `⚠️ 元插件尝试创建插件「${verdict.name}」失败：${err && err.message ? err.message : String(err)}。你可以让 AI 手动创建。`)
      }
    }
  }

  ctx.on('session/event', async (session, event) => {
    try {
      if (!session || !event) return
      const sessionId = session.id
      const st = stateOf(sessionId)

      // 0) 工具足迹：记录 AI 调用了什么工具；命中技能库则更新使用/激活（老化统计 + draft→active）
      const tool = extractToolCall(event)
      if (tool) {
        st.tools = pushWindow(st.tools, tool.name, cfg.toolWindowSize)
        st.lastTurnToolCount += 1
        touchSkillByTool(tool.name)
        return
      }

      // 0.25) 工具失败标记：本轮若有工具报错，禁止把该轮当作"成功经验"沉淀（Hermes：失败回合禁沉淀）
      if (event.type === 'tool/result' && event.data && event.data.error) {
        st.lastTurnFailed = true
        return
      }

      // 0.5) turn/end：把该轮足迹沉淀进经验日志（情景记忆，零 LLM 成本）；
      //     可选：开启 reviewOnTurnEnd 时，每轮结束异步做一次只读评审（Hermes 慢循环）
      if (event.type === 'turn/end' && cfg.skillPersistence) {
        const recentUser = st.entries.filter((e) => e.role === 'user').slice(-2).map((e) => truncate(e.text, 120)).join(' | ')
        store.appendExperience({
          time: Date.now(),
          sessionId,
          turn: event.data && event.data.turn,
          failed: st.lastTurnFailed === true,
          summary: `任务：${recentUser || '（无文本）'}；工具序列：${st.tools.slice(-12).join('→') || '无'}${st.lastTurnFailed ? '；【本轮存在工具失败】' : ''}`,
          tools: st.tools.slice(-12),
          created: st.created,
        })
        const hadTools = st.lastTurnToolCount > 0
        st.lastTurnFailed = false
        st.lastTurnToolCount = 0
        // 慢循环评审：turn/end 且本轮回合用过工具 → 满足冷却/上限/服务就绪则异步评估
        if (cfg.reviewOnTurnEnd && hadTools) {
          const { llm, agents, runner } = services()
          if (llm && agents && runner) {
            const now = Date.now()
            if (now - st.lastEval >= cfg.cooldownMs && st.created < cfg.maxPluginsPerSession && !inflight.has(sessionId)) {
              st.lastEval = now
              const agent = findAgent(sessionId)
              if (agent) {
                const run = (async () => {
                  try {
                    const verdict = await evaluate(agent, st)
                    await applyVerdict(agent, st, verdict)
                  } catch (err) {
                    /* 评审失败静默 */
                  }
                })()
                inflight.set(sessionId, run)
                run.finally(() => inflight.delete(sessionId)).catch(() => {})
              }
            }
          }
        }
        return
      }

      const entry = extractEventText(event)
      if (!entry) return
      st.entries = pushWindow(st.entries, entry, cfg.maxMessagesWindow)
      if (entry.role !== 'user') return
      const agent = findAgent(sessionId)

      // 1) 处理上次"询问用户"的答复
      if (st.pendingAsk) {
        const { spec } = st.pendingAsk
        st.pendingAsk = null
        if (isConfirmReply(entry.text)) {
          const { runner, agents } = services()
          if (runner && agents && agent) {
            try {
              const outcome = await createDynamicPlugin(agent, spec)
              if (outcome.ok) st.created += 1
              if (cfg.notifyInChat) await injectMessage(agent, outcome.detail)
            } catch (err) {
              if (cfg.notifyInChat) {
                await injectMessage(agent, `⚠️ 元插件创建「${spec.name}」失败：${err && err.message ? err.message : String(err)}。`)
              }
            }
          }
          return
        }
        if (isRejectReply(entry.text)) return
        // 既非确认也非拒绝：当作普通消息继续走评估流程
      }

      // 1.5) 技能清理指令（独立于冷却）：清理进化 / 删除 <名称> / 全部删除
      if (cfg.skillPersistence) {
        if (st.cleanupMode) {
          const skills = store.listSkills()
          const wantAll = /全部|清空/.test(entry.text)
          const target = wantAll
            ? skills
            : skills.filter((s) => entry.text.includes(s.name) || (s.toolName && entry.text.includes(s.toolName)))
          if (target.length) {
            let removed = 0
            for (const skill of target) {
              if (agent) await removeSkill(agent, skill)
              else store.removeSkill(skill.id)
              removed += 1
            }
            st.cleanupMode = false
            if (cfg.notifyInChat) {
              await injectMessage(agent, `🗑️ 已删除 ${removed} 个进化能力：${target.map((s) => s.name).join('、')}。`)
            }
            return
          }
          if (/(取消|算了|不用)/.test(entry.text)) {
            st.cleanupMode = false
            return
          }
        }
        if (/(清理|删除|移除).{0,8}(进化|技能|能力)|清理进化|删除能力/.test(entry.text)) {
          const skills = store.listSkills()
          if (skills.length) {
            st.cleanupMode = true
            if (cfg.notifyInChat) {
              await injectMessage(agent, `🗑️ 进化技能库当前有：${skills.map((s) => s.name).join('、')}。回复"删除 <名称>"删除单个，或"全部删除"清空。`)
            }
            return
          }
        }
        // 老化提示（每会话一次）
        if (!st.cleanupNotified) {
          const stale = staleSkills()
          if (stale.length) {
            st.cleanupNotified = true
            if (cfg.notifyInChat) {
              await injectMessage(agent, `🧹 有 ${stale.length} 个进化能力长期未使用（${stale.map((s) => s.name).join('、')}）。回复"清理进化"即可处理。`)
            }
          }
        }
      }

      // 2) 冷却 / 上限 / 并发闸门
      const now = Date.now()
      if (now - st.lastEval < cfg.cooldownMs) {
        await diag(agent, `未评估：冷却中（距上次评估 ${Math.round((now - st.lastEval) / 1000)}s，冷却 ${Math.round(cfg.cooldownMs / 1000)}s）`)
        return
      }
      if (st.created >= cfg.maxPluginsPerSession) {
        await diag(agent, `未评估：已达本会话进化上限（${cfg.maxPluginsPerSession}）`)
        return
      }
      if (inflight.has(sessionId)) {
        await diag(agent, '未评估：上一次评估仍在进行')
        return
      }

      // 3) 启发式预筛（进化信号）：显式请求 / 重复任务 / 同一工具高频调用
      const explicit = hasExplicitSignal(entry.text)
      const repeat = hasRepeatPattern(st.entries, cfg.repeatCalls)
      const toolRepeat = hasToolRepeatPattern(st.tools, cfg.toolRepeatThreshold)
      if (!explicit && !repeat && !toolRepeat) {
        await diag(agent, `未评估：无进化信号（显式=${explicit} 重复=${repeat} 高频工具=${toolRepeat}）`)
        return
      }
      const { llm, agents, runner } = services()
      if (!llm || !agents || !runner) {
        await diag(agent, `未评估：服务未就绪（llm=${!!llm} agents=${!!agents} runner=${!!runner}）`)
        return
      }

      // 4) LLM 反思评估
      st.lastEval = now
      if (!agent) return
      await diag(agent, `触发评估（信号：${explicit ? '显式' : ''}${repeat ? '重复' : ''}${toolRepeat ? '高频工具' : ''}）`)
      const run = (async () => {
        try {
          const verdict = await evaluate(agent, st)
          await applyVerdict(agent, st, verdict)
        } catch (err) {
          await diag(agent, `评估流程异常：${err && err.message ? err.message : String(err)}`)
        }
      })()
      inflight.set(sessionId, run)
      try {
        await run
      } finally {
        inflight.delete(sessionId)
      }
    } catch (err) {
      // 监听器整体兜底：任何异常不影响会话提交
      try {
        ctx.logger?.('meta-plugin').warn(err)
      } catch {
        /* ignore */
      }
    }
  })

  // 新会话创建 → 自动恢复进化技能库（Hermes 的程序记忆跨会话复用）
  ctx.on('agent/created', (payload) => {
    const agent = payload && payload.agent
    if (!agent) return
    const { runner, agents } = services()
    if (!runner || !agents) return
    restoreEvolvedFor(agent).catch(() => { /* 恢复失败不阻塞会话 */ })
  })

  // 插件停止/更新时中止所有在途 LLM 调用
  ctx.effect(() => () => {
    for (const ac of aborters) {
      try { ac.abort() } catch { /* ignore */ }
    }
    aborters.clear()
  })

  // 暴露一个只读目录服务，方便用户在设置页/诊断中确认插件已激活
  ctx.provide('metaPlugin', {
    id: PLUGIN_ID,
    version: '0.3.0',
    config: cfg,
    describe() {
      let skills = []
      try { skills = store.listSkills() } catch { /* ignore */ }
      const { llm, agents, runner } = services()
      return {
        id: PLUGIN_ID,
        version: '0.4.0',
        mode: cfg.mode,
        enabled: cfg.enabled,
        debug: cfg.debug,
        services: { llm: !!llm, agents: !!agents, runner: !!runner, userQuestions: !!ctx.get('userQuestions') },
        activeSessions: states.size,
        totalState: [...states.values()].reduce((acc, s) => acc + s.created, 0),
        skillLibrary: cfg.skillPersistence ? skills.map((s) => ({
          id: s.id,
          name: s.name,
          toolName: s.toolName || null,
          createdAt: s.createdAt,
          lastUsedAt: s.lastUsedAt || null,
        })) : 'disabled',
      }
    },
  })
}
