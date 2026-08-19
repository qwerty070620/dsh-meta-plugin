# dsh-meta-plugin v3 最终设计（已校准 Hermes Agent 研究报告）

> 校准依据：对 Hermes Agent（NousResearch）的深度研究报告——快/慢循环、评审产出提案、
> 失败禁沉淀、技能即文件、draft→active 激活制、动态注入防膨胀。

## Hermes 机制 → 本实现的映射

| Hermes 机制 | 本实现 |
|---|---|
| 快循环（执行）/ 慢循环（学习）分离 | 主对话（快）；事件监听器异步评估，主任务零阻塞（慢）。`reviewOnTurnEnd: true` 可开启每轮结束异步评审 |
| 每轮 assistant turn 后异步评审 | 信号驱动评审（user 消息 + 启发式命中），比每轮评审省成本；可选 turn/end 评审 |
| 记忆复盘 = 筛选高价值事实 | 经验日志 `experience.jsonl`（情景记忆）：turn/end 零成本沉淀，反思时注入摘要 |
| 技能即文件 | `evolved/*.json`（程序记忆）：可读、可人工编辑、可审计 |
| 技能动态检索注入 | 反思输入按相关性**检索**注入（BM25 关键词 + 中文 bigram 分词，纯 JS 零依赖）：技能库 `retrieve` top-k，经验日志在最近窗口内 `retrieve` top-k —— 技能库/经验再大，上下文也不膨胀 |
| 失败回合禁沉淀 | ① tool/result 出错 → 该轮经验标记 failed；② 工具注册验证通过才写入技能库；③ 系统提示禁止基于失败流程建技能 |
| 技能生成后验证 | 延迟 3s 检查 `tools.schemas()` 含 toolName，通过才沉淀（质量门 2） |
| 创建前查重 | 同名工具冲突拒绝（质量门 1）+ LLM 输入含能力清单去重 |
| draft → active 激活制 | 新技能 draft，被调用 `draftActivations` 次转 active |
| 确认弹窗（弥补全自动化） | `userQuestions` 弹窗：制作并安装 / 先看代码 / 不制作；恢复既往技能无需再确认 |
| 跨会话复用 | `agent/created` 时自动恢复技能库 → 新会话 AI 直接带既有工具 |
| 技能老化清理 | `staleDays` 未使用 → 注入提示；"清理进化"指令删除（undefine + 删文件） |
| 技能过度生成/膨胀 | 冷却 + 每会话上限 + 置信度阈值 + 用户确认 + 去重信号 |
| token 成本失控 | 反思仅在启发式命中；turn/end 沉淀零 LLM；经验/技能摘要限量 |
| 安全（自动执行代码） | 动态插件跑在受限沙箱（无 import/网络/全局定时器）；工具注册需用户确认 |

## 文件布局

```
plugins/meta-plugin/
  index.js          进化引擎（观察/反思/确认/制作/恢复/清理）
  core.js           纯逻辑（文本/工具提取、启发式、JSON 解析）
  store.js          技能库 + 经验日志读写（node:fs）
  evolved/          技能库：<pluginId>.json（Hermes 程序记忆）
  evolved/experience.jsonl   经验日志（Hermes 情景记忆）
```

## 学习循环（最终）

```
任务执行（user 消息 / turn/end / tool 调用）
  ├─ tool/call      → 足迹 + 技能使用统计（draft→active、lastUsedAt）
  ├─ tool/result 错 → lastTurnFailed = true（失败禁沉淀）
  ├─ turn/end       → 经验日志沉淀（带 failed 标记；可选异步评审）
  └─ user 消息 + 启发式命中（显式/重复/高频工具）
        → LLM 反思（输入：对话+工具足迹+经验摘要+技能库+能力清单）
        → verdict=create & 置信度达标
        → 弹窗确认 → 制作（define+run）
        → 质量门：工具注册验证通过 → 写入技能库（draft）
新会话（agent/created）→ 恢复技能库 → AI 带着既有能力
```

## 已知取舍（去缺点）

- 不逐轮评审（省 token）：信号驱动 + 可选 turn/end
- 检索用关键词 BM25（无向量库）：中文 2-gram 分词 + 英文词，零依赖、够用；若未来技能库
  达上百规模且检索质量不足，可升级为本地 embedding（如 fastembed 式轻量模型或缓存词向量）
- 记忆不分敏感级：经验日志仅存任务摘要/工具序列，不含凭据（凭据本就不出现在事件文本中）
- 技能更新走"让 AI 用 cordis 工具改插件"，元插件负责沉淀/恢复/清理
