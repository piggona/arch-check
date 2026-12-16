---
name: arch-help
description: >
  arch-check 插件速查：列出全部命令、规则来源优先级、arch-debt 标记语法与配置项。
  当用户说"arch-help / 架构检查插件怎么用"时使用。
---

# arch-check 速查

## 命令

| 命令 | 作用 |
|---|---|
| `/arch-check [staged\|branch\|<range>]` | 变更后架构检查（默认 staged） |
| `/arch-audit` | 全库架构审计，产出健康报告 |
| `/arch-debt` | 收割 `arch-debt:` 标记 → 架构债台账 |
| `/handoff [feature\|bugfix\|script]` | 对话结束后生成交付文档（自动判断任务类型） |
| `/cnb-issue [<repo>] [--dry-run]` | 从代码提交生成需求 Issue 单并上传 CNB（默认 genie/genie，需 CNB MCP） |
| `/arch-help` | 本速查 |

## 规则来源优先级

1. 项目根 `ARCHITECTURE.md`（其次 `.arch/rules.md`、`docs/ARCHITECTURE.md`）
2. 没有契约时用内置通用原则：依赖向内、无循环、走公共接口、边界不泄漏、
   不过度设计、长耗时任务状态同步防竞态——显式完成信号（终态/事务后事件）、
   无中间态暴露、多实例原子认领或幂等，"数据出现" ≠ "步骤完成"；
   日志串联与来源标识——在线请求带 request_id、涉用户带 user_id、
   涉企业带 tenant_id/enterprise_id，入口注入日志上下文、异步边界显式延续；
   数据库访问——简单操作（建表/增删改查）走 ORM，原生 SQL 显式字段、
   禁止 SELECT *，无 WHERE 的 UPDATE/DELETE 是事故级违规；
   批量数据同步——禁止循环逐条插入，必须分批批量写入且控制 batch size
   不超过 SQL 传输限制；
   长耗时任务超时设计——必须同时设置总超时（absolute_timeout）和进度保活超时
   （progress_timeout），超时判断为双条件 AND（总超时到期 AND 保活窗口无进度），
   进度刷新同时更新时间戳+进度计数，阈值从配置读，时间比较统一 UTC；
   外部调用日志追踪——调用外部服务（大模型/业务 API/第三方服务）后日志必须记录
   对方返回的唯一 ID（response_id/completion_id/transaction_id），并与本地
   request_id 关联，异常路径也要记，大模型调用额外记 model 和 token usage；
   高频写入表——高并发业务的高频记录表写入不能阻塞主流程（buffer flush 或
   异步队列解耦），记录与业务事务隔离，此类大表必须按时间/字段分表存储，
   buffer 需有 shutdown drain 和 flush 失败重试，记录表用独立连接池；
   时间字段类型——数据表时间字段必须用 TIMESTAMP，禁止 DATETIME/DATE，
   原因是导入大数据平台（Hive 等）时 TIMESTAMP 可直接映射并参与时间运算，
   DATETIME/DATE 只能映射为 STRING 无法做逻辑操作；
   数据库字段规范——VARCHAR 长度 >10 必须前缀索引、每列必须有 COMMENT、
   禁止 FLOAT/DOUBLE 改用 DECIMAL（浮点精度丢失不适合业务计算）；
   配置兼容性——配置修改必须向后兼容，新增配置有默认值、改名保留旧名称、
   格式变更兼容旧格式、删除前确认无人使用；
   七彩石配置同步（项目使用七彩石时）——新增/修改/删除的配置项必须同步到七彩石
   且所有环境都同步并发布生效，读新 key 给默认值，配置变更与代码发版不交叉，
   无法确认是否同步时标 WARN 要求用户确认；
   panic/recover（Go）——服务逻辑里的 panic 必须在入口 defer+recover 兜底并上报
   （日志带 request_id 和堆栈、告警），再返回可识别错误；未 recover 的 panic 终结
   整个进程，recover 只捕获同一 goroutine，子 goroutine 须自带 recover；
   用户维度限流——对外接口按用户 ID 限流同一用户的连续请求（超限 429 + Retry-After），
   用户 ID 取自鉴权上下文而非客户端字段；接口在窗口内多次报错须触发更严格的限流/熔断，
   阈值从配置读、多实例共享计数；限流在网关时需用户确认，不默认已限流；
   输入截断——日志、分词/词法、网络 IO 上传等长度敏感组件前，外部可控输入必须截断
   或拒绝；上传在读取前按大小拒绝（413），阈值从配置读，按字符安全截断并记原始长度，
   限流不能替代截断

## arch-debt 标记语法

```
// arch-debt: <上限/风险>, <升级触发条件>, <关联/日期>
```

例：`// arch-debt: 订单直读库存表, 库存服务化时重构, #482`

## 自动行为（钩子）

- **会话启动**：注入一段简短架构意识提醒（提醒遵守项目 ARCHITECTURE.md）
- **每次写/改文件后**：轻量嗅探常见违规（分层 import、直捣内部路径、
  轮询式状态消费——提醒确认终态消费与原子认领、日志调用缺追踪 ID——
  提醒补 request_id/user_id/tenant_id、原生 SQL 简单操作与 SELECT *——
  提醒走 ORM 并显式列出字段、循环内逐条 INSERT/create——
  提醒改为批量写入并控制 batch size、超时逻辑缺保活判断或阈值硬编码——
  提醒补双窗口超时设计、外部服务调用日志缺响应 ID——
  提醒记录对方返回的唯一 ID 用于跨系统排查、主流程同步写入记录/日志类数据表——
  提醒改为 buffer flush 或异步队列解耦并注意分表、DDL/ORM 模型中时间字段使用
  DATETIME/DATE——提醒改为 TIMESTAMP 以兼容大数据平台映射、DDL/ORM 中数值字段
  使用 FLOAT/DOUBLE——提醒改为 DECIMAL 避免浮点精度丢失、CREATE TABLE 中列缺少
  COMMENT——提醒每列都加注释、VARCHAR(>10) 字段缺前缀索引——提醒使用前缀索引、
  修改配置文件（.env/yaml/properties 等）——提醒确认向后兼容既有配置；
  项目使用七彩石时，修改配置文件或代码新增配置 key 读取——提醒同步到七彩石
  所有环境并发布生效；Go 文件函数/匿名函数块里有 panic 且无 defer 也无 recover——
  提醒在入口 defer+recover 兜底并上报，recover 后无日志/上报或有 defer 无 recover——
  提醒确认并补上报；文件内注册了服务接口但未见限流实现——提醒按用户 ID 限流
  并在报错窗口触发加严限流，网关/中间件已统一限流时可在 ARCHITECTURE.md 注明；
  文件内把对象整体写日志、分词/正则处理或带请求体上传，但未见截断/长度上限——
  提醒在进入这些组件前截断输入）。
  提醒强度由 `ARCH_CHECK_WATCHER` 控制：`hint`（默认，仅提示）/
  `enforce`（输出阻断提醒，代理会自我修正）/ `off`

## 配置项（环境变量）

| 变量 | 默认 | 作用 |
|---|---|---|
| `ARCH_CHECK_WATCHER` | `hint` | 写后嗅探强度 hint/enforce/off |
| `ARCH_CHECK_ACTIVATE` | `on` | 会话注入开关 on/off |
| `ARCH_CHECK_RAINBOW` | 自动探测 | 强制开/关七彩石提醒 on/off（默认按依赖清单/ARCHITECTURE.md 是否含 rainbow） |
| `ARCH_CHECK_RATELIMIT` | `on` | 设为 `off` 关闭"接口未见限流"的写后提醒 |
| `ARCH_CHECK_TRUNCATE` | `on` | 设为 `off` 关闭"长度敏感操作未见截断"的写后提醒 |
