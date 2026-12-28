// PostToolUse 只看当前文件。执行计划、部署副本数和跨文件锁由专项审查核实。
const SCAN = '[P0] MySQL 全表扫描风险';
const POD = '[P0] 多 Pod 同时回源风险';
const PLAN = '请用代表性参数核对 EXPLAIN 的 type、key、rows，按索引缩小读取范围，避免 MySQL CPU 飙升。';
const CACHE = '所有 Pod 读取同一 Redis 实例的共享缓存；同一 key 仅由一个实例回源，抢锁后再查缓存，其他实例等待或读旧值。';

// 分开检查每条语句，防止相邻查询的 WHERE 掩盖全量读取。
function sqlFragments(file, source) {
  if (/\.sql$/i.test(file)) return [source];
  const parts = [];
  const tokens = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*|("""|'''|[`'"])((?:\\[\s\S]|(?!\1)[^\\])*)\1/g;
  for (const m of source.matchAll(tokens)) {
    if (m[2] && /\b(select|update|delete)\b/i.test(m[2])) {
      const end = m.index + m[0].length;
      const rest = source.slice(end, end + 512);
      const assignment = /\b(\w+)\s*:?=\s*$/.exec(source.slice(Math.max(0, m.index - 100), m.index));
      const appended = assignment && new RegExp('\\b' + assignment[1] + '\\s*\\+=').test(rest);
      parts.push(m[2] + (appended || /^\s*(?:\+|%|\.format\b)/.test(rest) ? ' ${dynamic}' : ''));
    }
  }
  return parts;
}

function checkStatement(raw, hard, notes) {
  const sql = raw.trim().replace(/\s+/g, ' ');
  const read = /^select\b.+?\bfrom\s+([\w$.]+)/i.exec(sql);
  const write = /^(?:update\s+[\w$.]+\s+set\b|delete\s+from\s+[\w$.]+)/i.test(sql);
  if (!read && !write) {
    if (/^(?:with|insert\s+into)\b.*\bselect\b.*\bfrom\b/i.test(sql))
      notes.add(SCAN + '（嵌套查询）' + PLAN);
    return;
  }
  const target = read ? '表 ' + read[1] : '写操作';
  const review = (why) => notes.add(SCAN + '（' + target + '，' + why + '）' + PLAN);
  if (/\$\{|#\{|\{\{|%s|\+\s*\w+|\b(?:union|having)\b/i.test(sql) ||
      /\bselect\b.*\bselect\b/i.test(sql)) return review('动态或复杂 SQL');
  if (/\bwhere\b/i.test(sql) && !/\bwhere (?:1\s*=\s*1|true)(?= (?:order by|limit|group by)|$)/i.test(sql)) {
    if (/\bwhere\b.*(?:\blike\s+__wildcard__|\b(?:date|year|lower|upper|cast|substring)\s*\()/i.test(sql))
      review('过滤条件可能无法利用索引');
    return;
  }
  if (/\bjoin\b/i.test(sql)) return review('无过滤 JOIN');
  if (/\blimit\b/i.test(sql)) {
    if (/\border by\b/i.test(sql)) review('排序后限量仍可能扫描全表');
    return;
  }
  if (read && /\b(?:count|min|max|sum|avg)\s*\(|\b(?:distinct|group by)\b/i.test(sql))
    return review('无过滤聚合或去重');
  if (read && /,/.test(sql.slice(read[0].length).split(/\border by\b/i)[0]))
    return review('多表查询');
  hard.add(SCAN + '（' + target + ' 无有效 WHERE 且无限量）' + PLAN);
}

function checkRefresh(source, notes) {
  // 不以 redis 字样作为豁免：缓存 miss 时也可能所有副本一起查库。
  const trigger = /\b(?:setInterval|setTimeout|NewTicker|Tick|onModuleInit|onApplicationBootstrap|startup|init|main|Scheduled|PostConstruct|cron\.schedule|AddFunc|while\s*\(?true|loadCache|loadAll|initCache|syncCache)\b|\b(?:warmup|preload|refresh|reload)\w*\s*\(|\b(?:redis|cache|rdb)\w*\.get\s*\(/gi;
  const dbRead = /\bselect\b[^;]{1,300}\bfrom\b|\.(?:findAll|findMany|query|queryContext|queryRow|queryRowContext|raw|fetchAll|selectList)\s*\(|\bobjects\.all\s*\(|\b(?:db|tx)\.[^;\n]{0,120}\bFind\s*\(/i;
  for (const m of source.matchAll(trigger)) {
    const scope = source.slice(m.index, m.index + 1500)
      .split(/\n\s*(?:export\s+)?(?:async\s+)?(?:function|func|def|class)\s+/)[0];
    const read = dbRead.exec(scope);
    if (!read) continue;
    // 互斥可能包住整个缓存双检，向前检查同一函数内的锁。
    const prefix = source.slice(Math.max(0, m.index - 400), m.index)
      .split(/\n\s*(?:export\s+)?(?:async\s+)?(?:function|func|def|class)\s+/).pop();
    const before = prefix + scope.slice(0, read.index);
    if (/\b(?:isLeader|withLeader|withDistributedLock|acquireDistributedLock|setnx|redlock\.acquire)\b/i.test(before)) continue;
    notes.add(POD + '（启动、轮询或缓存读取附近存在查库）请核实副本数和跨实例互斥。' + CACHE);
    break;
  }
}

function mysqlP0(file, source) {
  const hard = new Set(), notes = new Set();
  for (const fragment of sqlFragments(file, source)) {
    const clean = fragment.replace(/--\s[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|\\.|[^'\\])*'|"(?:""|\\.|[^"\\])*"|`([^`]+)`/g,
      (s, identifier) => identifier || (/^['"]%/.test(s) ? '__wildcard__' : /^['"]/.test(s) ? '?' : ' '));
    for (const stmt of clean.split(';')) checkStatement(stmt, hard, notes);
  }
  if (!/\.sql$/i.test(file)) {
    const code = source.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|^[ \t]*#[^\n]*/gm, ' ');
    if (/\.(?:findAll|findMany)\(\s*\)|\bobjects\.all\(\s*\)(?!\s*[.\[])/i.test(code))
      notes.add(SCAN + '（ORM 可能无界读取）' + PLAN);
    checkRefresh(code, notes);
  }
  return { hard: [...hard], notes: [...notes] };
}

module.exports = { mysqlP0 };
