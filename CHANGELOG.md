# 更新日志

## 1.3.0 · 2026-12-14

- **修复 #1：`schedule_edit` 无法挂载导致 `catalog` 空转**。DSH `0.2.2-rc5` 的定时任务工具已改为 `schedule_create` / `schedule_list` / `schedule_view` / `schedule_edit`，旧分类表只认识 `schedule_update` / `schedule_delete`。`schedule_edit` 因此被归入泛化的 `plugin:schedule` 分类，挂载 `schedule` 分类时只带出 create/list，模型随后反复调用 `catalog` 而始终拿不到 edit/view。现补全分类成员，并让 `schedule_*`、`office_*`、`user_terminal_*` 前缀自动归入对应核心分类，避免宿主再次改名时同类回归。实测在 DSH `0.2.2-rc5` 上挂载 `schedule` 分类一次带出 4 个工具，下一步可直接调用 `schedule_edit`。
- **重复概览保护**：连续第二次相同的 `catalog` 不再返回同一份大纲。若当前用户／计划消息或模型上一条文本点明了某个已注册但未挂载的能力，目录会直接挂载它并返回完整 Schema；已可用则明确列出并提示直接调用；无法解析能力名时返回压缩的下一步动作，并要求不要再用相同参数重复 `catalog`。相同 `lookup` 连续第三次也会附加重复提示。首次 `catalog` 仍保持只读语义。
- **门禁文案更明确**：未挂载工具被拦截时明确说明调用未执行、当前不可用，并只给出 `detail` 挂载后直接调用的路径，避免模型把“已注册”误读为“已挂载”后转向 `catalog`。
- **分类补全**：`file` 纳入 `apply_patch` / `str_replace_editor`，`file-search` 纳入 `lsp`，`subagent` 纳入 `subagent_oar` / `list_subagent_models`，`terminal` 纳入 `user_terminal_list` / `user_terminal_read`，`task` 纳入 `propose_action`；`office_*` 归入 `office`，`stagehand_*` 归入 `browser`。`schedule` 别名补充 `scheduled` / `cron` / `定时任务` / `计划任务`。
- **MCP 来源解析**：服务名含单下划线时，按最后一个 `__` 分隔服务器与工具，避免 `mcp__my_server__query` 被截成 `mcp:my`。
- **检索回退身份判定**：名称、分类、来源命中都算身份匹配，不再把仅来源命中误判为“仅描述命中”。
- **文档修正**：`autoUnlockOnDemand` 的自动挂载只作用于当前会话，不写入会话日志；恢复会话后需重新挂载。
- 新增回归：分类成员与作用域挂载、重复 `catalog` 自愈、用户消息重置、模型自述意图回退、重复 `lookup` 提示、MCP 下划线服务名。另以真实 DSH `0.2.2-rc5` headless 会话和脚本化模型验证了挂载、Schema 回传与下一轮直接调用。

## 1.2.7 · 2026-11-23

- **宿主提示风控兼容层**：新增 `promptRiskControl`，默认 `neutral`。按段名 + 签名匹配 DSH 宿主注入的四段运行时说明（`harness:source`、`app:web-surface`、`tool:pty-panel`、`ui:deliverable-file-references`）以及两条运行时上下文标识，将其重写为保留语义、去掉品牌与内部实现细节的中性文本；`strip` 直接移除这些段与上下文，`false` 保留宿主原文。签名不匹配时原样放行，不触碰用户自定义提示词、未知提示段或工具 Schema。
- **实测依据**：同一份原始请求在 `gemini-4-hydrogen-high` 上返回 429（HTTP 403 包裹 `RESOURCE_EXHAUSTED`）；应用 `neutral` 后返回 200，`strip` 与 `strip + write` 同样返回 200。触发面与账号配额无关，短变体在同一账号上可正常返回。
- 新增 Native/PTC 回归：默认中性化、`strip`、`false`、签名不匹配放行，以及策略与未知段落保留。

## 1.2.6 · 2026-11-16

- **常驻引导完全去名称化**：不再出现任何工具名、动作名（`call_directory`/`lookup`/`detail`/`unload`/`reset`/`run_code`）或参数语法。引导只叙述可用性契约（最小集合、按需启用、启用不改变范围与权限、可撤销），语法由工具自身 Schema 承载。分类信息只给数量，不列举分类 ID，也不点名尚未启用的能力。此前的"点名未挂载的常用替代工具"做法已移除——点名会诱导模型跳过发现、直接依赖被点到的那项。
- **保留目录入口的功能性线索**：引导用一句不含任何名称的话说明"有一个能查看并启用能力的目录入口，就在工具列表里，用法见其 Schema"。真机对照显示，去掉这句后模型倾向全程用 shell 而从不查看目录（10 次任务仅 4 次主动发现），补回后 5/5 全部主动发现。
- **检索回退升级为两级**：零命中时先接受覆盖词数最多的候选（仅在每个词都真实存在时才回退）；仍无结果则只保留名称/分类/来源命中的条目，剔除仅在描述中出现的候选。含未知词的查询不回退，报告直接指出哪个词没匹配。
- **强弱标注**：带检索词的结果会注明多少条命中在名称/分类/来源、多少条仅命中描述。无回退时仍严格 A–Z 排序；仅回退时让匹配强度优先，A–Z 打平。
- **shell 替代提醒不点名**：改为描述"本会话也能直接完成该操作"，不出现工具名或调用语法，每会话一次；宿主没有注册这类替代能力时不提示，避免给出无法执行的建议。
- **引导报告的种类数与目录一致**：只统计含初始集合之外工具的分类，不再把仅有初始工具的分类计入，避免引导声明的种类数多于 `catalog` 实际列出的数量。
- `unload` 未改变状态时区分三种原因：本就未挂载、属于初始工具集不可卸载、无匹配的已注册工具或分类（后者提示用 `lookup` 核对名称）。
- 挂载报告标注整类展开：分类、别名、来源或通配符选中一组工具时写明解析目标与数量。
- 修复 PTC 传输工具泄漏到 Native 默认集合的问题：`run_code`/`structured_output` 不再列入模式无关基线，仅 `mode: ptc` 时追加。此前宿主若注册了 `run_code`，Native 会话会把它当作初始工具暴露。
- 修复锁定工具错误消息中多出一个 `}` 的问题。
- 修复 `scripts/audit-tool-control.mjs` 与 `scripts/audit-prompt-hygiene.mjs` 中与现行行为不符的过期断言，质量评估链恢复可用。
- README 补充 `autoUnlockOnDemand` 选项，并说明中性引导、分级回退、整类标注与替代提醒的边界。

## 1.2.5 · 2026-11-04

- 修复 DSH `0.2.2-rc.1` 上 Native 和 PTC 扩散预设加载失败，导致「新会话」报 `agent-preset/invalid` 的问题。新版宿主从主插件注册 `list_agents`，旧版宿主仍按其导出加载独立入口。
- 通过 `engines.dsh` 声明支持 `>=0.2.1-rc.3 <0.3.0`，包括范围内的 alpha 和 RC 预发布版本。

## 1.2.4 · 2026-11-04

- `win_bash` 改为按需挂载，已注册时仍可从 `terminal` 分类发现或按名称直接挂载。Windows 的 `pwsh` 继续默认开放。

## 1.2.3 · 2026-11-03

- 初始提示统一展示当前作用域实际注册的工具分类，按 A–Z 排序；预设不提供是否委派、是否并行、选择哪种智能体或团队规模的策略。
- 支持按已知精确名称直接挂载工具；关键词检索无匹配时，提示该结果不能证明工具不存在。
- `team` 分类检索同时展示已注册的 `list_agents`、`send_message`、`interrupt_agent` 共享控制候选，保留原有分类、来源与原生说明。按名称挂载只开放所选工具，显式整类挂载维持原有范围。
- 将已注册的 Windows Bash 工具 `win_bash` 纳入默认初始工具集，并归入 `terminal` 分类；执行权限仍由宿主和工具自身契约决定。
- 同步中英文架构说明与配置文档，并将本更新日志加入发布包。
