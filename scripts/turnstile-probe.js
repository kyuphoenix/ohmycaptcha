#!/usr/bin/env node
'use strict';

/**
 * turnstile-probe.js — 自检脚本：验证已部署的打码服务能否真正解出 Turnstile token。
 *
 * 设计思路（四关）：
 *   1. 服务可达          → GET / 与 /api/v1/health，确认 Turnstile 类型已注册
 *   2. 探测页可达        → 脚本自带一个测试页（本地 HTTP 服务），服务端要能访问到
 *   3. 正例 / 反例对照    → 1x 必过 key 必须成功；2x 必败 key 必须失败（防伪造）
 *   4. token 真实性      → 形状判断 + Cloudflare siteverify 独立校验
 *
 * 用法：
 *   node scripts/turnstile-probe.js
 *   BASE_URL=https://captcha.example.com CLIENT_KEY=xxx node scripts/turnstile-probe.js
 *
 *   # 只打真实站点，几秒出结果（跳过探测页与 1x/2x 那 2 分钟）
 *   ONLY_TARGET=1 TARGET_URL=https://某页面/ TARGET_SITEKEY=0x0 node scripts/turnstile-probe.js
 *
 *   # 带真实站点，但仍然跑完整套检查（真实站点会排在前面）
 *   TARGET_URL=https://某页面/ TARGET_SITEKEY=0x0 node scripts/turnstile-probe.js
 *
 * 依赖：Node.js >= 18（内置 fetch），无第三方包。
 */

const http = require('node:http');
const os = require('node:os');

// ════════════════════════════════════════════════════════════════════════════
//  配置区 —— 改这里
// ════════════════════════════════════════════════════════════════════════════
const CONFIG = {
  // 打码服务端地址（不带结尾斜杠）
  BASE_URL: process.env.BASE_URL || 'https://solver.kyuhou.org',

  // 服务端的 CLIENT_KEY；服务端没设就留空字符串
  CLIENT_KEY: process.env.CLIENT_KEY || 'sk-HFWL1im8kVGnOldxFMgh8BC5KU38b0wNfEFOrdsM11WEtKdB',

  // 任务类型（M1 变体也可以，服务端都注册了）
  TASK_TYPE: 'TurnstileTaskProxyless',

  // ── 探测页（脚本自己起一个 HTTP 服务托管测试页）──────────────────────────
  PROBE_PORT: Number(process.env.PROBE_PORT || 8931),

  // 服务端访问探测页时该用的主机名。留空 = 自动取本机 LAN IP。
  // 服务在 Docker 里：通常用本机 LAN IP 或 host.docker.internal
  // 服务在远程：填公网可达地址（ngrok / 反代），或直接设 PROBE_PUBLIC_URL
  PROBE_HOST: process.env.PROBE_HOST || '',

  // 已有公网测试页时直接给完整 URL（会被当作基址，脚本自动追加 ?sk=<sitekey>）
  PROBE_PUBLIC_URL: process.env.PROBE_PUBLIC_URL || '',

  // ── 真实站点测试（可选）───────────────────────────────────────────────
  // 填一个你真正要打的页面（该页面必须自己嵌了 Turnstile widget）。留空则跳过。
  // 注意：服务端的 turnstile 求解器实际上不使用 websiteKey，它只是加载
  // websiteURL 然后读取页面里 widget 产出的 token —— 所以 sitekey 随便填也行，
  // 但 createTask 会校验它非空。
  TARGET_URL: process.env.TARGET_URL || '',
  TARGET_SITEKEY: process.env.TARGET_SITEKEY || '0x00000000000000000000AA',

  // 只打真实站点：跳过探测页与 1x/2x 测试，几秒内出结果
  ONLY_TARGET: process.env.ONLY_TARGET === '1',

  // ── 轮询 ──────────────────────────────────────────────────────────────────
  POLL_INTERVAL_MS: 3000,
  // 服务端内部 captcha_retries=3，失败任务要 1.5~2 分钟才出结论
  SOLVE_TIMEOUT_MS: Number(process.env.SOLVE_TIMEOUT_MS || 240000),
  HTTP_TIMEOUT_MS: 20000,

  // ── 测试开关 ──────────────────────────────────────────────────────────────
  // 3x 强制交互 key：headless 过不去属正常，仅作参考，不计入失败
  RUN_INTERACTIVE_TEST: process.env.RUN_INTERACTIVE_TEST === '1',
  // 跳过 2x 反例（不推荐，反例是「是否伪造」的唯一证据）
  SKIP_NEGATIVE_TEST: process.env.SKIP_NEGATIVE_TEST === '1',
};

// Cloudflare 官方测试 key（不校验域名，任何页面可用）
const TEST_KEYS = {
  PASS: { sitekey: '1x00000000000000000000AA', secret: '1x0000000000000000000000000000000AA' },
  BLOCK: { sitekey: '2x00000000000000000000AB', secret: '2x0000000000000000000000000000000AA' },
  INTERACTIVE: { sitekey: '3x00000000000000000000FF', secret: '3x0000000000000000000000000000000AA' },
};

// ════════════════════════════════════════════════════════════════════════════
//  输出
// ════════════════════════════════════════════════════════════════════════════
const COLOR = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code, s) => (COLOR ? `\x1b[${code}m${s}\x1b[0m` : s);
const dim = (s) => c('2', s);
const green = (s) => c('32', s);
const red = (s) => c('31', s);
const yellow = (s) => c('33', s);
const cyan = (s) => c('36', s);
const bold = (s) => c('1', s);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function banner(title) {
  console.log(`\n${bold('── ' + title + ' ' + '─'.repeat(Math.max(0, 58 - title.length)))}`);
}

let stepNo = 0;
function section(title) {
  stepNo += 1;
  banner(`${stepNo}. ${title}`);
}

// ════════════════════════════════════════════════════════════════════════════
//  HTTP helpers
// ════════════════════════════════════════════════════════════════════════════
function baseUrl() {
  return CONFIG.BASE_URL.replace(/\/+$/, '');
}

async function api(path, { method = 'GET', body, timeout = CONFIG.HTTP_TIMEOUT_MS } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  try {
    const res = await fetch(baseUrl() + path, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: ctl.signal,
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* 非 JSON 响应 */
    }
    return { status: res.status, json, text };
  } finally {
    clearTimeout(timer);
  }
}

async function createTask(websiteURL, websiteKey) {
  const { status, json, text } = await api('/createTask', {
    method: 'POST',
    body: {
      clientKey: CONFIG.CLIENT_KEY,
      task: { type: CONFIG.TASK_TYPE, websiteURL, websiteKey },
    },
  });
  if (!json) throw new Error(`/createTask 返回非 JSON（HTTP ${status}）：${text.slice(0, 200)}`);
  return json;
}

/**
 * 轮询 getTaskResult。
 * @returns {{state:'ready'|'error'|'timeout', res:object|null, elapsed:number}}
 */
async function pollResult(taskId) {
  const started = Date.now();
  const deadline = started + CONFIG.SOLVE_TIMEOUT_MS;
  let last = null;

  while (Date.now() < deadline) {
    const { json } = await api('/getTaskResult', {
      method: 'POST',
      body: { clientKey: CONFIG.CLIENT_KEY, taskId },
    });
    last = json;

    if (json) {
      if (json.errorId === 1) return { state: 'error', res: json, elapsed: Date.now() - started };
      if (json.status === 'ready') return { state: 'ready', res: json, elapsed: Date.now() - started };
    }
    await sleep(CONFIG.POLL_INTERVAL_MS);
  }
  return { state: 'timeout', res: last, elapsed: Date.now() - started };
}

/** 一步到位：建任务 → 轮询 → 返回结论 */
async function solveOnce(websiteURL, websiteKey) {
  const created = await createTask(websiteURL, websiteKey);
  if (created.errorId !== 0 || !created.taskId) {
    return {
      state: 'rejected',
      res: created,
      taskId: null,
      elapsed: 0,
      token: null,
    };
  }
  const polled = await pollResult(created.taskId);
  const token = polled.res?.solution?.token || null;
  return { ...polled, taskId: created.taskId, token };
}

async function siteverify(token, secret) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), CONFIG.HTTP_TIMEOUT_MS);
  try {
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ secret, response: token }).toString(),
      signal: ctl.signal,
    });
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// ════════════════════════════════════════════════════════════════════════════
//  探测页（托管在本机，供服务端的浏览器访问）
// ════════════════════════════════════════════════════════════════════════════
function probeHtml(sitekey) {
  // 关键点：Turnstile 会自动往 <form> 里注入 [name="cf-turnstile-response"]，
  // 这正是服务端 _EXTRACT_TURNSTILE_TOKEN_JS 查找的元素。
  // 不要自己再手写一个同名 hidden input，否则 querySelector 会抢到那个空值。
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>turnstile probe</title>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
<style>body{font-family:system-ui,sans-serif;margin:40px;color:#222}</style>
</head>
<body>
<h3>Turnstile probe</h3>
<p>sitekey: <code>${sitekey}</code></p>
<form>
  <div class="cf-turnstile" data-sitekey="${sitekey}" data-theme="light"></div>
</form>
<p id="hint">waiting for widget…</p>
</body>
</html>`;
}

function publicHost() {
  if (CONFIG.PROBE_HOST) return CONFIG.PROBE_HOST;
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const info of ifaces[name] || []) {
      if (info.family === 'IPv4' && !info.internal) return info.address;
    }
  }
  return '127.0.0.1';
}

function startProbeServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://probe.local');
      if (url.pathname !== '/probe') {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
        return;
      }
      const sitekey = url.searchParams.get('sk') || TEST_KEYS.PASS.sitekey;
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(probeHtml(sitekey));
    });
    server.on('error', reject);
    server.listen(CONFIG.PROBE_PORT, '0.0.0.0', () => resolve(server));
  });
}

function probeUrlFor(sitekey) {
  if (CONFIG.PROBE_PUBLIC_URL) {
    const sep = CONFIG.PROBE_PUBLIC_URL.includes('?') ? '&' : '?';
    return `${CONFIG.PROBE_PUBLIC_URL}${sep}sk=${encodeURIComponent(sitekey)}`;
  }
  return `http://${publicHost()}:${CONFIG.PROBE_PORT}/probe?sk=${encodeURIComponent(sitekey)}`;
}

// ── 网络诊断 ────────────────────────────────────────────────────────────────

/** 服务端连不上页面时的报错特征（Page.goto / net::ERR_*） */
const NAV_FAIL_RE = /Page\.goto|net::ERR_|ERR_ADDRESS_UNREACHABLE|ERR_NAME_NOT_RESOLVED|ERR_CONNECTION_|ERR_TIMED_OUT|ERR_SOCKET_NOT_CONNECTED/i;

function isNavigationFailure(text) {
  return NAV_FAIL_RE.test(String(text || ''));
}

/** 页面打不开时给出可选方案（只在有证据时才打印，避免误报） */
function printReachabilityOptions(pageUrl) {
  console.log(yellow('  诊断：服务端浏览器根本没能打开页面（net::ERR_* / Page.goto）。'));
  console.log(dim('        这不是 Turnstile 能力问题，是网络可达性问题。可选做法：'));
  console.log(
    dim(
      [
        `      1) 打隧道（最快，无账号）： npx --yes cloudflared tunnel --url http://localhost:${CONFIG.PROBE_PORT}`,
        '         然后  PROBE_PUBLIC_URL=https://xxx.trycloudflare.com/probe node turnstile-probe.js',
        '         （别用 localtunnel：loca.lt 会插一层「Tunnel Password」拦截页，widget 加载不出来）',
        '      2) 把探测页传到公网静态托管（GitHub Pages / Cloudflare Pages），同样用 PROBE_PUBLIC_URL',
        '      3) 在服务端那台机器上跑本脚本（服务在 Docker 里时用 PROBE_HOST=host.docker.internal）',
        '      4) 如果页面本来就在公网（TARGET_URL），那就是对方站点直接拒绝了你的出口 IP',
      ].join('\n'),
    ),
  );
  console.log(dim(`      当前尝试的地址：${pageUrl}`));
}

// ════════════════════════════════════════════════════════════════════════════
//  token 分析
// ════════════════════════════════════════════════════════════════════════════
function analyzeToken(token) {
  if (!token || typeof token !== 'string') {
    return { ok: false, kind: 'empty', note: 'token 为空或不是字符串' };
  }
  const len = token.length;
  if (token === 'XXXX.DUMMY.TOKEN.XXXX') {
    return { ok: true, kind: 'dummy', len, note: '测试 key 的假 token —— 链路通了，但不代表能解真站' };
  }
  if (token.startsWith('0.') && len > 100) {
    return { ok: true, kind: 'real', len, note: '形状符合真实 Turnstile token' };
  }
  return { ok: false, kind: 'suspicious', len, note: `形状可疑（len=${len}，前 12 字符 "${token.slice(0, 12)}"）` };
}

// ════════════════════════════════════════════════════════════════════════════
//  测试用例
// ════════════════════════════════════════════════════════════════════════════
const results = [];
function record(name, ok, detail, kind = 'test') {
  results.push({ name, ok, detail, kind });
  const tag = ok ? green('PASS') : kind === 'info' ? yellow('INFO') : red('FAIL');
  console.log(`  [${tag}] ${name}`);
  if (detail) {
    for (const line of String(detail).split('\n')) console.log(dim(`         ${line}`));
  }
}

async function testServiceAlive() {
  section('服务可达性');
  try {
    const root = await api('/');
    if (!root.json) {
      record('GET /', false, `HTTP ${root.status}，响应不是 JSON`);
      return false;
    }
    const types = root.json.supported_task_types || [];
    console.log(dim(`  service=${root.json.service} version=${root.json.version}`));
    console.log(dim(`  types: ${types.join(', ')}`));

    const supported = types.includes(CONFIG.TASK_TYPE);
    record(
      `Turnstile 类型已注册（${CONFIG.TASK_TYPE}）`,
      supported,
      supported ? '' : `未找到该类型，可用类型：${types.join(', ') || '(空)'}`,
    );

    const health = await api('/api/v1/health');
    const ok = health.status === 200 && health.json?.status === 'ok';
    record(
      'GET /api/v1/health',
      ok,
      ok
        ? `browser_headless=${health.json.browser_headless} cloud_model=${health.json.cloud_model} local_model=${health.json.local_model}`
        : `HTTP ${health.status}`,
    );
    return supported && ok;
  } catch (err) {
    const cause = err?.cause?.message ? `${err.message}（${err.cause.message}）` : err.message;
    record('服务连接', false, `${cause}\n检查 BASE_URL=${CONFIG.BASE_URL} 是否可从当前机器访问`);
    return false;
  }
}

async function testProbePage() {
  section('探测页');
  const url = probeUrlFor(TEST_KEYS.PASS.sitekey);
  console.log(dim(`  服务端将访问：${url}`));

  if (CONFIG.PROBE_PUBLIC_URL) {
    record('使用外部测试页', true, 'PROBE_PUBLIC_URL 已设置，跳过本地服务');
    return true;
  }

  // 本地自检：确认服务真的起来了（用 127.0.0.1 而不是 LAN IP，避免防火墙误判）
  try {
    const res = await fetch(`http://127.0.0.1:${CONFIG.PROBE_PORT}/probe?sk=${TEST_KEYS.PASS.sitekey}`);
    const html = await res.text();
    const ok = res.status === 200 && html.includes('cf-turnstile');
    record('本地探测页可访问', ok, ok ? `HTTP 200，${html.length} 字节` : `HTTP ${res.status}`);
    return ok;
  } catch (err) {
    record('本地探测页可访问', false, err.message);
    return false;
  }
}

async function testPositiveSolve() {
  section('正例：1x 必过 key');
  const url = probeUrlFor(TEST_KEYS.PASS.sitekey);
  let r;
  try {
    r = await solveOnce(url, TEST_KEYS.PASS.sitekey);
  } catch (err) {
    record('createTask', false, err.message);
    return null;
  }

  if (r.state === 'rejected') {
    record('createTask', false, JSON.stringify(r.res));
    return null;
  }
  console.log(dim(`  taskId=${r.taskId} 用时 ${(r.elapsed / 1000).toFixed(1)}s`));

  const ok = r.state === 'ready' && !!r.token;
  record(
    '求解成功（status=ready 且拿到 token）',
    ok,
    ok ? '' : `state=${r.state} ${r.res ? JSON.stringify(r.res) : ''}`,
  );
  if (ok) return r.token;

  const desc = r.res?.errorDescription || '';
  if (isNavigationFailure(desc)) {
    printReachabilityOptions(url);
  } else {
    console.log(
      yellow(
        '  提示：页面能打开但没拿到 token，常见原因：\n' +
          '        · headless 被识别（换住宅 IP / 试 BROWSER_HEADLESS=false）\n' +
          '        · 目标页没有 widget，或 widget 在 iframe 里且 sitekey 域不匹配',
      ),
    );
  }
  return null;
}

async function testTokenAuthenticity(token) {
  section('token 真实性');
  if (!token) {
    record('token 形状', false, '上一步没拿到 token，跳过');
    return false;
  }

  const shape = analyzeToken(token);
  record(`token 形状（len=${shape.len ?? 0}）`, shape.ok, `${shape.kind}: ${shape.note}`);

  try {
    const v = await siteverify(token, TEST_KEYS.PASS.secret);
    // 注意：Turnstile token 单次使用且 300 秒过期，重复校验会 timeout-or-duplicate
    const ok = v.success === true;
    record(
      'siteverify 独立校验',
      ok,
      ok ? `success=true hostname=${v.hostname ?? '-'}` : JSON.stringify(v),
    );
    return ok;
  } catch (err) {
    record('siteverify 独立校验', false, `请求失败：${err.message}`);
    return false;
  }
}

async function testNegativeControl() {
  section('反例：2x 必败 key');
  if (CONFIG.SKIP_NEGATIVE_TEST) {
    record('反例测试', true, '已通过 SKIP_NEGATIVE_TEST=1 跳过', 'info');
    return true;
  }
  const url = probeUrlFor(TEST_KEYS.BLOCK.sitekey);
  let r;
  try {
    r = await solveOnce(url, TEST_KEYS.BLOCK.sitekey);
  } catch (err) {
    record('createTask', false, err.message);
    return false;
  }

  console.log(dim(`  taskId=${r.taskId ?? '-'} 用时 ${(r.elapsed / 1000).toFixed(1)}s`));

  if (r.state === 'ready' && r.token) {
    record(
      '必败 key 应当失败',
      false,
      `服务返回了 token（len=${r.token.length}）—— 说明提取逻辑取到了错误来源，存在伪造风险`,
    );
    return false;
  }

  // 如果失败原因是页面压根没打开，这次反例什么也证明不了，不能算通过
  const desc = r.res?.errorDescription || '';
  if (isNavigationFailure(desc)) {
    record(
      '必败 key 正确失败',
      false,
      `反例不成立：浏览器没打开页面（${desc.split('\n')[0]}）\n` +
        '        这不是「正确拒绝」，而是网络不可达，无法证明提取逻辑可靠',
    );
    return false;
  }

  record(
    '必败 key 正确失败',
    true,
    r.state === 'error'
      ? `${r.res?.errorCode ?? ''} ${r.res?.errorDescription ?? ''}`.trim()
      : `state=${r.state}（超时也算预期内）`,
  );
  return true;
}

async function testRealTarget() {
  section('真实站点');
  if (!CONFIG.TARGET_URL) {
    if (CONFIG.ONLY_TARGET) {
      record('真实站点求解', false, 'ONLY_TARGET=1 但没设 TARGET_URL，无法执行');
      return false;
    }
    record('真实站点求解', true, '未设置 TARGET_URL，跳过', 'info');
    return true;
  }

  console.log(dim(`  TARGET_URL = ${CONFIG.TARGET_URL}`));
  let r;
  try {
    r = await solveOnce(CONFIG.TARGET_URL, CONFIG.TARGET_SITEKEY);
  } catch (err) {
    record('真实站点求解', false, err.message);
    return false;
  }

  console.log(dim(`  taskId=${r.taskId ?? '-'} 用时 ${(r.elapsed / 1000).toFixed(1)}s`));
  const ok = r.state === 'ready' && !!r.token;
  if (!ok) {
    const desc = r.res?.errorDescription || '';
    if (isNavigationFailure(desc)) {
      record('真实站点求解', false, `页面打不开：${desc.split('\n')[0]}`);
      printReachabilityOptions(CONFIG.TARGET_URL);
      return false;
    }
    record('真实站点求解', false, `state=${r.state} ${JSON.stringify(r.res)}`);
    console.log(
      yellow(
        '  提示：页面能打开但没拿到 token，常见原因：\n' +
          '        · 该页根本没有 Turnstile widget（要填嵌了 widget 的那个页面，不是首页）\n' +
          '        · widget 是 managed/交互式挑战，headless 过不去\n' +
          '        · 出口 IP 被 Cloudflare 标记',
      ),
    );
    return false;
  }

  const shape = analyzeToken(r.token);
  record(
    '真实站点拿到 token',
    shape.ok,
    `${shape.kind} len=${shape.len}：${shape.note}`,
  );
  console.log(
    dim('  说明：真实站点的 token 无法用测试 secret 校验（需要对方的 siteverify secret），'),
  );
  console.log(dim('        只能靠形状判断 + 拿回目标页提交看业务是否放行。'));
  return shape.ok;
}

async function testInteractive() {
  section('交互挑战：3x 强制交互 key（参考项）');
  if (!CONFIG.RUN_INTERACTIVE_TEST) {
    record('交互挑战', true, '默认跳过，设 RUN_INTERACTIVE_TEST=1 可开启', 'info');
    return true;
  }
  const url = probeUrlFor(TEST_KEYS.INTERACTIVE.sitekey);
  let r;
  try {
    r = await solveOnce(url, TEST_KEYS.INTERACTIVE.sitekey);
  } catch (err) {
    record('交互挑战', true, `异常（预期内）：${err.message}`, 'info');
    return true;
  }
  const ok = r.state === 'ready' && !!r.token;
  record(
    ok ? '交互挑战通过' : '交互挑战未通过',
    true,
    ok
      ? `拿到 token（len=${r.token.length}），headless 指纹能力不错`
      : `state=${r.state}，headless 过不去交互挑战属正常，不影响非交互场景`,
    'info',
  );
  return true;
}

// ════════════════════════════════════════════════════════════════════════════
//  main
// ════════════════════════════════════════════════════════════════════════════
async function main() {
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 18) {
    console.error(red(`需要 Node.js >= 18（内置 fetch），当前 ${process.versions.node}`));
    process.exitCode = 2;
    return;
  }

  console.log(bold('\nTurnstile 打码服务自检'));
  console.log(dim(`  BASE_URL   = ${CONFIG.BASE_URL}`));
  console.log(dim(`  CLIENT_KEY = ${CONFIG.CLIENT_KEY ? CONFIG.CLIENT_KEY.slice(0, 4) + '***' : '(空)'}`));
  console.log(dim(`  TASK_TYPE  = ${CONFIG.TASK_TYPE}`));

  let server = null;
  const needProbeServer = !CONFIG.PROBE_PUBLIC_URL && !CONFIG.ONLY_TARGET;
  if (needProbeServer) {
    try {
      server = await startProbeServer();
      console.log(dim(`  探测页     = http://${publicHost()}:${CONFIG.PROBE_PORT}/probe`));
    } catch (err) {
      console.error(red(`\n启动探测页服务失败：${err.message}`));
      console.error(dim(`端口 ${CONFIG.PROBE_PORT} 可能被占用，可用 PROBE_PORT=xxxx 换一个`));
      process.exitCode = 2;
      return;
    }
  }
  if (CONFIG.TARGET_URL) console.log(dim(`  TARGET_URL = ${CONFIG.TARGET_URL}`));

  try {
    const alive = await testServiceAlive();
    if (!alive) {
      console.log(red('\n服务不可用或 Turnstile 类型未注册，后续测试无意义，提前退出。'));
      process.exitCode = 1;
      return;
    }

    if (CONFIG.ONLY_TARGET) {
      // 只关心真实站点：跳过探测页和 1x/2x，几秒内出结果
      await testRealTarget();
    } else {
      // 设了 TARGET_URL 就先打真实站点（反例要 2 分钟，别堵在前面）
      if (CONFIG.TARGET_URL) await testRealTarget();

      await testProbePage();
      const token = await testPositiveSolve();
      await testTokenAuthenticity(token);
      await testNegativeControl();
      await testInteractive();
    }
  } finally {
    if (server) server.close();
  }

  // ── 汇总 ──
  banner('汇总');
  const failed = results.filter((r) => !r.ok);
  const passed = results.filter((r) => r.ok);
  for (const r of results) {
    const tag = r.ok ? green('✓') : red('✗');
    console.log(`  ${tag} ${r.name}`);
  }
  console.log('');
  console.log(`  ${green(passed.length + ' passed')}  ${failed.length ? red(failed.length + ' failed') : dim('0 failed')}`);

  if (failed.length === 0) {
    const verified = results.some((r) => r.ok && r.name.includes('siteverify'));
    if (verified) {
      console.log(green('\n结论：服务能完成 Turnstile 求解，token 通过 Cloudflare 独立校验。'));
    } else {
      console.log(green('\n结论：本次检查项全部通过（未做 siteverify，结论仅限已执行的项）。'));
    }
    console.log(dim('      真实站点通过率还取决于出口 IP 信誉与目标站点的挑战等级。'));
    process.exitCode = 0;
  } else {
    console.log(red('\n结论：存在未通过的检查项，见上方 [FAIL] 明细。'));
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(red(`\n未捕获异常：${err?.stack || err}`));
  process.exitCode = 2;
});
