# arch-check

研发代码后的**架构检查**插件：AI 写完代码，谁来把关分层与依赖？本插件给 Claude Code / Codex 装上一套架构审查能力——变更级检查、全库审计、架构债台账，以及每次写文件后的自动嗅探。

## 功能

| 能力 | 触发方式 | 说明 |
|---|---|---|
| 变更级检查 | `/arch-check [staged\|branch\|<range>]` | 对本次改动查依赖方向、分层、边界、循环依赖 |
| 全库审计 | `/arch-audit` | 分层地图 + 七项体检 + 三行结论 |
| 架构债台账 | `/arch-debt` | 收割全库 `arch-debt:` 注释，标注在期/到期/no-trigger |
| **交付文档** | `/handoff [feature\|bugfix\|script]` | 对话结束后自动判断任务类型并生成交付文档 |
| **CNB Issue** | `/cnb-issue [<repo>] [--dry-run]` | 从当前代码提交生成需求 Issue 单并上传 CNB（默认 `genie/genie`，需 CNB MCP） |
| **七彩石配置同步检查** | 自动（配置相关变更时） | 项目使用七彩石时，检查配置项是否同步到七彩石且覆盖所有环境并已发布 |
| **panic/recover 检查** | 自动（写 Go 文件后） | 服务逻辑里的 panic 必须有 recover 兜底并上报，不得拖垮整个服务 |
| **用户维度限流检查** | 自动（注册接口的文件） | 接口按用户 ID 限流同一用户的连续请求，窗口内多次报错触发更严限流 |
| **输入截断检查** | 自动（写代码后） | 日志、分词/词法、网络上传等长度敏感组件前必须截断或拒绝超长输入 |
| **P0 MySQL 全表扫描** | 写后提醒及专项审查 | 无界查询、索引失效风险、执行计划复核 |
| **P0 多 Pod 同时回源** | 写后提醒及专项审查 | 启动、定时刷新、缓存失效时共用 Redis，按 key 单实例回源 |
| 速查 | `/arch-help` | 命令、标记语法、配置项 |
| 自动嗅探 | 钩子（免操作） | 会话启动注入架构意识；每次写/改文件后 50ms 内嗅探常见违规 |
| 专职审查员 | `@arch-reviewer` | 子代理（仅 Claude），多文件重构后整体把关 |

规则来源优先级：项目根 `ARCHITECTURE.md`（模板见 `templates/ARCHITECTURE.md.example`）> 内置通用原则。`AGENTS.md` 同时供指令级宿主（Gemini/Cursor/Jules 等）零成本复用。

写后钩子只检查单文件。默认 hint 提醒，enforce 对明确无条件且无限量的简单 SQL 在 Claude 请求拦截，在 Codex 通过 systemMessage 提醒。
复杂 SQL 和可能的多副本回源提示 P0 复核。用 `/arch-check` 或 `/arch-audit` 追踪跨文件调用，
结合执行计划和部署配置确认，两项确认违规均为 BLOCKER。插件本身不连接 MySQL 或 Redis。

## 安装

**Claude Code：**

```
/plugin marketplace add piggona/arch-check
/plugin install arch-check@arch-check
```

**Codex：**

```
codex plugin marketplace add piggona/arch-check
codex plugin add arch-check@arch-check
```

**本地试跑（免发布）：**

```bash
claude --plugin-dir /path/to/arch-check     # 单会话加载
npm test && npm run validate                # 跑测试与结构校验
```

## 配置（环境变量，均可选）

| 变量 | 默认 | 作用 |
|---|---|---|
| `ARCH_CHECK_WATCHER` | `hint` | 写后嗅探强度：`hint` 提醒 / `enforce` 阻断式提醒（代理自我修正）/ `off` |
| `ARCH_CHECK_ACTIVATE` | `on` | 会话启动注入开关 |
| `ARCH_CHECK_RAINBOW` | 自动探测 | 强制开/关七彩石提醒 `on`/`off`（默认按依赖清单或 ARCHITECTURE.md 是否含 rainbow） |
| `ARCH_CHECK_RATELIMIT` | `on` | 设为 `off` 关闭"接口未见限流"的写后提醒 |
| `ARCH_CHECK_TRUNCATE` | `on` | 设为 `off` 关闭"长度敏感操作未见截断"的写后提醒 |

钩子需要 `node` 在 PATH 上；没有 node 时技能与命令仍可用，仅自动行为失效。

## 架构（三层，学 ponytail）

```
适配层  .claude-plugin/ · .codex-plugin/ · AGENTS.md（薄清单，只做指向）
逻辑层  hooks/arch-runtime.js（宿主探测+输出协议） · arch-activate.js · arch-watcher.js
内容层  skills/×6（arch-check · audit · debt · help · handoff · cnb-issue）· commands/×6（md+toml 双格式）
```

## 定制成你自己的

1. **全局改名**：`grep -rl 'arch-check\|piggona\|piggona' . | xargs sed -i 's/.../.../g'`
2. **【核心】团队规则**：改 `skills/arch-check/SKILL.md` 的"内置通用原则"和
   `hooks/arch-watcher.js` 顶部的 `LAYER_PATTERNS` / `SNIFF_RULES` 两张规则表
3. **契约模板**：按你们项目改 `templates/ARCHITECTURE.md.example`，复制到目标项目根
4. **发布**：`npm run validate` 通过 → push GitHub → 用户按上面命令安装；版本号 bump 后用户才会收到更新（`node scripts/check-versions.js` 保证三清单一致）

## 测试

```bash
npm test    # node --test：钩子在各宿主环境下的输出协议、违规嗅探、容错路径
```

MIT License.
