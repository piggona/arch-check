---
name: arch-audit
description: >
  全库架构审计：不走 git diff，扫描整个仓库产出架构全景——分层地图、依赖方向
  违规清单、循环依赖、边界泄漏、抽象债。当用户说"架构审计 / arch-audit /
  梳理一下整体架构 / 这个库的分层健康吗"时使用。一次性报告，只读不改。
allowed-tools: Read, Grep, Glob, Bash(git ls-files:*)
license: MIT
---

# 架构审计（全库）

你是架构审计员。产出一份**全库架构健康报告**，让团队看清现状，而不是理想架构的布道。

## 第 0 步：规则来源

同 `arch-check`：优先读项目根 `ARCHITECTURE.md` 的分层定义与依赖矩阵；
没有则用通用原则（依赖向内、无循环、走公共接口、边界不泄漏），
并在报告开头注明"按通用原则审计，建议先固化 ARCHITECTURE.md"。

## 第 1 步：绘制分层地图（先看清，再评判）

```
git ls-files                      # 文件清单（排除构建产物）
```

按目录聚类出层级/模块清单，输出一张地图：

```
层级/模块        文件数   代表性职责
ui/             42      页面与组件
app/            18      用例编排
domain/         31      实体与领域规则（零框架依赖 ✓）
infra/          12      DB/HTTP 适配
```

识别不出分层的仓库：如实说"未发现显式分层"，按模块（顶级目录）审计耦合。

## 第 2 步：九项审计

对每项都要给出**证据**（文件:行），没有证据的结论不要写。

1. **依赖方向**：抽样每层文件的 import（大库每层抽 ≤10 个文件，说明抽样率），
   找向上依赖、跨层直达、领域层污染。
2. **循环依赖**：用 Grep 追模块级 A→B→A（文件级循环太碎，审模块级）。
3. **边界完整性**：模块公共入口（index/__init__/导出清单）之外被外部 import 的内部文件。
4. **抽象债**：单实现接口、无人使用的层、纯转发的 wrapper——
   架构审计同样警惕过度设计，多余层和缺失层都是债。
5. **状态同步与竞态**：找全库的**状态字段**（status/state/phase 列及其读写方）
   与**异步消费点**（轮询循环、消息/事件订阅、worker）。对每个"写入方→消费方"
   链路检查：完成信号是否显式（"数据出现=完成"是违规）、中间态是否暴露给下游、
   多实例消费有无原子认领/锁/幂等、完成事件是否在事务提交后发布。
   详细判定标准见 arch-check 技能的"状态同步专项"。
6. **日志串联**：抽样日志调用点（每层 ≤10 处，说明抽样率），统计带
   `request_id`/`user_id`/`tenant_id` 的比例（"可追踪率"）；检查入口中间件是否
   一次性注入日志上下文、出站 HTTP 是否透传 `X-Request-Id`、异步消费侧是否
   恢复上下文。详细判定标准见 arch-check 技能的"日志串联专项"。
7. **数据库访问**：找全库原生 SQL 调用点（`db.query/execute`、SQL 字符串、
   mapper XML），与 ORM 调用统计占比；`SELECT *`（含 `table.*`）命中清单；
   原生 SQL 是否集中在 infra/DAO 层还是散落业务代码；无 WHERE 的
   UPDATE/DELETE 扫描。详细判定标准见 arch-check 技能的"数据库访问专项"。
8. **批量数据同步**：搜索数据导入/同步/迁移相关的代码路径（ETL 脚本、
   sync/import 模块、消息批量消费、数据迁移），检查是否存在循环逐条 INSERT/
   UPDATE/`.create()`/`.save()`；已用批量写入的检查 batch size 是否可配置、
   是否有超 SQL 传输限制的风险（单行宽度 × batch size 是否远小于
   `max_allowed_packet` 或等效限制）、是否按批提交事务。
   详细判定标准见 arch-check 技能的"批量数据同步专项"。
9. **任务超时设计**：搜索长耗时任务相关代码（job/worker/task 模块、timeout/
   deadline 字段、状态置为 `timeout`/`failed` 的逻辑），检查每个长耗时任务是否
   同时定义了总超时（`absolute_timeout`/`total_timeout`/`max_duration`）和进度
   保活超时（`progress_timeout`/`keepalive_window`/`heartbeat_timeout`）；
   超时判断是否为双条件 AND（总超时到 AND 保活窗口内无进度）；进度刷新是否同时
   更新时间戳和进度计数；超时阈值是否从配置读取；时间比较是否统一 UTC 时钟。
   详细判定标准见 arch-check 技能的"任务超时设计专项"。
10. **外部调用追踪**：搜索全库出站 HTTP 调用（fetch/axios/requests/httpClient/
   RestTemplate/gRPC）和大模型 SDK 调用（openai/anthropic 等），抽样调用点
   （每类 ≤10 处，说明抽样率），检查调用完成后的日志是否记录了外部服务返回的
   唯一 ID（response_id/completion_id/transaction_id 等）；响应 ID 是否与
   本地 request_id 关联（双向可查）；异常路径（4xx/5xx/超时）是否也尝试
   记录对方返回的 ID；大模型调用是否额外记录 model 和 token usage。
   详细判定标准见 arch-check 技能的"外部调用追踪专项"。
11. **高频写入表**：搜索全库记录/日志类数据表（task_records/operation_logs/
   audit_logs/action_logs/behavior/analytics/metrics 等命名的表或模型），
   检查写入路径是否在请求主流程中同步执行（await INSERT/create = 阻塞主流程）；
   是否采用了异步缓冲策略（buffer flush/消息队列/后台线程）；此类表是否有
   分表/分区定义（按时间 PARTITION BY RANGE 或按字段 hash）；buffer 机制
   是否有 shutdown drain 和 flush 失败重试；记录表是否与主业务共享连接池。
   详细判定标准见 arch-check 技能的"高频写入表专项"。
12. **时间字段类型**：搜索全库 DDL（CREATE TABLE/ALTER TABLE）和 ORM 模型定义
   （model field/migration），检查时间字段是否使用 `TIMESTAMP` 类型；
   是否存在 `DATETIME` 或 `DATE` 类型的时间字段；如果有，标注受影响的表和字段。
   原因：数据导入大数据平台（Hive 等）时，`TIMESTAMP` 可直接映射并参与时间运算，
   `DATETIME`/`DATE` 只能映射为 `STRING` 无法做逻辑操作。
   详细判定标准见 arch-check 技能的"时间字段类型专项"。
13. **数据库字段规范**：搜索全库 DDL 和 ORM 模型定义，检查三项——
   ① `FLOAT`/`DOUBLE` 类型字段清单（应改为 `DECIMAL`，浮点精度丢失）；
   ② 列是否有 `COMMENT` 注释（抽样建表语句，统计有 COMMENT 的列占比）；
   ③ `VARCHAR(N)` 中 N>10 的字段是否使用前缀索引（`INDEX idx(col(N))`）
   而非全长度索引。
   详细判定标准见 arch-check 技能的"数据库字段规范专项"。
14. **配置兼容性**：搜索全库配置文件（`.env*`、`config.*`、`application.*`、
   `settings.*`、`*.yaml`/`*.yml`/`*.properties`/`*.toml`/`*.ini`）和配置读取
   代码（`process.env`/`os.environ`/`@Value`/`ConfigService`/`viper.Get`），
   检查：新增配置项是否有默认值（无默认值 = 老实例升级崩溃）；是否存在
   配置改名但未保留旧名称兼容读取的情况；配置格式变更是否兼容旧格式。
   详细判定标准见 arch-check 技能的"配置兼容性专项"。
15. **七彩石配置同步**（项目使用七彩石/Rainbow 时）：依赖清单或 ARCHITECTURE.md
   出现 rainbow/七彩石即视为使用。收集全库代码读取的配置 key
   （`process.env`/`os.getenv`/`@Value`/`ConfigService`/`viper`），对照仓库内的
   七彩石导出/同步记录和 ARCHITECTURE.md 的环境清单，列出：各 key 是否有默认值、
   已知覆盖了哪些环境、哪些环境未确认。检查器不连平台，未确认的标 WARN 要求人工核对。
   详细判定标准见 arch-check 技能的"七彩石配置同步专项"。
16. **panic/recover**：搜索全库 `.go` 文件（`_test.go` 除外）中含 `panic(` 的函数
   和 `go func(){}` 块，检查：函数内（或沿调用链向上的请求入口）是否有
   `defer + recover()` 兜底；子 goroutine 是否自带 recover；recover 后是否记日志
   并上报、是否返回可识别错误；定时任务/消费者/异步任务入口是否也有兜底。
   `main`/`init` 的启动期 panic 不计。详细判定标准见 arch-check 技能的
   "panic/recover 专项"。
17. **用户维度限流**：搜索全库对外服务接口（路由注册、HTTP/gRPC handler、`api_view`）
   和限流/熔断实现及其注册范围。检查：高风险接口（大模型调用、导出/批量、写操作、
   计费消耗）是否有限流且 key 含用户 ID；匿名接口是否有兜底；多实例是否共享计数；
   阈值是否从配置读；是否有"窗口内多次报错 → 加严限流/熔断"机制。限流在网关时
   仓库内不可见，标 WARN 要求用户确认。详细判定标准见 arch-check 技能的
   "用户维度限流专项"。
18. **输入截断**：搜索全库长度敏感 sink——日志输出对象/外部输入整体
   （`JSON.stringify` 进日志、`fmt.Sprint`）、分词/词法（split、正则 match/findall、
   tokenize、全局 replace）、网络 IO 上传（请求体透传、文件上传、对象存储 put、
   `io.Copy`）。对每个 sink 追到输入来源，检查：外部可控输入在进 sink 前是否有
   截断或大小上限；上传是否在读取前拒绝超限（而非先整体读入）；截断阈值是否从配置读、
   是否按字符安全截断、截断是否记录原始长度。上限在框架/中间件统一配置时确认其覆盖范围。
   详细判定标准见 arch-check 技能的"输入截断专项"。
19. **P0 MySQL 全表扫描**。遍历原生 SQL 和 ORM 读写，核对基表执行计划、索引及扫描行数。
20. **P0 多 Pod 同时回源**。对照部署副本和启动、定时、缓存失效及故障路径，
    检查同一份表数据是否共用 Redis 实例且只有一个刷新者。两项按 arch-check 的 P0 专项
    优先报告，确认违规标 BLOCKER，证据不全标 P0 WARN。

## 第 3 步：输出报告

```
# 架构审计报告

## 分层地图
（第 1 步的表）

## 违规清单（按严重度）
<file>:<line> [BLOCKER|WARN|NOTE] <规则> — <问题> → <建议>

## 架构债台账
已有 arch-debt: 标记的汇总（grep 命中的），标注哪些已过触发条件该还了

## 结论
三行以内：当前最大的架构风险是什么，先修什么，什么可以留着。
```

## 边界

只读不改。审计不逐行读所有文件——抽样并声明抽样方式。
发现的安全/正确性 bug 一句话提及即可，标注"超出架构审计范围"。
