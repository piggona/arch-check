#!/usr/bin/env node
// arch-check — PostToolUse 钩子（matcher: Write|Edit）
//
// 研发代码后的自动架构嗅探：每次写/改文件后，读取该文件做**单文件级、零依赖、
// <50ms** 的快速检查。深度检查（循环依赖、跨模块图）是 /arch-check 技能的活，
// 这里只做"一眼就能看出的违规"，宁可漏报不可误伤。
//
// 强度（ARCH_CHECK_WATCHER）：
//   hint（默认）— 温和提醒，注入上下文，不打断工作流
//   enforce      — decision:block，代理看到 reason 后会自我修正
//   off          — 什么都不做
//
// 【定制点】SNIFF_RULES 是嗅探规则表——把你们团队的分层命名和禁配依赖填进来。

const { mysqlP0 } = require('./mysql-p0');
const fs = require('fs');
const path = require('path');
const { config, writeHookOutput, readHookInput } = require('./arch-runtime');

// ---------- 层级识别：按路径关键词猜文件属于哪一层 ----------
// 【定制点】改成你们的目录命名。匹配顺序即优先级。
const LAYER_PATTERNS = [
  { layer: 'domain', re: /(^|[\\/])(domain|entities|core|model)s?[\\/]/i },
  { layer: 'ui',     re: /(^|[\\/])(ui|web|pages|views|components|screens)[\\/]/i },
  { layer: 'infra',  re: /(^|[\\/])(infra|infrastructure|db|database|repositories|adapters|api)[\\/]/i },
  { layer: 'service',re: /(^|[\\/])(services|usecases|application|app)[\\/]/i },
];

// ---------- 禁配规则：某层文件里出现这些依赖特征 = 违规 ----------
// package 靠前缀匹配（"react" 命中 "react-dom"），相对路径靠层级关键词。
// 【定制点】按技术栈增删。
const SNIFF_RULES = [
  {
    layer: 'domain',
    banPkgs: ['react', 'vue', 'svelte', 'angular', 'express', 'koa', 'fastify',
              'next', 'sequelize', 'mongoose', 'prisma', 'typeorm', 'knex',
              'sqlalchemy', 'django', 'flask', 'fastapi', 'psycopg', 'pymysql', 'boto3'],
    banPathLayers: ['ui', 'infra'],
    why: '领域层不得依赖 UI / 基础设施（依赖只能向内）',
  },
  {
    layer: 'ui',
    banPathLayers: [], // UI 依赖 service/domain 合法；如需禁止直连 infra 在此加 'infra'
    why: '',
  },
];

function detectLayer(filePath) {
  const norm = filePath.replace(/\\/g, '/');
  for (const p of LAYER_PATTERNS) if (p.re.test(norm)) return p.layer;
  return null;
}

function readSource(filePath) {
  try { return fs.readFileSync(filePath, 'utf8'); } catch (e) { return null; }
}

// ---------- import 提取（JS/TS + Python，覆盖主流即可） ----------
function extractImports(source) {
  const found = [];
  const js = /(?:import[\s\S]{0,200}?from\s*|require\(\s*|import\(\s*)['"]([^'"]+)['"]/g;
  let m;
  while ((m = js.exec(source)) !== null) found.push(m[1]);
  const pyFrom = /^\s*from\s+([.\w]+)\s+import\s+/gm;
  while ((m = pyFrom.exec(source)) !== null) found.push(m[1].replace(/\./g, '/'));
  const pyImp = /^\s*import\s+([\w.]+)/gm;
  while ((m = pyImp.exec(source)) !== null) {
    if (!m[1].includes('.')) found.push(m[1]); // 排除相对 import 的误匹配交给 pyFrom
  }
  return [...new Set(found)];
}

function checkFile(filePath, source) {
  const layer = detectLayer(filePath);
  if (!layer) return null; // 识别不出层级 → 不猜，交给 /arch-check 深查

  const rule = SNIFF_RULES.find((r) => r.layer === layer);
  if (!rule) return null;

  const violations = [];
  for (const dep of extractImports(source)) {
    if (dep.startsWith('.') || dep.startsWith('/')) {
      // 相对路径：检查是否依赖了被禁层级
      for (const banned of rule.banPathLayers || []) {
        const re = new RegExp('(^|/)' + banned + '(/|$)', 'i');
        const seg = dep.replace(/^\.\.?\//, '');
        if (re.test('/' + seg + '/')) {
          violations.push(`${dep} → ${banned} 层`);
        }
      }
      // 直捣内部实现：跨目录引用 /internal/ /impl/
      if (/\/(internal|impl)\//i.test(dep) && !dep.startsWith('.')) {
        violations.push(`${dep} 越过公共接口直达内部实现`);
      }
    } else {
      // 外部包：前缀匹配禁配清单
      for (const pkg of rule.banPkgs || []) {
        if (dep === pkg || dep.startsWith(pkg + '/') || dep.startsWith(pkg + '.')) {
          violations.push(`${dep}（框架/基础设施依赖）`);
          break;
        }
      }
    }
  }

  if (!violations.length) return null;
  return {
    layer,
    file: filePath,
    msg: '疑似架构违规[' + layer + '层]: ' + violations.join('; ') +
      ' — ' + rule.why + '。误报则忽略并可用 /arch-check 复核。',
  };
}

// ---------- 状态同步嗅探：轮询/订阅式消费（NOTE 级提醒，永不阻断） ----------
// 长耗时任务状态同步的常见事故形态：消费方轮询"数据是否出现"当作"步骤完成"，
// 或多实例同时监听同一状态无认领/幂等保护。单文件静态判断不了对错，
// 只做温和提醒（hint 文案），即使 enforce 档也不 block——宁可漏报不可误伤。
const POLL_LOOP_RE = /while\s*\(\s*true|while\s+True|setInterval\s*\(|PollingLooper/i;
const CONSUME_RE = /SELECT\s|\.query\s*\(|\.findOne?\s*\(|subscribe\s*\(|\.consume\s*\(|on\s*\(\s*['"]message|@KafkaListener|from\s+\w+\s+import/i;

function sniffPollingConsumer(source) {
  if (POLL_LOOP_RE.test(source) && CONSUME_RE.test(source)) {
    return '状态同步提醒: 检测到轮询/订阅式消费 — 确认消费的是终态而非中间态' +
      '（"数据出现" ≠ "步骤完成"，完成信号应在全部数据落库后置位），' +
      '且多实例并发时有原子认领（UPDATE…WHERE status= 并查影响行数）或幂等保护。' +
      '详见 /arch-check 状态同步专项。';
  }
  return null;
}

// ---------- 日志串联嗅探：日志调用但缺追踪 ID（NOTE 级提醒，永不阻断） ----------
// 在线流程的日志要能通过 ID 串联并标识来源：request_id / user_id /
// tenant_id(enterprise_id)。单文件静态判断不了链路是否真的断了，
// 只做温和提醒。domain 层豁免——请求上下文应注入在调用方的 logger 里，
// 领域层日志不要求携带。
const LOG_CALL_RE = /(?:logger|log|logging)\s*\.\s*(?:info|warn|warning|error|debug|trace)\s*\(|console\.\s*(?:log|info|warn|error)\s*\(/;
const TRACE_ID_RE = /request_?id|requestid|trace_?id|x-request-id|correlation_?id|user_?id|userid|tenant_?id|enterprise_?id|_ctx|loggerContext|mdc/i;

function sniffLogTrace(source, layer) {
  // 只针对服务端代码（service/infra 层）：domain 的上下文应注入在调用方；
  // ui 层多为前端组件，无 request_id 概念；识别不出层级的多为脚本/入口，
  // 宁可漏报不误伤——全部豁免，深查交给 /arch-check 日志串联专项。
  if (layer !== 'service' && layer !== 'infra') return null;
  if (LOG_CALL_RE.test(source) && !TRACE_ID_RE.test(source)) {
    return '日志串联提醒: 检测到日志调用但文件内未见 request_id/user_id/tenant_id — ' +
      '在线流程的日志应通过 ID 串联并标识来源（请求带 request_id、涉用户带 user_id、' +
      '涉企业带 tenant_id/enterprise_id，入口注入日志上下文而非层层传参）。' +
      '详见 /arch-check 日志串联专项。';
  }
  return null;
}

// ---------- 数据库访问嗅探：SELECT * 与裸 SQL 简单操作 ----------
// SELECT * 是确定性文本违规 → 可 enforce block；
// 裸 SQL 的 INSERT/UPDATE/DELETE/CREATE TABLE/ALTER TABLE 只温和提醒
// （单文件判断不了项目是否有 ORM、该语句是否属于合理的复杂查询例外）。
// 注意：count(*) 合法，不会被 SELECT_STAR_RE 误伤（select 与 * 之间需空白）。
const SELECT_STAR_RE = /select\s+\*/i;
const RAW_DML_RE = /\b(insert\s+into|update\s+[\w."`\[\]]+\s+set|delete\s+from|create\s+table|alter\s+table)\b/i;

function sniffSqlUsage(source) {
  // hard: 确定性违规（SELECT *），enforce 档可 block
  // note: 仅提醒（裸 DML/DDL——单文件判断不了项目是否有 ORM、
  //       该语句是否属于合理的批量优化例外）
  let hard = null;
  let note = null;
  if (SELECT_STAR_RE.test(source)) {
    hard = '数据库访问违规[使用 SELECT *] — 原生 SQL 必须显式列出字段，' +
      '禁止 SELECT *（含 table.*）：表加列即隐式行为变更、破坏覆盖索引、' +
      '按列序取值直接错位。详见 /arch-check 数据库访问专项。误报则忽略。';
  }
  if (RAW_DML_RE.test(source)) {
    note = '数据库访问提醒[原生 SQL 简单操作] — 建表/增/删/改等简单操作应优先走' +
      'ORM（migration + 模型）；确属合理例外（批量优化、复杂查询）请注明理由并' +
      '集中在 infra/DAO 层。详见 /arch-check 数据库访问专项。';
  }
  return { hard, note };
}

// ---------- 任务超时设计嗅探：缺双窗口超时或阈值硬编码 ----------
// 检测思路：
//   hard（可 enforce block）：文件同时出现"任务超时相关词"和"任务开始时间字段"，
//     但没有出现任何保活字段（last_progress_at / heartbeat_at / progress_timeout…）。
//     这强烈暗示是单窗口超时实现，会误杀正在推进的大任务。
//   note（永不 enforce）：超时相关变量对比大数字字面量（可能是硬编码阈值）。
// 豁免：文件里已经出现保活相关关键词 → 认为已考虑双窗口，静默。
// 宽松策略：两个独立的 RE 分别测，只要同时命中才触发——而非要求在 120 字符内相邻。
const TIMEOUT_WORD_RE = /\b(?:timeout|timed_out|time_out|deadline|max_duration|absolute_timeout|elapsed|超时)\b/i;
const START_TIME_RE   = /\b(?:started_at|start_time|begin_time|create_time|created_at|startedAt|createdAt)\b/i;
const KEEPALIVE_FIELD_RE = /last_progress(?:_at)?|progress_at|heartbeat_at|heartbeat|keepalive|progress_timeout|progress_ttl|PROGRESS_TIMEOUT/i;
// 超时阈值硬编码：timeout/deadline 等词附近紧跟比较运算符和大数字（≥3位 = ≥100）
const HARDCODED_SECONDS_RE = /\b(?:timeout|deadline|ttl|max_duration)\b[^;\n]{0,40}[><=!]{1,2}\s*\d{3,}\b(?!\s*\*)/i;

function sniffTimeoutDesign(source) {
  let hard = null;
  let note = null;
  // 同时检测到超时词 + 任务开始时间字段，但无保活字段 → 单窗口超时
  if (TIMEOUT_WORD_RE.test(source) && START_TIME_RE.test(source) && !KEEPALIVE_FIELD_RE.test(source)) {
    hard = '任务超时设计违规[单窗口超时] — 检测到超时判断与任务开始时间比较，' +
      '但未见保活字段（last_progress_at / heartbeat_at / progress_timeout）：' +
      '只比较总运行时间会误杀正在推进的大任务。' +
      '需同时设置总超时（absolute_timeout）和进度保活超时（progress_timeout），' +
      '超时条件为"总超时到期 AND 保活窗口内无进度"。' +
      '详见 /arch-check 任务超时设计专项。误报则忽略。';
  }
  // 超时阈值硬编码（无保活字段时才提醒，避免双重提醒）
  if (!hard && HARDCODED_SECONDS_RE.test(source) && TIMEOUT_WORD_RE.test(source)) {
    note = '任务超时设计提醒[阈值硬编码] — 超时阈值直接写在代码里，' +
      '应改为从环境变量/配置中心读取（便于不同环境调优）。' +
      '详见 /arch-check 任务超时设计专项。';
  }
  return { hard, note };
}

// ---------- 批量数据同步嗅探：循环内逐条写入数据库 ----------
// 在循环体内检测到单条 INSERT/ORM create/save = 确定性违规，enforce 可 block。
// 检测策略：源码中同时出现循环模式 + 循环内的单条写入模式。
// 这里用宽松匹配——实际 AST 分析交给 /arch-check 深查，嗅探只管明显的。
const LOOP_HEAD_RE = /\bfor\s*\(|\bfor\s+\w+\s+(?:in|of)\b|\bwhile\s*\(|\.forEach\s*\(|\.map\s*\(/;
// 循环体内逐条写：ORM 单条创建或原生 INSERT（非 bulk/batch/many 系列）
const SINGLE_INSERT_RE = /\.create\s*\(\s*\{|\.save\s*\(|\.insert\s*\(\s*\{|db\.\s*execute\s*\(\s*['"`]INSERT\b|\.execute\s*\(\s*['"`]INSERT\b|session\.\s*add\s*\(/i;
// 批量写入的合法关键词——如果也出现了，说明不是逐条（降低误伤）
const BULK_API_RE = /bulk_create|bulkCreate|createMany|insertMany|bulk_save|executemany|execute_many|COPY\s|LOAD\s+DATA|batch_size|batchSize|BATCH_SIZE|addAll\s*\(|saveAll\s*\(/i;

function sniffLoopInsert(source) {
  if (!LOOP_HEAD_RE.test(source)) return null;
  if (!SINGLE_INSERT_RE.test(source)) return null;
  if (BULK_API_RE.test(source)) return null; // 有批量 API 引用 → 大概率不是逐条
  return '批量同步违规[循环逐条写入数据库] — 同步/导入数据禁止循环逐条 INSERT/create' +
    '（N 条 = N 次数据库往返，数据量大即耗时爆炸、连接池耗尽）。' +
    '应改为分批批量写入（bulk_create/createMany/多行 INSERT），' +
    '每批控制在 SQL 传输限制以内（常见 500-5000 行一批）。' +
    '详见 /arch-check 批量数据同步专项。误报则忽略。';
}

// ---------- 外部调用追踪嗅探：调用外部服务日志缺响应 ID ----------
// 检测到 HTTP 客户端调用/大模型 SDK 调用 + 日志调用，但文件内未见任何外部响应 ID
// 相关关键词 → NOTE 级提醒（单文件判断不了是否真的没记，宁可漏报不误伤）。
// 豁免：test/测试文件、mock 文件；ui 层（前端调用通常不打服务端日志）。
const EXT_CALL_RE = /\b(?:fetch\s*\(|axios\s*[.(]|httpClient\s*[.(]|requests\s*\.\s*(?:get|post|put|patch|delete)|http\.\s*(?:post|get|put|patch|delete)\s*\(|RestTemplate|gRPC|openai\s*\.|anthropic\s*\.|completions\s*\.\s*create\s*\(|messages\s*\.\s*create\s*\(|chat\s*\.\s*create\s*\()/i;
const EXT_RESP_ID_RE = /response_?id|completion_?id|transaction_?id|external_?(?:id|request_?id)|resp(?:onse)?\.(?:data\.)?id\b|result\.id\b|\.headers?\[?\s*['"]x-request-id|x-trace-id/i;

function sniffExternalCallTrace(source, layer) {
  // ui 层豁免（前端组件不在此检查范围）
  if (layer === 'ui') return null;
  // 需要同时有外部调用 + 日志调用才触发（无日志 → 日志串联专项会管）
  if (!EXT_CALL_RE.test(source)) return null;
  if (!LOG_CALL_RE.test(source)) return null;
  // 文件内出现了外部响应 ID 相关关键词 → 认为已处理，静默
  if (EXT_RESP_ID_RE.test(source)) return null;
  return '外部调用追踪提醒: 检测到外部服务调用（HTTP/SDK）与日志调用，但文件内未见' +
    '外部服务响应 ID（response_id/completion_id/transaction_id 等）—— ' +
    '调用外部服务后的日志应记录对方返回的唯一 ID，用于跨系统排查循迹' +
    '（只有本地 request_id 不够，故障时需要拿对方的 id 去对方系统查）。' +
    '详见 /arch-check 外部调用追踪专项。';
}

// ---------- 高频写入表嗅探：主流程同步写入记录表 ----------
// 检测思路：文件同时出现"记录/日志/流水类表名关键词"和"同步写入"（非异步/buffer），
// 且位于 service 层（主流程代码）→ NOTE 级提醒。
// 因为单文件无法确定业务是否高频、表是否该分表，只做温和提醒，永不 enforce。
// 豁免：出现了 buffer/queue/async 解耦关键词 → 认为已做异步化处理。
// 匹配记录/日志类表名——仅在以下场景触发：
// 蛇形命名（task_records、audit_logs）：用复合词匹配，避免单独 "log" 误伤 console.log
// 驼峰命名（AuditLog、TaskRecord）：要求大写开头的组合词
const RECORD_TABLE_SNAKE_RE = /\b(?:task_records?|audit_?logs?|action_logs?|operation_logs?|event_logs?|behavior_?logs?|call_logs?|api_logs?|trace_logs?|access_logs?|change_logs?|history_logs?)\b/i;
const RECORD_TABLE_CAMEL_RE = /(?:Record|Log|Audit|Trail|History|Metric)(?:s?\b|[A-Z])/;
const SYNC_WRITE_RE = /(?:await\s+)?(?:db\.\s*(?:execute|query|insert)\b|\.create\s*\(\s*\{|\.save\s*\(|\.insert\s*\(|INSERT\s+INTO\b)/i;
const ASYNC_BUFFER_RE = /\b(?:buffer|flush|enqueue|publish|emit|push\s*\(|addToQueue|sendMessage|produce|MQ|kafka|rabbitMQ|redis\s*\.\s*(?:lpush|rpush|xadd)|channel\.\s*(?:send|publish)|queue\.\s*(?:add|push|publish|send))\b/i;
const PARTITION_RE = /\b(?:partition|partitioned|sharding|shard|分表|分区)\b/i;

function sniffHighFreqWrite(source, layer) {
  // 只针对 service 层（主流程代码）；infra 层可能是 DAO 本身不误伤
  if (layer !== 'service') return null;
  // 需要同时出现记录表关键词 + 同步写入
  if (!RECORD_TABLE_SNAKE_RE.test(source) && !RECORD_TABLE_CAMEL_RE.test(source)) return null;
  if (!SYNC_WRITE_RE.test(source)) return null;
  // 已有异步/buffer 解耦 → 静默
  if (ASYNC_BUFFER_RE.test(source)) return null;
  return '高频写入表提醒: 检测到在主流程中同步写入记录/日志类数据表 — ' +
    '高并发场景下，此类高频写入不应阻塞主流程（每次请求一个 INSERT = ' +
    '写入延迟直接加到响应时间上，数据库压力倍增）。' +
    '应改为 buffer flush（内存攒批+定时刷盘）或异步队列解耦。' +
    '同时注意此类大数据量表需按时间/字段分表存储，避免单表膨胀。' +
    '详见 /arch-check 高频写入表专项。';
}

// ---------- 时间字段类型嗅探：DDL/ORM 中使用 DATETIME/DATE 而非 TIMESTAMP ----------
// 检测思路：DDL（CREATE TABLE / ALTER TABLE）中出现 DATETIME 或 DATE 类型定义，
// 或者 ORM 模型定义中出现 DateTime/DateField/DateTimeField 映射为非 TIMESTAMP。
// 这是确定性文本违规（和 SELECT * 类似），enforce 档可 block。
// 豁免：注释行、字符串字面量中的 DATETIME（如日志文本）、TIMESTAMP 类型本身、
//        已有 arch-debt 标记的行。
// 注意：DATE 单独出现在 SQL 中非常常见（如 DATE() 函数、CURRENT_DATE），
//        只在明确的列定义上下文中才算违规——需要前面有列名或逗号+空白。
const DDL_CONTEXT_RE = /\b(?:CREATE\s+TABLE|ALTER\s+TABLE)\b/i;
// 列定义中的 DATETIME：列名后紧跟 DATETIME（不带 TIMESTAMP 前缀）
const COL_DATETIME_RE = /\b(?:DATETIME)\b/i;
// 列定义中的 DATE（独立类型，排除 TIMESTAMP / DATETIME / DATE() 函数 / UPDATE 语句中的赋值）
// 策略：在 DDL 上下文中，单独的 DATE 类型——前面是列名或逗号，后面是空白/逗号/括号/NOT/NULL/DEFAULT
const COL_DATE_RE = /\bDATE\b(?!\s*\(|\s*TIME)/i;
// ORM 模型中的 DateTime/DateField 类型定义（非 TIMESTAMP 映射）
const ORM_DATETIME_RE = /\b(?:DateTimeField|DateField|Column\s*\(\s*(?:DateTime|Date)\s*[,)]|type:\s*['"](?:datetime|date)['"]|@Temporal)/i;
// TIMESTAMP 合法关键词——如果同行/同上下文有 TIMESTAMP，说明已正确使用
const TIMESTAMP_RE = /\bTIMESTAMP\b/i;

function sniffDatetimeType(source) {
  // 需要有 DDL 上下文或 ORM 模型定义
  const hasDDL = DDL_CONTEXT_RE.test(source);
  const hasORM = ORM_DATETIME_RE.test(source);
  if (!hasDDL && !hasORM) return null;

  // DDL 中有 DATETIME 或独立 DATE
  if (hasDDL) {
    const hasDatetime = COL_DATETIME_RE.test(source);
    const hasDate = COL_DATE_RE.test(source);
    // 如果文件同时有 TIMESTAMP 说明可能是混用——仍然报 DATETIME/DATE 的问题
    if (hasDatetime || hasDate) {
      const types = [hasDatetime && 'DATETIME', hasDate && 'DATE'].filter(Boolean).join('/');
      return '时间字段类型违规[使用 ' + types + '] — 数据表时间字段应使用 TIMESTAMP 类型，' +
        '禁止 DATETIME/DATE。原因：数据导入大数据平台（Hive 等）时，TIMESTAMP 可直接映射并' +
        '参与时间运算（比较/过滤/分区裁剪），而 DATETIME/DATE 只能映射为 STRING，' +
        '无法直接做逻辑运算，每次使用需额外 CAST 且格式不一致时静默返回 NULL。' +
        '详见 /arch-check 时间字段类型专项。超出 TIMESTAMP 范围的合理例外需标注 arch-debt。';
    }
  }

  // ORM 模型定义中有 DateTime/DateField（非 TIMESTAMP 映射）
  if (hasORM) {
    // 如果文件内同时有 TIMESTAMP 关键词，可能已经显式指定了——但 ORM_DATETIME_RE
    // 命中的是 Column(DateTime) 等，说明未用 TIMESTAMP，仍然报
    return '时间字段类型违规[ORM 模型使用 DateTime/Date 映射] — ORM 模型的时间字段应确保' +
      '映射到数据库时生成 TIMESTAMP 类型（而非 DATETIME/DATE）。' +
      'SQLAlchemy 用 Column(TIMESTAMP)，TypeORM 用 { type: "timestamp" }，' +
      'Django 需确认 migration 输出。' +
      '原因：DATETIME/DATE 导入 Hive 后映射为 STRING，无法直接做时间运算。' +
      '详见 /arch-check 时间字段类型专项。';
  }

  return null;
}

// ---------- 数据库字段规范嗅探：FLOAT/DOUBLE 类型、列注释、前缀索引 ----------
// FLOAT/DOUBLE 在 DDL/ORM 中是确定性违规（和 DATETIME 类似）→ hard 级，enforce 可 block。
// 列缺 COMMENT 和缺前缀索引 → note 级（单文件无法确认全貌，只做温和提醒）。

// FLOAT/DOUBLE 列类型（DDL 上下文）
const COL_FLOAT_DOUBLE_RE = /\b(?:FLOAT|DOUBLE(?:\s+PRECISION)?)\b/i;
// ORM 中的 Float/Double 类型映射
const ORM_FLOAT_DOUBLE_RE = /\b(?:FloatField|DoubleField)\b|Column\s*\(\s*(?:Float|Double)\s*[,)]|type:\s*['"](?:float|double)['"]/i;

function sniffFloatDouble(source) {
  const hasDDL = DDL_CONTEXT_RE.test(source);
  const hasORM = ORM_FLOAT_DOUBLE_RE.test(source);
  if (!hasDDL && !hasORM) return null;

  if (hasDDL && COL_FLOAT_DOUBLE_RE.test(source)) {
    return '数据库字段规范违规[使用 FLOAT/DOUBLE 类型] — DDL 中检测到 FLOAT 或 DOUBLE 类型，' +
      '应改为 DECIMAL。FLOAT/DOUBLE 是浮点类型，存在精度丢失问题（如 0.1+0.2≠0.3），' +
      '不适合存储金额、数量等需要精确计算的业务数据。' +
      '正确做法：DECIMAL(M,D)，M 为总位数，D 为小数位数。' +
      '详见 /arch-check 数据库字段规范专项。误报则忽略。';
  }

  if (hasORM) {
    return '数据库字段规范违规[ORM 模型使用 Float/Double 映射] — ORM 模型的数值字段应确保' +
      '映射到数据库时生成 DECIMAL 类型（而非 FLOAT/DOUBLE）。' +
      'SQLAlchemy 用 Column(Numeric) 或 Column(DECIMAL)，TypeORM 用 { type: "decimal" }，' +
      'Django 用 DecimalField。FLOAT/DOUBLE 存在浮点精度问题。' +
      '详见 /arch-check 数据库字段规范专项。误报则忽略。';
  }

  return null;
}

// 列注释检测：DDL 中 CREATE TABLE 但无 COMMENT 关键词 → note 级
function sniffColumnComment(source) {
  // 只有 CREATE TABLE 时才检查（ALTER TABLE ADD COLUMN 通常是单列，COMMENT 可选）
  if (!/\bCREATE\s+TABLE\b/i.test(source)) return null;
  // 如果文件中出现了 COMMENT 关键词，认为开发者有注释意识，静默
  if (/\bCOMMENT\b/i.test(source)) return null;
  return '数据库字段规范提醒[列缺少 COMMENT] — CREATE TABLE 中未见 COMMENT 定义 — ' +
    '每个列都应有 COMMENT 注释，说明字段含义、取值范围和业务用途，' +
    '方便后续维护和数据字典自动生成。' +
    '详见 /arch-check 数据库字段规范专项。';
}

// 前缀索引检测：DDL 中 VARCHAR(>10) 且无前缀索引语法 → note 级
// 前缀索引语法示例：INDEX idx_col (col(10))
const PREFIX_INDEX_RE = /INDEX\s+\w+\s*\([^)]*\w+\s*\(\s*\d+\s*\)/i;

function sniffPrefixIndex(source) {
  if (!DDL_CONTEXT_RE.test(source)) return null;

  // 检查是否存在 VARCHAR(N)，N > 10
  let hasLongVarchar = false;
  const re = /VARCHAR\s*\(\s*(\d+)\s*\)/gi;
  let m;
  while ((m = re.exec(source)) !== null) {
    if (parseInt(m[1], 10) > 10) {
      hasLongVarchar = true;
      break;
    }
  }
  if (!hasLongVarchar) return null;

  // 已有前缀索引 → 静默
  if (PREFIX_INDEX_RE.test(source)) return null;

  return '数据库字段规范提醒[长字符串字段缺前缀索引] — DDL 中检测到 VARCHAR 长度 >10 的字段，' +
    '但未见前缀索引定义（如 INDEX idx_col (col(10))）。' +
    '长字符串字段建立索引时应使用前缀索引，减少索引空间占用并提升查询性能。' +
    '前缀长度通常取 10 或根据字段选择性调优。' +
    '详见 /arch-check 数据库字段规范专项。';
}

// ---------- 配置兼容性嗅探：修改配置文件时提醒检查向后兼容 ----------
// 检测文件路径是否为配置文件（.env, config.*, application.*, settings.* 等）。
// NOTE 级提醒，永不 enforce——配置兼容性是语义判断，无法从文本自动确定。
const CONFIG_FILE_RE = /(?:^|[\\/])(?:\.env(?:\.\w+)?$|(?:config|application|settings|appsettings)\.[^/\\]+$)|\.(?:ya?ml|toml|ini|properties|conf)$/i;

function sniffConfigCompat(filePath) {
  if (!CONFIG_FILE_RE.test(filePath)) return null;
  return '配置兼容性提醒: 检测到配置文件被修改 — 请确认本次改动向后兼容既有配置：' +
    '新增配置项应有默认值（老版本升级时不因缺少新配置而报错）；' +
    '修改配置项名称/格式时保留对旧名称/格式的兼容读取；' +
    '删除配置项前确认所有环境已不再使用。' +
    '详见 /arch-check 配置兼容性专项。';
}

// ---------- 七彩石（Rainbow）配置同步嗅探 ----------
// 项目使用七彩石配置中心时，配置项以七彩石为准、每个环境一套独立分组——
// 代码/配置文件里新增的 key 若没在七彩石各环境同步并发布，实例上线即读不到。
// 单文件判断不了"同步了没有"，只做 NOTE 级提醒，永不 enforce。
// 项目是否使用七彩石：依赖清单或 ARCHITECTURE.md 出现 rainbow/七彩石；
// 可用 ARCH_CHECK_RAINBOW=on|off 强制开/关（探测不准时兜底）。
const RAINBOW_DEP_FILES = ['pom.xml', 'package.json', 'go.mod', 'requirements.txt',
  'build.gradle', 'ARCHITECTURE.md'];
const RAINBOW_RE = /rainbow|七彩石/i;
const CONFIG_READ_RE = /process\.env\.\w+|os\.environ|os\.getenv\s*\(|@Value\s*\(\s*['"]\$\{|\bConfigService\b|config\.get\s*\(\s*['"]|viper\.\w+\s*\(\s*['"]/;
let rainbowCache = null;

function findProjectRoot(start) {
  let dir = start;
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return start;
}

function usesRainbow() {
  if (rainbowCache !== null) return rainbowCache;
  const forced = (process.env.ARCH_CHECK_RAINBOW || '').toLowerCase();
  if (forced === 'on') return (rainbowCache = true);
  if (forced === 'off') return (rainbowCache = false);
  rainbowCache = false;
  try {
    const root = findProjectRoot(process.cwd());
    for (const name of RAINBOW_DEP_FILES) {
      const f = path.join(root, name);
      if (fs.existsSync(f) && RAINBOW_RE.test(fs.readFileSync(f, 'utf8'))) {
        rainbowCache = true;
        break;
      }
    }
  } catch (e) { /* 读不到就当没用，宁可漏报 */ }
  return rainbowCache;
}

function sniffRainbowSync(filePath, source) {
  if (!usesRainbow()) return null;
  const touchedConfig = CONFIG_FILE_RE.test(filePath) || CONFIG_READ_RE.test(source || '');
  if (!touchedConfig) return null;
  return '七彩石同步提醒: 本次改动涉及配置项 — 请确认已同步到七彩石平台对应分组，' +
    '且所有环境（开发/测试/预发布/正式等，以项目实际环境清单为准）均已同步并发布生效；' +
    '代码读取新配置项应给默认值，避免配置变更与代码发版交叉导致实例读不到配置。' +
    '详见 /arch-check 七彩石配置同步专项。';
}

// ---------- panic/recover 嗅探：服务逻辑里的 panic 必须 recover 并上报 ----------
// Go 里未 recover 的 panic 会终结整个进程——接口逻辑中一个坏请求就能打挂整个服务。
// 按函数块判断：块内有 panic( 且既无 recover 也无 defer = 确定性缺失（可 enforce）；
// 有 defer 无 recover（可能是 defer handle() 模式）或 recover 后无上报 = 仅提醒。
// main/init 允许启动期 panic；_test.go 不检查。
const GO_PANIC_RE = /(^|[^\w.])panic\s*\(/;
const REPORT_RE = /log\.|logger|sentry|report|metrics|alert|\.Errorf?\s*\(|\.Warnf?\s*\(|\.Error\s*\(|\.Printf\s*\(|print[kl]?[ln]?\s*\(/i;

function sniffPanicRecover(filePath, source) {
  if (!/\.go$/.test(filePath) || /_test\.go$/.test(filePath)) return null;
  if (!GO_PANIC_RE.test(source)) return null;
  let hard = null;
  const notes = [];
  const chunks = source.split(/\n(?=\s*func\b)/);
  chunks.forEach((chunk) => {
    if (!GO_PANIC_RE.test(chunk)) return;
    const head = chunk.match(/^\s*func\s*(?:\([^)]*\))?\s*(\w+)\s*\(/);
    const name = head ? head[1] : '';
    if (name === 'main' || name === 'init') return;
    const line = source.slice(0, source.indexOf(chunk)).split('\n').length;
    const where = name ? `函数 ${name}` : `匿名函数块`;
    if (/\brecover\s*\(/.test(chunk)) {
      if (!REPORT_RE.test(chunk)) {
        notes.push(`panic/recover 提醒: ${where} 已 recover 但块内未见日志/上报调用 — recover 后必须记录并上报（日志带 request_id、错误栈，必要时告警），否则故障被静默吞掉。`);
      }
      return;
    }
    if (/\bdefer\b/.test(chunk)) {
      notes.push(`panic/recover 提醒: ${where} 含 panic 且有 defer 但块内无 recover — 确认延迟函数里确实做了 recover，否则 panic 会终结进程。`);
      return;
    }
    hard = hard || `panic/recover 违规: ${where}（约第 ${line} 行）直接 panic，既无 defer 也无 recover — 未捕获的 panic 会终结整个进程、影响全部接口可用性。在请求入口用 defer + recover() 兜底并上报。`;
  });
  return hard || notes.length ? { hard, note: notes.join(' ') || null } : null;
}

// ---------- 用户维度限流嗅探：注册了接口但文件内未见限流 ----------
// 限流常在网关/中间件统一做，单文件判断不了有没有——只提醒，永不 enforce。
// 命中条件：文件内有接口注册特征（Express/FastAPI/Flask/Spring/gRPC/gin 等）
// 且全文件没有任何限流/熔断相关标识。ARCH_CHECK_RATELIMIT=off 可关闭。
const ROUTE_RE = /@(?:app|router|bp|blueprint|api|ns)\.(?:get|post|put|patch|delete|route)\s*\(|@(?:Request|Get|Post|Put|Delete|Patch)Mapping\b|\.Handle(?:Func)?\s*\(\s*["'`]|\b\w+\.(?:GET|POST|PUT|DELETE|PATCH|get|post|put|delete|patch)\s*\(\s*["'`]\s*\/|add_api_route\s*\(|@api_view\b|@app\.(?:get|post|route)\s*\(|@(?:Get|Post|Put|Delete)\(\s*["'`]\/|\.Group\s*\(\s*["'`]/;
const LIMIT_RE = /rate.?limit|limiter|throttle|令牌桶|滑动窗口|漏桶|限流|熔断|circuit.?breaker|semaphore|too.?many.?requests|\b429\b/i;

function sniffRateLimit(filePath, source) {
  if ((process.env.ARCH_CHECK_RATELIMIT || '').toLowerCase() === 'off') return null;
  if (!ROUTE_RE.test(source) || LIMIT_RE.test(source)) return null;
  return '用户维度限流提醒: 本文件注册了服务接口，但文件内未见限流相关实现 — ' +
    '服务接口应按用户 ID 维度对同一用户的连续请求限流；接口在一个窗口内多次报错时，' +
    '应触发更严格的限流/熔断。若已在网关或中间件统一限流，确认限流 key 含用户 ID 且覆盖报错窗口，' +
    '可在 ARCHITECTURE.md 注明中间件位置。详见 /arch-check 用户维度限流专项。';
}

// ---------- 输入截断嗅探：长度敏感组件前必须截断 ----------
// 日志、字符串分词/词法、网络上传对输入长度敏感：未截断的外部输入写日志会刷爆磁盘、
// 整段分词会吃满 CPU/内存、无上限的上传会打满带宽和存储。
// 单文件判断不了输入是否"外部可控"，只按"出现敏感 sink 且全文件无截断"提醒，
// 永不 enforce。ARCH_CHECK_TRUNCATE=off 可关闭。
const TRUNC_SINKS = [
  { name: '日志', re: /(?:log|logger|logging|logr|zap|slog|printk)\w*\.(?:info|warn|warning|error|debug|fatal|trace|printf?|infof|warnf|warningf|errorf|debugf|fatalf)\s*\([^;]*(?:JSON\.stringify|\.toString\(\)|\.to_string\(\)|\.repr\(\)|str\(|repr\(|fmt\.Sprint|fmt\.Errorf)/i },
  { name: '分词/词法', re: /\.split\(\s*['"]|\.rsplit\(|\.tokenize\(|\bword_tokenize\(|re\.(?:split|findall|finditer|sub)\(|regexp?\.(?:MustCompile|compile|match)\s*\(|strings\.(?:Split|Fields)\s*\(|\.match(?:All)?\s*\(\s*\/|\.replace\s*\(\s*\/[^/]*[gimsuy]*\s*,/i },
  { name: '网络IO/上传', re: /(?:upload|put_object|putObject|upload_file|uploadFile|send_body|sendBody|sendBeacon)\s*\(|requests\.(?:post|put|request)\s*\(|http\.(?:Post|put)\s*\(|fetch\s*\(\s*[^)]*\bbody\s*:|\.send\s*\(\s*(?:body|data|payload|form|JSON\.stringify|buffer)\b|io\.Copy\s*\(|\.write\s*\(\s*(?:body|data|payload|buffer|chunk)\b/i },
];
// 【定制点】补你们项目里的截断工具函数名/上限常量名，避免已截断的文件被提醒。
const TRUNC_RE = /truncat|\b\w*max\w*(?:len|length|size|bytes|chars)\w*\b|\bslice\s*\(\s*0\s*,|\.substring\s*\(\s*0\s*,|\.substr\s*\(\s*0\s*,|\.sub\s*\(\s*0\s*,|\[\s*:\s*(?:\d+|[A-Za-z_]\w*(?:\s*\(|\.\w+)?)\s*\]|\[0\s*:\s*[^\]]+\]|runeCountIn|utf8\.RuneCount/i;

function sniffTruncate(source) {
  if ((process.env.ARCH_CHECK_TRUNCATE || '').toLowerCase() === 'off') return null;
  if (TRUNC_RE.test(source)) return null;
  const hits = TRUNC_SINKS.filter((s) => s.re.test(source)).map((s) => s.name);
  if (!hits.length) return null;
  return '输入截断提醒: 本文件涉及对长度敏感的操作（' + hits.join('、') +
    '），但未见输入截断/长度上限 — 写日志、分词/词法处理、网络IO上传前必须先截断输入' +
    '（按字节/字符安全截断，阈值从配置读，超出时记原始长度）。详见 /arch-check 输入截断专项。';
}

// ---------- 主流程 ----------
if (config.watcher === 'off') process.exit(0);

readHookInput((event) => {
  try {
    const filePath = event && event.tool_input &&
      (event.tool_input.file_path || event.tool_input.filePath);
    if (!filePath || typeof filePath !== 'string') process.exit(0);

    // 文件类型识别：代码/SQL 文件走全部嗅探；配置文件只做兼容性提醒
    const isCodeFile = /\.(js|jsx|ts|tsx|mjs|cjs|py|sql|go|java|kt)$/.test(filePath);
    const isConfigFile = CONFIG_FILE_RE.test(filePath);
    if (!isCodeFile && !isConfigFile) process.exit(0);

    // 配置文件：只输出兼容性/七彩石同步提醒，不做代码级嗅探
    if (isConfigFile && !isCodeFile) {
      const configNotes = [sniffConfigCompat(filePath), sniffRainbowSync(filePath, '')].filter(Boolean);
      if (configNotes.length) {
        writeHookOutput('PostToolUse', configNotes.join(' '));
      }
      process.exit(0);
    }

    const source = readSource(filePath);
    if (source === null) process.exit(0);

    const layer = detectLayer(filePath);
    const archHit = checkFile(filePath, source);   // 架构违规（可 enforce）
    const p0 = mysqlP0(filePath, source);
    const sql = sniffSqlUsage(source);             // SELECT * 违规（可 enforce）+ 裸 DML 提醒
    const loopInsert = sniffLoopInsert(source);    // 循环逐条写入（可 enforce）
    const timeoutSniff = sniffTimeoutDesign(source); // 单窗口超时（可 enforce）+ 阈值硬编码提醒
    const datetimeHit = sniffDatetimeType(source); // DATETIME/DATE 类型（可 enforce）
    const floatDoubleHit = sniffFloatDouble(source); // FLOAT/DOUBLE 类型（可 enforce）
    const panicHit = sniffPanicRecover(filePath, source); // panic 无 recover（可 enforce）+ 未上报提醒
    const notes = [
      ...p0.notes,
      sniffPollingConsumer(source),                // 状态同步提醒（永不 enforce）
      sniffLogTrace(source, layer),                // 日志串联提醒（永不 enforce）
      sql.note,                                    // 裸 SQL 提醒（永不 enforce）
      timeoutSniff.note,                           // 超时阈值硬编码提醒（永不 enforce）
      sniffExternalCallTrace(source, layer),       // 外部调用追踪提醒（永不 enforce）
      sniffHighFreqWrite(source, layer),           // 高频写入表提醒（永不 enforce）
      sniffColumnComment(source),                  // 列缺 COMMENT 提醒（永不 enforce）
      sniffPrefixIndex(source),                    // 长 VARCHAR 缺前缀索引提醒（永不 enforce）
      sniffConfigCompat(filePath),                 // 配置兼容性提醒（代码文件也可能是配置）
      sniffRainbowSync(filePath, source),           // 七彩石配置同步提醒（仅项目使用七彩石时）
      panicHit && panicHit.note,                    // recover 未上报 / defer 无 recover 提醒（永不 enforce）
      sniffRateLimit(filePath, source),             // 接口无用户维度限流提醒（永不 enforce）
      sniffTruncate(source),                     // 长度敏感操作无截断提醒（永不 enforce）
    ].filter(Boolean);

    const hardHits = [...p0.hard, archHit && archHit.msg, sql.hard, loopInsert, timeoutSniff.hard, datetimeHit, floatDoubleHit, panicHit && panicHit.hard].filter(Boolean);
    if (config.watcher === 'enforce' && hardHits.length) {
      writeHookOutput('PostToolUse', null, {
        decision: 'block',
        reason: hardHits.join('\n') +
          (notes.length ? ' 另: ' + notes.join(' ') : '') +
          '（enforce 模式：请修正后继续）',
      });
    } else if (hardHits.length || notes.length) {
      writeHookOutput('PostToolUse',
        hardHits.concat(notes).filter(Boolean).join('\n'));
    }
  } catch (e) {
    // 嗅探失败 = 静默通过，绝不阻塞写文件
  }
  process.exit(0);
});
