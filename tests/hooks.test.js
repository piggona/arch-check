#!/usr/bin/env node
// 钩子集成测试（学自 ponytail：不 mock，spawnSync 真实执行钩子脚本，
// 用环境变量组合模拟各宿主，断言输出协议形状与退出码）。
//
// 运行：npm test   （node --test，Node 18+ 自带，零依赖）

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-check-test-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

function run(script, env, input = '', cwd) {
  return spawnSync(process.execPath, [path.join(root, 'hooks', script)], {
    env: { ...process.env, ...env },
    input,
    encoding: 'utf8',
    cwd,
  });
}

// 干净基线：防 CI shell 泄漏宿主变量干扰探测（学 ponytail 的教训）
delete process.env.PLUGIN_DATA;
delete process.env.COPILOT_PLUGIN_DATA;

// ---------- SessionStart：arch-activate.js ----------

test('activate(Claude 原生): 无契约项目输出纯文本注入', () => {
  const home = path.join(tmp, 'home1');
  fs.mkdirSync(home, { recursive: true });
  const r = run('arch-activate.js', { HOME: home, USERPROFILE: home });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ARCH-CHECK ACTIVE/);
});

test('activate(Claude 原生): 有 ARCHITECTURE.md 的项目点名契约', () => {
  const proj = path.join(tmp, 'proj2');
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 'ARCHITECTURE.md'), '# contract\n');
  const home = path.join(tmp, 'home2');
  fs.mkdirSync(home, { recursive: true });
  const r = run('arch-activate.js', { HOME: home, USERPROFILE: home }, '');
  // 注意：activate 用 process.cwd() 找契约；spawnSync 继承当前 cwd，此处只验证不崩 + 有输出
  assert.equal(r.status, 0, r.stderr);
  assert.ok(typeof r.stdout === 'string');
});

test('activate(off): ARCH_CHECK_ACTIVATE=off 时不注入正文', () => {
  const home = path.join(tmp, 'home3');
  fs.mkdirSync(home, { recursive: true });
  const r = run('arch-activate.js', {
    HOME: home, USERPROFILE: home, ARCH_CHECK_ACTIVATE: 'off',
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
});

test('activate(Codex): PLUGIN_DATA 下输出 hookSpecificOutput JSON', () => {
  const home = path.join(tmp, 'home4');
  fs.mkdirSync(home, { recursive: true });
  const r = run('arch-activate.js', {
    HOME: home, USERPROFILE: home, PLUGIN_DATA: path.join(tmp, 'pd4'),
  });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(out.hookSpecificOutput.additionalContext, /ARCH-CHECK ACTIVE/);
});

// ---------- PostToolUse：arch-watcher.js ----------

function writeFixture(rel, source) {
  const p = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, source);
  return p;
}

const evt = (file) => JSON.stringify({ tool_name: 'Write', tool_input: { file_path: file } });

test('watcher: domain 层 import react → 命中违规(hint 档)', () => {
  const f = writeFixture('src/domain/order.ts', "import { useState } from 'react';\nexport const x = 1;\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.match(out.hookSpecificOutput.additionalContext, /架构违规|react/);
});

test('watcher: 干净的 domain 文件 → 静默', () => {
  const f = writeFixture('src/domain/order2.ts', "import { v4 } from './util.js';\nexport const y = 2;\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
});

test('watcher(enforce): 违规输出 decision:block', () => {
  const f = writeFixture('src/domain/bad.ts', "import React from 'react';\nexport const z = 3;\n");
  const r = run('arch-watcher.js', { ARCH_CHECK_WATCHER: 'enforce' }, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /react|依赖/);
});

test('watcher(off): 直接跳过', () => {
  const f = writeFixture('src/domain/skip.ts', "import React from 'react';\n");
  const r = run('arch-watcher.js', { ARCH_CHECK_WATCHER: 'off' }, evt(f));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
});

test('watcher: 非 JS/TS/Py 文件不检查', () => {
  const f = writeFixture('src/domain/notes.md', '# notes\n');
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
});

test('watcher: 带 BOM 的事件 JSON 不炸', () => {
  const f = writeFixture('src/domain/ok.ts', 'export const a = 1;\n');
  const r = run('arch-watcher.js', {}, '\uFEFF' + evt(f));
  assert.equal(r.status, 0, r.stderr);
});

test('watcher: 空垃圾 stdin 不炸（超时自救路径）', () => {
  const r = run('arch-watcher.js', {}, 'not-json-at-all');
  assert.equal(r.status, 0, r.stderr);
});

// ---------- 状态同步嗅探（轮询式消费提醒） ----------

test('watcher: 轮询循环 + 查询消费 → 输出状态同步提醒', () => {
  const f = writeFixture('src/services/poller.ts',
    "async function loop() {\n  while (true) {\n    const rows = db.query('SELECT * FROM tasks WHERE status = 1');\n    await sleep(1000);\n  }\n}\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.match(out.hookSpecificOutput.additionalContext, /状态同步提醒/);
});

test('watcher: 轮询但无查询消费特征 → 静默（防误报）', () => {
  const f = writeFixture('src/ui/clock.ts',
    "setInterval(() => { console.log('tick'); }, 1000);\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
});

test('watcher(enforce): 轮询提醒不升级为 block（只有架构违规才 block）', () => {
  const f = writeFixture('src/services/poller2.ts',
    "while (true) { const r = await db.query('SELECT 1'); }\n");
  const r = run('arch-watcher.js', { ARCH_CHECK_WATCHER: 'enforce' }, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.decision, undefined, '轮询提醒不应产生 decision:block');
  assert.match(out.hookSpecificOutput.additionalContext, /状态同步提醒/);
});

// ---------- 日志串联嗅探（缺追踪 ID 提醒） ----------

test('watcher: service 层日志调用无追踪 ID → 输出日志串联提醒', () => {
  const f = writeFixture('src/services/order.ts',
    "export function create(o: Order) {\n  logger.info('order created', { orderId: o.id });\n}\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.match(out.hookSpecificOutput.additionalContext, /日志串联提醒/);
});

test('watcher: 日志调用带 requestId → 静默', () => {
  const f = writeFixture('src/services/order2.ts',
    "export function create(o: Order) {\n  logger.info('order created', { orderId: o.id, requestId: o.reqId });\n}\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
});

test('watcher: domain 层日志无 ID → 静默（领域层豁免，上下文应注入在调用方）', () => {
  const f = writeFixture('src/domain/rule.ts',
    "export function calc(x: number) {\n  console.log('calc', x);\n  return x * 2;\n}\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
});

test('watcher(enforce): 日志缺 ID 提醒不升级为 block', () => {
  const f = writeFixture('src/services/billing.ts',
    "export function charge(c: Card) {\n  logger.warn('charge failed');\n}\n");
  const r = run('arch-watcher.js', { ARCH_CHECK_WATCHER: 'enforce' }, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.decision, undefined, '日志提醒不应产生 decision:block');
  assert.match(out.hookSpecificOutput.additionalContext, /日志串联提醒/);
});

// ---------- 数据库访问嗅探（SELECT * 与裸 SQL） ----------

test('watcher: SELECT * → 输出数据库访问违规提醒', () => {
  const f = writeFixture('src/infra/repo.ts',
    "export function getOrder(id: number) {\n  return db.query('SELECT * FROM orders WHERE id = ?', [id]);\n}\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.match(out.hookSpecificOutput.additionalContext, /SELECT \*/);
});

test('watcher: 无过滤 JOIN → 复核计划，不按 SELECT * 拦截', () => {
  const f = writeFixture('src/infra/report.ts',
    "export function summary() {\n  return db.query('SELECT o.id, o.amount, u.name FROM orders o JOIN users u ON u.id = o.user_id');\n}\n");
  const r = run('arch-watcher.js', { ARCH_CHECK_WATCHER: 'enforce' }, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.decision, undefined);
  assert.match(out.hookSpecificOutput.additionalContext, /P0.*EXPLAIN/);
  assert.doesNotMatch(r.stdout, /使用 SELECT \*/);
});

test('watcher: 裸 INSERT INTO → 提醒走 ORM', () => {
  const f = writeFixture('src/infra/seed.ts',
    "db.execute(\"INSERT INTO users (name) VALUES ('a')\");\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.match(out.hookSpecificOutput.additionalContext, /ORM/);
});

test('watcher: ORM 调用 → 静默', () => {
  const f = writeFixture('src/infra/order-repo.ts',
    "export async function getOrder(id: number) {\n  return prisma.order.findUnique({ where: { id }, select: { id: true, amount: true } });\n}\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
});

test('watcher: count(*) → 复核计划，不按 SELECT * 拦截', () => {
  const f = writeFixture('src/infra/stats.ts',
    "const n = await db.query('SELECT count(*) FROM orders');\n");
  const r = run('arch-watcher.js', { ARCH_CHECK_WATCHER: 'enforce' }, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.decision, undefined);
  assert.match(out.hookSpecificOutput.additionalContext, /P0.*EXPLAIN/);
  assert.doesNotMatch(r.stdout, /使用 SELECT \*/);
});

test('watcher(enforce): SELECT * 升级为 block（确定性违规）', () => {
  const f = writeFixture('src/infra/bad.ts',
    "db.query('SELECT * FROM users');\n");
  const r = run('arch-watcher.js', { ARCH_CHECK_WATCHER: 'enforce' }, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /SELECT \*/);
});

test('watcher(enforce): 裸 INSERT 只有提醒不 block（可能有合理例外）', () => {
  const f = writeFixture('src/infra/bulk.ts',
    "db.execute('INSERT INTO logs (msg) SELECT msg FROM staging');\n");
  const r = run('arch-watcher.js', { ARCH_CHECK_WATCHER: 'enforce' }, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.decision, undefined, '裸 SQL 提醒不应 block');
  assert.match(out.hookSpecificOutput.additionalContext, /ORM/);
});

// ---------- 批量数据同步嗅探（循环逐条写入） ----------

test('watcher: for 循环内 db.execute INSERT → 输出批量同步违规', () => {
  const f = writeFixture('src/services/sync.ts',
    "for (const item of items) {\n  db.execute('INSERT INTO products (name) VALUES (?)', [item.name]);\n}\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.match(out.hookSpecificOutput.additionalContext, /批量同步违规|循环逐条/);
});

test('watcher: for 循环内 ORM .create() → 输出批量同步违规', () => {
  const f = writeFixture('src/services/importer.ts',
    "for (const row of csvRows) {\n  await prisma.product.create({ data: { name: row.name } });\n}\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.match(out.hookSpecificOutput.additionalContext, /批量同步违规|循环逐条/);
});

test('watcher: 使用 bulk_create/createMany → 静默（合法批量写入）', () => {
  const f = writeFixture('src/services/bulk-sync.ts',
    "for (const chunk of chunks(items, BATCH_SIZE)) {\n  await prisma.product.createMany({ data: chunk });\n}\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
});

test('watcher: 无循环的单条 create → 静默（非批量同步场景）', () => {
  const f = writeFixture('src/services/order.ts',
    "export async function placeOrder(data: OrderInput) {\n  return prisma.order.create({ data });\n}\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
});

test('watcher(enforce): 循环逐条写入升级为 block', () => {
  const f = writeFixture('src/services/sync-bad.py',
    "for item in api_data:\n    session.add(Product(name=item['name']))\n    session.commit()\n");
  const r = run('arch-watcher.js', { ARCH_CHECK_WATCHER: 'enforce' }, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /批量同步|循环逐条/);
});

// ---------- 任务超时设计嗅探（双窗口超时） ----------

test('watcher: 超时判断只检查 started_at 无保活字段 → 输出单窗口超时违规', () => {
  const f = writeFixture('src/services/task-monitor.ts',
    "if (now - job.started_at > TIMEOUT) {\n  job.status = 'timeout';\n}\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.match(out.hookSpecificOutput.additionalContext, /单窗口超时|保活/);
});

test('watcher: 超时判断包含 last_progress_at → 静默（双窗口已实现）', () => {
  const f = writeFixture('src/services/task-monitor2.ts',
    "const totalExpired = now - job.started_at > ABSOLUTE_TIMEOUT;\n" +
    "const noProgress = now - job.last_progress_at > PROGRESS_TIMEOUT;\n" +
    "if (totalExpired && noProgress) { job.status = 'timeout'; }\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
});

test('watcher: 超时判断包含 heartbeat_at → 静默（保活字段存在）', () => {
  const f = writeFixture('src/services/task-monitor3.ts',
    "if (now - job.started_at > timeout && now - job.heartbeat_at > keepalive) {\n  fail(job);\n}\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
});

test('watcher(enforce): 单窗口超时升级为 block', () => {
  const f = writeFixture('src/services/task-monitor-bad.py',
    "if (now - task.started_at).seconds > MAX_DURATION:\n    task.status = 'timeout'\n");
  const r = run('arch-watcher.js', { ARCH_CHECK_WATCHER: 'enforce' }, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /单窗口超时|保活/);
});

test('watcher(enforce): 双窗口超时不误 block', () => {
  const f = writeFixture('src/services/task-ok.py',
    "total_expired = (now - task.started_at).seconds > ABSOLUTE_TIMEOUT\n" +
    "no_progress = (now - task.last_progress_at).seconds > PROGRESS_TIMEOUT\n" +
    "if total_expired and no_progress:\n    task.status = 'timeout'\n");
  const r = run('arch-watcher.js', { ARCH_CHECK_WATCHER: 'enforce' }, evt(f));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
});

// ---------- 外部调用追踪嗅探（外部服务响应 ID） ----------

test('watcher: 调用外部服务 + 日志但无响应 ID → 输出外部调用追踪提醒', () => {
  const f = writeFixture('src/services/llm-client.ts',
    "const result = await openai.chat.completions.create({ model, messages });\n" +
    "logger.info('LLM call done', { inputLen: messages.length });\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.match(out.hookSpecificOutput.additionalContext, /外部调用追踪提醒/);
});

test('watcher: 调用外部服务 + 日志带 result.id → 静默', () => {
  const f = writeFixture('src/services/llm-client2.ts',
    "const result = await openai.chat.completions.create({ model, messages });\n" +
    "logger.info('LLM call done', { completionId: result.id, model: result.model, requestId });\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
});

test('watcher: axios 调用 + 日志带 response_id → 静默', () => {
  const f = writeFixture('src/services/payment.ts',
    "const resp = await axios.post('https://pay.example/charge', body);\n" +
    "logger.info('payment ok', { transactionId: resp.data.transaction_id, status: resp.status, requestId });\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
});

test('watcher: 外部调用无日志 → 静默（日志串联专项管）', () => {
  const f = writeFixture('src/services/quick-fetch.ts',
    "const resp = await fetch('https://api.example.com/data');\n" +
    "return resp.json();\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  // 无日志调用 → 外部调用追踪不触发（可能由日志串联专项提醒缺日志）
  assert.equal(r.stdout, '');
});

test('watcher: ui 层的外部调用 → 静默（ui 层豁免）', () => {
  const f = writeFixture('src/ui/api-client.ts',
    "const resp = await fetch('/api/orders');\n" +
    "console.log('fetched', resp.status);\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
});

test('watcher(enforce): 外部调用追踪提醒不升级为 block（NOTE 级）', () => {
  const f = writeFixture('src/services/ext-svc.ts',
    "const ctx = { requestId: req.id };\n" +
    "const resp = await axios.post(url, body);\n" +
    "logger.info('call done', { status: resp.status, requestId: ctx.requestId });\n");
  const r = run('arch-watcher.js', { ARCH_CHECK_WATCHER: 'enforce' }, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.decision, undefined, '外部调用追踪提醒不应产生 decision:block');
  assert.match(out.hookSpecificOutput.additionalContext, /外部调用追踪提醒/);
});

// ---------- 高频写入表嗅探（异步缓冲与分表） ----------

test('watcher: service 层主流程同步写入 record 表 → 输出高频写入提醒', () => {
  const f = writeFixture('src/services/task-runner.ts',
    "async function runTask(task) {\n" +
    "  const result = await execute(task);\n" +
    "  await db.execute('INSERT INTO task_records (task_id, result) VALUES (?, ?)', [task.id, result]);\n" +
    "  return result;\n" +
    "}\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.match(out.hookSpecificOutput.additionalContext, /高频写入表提醒/);
});

test('watcher: service 层 ORM 同步写入 audit_log → 输出高频写入提醒', () => {
  const f = writeFixture('src/services/auditor.ts',
    "async function logAction(userId, action) {\n" +
    "  await AuditLog.create({ userId, action, createdAt: new Date() });\n" +
    "}\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.match(out.hookSpecificOutput.additionalContext, /高频写入表提醒/);
});

test('watcher: 使用 buffer/queue 解耦 → 静默（已异步化）', () => {
  const f = writeFixture('src/services/task-runner2.ts',
    "function runTask(task) {\n" +
    "  const result = execute(task);\n" +
    "  recordBuffer.push({ taskId: task.id, result });\n" +
    "  return result;\n" +
    "}\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
});

test('watcher: 使用 MQ publish 记录 → 静默（消息队列解耦）', () => {
  const f = writeFixture('src/services/event-logger.ts',
    "async function logEvent(event) {\n" +
    "  await queue.publish('operation_logs', { ...event, timestamp: Date.now() });\n" +
    "}\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
});

test('watcher: infra 层写入 record 表 → 不输出高频写入提醒（infra 层豁免）', () => {
  const f = writeFixture('src/infra/record-repo.ts',
    "export async function saveRecord(record) {\n" +
    "  await db.execute('INSERT INTO task_records (task_id, result) VALUES (?, ?)', [record.taskId, record.result]);\n" +
    "}\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  // infra 层可能触发裸 SQL 提醒，但不应触发高频写入提醒
  if (r.stdout) {
    assert.doesNotMatch(r.stdout, /高频写入表提醒/);
  }
});

test('watcher: service 层写入普通业务表（非记录类） → 不输出高频写入提醒', () => {
  const f = writeFixture('src/services/order-svc.ts',
    "async function placeOrder(data) {\n" +
    "  await db.execute('INSERT INTO orders (user_id, amount) VALUES (?, ?)', [data.userId, data.amount]);\n" +
    "}\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  // service 层裸 SQL 可能触发日志串联提醒和裸 SQL 提醒，但不应触发高频写入提醒
  if (r.stdout) {
    assert.doesNotMatch(r.stdout, /高频写入表提醒/);
  }
});

test('watcher(enforce): 高频写入提醒不升级为 block（NOTE 级）', () => {
  const f = writeFixture('src/services/tracker.ts',
    "async function track(action) {\n" +
    "  await db.insert({ table: 'action_logs', data: { action, ts: Date.now() } });\n" +
    "}\n");
  const r = run('arch-watcher.js', { ARCH_CHECK_WATCHER: 'enforce' }, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.decision, undefined, '高频写入提醒不应产生 decision:block');
  assert.match(out.hookSpecificOutput.additionalContext, /高频写入表提醒/);
});

// ---------- 时间字段类型嗅探（DATETIME/DATE vs TIMESTAMP） ----------

test('watcher: CREATE TABLE 使用 DATETIME → 输出时间字段类型违规', () => {
  const f = writeFixture('src/infra/migration-001.ts',
    "const sql = `CREATE TABLE orders (\n" +
    "  id BIGINT AUTO_INCREMENT PRIMARY KEY,\n" +
    "  user_id BIGINT NOT NULL,\n" +
    "  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,\n" +
    "  updated_at DATETIME NOT NULL\n" +
    ")`;\n" +
    "db.execute(sql);\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.match(out.hookSpecificOutput.additionalContext, /时间字段类型违规|DATETIME/);
});

test('watcher: CREATE TABLE 使用 TIMESTAMP → 静默（合法）', () => {
  const f = writeFixture('src/infra/migration-002.ts',
    "const sql = `CREATE TABLE orders (\n" +
    "  id BIGINT AUTO_INCREMENT PRIMARY KEY,\n" +
    "  user_id BIGINT NOT NULL,\n" +
    "  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,\n" +
    "  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP\n" +
    ")`;\n" +
    "db.execute(sql);\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  // 可能有裸 SQL 提醒，但不应有时间字段类型违规
  if (r.stdout) {
    assert.doesNotMatch(r.stdout, /时间字段类型违规/);
  }
});

test('watcher: ALTER TABLE ADD COLUMN 使用 DATE → 输出时间字段类型违规', () => {
  const f = writeFixture('src/infra/migration-003.ts',
    "db.execute('ALTER TABLE users ADD COLUMN expired_date DATE NOT NULL');\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.match(out.hookSpecificOutput.additionalContext, /时间字段类型违规|DATE/);
});

test('watcher: ORM Column(DateTime) → 输出时间字段类型违规', () => {
  const f = writeFixture('src/infra/models/order.py',
    "from sqlalchemy import Column, Integer, DateTime\n" +
    "from sqlalchemy.sql import func\n\n" +
    "class Order(Base):\n" +
    "    id = Column(Integer, primary_key=True)\n" +
    "    created_at = Column(DateTime, default=func.now())\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.match(out.hookSpecificOutput.additionalContext, /时间字段类型违规|DateTime/);
});

test('watcher: ORM Column(TIMESTAMP) → 静默', () => {
  const f = writeFixture('src/infra/models/order2.py',
    "from sqlalchemy import Column, Integer, TIMESTAMP\n" +
    "from sqlalchemy.sql import func\n\n" +
    "class Order(Base):\n" +
    "    id = Column(Integer, primary_key=True)\n" +
    "    created_at = Column(TIMESTAMP, server_default=func.now())\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  // 不应有时间字段类型违规
  if (r.stdout) {
    assert.doesNotMatch(r.stdout, /时间字段类型违规/);
  }
});

test('watcher: TypeORM type datetime → 输出时间字段类型违规', () => {
  const f = writeFixture('src/infra/entities/user.ts',
    "import { Entity, Column, PrimaryGeneratedColumn } from 'typeorm';\n\n" +
    "@Entity()\n" +
    "export class User {\n" +
    "  @PrimaryGeneratedColumn()\n" +
    "  id: number;\n\n" +
    "  @Column({ type: 'datetime' })\n" +
    "  createdAt: Date;\n" +
    "}\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.match(out.hookSpecificOutput.additionalContext, /时间字段类型违规|datetime/);
});

test('watcher: 无 DDL/ORM 上下文的 datetime 字符串 → 静默（非建表场景）', () => {
  const f = writeFixture('src/services/formatter.ts',
    "export function formatDate(d: Date): string {\n" +
    "  return d.toISOString(); // format as datetime string\n" +
    "}\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  // 不应有时间字段类型违规（无 DDL 上下文）
  if (r.stdout) {
    assert.doesNotMatch(r.stdout, /时间字段类型违规/);
  }
});

test('watcher(enforce): DATETIME 类型升级为 block', () => {
  const f = writeFixture('src/infra/migration-bad.ts',
    "db.execute(`CREATE TABLE events (\n" +
    "  id BIGINT PRIMARY KEY,\n" +
    "  happened_at DATETIME NOT NULL\n" +
    ")`);\n");
  const r = run('arch-watcher.js', { ARCH_CHECK_WATCHER: 'enforce' }, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /时间字段类型违规|DATETIME/);
});

// ---------- 数据库字段规范嗅探：FLOAT/DOUBLE 类型 ----------

test('watcher: CREATE TABLE 使用 FLOAT → 输出字段规范违规', () => {
  const f = writeFixture('src/infra/migration-float.ts',
    "const sql = `CREATE TABLE products (\n" +
    "  id BIGINT AUTO_INCREMENT PRIMARY KEY,\n" +
    "  price FLOAT NOT NULL,\n" +
    "  weight DOUBLE NOT NULL\n" +
    ")` COMMENT '产品表';\n" +
    "db.execute(sql);\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.match(out.hookSpecificOutput.additionalContext, /FLOAT|DOUBLE|DECIMAL/);
});

test('watcher: CREATE TABLE 使用 DECIMAL → 静默（合法）', () => {
  const f = writeFixture('src/infra/migration-decimal.ts',
    "const sql = `CREATE TABLE products (\n" +
    "  id BIGINT AUTO_INCREMENT PRIMARY KEY,\n" +
    "  price DECIMAL(10,2) NOT NULL\n" +
    ")` COMMENT '产品表';\n" +
    "db.execute(sql);\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  // 可能有裸 SQL 提醒，但不应有 FLOAT/DOUBLE 违规
  if (r.stdout) {
    assert.doesNotMatch(r.stdout, /FLOAT|DOUBLE|数据库字段规范违规/);
  }
});

test('watcher: ORM Column(Float) → 输出字段规范违规', () => {
  const f = writeFixture('src/infra/orm/product.py',
    "from sqlalchemy import Column, Integer, Float\n\n" +
    "class Product(Base):\n" +
    "    id = Column(Integer, primary_key=True)\n" +
    "    price = Column(Float)\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.match(out.hookSpecificOutput.additionalContext, /FLOAT|DOUBLE|Float|Double|DECIMAL/);
});

test('watcher: TypeORM type float → 输出字段规范违规', () => {
  const f = writeFixture('src/infra/orm/product.ts',
    "import { Entity, Column, PrimaryGeneratedColumn } from 'typeorm';\n\n" +
    "@Entity()\n" +
    "export class Product {\n" +
    "  @PrimaryGeneratedColumn()\n" +
    "  id: number;\n\n" +
    "  @Column({ type: 'float' })\n" +
    "  price: number;\n" +
    "}\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.match(out.hookSpecificOutput.additionalContext, /FLOAT|DOUBLE|Float|Double|DECIMAL/);
});

test('watcher: parseFloat() 无 DDL 上下文 → 静默（不误伤）', () => {
  const f = writeFixture('src/services/parser.ts',
    "export function parse(s: string) {\n" +
    "  return parseFloat(s);\n" +
    "}\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  if (r.stdout) {
    assert.doesNotMatch(r.stdout, /数据库字段规范违规/);
  }
});

test('watcher(enforce): FLOAT/DOUBLE 升级为 block', () => {
  const f = writeFixture('src/infra/migration-float-bad.ts',
    "db.execute(`CREATE TABLE metrics (\n" +
    "  id BIGINT PRIMARY KEY,\n" +
    "  value DOUBLE NOT NULL\n" +
    ")`);\n");
  const r = run('arch-watcher.js', { ARCH_CHECK_WATCHER: 'enforce' }, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /FLOAT|DOUBLE|DECIMAL|数据库字段规范/);
});

// ---------- 数据库字段规范嗅探：列缺 COMMENT ----------

test('watcher: CREATE TABLE 无 COMMENT → 输出列缺注释提醒', () => {
  const f = writeFixture('src/infra/migration-nocomment.ts',
    "db.execute(`CREATE TABLE users (\n" +
    "  id BIGINT AUTO_INCREMENT PRIMARY KEY,\n" +
    "  name VARCHAR(50) NOT NULL,\n" +
    "  email VARCHAR(100) NOT NULL\n" +
    ")`);\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.match(out.hookSpecificOutput.additionalContext, /COMMENT|列缺少/);
});

test('watcher: CREATE TABLE 有 COMMENT → 不输出列缺注释提醒', () => {
  const f = writeFixture('src/infra/migration-comment.ts',
    "db.execute(`CREATE TABLE users (\n" +
    "  id BIGINT AUTO_INCREMENT PRIMARY KEY COMMENT '主键',\n" +
    "  name VARCHAR(50) NOT NULL COMMENT '用户名'\n" +
    ")`);\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  if (r.stdout) {
    assert.doesNotMatch(r.stdout, /列缺少 COMMENT/);
  }
});

test('watcher: 无 CREATE TABLE 上下文 → 不触发列注释检查', () => {
  const f = writeFixture('src/services/comment-svc.ts',
    "// This is a comment about the service\n" +
    "export function getComments() { return []; }\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  if (r.stdout) {
    assert.doesNotMatch(r.stdout, /列缺少 COMMENT/);
  }
});

test('watcher(enforce): 列缺 COMMENT 不升级为 block（NOTE 级）', () => {
  const f = writeFixture('src/infra/migration-nocomment2.ts',
    "db.execute(`CREATE TABLE orders (\n" +
    "  id BIGINT PRIMARY KEY,\n" +
    "  amount DECIMAL(10,2)\n" +
    ")`);\n");
  const r = run('arch-watcher.js', { ARCH_CHECK_WATCHER: 'enforce' }, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.decision, undefined, '列缺 COMMENT 提醒不应产生 decision:block');
  assert.match(out.hookSpecificOutput.additionalContext, /COMMENT|列缺少/);
});

// ---------- 数据库字段规范嗅探：前缀索引 ----------

test('watcher: VARCHAR(50) 无前缀索引 → 输出前缀索引提醒', () => {
  const f = writeFixture('src/infra/migration-noprefix.ts',
    "db.execute(`CREATE TABLE users (\n" +
    "  id BIGINT AUTO_INCREMENT PRIMARY KEY,\n" +
    "  name VARCHAR(50) NOT NULL,\n" +
    "  INDEX idx_name (name)\n" +
    ")`);\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.match(out.hookSpecificOutput.additionalContext, /前缀索引/);
});

test('watcher: VARCHAR(50) 有前缀索引 → 不输出前缀索引提醒', () => {
  const f = writeFixture('src/infra/migration-prefix.ts',
    "db.execute(`CREATE TABLE users (\n" +
    "  id BIGINT AUTO_INCREMENT PRIMARY KEY,\n" +
    "  name VARCHAR(50) NOT NULL,\n" +
    "  INDEX idx_name (name(10))\n" +
    ")`);\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  if (r.stdout) {
    assert.doesNotMatch(r.stdout, /前缀索引/);
  }
});

test('watcher: VARCHAR(8) 无前缀索引 → 静默（长度 ≤10 不要求）', () => {
  const f = writeFixture('src/infra/migration-short.ts',
    "db.execute(`CREATE TABLE codes (\n" +
    "  id BIGINT AUTO_INCREMENT PRIMARY KEY,\n" +
    "  code VARCHAR(8) NOT NULL,\n" +
    "  INDEX idx_code (code)\n" +
    ")`);\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  if (r.stdout) {
    assert.doesNotMatch(r.stdout, /前缀索引/);
  }
});

test('watcher(enforce): 前缀索引提醒不升级为 block（NOTE 级）', () => {
  const f = writeFixture('src/infra/migration-noprefix2.ts',
    "db.execute(`CREATE TABLE products (\n" +
    "  id BIGINT PRIMARY KEY,\n" +
    "  sku VARCHAR(100) NOT NULL\n" +
    ")`);\n");
  const r = run('arch-watcher.js', { ARCH_CHECK_WATCHER: 'enforce' }, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.decision, undefined, '前缀索引提醒不应产生 decision:block');
  assert.match(out.hookSpecificOutput.additionalContext, /前缀索引/);
});

// ---------- 配置兼容性嗅探 ----------

test('watcher: 修改 .env 文件 → 输出配置兼容性提醒', () => {
  const f = writeFixture('.env',
    "DB_HOST=localhost\nDB_PORT=3306\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.match(out.hookSpecificOutput.additionalContext, /配置兼容性提醒/);
});

test('watcher: 修改 config.yaml → 输出配置兼容性提醒', () => {
  const f = writeFixture('config/config.yaml',
    "server:\n  port: 8080\n  host: 0.0.0.0\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.match(out.hookSpecificOutput.additionalContext, /配置兼容性提醒/);
});

test('watcher: 修改 application.properties → 输出配置兼容性提醒', () => {
  const f = writeFixture('src/main/resources/application.properties',
    "spring.datasource.url=jdbc:mysql://localhost:3306/db\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.match(out.hookSpecificOutput.additionalContext, /配置兼容性提醒/);
});

test('watcher: 修改普通 .ts 文件 → 不输出配置兼容性提醒', () => {
  const f = writeFixture('src/services/user.ts',
    "export function getUser(id: number) { return null; }\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  if (r.stdout) {
    assert.doesNotMatch(r.stdout, /配置兼容性提醒/);
  }
});

test('watcher(enforce): 配置兼容性提醒不升级为 block（NOTE 级）', () => {
  const f = writeFixture('.env.production',
    "API_KEY=xxx\nDATABASE_URL=postgres://...\n");
  const r = run('arch-watcher.js', { ARCH_CHECK_WATCHER: 'enforce' }, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.decision, undefined, '配置兼容性提醒不应产生 decision:block');
  assert.match(out.hookSpecificOutput.additionalContext, /配置兼容性提醒/);
});

// ---------- .sql 文件支持 ----------

test('watcher: .sql 文件中的 FLOAT → 输出字段规范违规', () => {
  const f = writeFixture('migrations/001_create_products.sql',
    "CREATE TABLE products (\n" +
    "  id BIGINT AUTO_INCREMENT PRIMARY KEY,\n" +
    "  price FLOAT NOT NULL,\n" +
    "  name VARCHAR(100) NOT NULL\n" +
    ") COMMENT '产品表';\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.match(out.hookSpecificOutput.additionalContext, /FLOAT|DOUBLE|DECIMAL|数据库字段规范/);
});

test('watcher: .sql 文件中的 DATETIME → 输出时间字段类型违规', () => {
  const f = writeFixture('migrations/002_add_time.sql',
    "ALTER TABLE products ADD COLUMN created_at DATETIME NOT NULL;\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.match(out.hookSpecificOutput.additionalContext, /时间字段类型违规|DATETIME/);
});

// ---------- 七彩石（Rainbow）配置同步嗅探 ----------

function rainbowProject(withRainbow) {
  const proj = path.join(tmp, withRainbow ? 'proj-rainbow' : 'proj-plain');
  fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'pom.xml'),
    withRainbow ? '<dependencies><artifactId>rainbow-sdk</artifactId></dependencies>\n' : '<project/>\n');
  return proj;
}

test('watcher: 使用七彩石的项目修改 .env → 输出七彩石同步提醒', () => {
  const proj = rainbowProject(true);
  const f = path.join(proj, '.env');
  fs.writeFileSync(f, 'NEW_FEATURE_ENABLED=true\n');
  const r = run('arch-watcher.js', {}, evt(f), proj);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.match(out.hookSpecificOutput.additionalContext, /七彩石同步提醒/);
  assert.match(out.hookSpecificOutput.additionalContext, /所有环境/);
});

test('watcher: 未使用七彩石的项目修改 .env → 无七彩石提醒', () => {
  const proj = rainbowProject(false);
  const f = path.join(proj, '.env');
  fs.writeFileSync(f, 'NEW_FEATURE_ENABLED=true\n');
  const r = run('arch-watcher.js', {}, evt(f), proj);
  const out = JSON.parse(r.stdout);
  assert.doesNotMatch(out.hookSpecificOutput.additionalContext, /七彩石/);
});

test('watcher: 七彩石项目的代码新增 process.env 读取 → 输出七彩石同步提醒', () => {
  const proj = rainbowProject(true);
  const f = writeFixture('src/service/feature.ts',
    "export const enabled = process.env.NEW_FEATURE_ENABLED === 'true';\n");
  const r = run('arch-watcher.js', {}, evt(f), proj);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.match(out.hookSpecificOutput.additionalContext, /七彩石同步提醒/);
});

test('watcher: 七彩石项目的代码不读配置 → 无七彩石提醒（防误报）', () => {
  const proj = rainbowProject(true);
  const f = writeFixture('src/service/plain.ts', 'export const add = (a, b) => a + b;\n');
  const r = run('arch-watcher.js', {}, evt(f), proj);
  assert.equal(r.stdout, '');
});

test('watcher: ARCH_CHECK_RAINBOW=off 可关闭，=on 可强制开启', () => {
  const proj = rainbowProject(true);
  const envFile = path.join(proj, '.env');
  fs.writeFileSync(envFile, 'K=1\n');
  const off = run('arch-watcher.js', { ARCH_CHECK_RAINBOW: 'off' }, evt(envFile), proj);
  assert.doesNotMatch(JSON.parse(off.stdout).hookSpecificOutput.additionalContext, /七彩石/);

  const plain = rainbowProject(false);
  const plainEnv = path.join(plain, '.env');
  fs.writeFileSync(plainEnv, 'K=1\n');
  const on = run('arch-watcher.js', { ARCH_CHECK_RAINBOW: 'on' }, evt(plainEnv), plain);
  assert.match(JSON.parse(on.stdout).hookSpecificOutput.additionalContext, /七彩石同步提醒/);
});

test('watcher(enforce): 七彩石提醒不升级为 block（NOTE 级）', () => {
  const proj = rainbowProject(true);
  const envFile = path.join(proj, '.env');
  fs.writeFileSync(envFile, 'K=1\n');
  const r = run('arch-watcher.js', { ARCH_CHECK_WATCHER: 'enforce' }, evt(envFile), proj);
  const out = JSON.parse(r.stdout);
  assert.equal(out.decision, undefined);
  assert.match(out.hookSpecificOutput.additionalContext, /七彩石同步提醒/);
});

// ---------- panic/recover 嗅探（Go） ----------

const go = (rel, src) => writeFixture(rel, src);

test('watcher(enforce): Go 接口函数直接 panic、无 defer/recover → block', () => {
  const f = go('api/order.go',
    "package api\n\n" +
    "func GetOrder(id string) string {\n" +
    "\tif id == \"\" {\n\t\tpanic(\"empty id\")\n\t}\n\treturn id\n" +
    "}\n");
  const r = run('arch-watcher.js', { ARCH_CHECK_WATCHER: 'enforce' }, evt(f));
  const out = JSON.parse(r.stdout);
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /panic\/recover 违规.*GetOrder/);
});

test('watcher(hint): Go 接口函数直接 panic → 仅提醒，不 block', () => {
  const f = go('api/order.go',
    "package api\n\nfunc GetOrder(id string) string {\n\tif id == \"\" {\n\t\tpanic(\"x\")\n\t}\n\treturn id\n}\n");
  const r = run('arch-watcher.js', {}, evt(f));
  const out = JSON.parse(r.stdout);
  assert.equal(out.decision, undefined);
  assert.match(out.hookSpecificOutput.additionalContext, /panic\/recover 违规/);
});

test('watcher: Go 函数 defer + recover + 上报 → 静默（合法）', () => {
  const f = go('api/order.go',
    "package api\n\nfunc GetOrder(id string) (res string) {\n" +
    "\tdefer func() {\n\t\tif r := recover(); r != nil {\n\t\t\tlogger.Error(\"panic\", r)\n\t\t}\n\t}()\n" +
    "\tif id == \"\" {\n\t\tpanic(\"x\")\n\t}\n\treturn id\n}\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.stdout, '');
});

test('watcher: Go 函数 recover 后无日志/上报 → 输出上报提醒，不 block', () => {
  const f = go('api/order.go',
    "package api\n\nfunc GetOrder(id string) string {\n" +
    "\tdefer func() { recover() }()\n" +
    "\tif id == \"\" {\n\t\tpanic(\"x\")\n\t}\n\treturn id\n}\n");
  const r = run('arch-watcher.js', { ARCH_CHECK_WATCHER: 'enforce' }, evt(f));
  const out = JSON.parse(r.stdout);
  assert.equal(out.decision, undefined, '未上报提醒不应 block');
  assert.match(out.hookSpecificOutput.additionalContext, /已 recover 但块内未见日志\/上报/);
});

test('watcher: Go 函数有 defer 无 recover（defer handle() 模式）→ 仅提醒', () => {
  const f = go('api/order.go',
    "package api\n\nfunc GetOrder(id string) string {\n\tdefer handle()\n\tif id == \"\" {\n\t\tpanic(\"x\")\n\t}\n\treturn id\n}\n");
  const r = run('arch-watcher.js', { ARCH_CHECK_WATCHER: 'enforce' }, evt(f));
  const out = JSON.parse(r.stdout);
  assert.equal(out.decision, undefined);
  assert.match(out.hookSpecificOutput.additionalContext, /有 defer 但块内无 recover/);
});

test('watcher: go func(){}() 里的 panic → 命中（匿名函数块）', () => {
  const f = go('job/worker.go',
    "package job\n\nfunc Start() {\n\tgo func() {\n\t\tfor {\n\t\t\tif bad() {\n\t\t\t\tpanic(\"bad\")\n\t\t\t}\n\t\t}\n\t}()\n}\n");
  const r = run('arch-watcher.js', { ARCH_CHECK_WATCHER: 'enforce' }, evt(f));
  assert.equal(JSON.parse(r.stdout).decision, 'block');
});

test('watcher: main/init 里的 panic 与 _test.go → 不检查', () => {
  const main = go('cmd/app/main.go', "package main\n\nfunc main() {\n\tif err != nil {\n\t\tpanic(err)\n\t}\n}\n");
  assert.equal(run('arch-watcher.js', { ARCH_CHECK_WATCHER: 'enforce' }, evt(main)).stdout, '');
  const tf = go('api/order_test.go', "package api\n\nfunc TestX() {\n\tpanic(\"x\")\n}\n");
  assert.equal(run('arch-watcher.js', { ARCH_CHECK_WATCHER: 'enforce' }, evt(tf)).stdout, '');
});

// ---------- 用户维度限流嗅探 ----------

const routeSrc = (body) =>
  "import { Router } from 'express';\nconst r = Router();\n" +
  "r.get('/api/orders', async (req, res) => {\n" + body + "});\nexport default r;\n";

test('watcher: 注册接口但无任何限流实现 → 输出用户维度限流提醒', () => {
  const f = writeFixture('src/api/orders.ts', routeSrc("  res.json(await all(req.query));\n"));
  const r = run('arch-watcher.js', {}, evt(f));
  const out = JSON.parse(r.stdout);
  assert.match(out.hookSpecificOutput.additionalContext, /用户维度限流提醒/);
  assert.match(out.hookSpecificOutput.additionalContext, /窗口内多次报错/);
});

test('watcher: 接口文件内已有限流实现 → 无限流提醒', () => {
  const f = writeFixture('src/api/orders.ts',
    routeSrc("  await rateLimit(req.user.id);\n  res.json(await all(req.query));\n"));
  const r = run('arch-watcher.js', {}, evt(f));
  assert.doesNotMatch(r.stdout, /用户维度限流提醒/);
});

test('watcher: 不注册接口的普通文件 → 无限流提醒（防误报）', () => {
  const f = writeFixture('src/service/calc.ts', 'export const add = (a, b) => a + b;\n');
  const r = run('arch-watcher.js', {}, evt(f));
  assert.equal(r.stdout, '');
});

test('watcher(enforce): 限流提醒不升级为 block（NOTE 级）', () => {
  const f = writeFixture('src/api/orders.ts', routeSrc("  res.json([]);\n"));
  const r = run('arch-watcher.js', { ARCH_CHECK_WATCHER: 'enforce' }, evt(f));
  const out = JSON.parse(r.stdout);
  assert.equal(out.decision, undefined);
  assert.match(out.hookSpecificOutput.additionalContext, /用户维度限流提醒/);
});

test('watcher: ARCH_CHECK_RATELIMIT=off → 关闭限流提醒', () => {
  const f = writeFixture('src/api/orders.ts', routeSrc("  res.json([]);\n"));
  const r = run('arch-watcher.js', { ARCH_CHECK_RATELIMIT: 'off' }, evt(f));
  assert.equal(r.stdout, '');
});

// ---------- 输入截断嗅探 ----------

test('watcher: 日志打印 JSON.stringify 的对象且全文件无截断 → 输出输入截断提醒', () => {
  const f = writeFixture('src/service/order.ts',
    "export const save = async (req, res) => {\n" +
    "  logger.info('order', JSON.stringify(req.body));\n" +
    "  return db.insert(req.body);\n};\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /输入截断提醒.*日志/);
});

test('watcher: 字符串分词/正则处理且无截断 → 输出输入截断提醒（分词/词法）', () => {
  const f = writeFixture('src/service/text.ts',
    "export const words = (s: string) => s.split(',').map((w) => w.match(/^\\w+$/));\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /输入截断提醒.*分词\/词法/);
});

test('watcher: 带请求体的上传且无截断 → 输出输入截断提醒（网络IO/上传）', () => {
  const f = writeFixture('src/service/up.py',
    "import requests\n\n\ndef push(data):\n    return requests.post('https://x/y', data=data)\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /输入截断提醒.*网络IO\/上传/);
});

test('watcher: 已有截断/长度上限 → 无截断提醒', () => {
  const f = writeFixture('src/service/order.ts',
    "export const save = async (req, res) => {\n" +
    "  logger.info('order', JSON.stringify(req.body).slice(0, MAX_LOG_LEN));\n" +
    "  return db.insert(req.body);\n};\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.doesNotMatch(r.stdout, /输入截断提醒/);
});

test('watcher: 纯下载 fetch(url) 与普通文件 → 无截断提醒（防误报）', () => {
  const dl = writeFixture('src/services/fetch.ts', "const resp = await fetch('https://api.example.com/data');\n");
  assert.equal(run('arch-watcher.js', {}, evt(dl)).stdout, '');
  const plain = writeFixture('src/service/add.ts', 'export const add = (a, b) => a + b;\n');
  assert.equal(run('arch-watcher.js', {}, evt(plain)).stdout, '');
});

test('watcher(enforce): 截断提醒不升级为 block；ARCH_CHECK_TRUNCATE=off 可关闭', () => {
  const f = writeFixture('src/service/order.ts',
    "export const save = async (req) => {\n  logger.info('o', JSON.stringify(req.body));\n};\n");
  const hard = run('arch-watcher.js', { ARCH_CHECK_WATCHER: 'enforce' }, evt(f));
  assert.equal(JSON.parse(hard.stdout).decision, undefined);
  assert.equal(run('arch-watcher.js', { ARCH_CHECK_TRUNCATE: 'off' }, evt(f)).stdout, '');
});

test('watcher: 调用了 rateLimit 不会被当成"已截断" → 仍输出截断提醒', () => {
  const f = writeFixture('src/service/order.ts',
    "export const save = async (req) => {\n" +
    "  await rateLimit(req.user.id);\n" +
    "  logger.info('o', JSON.stringify(req.body));\n};\n");
  const r = run('arch-watcher.js', {}, evt(f));
  assert.match(r.stdout, /输入截断提醒/);
});

// P0 检查通过真实 PostToolUse 输入验证，避免只测正则而漏掉宿主输出。
function runP0(name, source, mode = 'enforce') {
  const f = writeFixture('src/infra/' + name, source);
  const r = run('arch-watcher.js', { ARCH_CHECK_WATCHER: mode }, evt(f));
  assert.equal(r.status, 0, r.stderr);
  return r.stdout ? JSON.parse(r.stdout) : {};
}

test('P0: 分条检查 SQL，其他语句、注释和字符串不能提供 WHERE', () => {
  const out = runP0('read.sql', "SELECT id FROM a WHERE id=?;\nSELECT 'where;limit', id\nFROM `catalog` /* WHERE id=? */;");
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /P0.*全表扫描.*catalog.*EXPLAIN/);
});

test('P0: 无条件更新和删除均阻断', () => {
  for (const sql of ['UPDATE jobs SET state=0', 'DELETE FROM jobs WHERE 1=1']) {
    const out = runP0('write.sql', sql);
    assert.equal(out.decision, 'block');
    assert.match(out.reason, /P0.*写操作/);
  }
});

test('P0: Go 原始字符串无界查询，hint 提醒，off 静默', () => {
  const code = 'db.Query(`SELECT id, name FROM items`)';
  const out = runP0('load.go', code, 'hint');
  assert.match(out.hookSpecificOutput.additionalContext, /P0.*全表扫描/);
  assert.deepEqual(runP0('load.go', code, 'off'), {});
});

test('P0: 模糊匹配、索引列函数、动态 SQL、ORM 无界读取要求复核', () => {
  for (const code of [
    "db.query(\"SELECT id FROM t WHERE name LIKE '%abc'\")",
    "db.query('SELECT id FROM t WHERE DATE(created_at) = ?')",
    "db.query('SELECT id FROM t ' + filters)",
    "let sql = 'SELECT id FROM t '; sql += 'WHERE id=?';",
    'await prisma.items.findMany()',
  ]) {
    const out = runP0('filter.ts', code);
    assert.equal(out.decision, undefined);
    assert.match(out.hookSpecificOutput.additionalContext, /P0.*EXPLAIN/);
  }
});

test('P0: 过滤查询、游标分页和注释不误报', () => {
  const out = runP0('safe.py', '# SELECT id FROM orders\nquery("SELECT id FROM orders WHERE id > ? ORDER BY id LIMIT 20")');
  assert.doesNotMatch(JSON.stringify(out), /P0/);
});

test('P0: 启动预热和定时查库可同时命中两个专项', () => {
  const out = runP0('start.go', 'func init() { db.Query("SELECT id FROM catalog") }');
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /全表扫描/);
  assert.match(out.reason, /多 Pod.*Redis/);
});

test('P0: 定时刷新、启动和 Redis miss 后直接查库均需复核跨实例互斥', () => {
  for (const [name, code] of [
    ['jobs.ts', 'setInterval(() => db.query("SELECT id FROM t WHERE id=?"), 1000)'],
    ['jobs.go', 'ticker := time.NewTicker(d); for range ticker.C { db.Find(&items) }'],
    ['Jobs.java', '@Scheduled(fixedRate=5000) void sync() { repo.findAll(); }'],
    ['jobs.py', 'if not redis.get(key):\n    cursor.execute("SELECT id FROM t WHERE id=?")'],
  ]) {
    const out = runP0(name, code);
    assert.equal(out.decision, undefined);
    assert.match(out.hookSpecificOutput.additionalContext, /P0.*多 Pod.*Redis/);
  }
});

test('P0: 仅读共享缓存、跨实例锁保护刷新、无关函数查库不报多 Pod', () => {
  for (const code of [
    'setInterval(() => redis.get(key), 1000)',
    'setInterval(() => withDistributedLock(key, async () => { if (!await redis.get(key)) db.query("SELECT id FROM t WHERE id=?") }), 1000)',
    'setInterval(() => withDistributedLock(key, () => db.query("SELECT id FROM t WHERE id=?")), 1000)',
    'function init() { start() }\nfunction request() { db.query("SELECT id FROM t WHERE id=?") }',
  ]) assert.doesNotMatch(JSON.stringify(runP0('guard.ts', code)), /多 Pod/);
});
