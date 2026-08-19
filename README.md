# dsh-meta-plugin（Hermes 式进化引擎）

一个让 **AI 自我进化** 的插件：像 [Hermes Agent](https://github.com/nousresearch/hermes-agent)（NousResearch 的自进化智能体）那样，
在执行任务的过程中积累经验、反思自己的能力缺口，**自动设计并制造新工具来增强自己**——
经你弹窗确认后制作安装，AI 下一轮对话就能直接调用新能力。

## 工作原理

```
你与 AI 对话（任何会话）
   │  每一条消息/工具调用提交后触发 session/event
   ▼
┌─────────────────────────────────────────────────────────┐
│ dsh-meta-plugin（Host 静态插件，随 web profile 加载）      │
│                                                         │
│ 1. 经验积累（快循环之外的学习侧，零阻塞）：                 │
│    - 对话文本窗口 + 工具调用足迹（谁被反复用）              │
│    - 每轮结束把"任务+工具序列+成败"沉淀进经验日志           │
│      （evolved/experience.jsonl，情景记忆，零 LLM 成本）    │
│ 2. 能力缺口信号（启发式预筛）：                             │
│    - 显式请求 / 重复任务 / 同一工具高频调用                 │
│ 3. 反思评估（慢循环，异步）：LLM 输入 = 最近对话 + 工具足迹  │
│    + 近期经验摘要 + 【已进化的能力库】+ 【AI 当前能力清单】  │
│    ——"AI 缺什么能力？哪类反复劳动值得沉淀成新工具？"        │
│ 4. 弹窗确认：ctx.userQuestions（制作并安装/先看代码/不制作） │
│ 5. 制作并安装（质量门）：                                  │
│    同名工具冲突 → 拒绝；define+run 后延迟验证工具注册，      │
│    通过才写入技能库 evolved/<id>.json（draft，被调用        │
│    draftActivations 次转 active）                          │
│ 6. 跨会话复用：新会话创建（agent/created）自动恢复技能库 →  │
│    AI 带着既有工具开始新会话（Hermes 程序记忆）             │
└─────────────────────────────────────────────────────────┘
   ▼
AI 获得新能力（动态插件：注册模型工具 / Host 服务 / 事件监听 / UI）
```

**Hermes 对齐要点**：快慢循环分离（进化不阻塞干活）；技能即文件（可读可改可审计）；
失败回合禁沉淀；draft→active 激活制；**动态图书馆检索**（反思时用 BM25 关键词检索
按相关性注入 top-k 的技能/经验，技能库再大上下文也不膨胀）；技能老化提示清理
（"清理进化"指令）。详见 `DESIGN-v3.md`。

**进化是持久的**：技能库落在 `plugins/meta-plugin/evolved/`，重启后新会话自动恢复，
AI 一直带着进化出来的能力（不再是"重启就忘"）。

## 安装

1. 把本项目 `index.js`、`core.js`、`store.js` 复制到你的 profile 插件目录：
   `<DSH_HOME>/profiles/web/plugins/meta-plugin/`（`DSH_HOME` 默认为
   `~/.dsh`，Windows 下为 `C:\Users\<你>\\.dsh`）。
2. 在 profile 的 `cordis.patch.yml` 注册该插件（示例见 `cordis.patch.yml` 模板，
   注意 `inject` 声明与配置项）：
   ```yaml
   - insert:
       - id: meta-plugin
         name: './plugins/meta-plugin/index.js'
         inject: [llm, agents, dynamicCordisRunner]
         config:
           enabled: true
           mode: confirm
           # ...（其余配置见下方"配置项"）
   ```
3. **重启 DeepSeek Harness（桌面应用）**——web profile 的 HMR 目前是关闭的，
   重启是唯一激活方式。重启后插件随 web 服务自动加载。
4. 验证已激活：在任意新会话第一句话问 AI *"你能列出当前加载的插件吗？"*，
   或检查日志中是否出现 `apply plugin ./plugins/meta-plugin/index.js`。

## 测试它

激活后，在**新会话**里（或等冷却期过后）试这几句：

- 显式信号：*"以后把每天的日报汇总做成一个插件，自动执行"*
- 重复模式：连发 3 条相似请求：
  1. *"把 assets 目录下所有 md 文件转成 txt"*
  2. *"把 reports 目录下所有 md 文件转成 txt"*
  3. *"把 docs 目录下所有 md 文件转成 txt"*
- 高频工具（让 AI 反复用同一工具做事，触发能力缺口识别）：让 AI 用
  pwsh/fs 逐个处理 4 个以上同类型文件，比如 *"把 a.txt、b.txt、c.txt、d.txt
  全部转成大写存到 out/"*，AI 会连续调用同一工具多次。
- 观察：数秒后会**弹出确认框**：
  - **制作并安装** → 自动生成插件代码并安装运行，会话里注入
    `🧬 进化完成：已制作并安装「…」，AI 获得新工具「…」`，出现新插件的运行卡片；
  - **先看代码** → 注入一条消息，回复"创建"再安装；
  - **不制作** → 跳过（冷却期内不再打扰）。
  - 弹窗不可用时自动降级为消息询问（回复"创建"/"不用"）。

提示：评估有冷却时间（默认 10 分钟/会话）且每会话最多创建 3 个插件，
连续测试请换新会话或调低 `cooldownMs`。

## 配置项（cordis.patch.yml → config）

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `mode` | `confirm` | `confirm` 弹窗确认后制作（默认）；`ask` 消息询问；`auto` 自主制作；`off` 只观察不动作 |
| `provider` / `model` | `deepseek-official` / `deepseek-v4-flash` | 反思评估用模型路由 |
| `cooldownMs` | `600000` | 同一会话两次 LLM 评估的最小间隔（毫秒） |
| `maxPluginsPerSession` | `3` | 同一会话最多自动制作的插件数 |
| `maxMessagesWindow` | `16` | 送入评估的最近消息条数 |
| `toolWindowSize` | `40` | 工具调用足迹窗口（最近 N 次工具调用） |
| `repeatCalls` | `3` | 相似用户请求达到该次数视为重复模式 |
| `toolRepeatThreshold` | `4` | 同一工具高频调用达到该次数视为能力缺口信号 |
| `confidenceThreshold` | `0.75` | create 判定所需最低置信度 |
| `maxOutputTokens` | `1200` | 模型判断输出上限 |
| `notifyInChat` | `true` | 是否把"已制作"结果注入会话 |
| `skillPersistence` | `true` | 技能库持久化（evolved/ 目录，重启后恢复） |
| `restoreOnSession` | `true` | 新会话创建时自动恢复技能库 |
| `experienceWindow` | `20` | 反思时注入的经验日志条数 |
| `staleDays` | `30` | 技能超过该天数未使用视为老化，提示清理 |
| `draftActivations` | `3` | 新技能（draft）被调用该次数转 active |
| `reviewOnTurnEnd` | `false` | 每轮结束也做异步评审（Hermes 慢循环；开启会增加 LLM 调用） |
| `skillRetrieveTopK` | `5` | 反思时按相关性注入的技能库条目数（BM25 关键词检索） |
| `experienceRetrieveTopK` | `5` | 反思时按相关性注入的经验日志条数 |

## 故障排查

- **重启后没有生效**：确认 `cordis.patch.yml` 仍是有效的顶层 YAML 数组；
  可在安装目录运行 `node node_modules\@deepseek-ai\dsh\lib\bin.js --profile web --dump-config`
  检查合成树里是否有 `meta-plugin` 条目（无需启动服务）。
- **提示"服务未就绪"/静默不评估**：`llm`、`agents`、`dynamicCordisRunner`
  任一服务缺失时插件只观察不动作（不崩溃）。
- **创建的插件运行失败**：LLM 生成的代码偶发不符合沙箱约束；会注入
  `⚠️ 元插件尝试创建插件…失败` 消息。直接对 AI 说 *"把那个插件改一下"*
  即可用 `cordis` 技能修复，或在新对话重试。
- **重复触发/话痨**：调高 `cooldownMs`，或把 `mode` 改为 `ask`。

## 回滚

- 临时停用：把 `cordis.patch.yml` 中 `meta-plugin` 条目改为
  `- id: meta-plugin` + `disabled: true`（或删除 insert），重启。
- 彻底卸载：删除 `cordis.patch.yml` 中该 insert 条目，并删除
  `<DSH_HOME>/profiles/web/plugins/meta-plugin/` 目录，重启。

## 限制与边界

- 动态插件**不持久**（进程重启即失），元插件本身持久。
- LLM 判断会产生少量 token 成本（每次评估约 1 次小请求，且有冷却限制）。
- 插件生成的插件代码由 LLM 编写，可能存在缺陷；DSH 的沙箱 + 批准机制
  仍是最终安全边界（`define` 只做语法预检，运行失败会被捕获并报告）。
- 元插件注入的消息带 `plugin` 来源标记，自己会跳过，不会自我触发死循环。
