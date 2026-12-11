// dsh-turn-notify 桌面原生通知路由测试（无外部依赖，平台自适应）
//
// 覆盖（design：v0.2.2-dev.16 桌面端原生通知与点击聚焦）：
//   D0 纯函数：isDesktopClient（client 前缀 + Electron UA 兜底）、
//      chooseNotifyChannel、nativeNotifySilent、buildDesktopFocusArgs
//   D1 desktop 在场：{kind:'notify'} 条目经 focus-wait 投递（title/body/
//      silent/sessionId 正确），展示 ack 后平台通道不兜底
//   D2 ack 超时：未回 ack → desktopNotifyAckMs 后平台通道照发（宁重复不丢失）
//   D3 桌面不在场（仅浏览器 waiter）：直接平台通道，浏览器 waiter 不收 notify 条目
//   D4 UA 兜底：client 无前缀但 UA 含 Electron → 仍判 desktop 并投递
//   D5 clicked 回执：广播聚焦（浏览器 waiter 收到 focus 条目）+ 协议激活
//   D6 desktopNotify=off：desktop waiter 在场也走平台通道
//   D7 置前启动器两跳：首跳 VBS（进程内 POST + AppActivate）与脚本链的
//      vbs=<n> 回执标记；Windows 上对回环假宿主真机实跑（不碰真实窗口）
//
// 平台自适应：宿主 Windows 用 windows 平台配置（cmd /c 承载 notifyCommand
// 兜底可观测），其余用 linux（/bin/sh）——与旧测试硬编码 platform:'linux'
// 不同，本文件必须在本机 Windows 与 CI 三平台都可跑。
// 运行：先 pnpm run build，再 node tests/desktop-notify-logic.mjs
import { Context } from '@deepseek-ai/cordis'
import * as plugin from '../lib/index.js'
import { strict as assert } from 'node:assert'
import { writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const IS_WIN = process.platform === 'win32'

console.log('--- D0: 纯函数 ---')
assert.equal(plugin.isDesktopClient('desktop:abc', ''), true, 'desktop: 前缀应判 desktop')
assert.equal(plugin.isDesktopClient('abc', 'Mozilla/5.0 (X11) Electron/37.2.6 Chrome/140 Safari/537.36'), true, 'Electron UA 应判 desktop（兜底）')
assert.equal(plugin.isDesktopClient('abc', 'Mozilla/5.0 dsh-desktop/0.2.1 Chrome/140'), true, 'dsh-desktop UA 应判 desktop（兜底）')
assert.equal(plugin.isDesktopClient('abc', 'Mozilla/5.0 (Windows NT 10.0) Chrome/140.0 Safari/537.36'), false, '普通浏览器 UA 不判 desktop')
assert.equal(plugin.isDesktopClient('', 'Mozilla/5.0 Chrome/140'), false, '空 client + 普通 UA 不判 desktop')
assert.equal(plugin.chooseNotifyChannel({ notifySend: true, desktopNotify: 'auto', desktopPresent: true }), 'desktop')
assert.equal(plugin.chooseNotifyChannel({ notifySend: true, desktopNotify: 'auto', desktopPresent: false }), 'platform')
assert.equal(plugin.chooseNotifyChannel({ notifySend: true, desktopNotify: 'off', desktopPresent: true }), 'platform')
assert.equal(plugin.chooseNotifyChannel({ notifySend: false, desktopNotify: 'auto', desktopPresent: true }), 'none', 'notifySend=false 无通知面，两通道都不发')
assert.equal(plugin.nativeNotifySilent({ sound: true, explicitSoundFile: '' }), false, '默认音 → 原生通知带系统音')
assert.equal(plugin.nativeNotifySilent({ sound: false, explicitSoundFile: '' }), true, 'sound=false → 静音')
assert.equal(plugin.nativeNotifySilent({ sound: true, explicitSoundFile: 'C:/x.wav' }), true, '显式音源文件 → 通知静音（宿主另行播文件）')
assert.deepEqual(plugin.buildDesktopFocusArgs('windows'), ['cmd', ['/c', 'start', '', 'dsh://open']])
assert.deepEqual(plugin.buildDesktopFocusArgs('macos'), ['open', ['dsh://open']])
assert.deepEqual(plugin.buildDesktopFocusArgs('linux'), ['xdg-open', ['dsh://open']])
assert.equal(plugin.buildDesktopFocusArgs(undefined), undefined, '未知平台无置前动作')

// 点击通知的置前启动器必须无窗口：Windows Terminal 当默认终端后，直接拉
// powershell.exe 会弹出黑色终端窗口（-WindowStyle Hidden 管不住 WT）。
const focusArgv = plugin.focusRaiseArgv('dshfocus://focus/49320/sess-1')
assert.ok(focusArgv.cmd.length > 0)
assert.equal(focusArgv.args.at(-1), 'dshfocus://focus/49320/sess-1', '点击 URL 必须原样透传给置前脚本')
if (IS_WIN) {
  assert.match(focusArgv.cmd, /wscript\.exe$/i, 'Windows 应经 wscript.exe（GUI 子系统）承载，避免创建终端窗口')
  assert.ok(focusArgv.args.includes('//nologo'))
  assert.ok(focusArgv.args.includes('//B'), '批量模式：脚本出错也不弹 WSH 报错框')
  assert.ok(focusArgv.args.some(arg => arg.endsWith('focus-raise.vbs')), '应启动 focus-raise.vbs')
  const registry = plugin.focusRaiseRegistryCommand()
  assert.match(registry, /wscript\.exe/i)
  assert.ok(registry.endsWith('"%1"'), '协议命令以 "%1" 收尾（系统替换成点击的 URL）')
  assert.ok(!/"?powershell\.exe"?\s+-NoProfile/.test(registry.replace(/^.*?wscript\.exe/i, '')), '协议命令不再直接拉 powershell')
}
console.log('PURE-FNS-OK')

// 启动器两跳：首跳（wscript/VBS）做完"立刻投递 + 轻量置前"，PowerShell 链只做兜底。
const vbsPath = new URL('../lib/focus-raise.vbs', import.meta.url)
const ps1Path = new URL('../lib/focus-raise.ps1', import.meta.url)
const vbs = readFileSync(vbsPath, 'utf8')
const ps1 = readFileSync(ps1Path, 'utf8')
assert.match(vbs, /On Error Resume Next/, '首跳全程容错：绝不弹 WSH 报错框')
assert.match(vbs, /MSXML2\.ServerXMLHTTP\.6\.0/, '首跳在进程内 POST 投递（不拉起 curl 进程）')
assert.match(vbs, /AppActivate/, '首跳用 AppActivate 做轻量置前')
assert.match(vbs, /"dsh:\/\/open"/, '托盘态交给 Electron 自己 show')
assert.match(vbs, /Remove "ELECTRON_RUN_AS_NODE"/, '协议拉起前清掉 ELECTRON_RUN_AS_NODE')
assert.match(vbs, /winmgmts:/, '进程内 WMI 判断应用是否在跑（拉起 tasklist 约 1s，Exec 还会闪控制台）')
assert.match(vbs, /focus-raise\.ps1/, '首跳之后仍拉起脚本链兜底')
assert.match(ps1, /DSH_FOCUS_TITLE/, 'ps1 支持测试钩子：找窗口用的标题片段')
assert.match(ps1, /posted by vbs/, 'ps1 认首跳带回执的 vbs=<n> 标记（不重复 POST）')
assert.match(ps1, /HttpWebRequest/, 'ps1 用进程内 .NET HTTP 投递')
assert.match(ps1, /data-binary/, 'ps1 的 curl 兜底：请求体经临时文件原样发送')
assert.match(ps1, /\$curlExit -ne 0/, 'curl 失败（宿主不可达）必须报 -1，不能当成已投递')
console.log('LAUNCHER-TEXT-OK')

if (IS_WIN) {
  // 真机实跑两跳脚本（对回环假宿主投递；标题片段永不匹配，不碰任何真实窗口）
  const { spawn } = await import('node:child_process')
  const { createServer } = await import('node:http')
  const received = []
  let receipt = 0
  const fakeHost = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      received.push({ url: req.url, body })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, delivered: receipt }))
    })
  })
  await new Promise((r) => fakeHost.listen(0, '127.0.0.1', r))
  const fakePort = fakeHost.address().port
  const hooks = {
    DSH_FOCUS_TITLE: 'DSH-NOPE-TITLE-b91e',
    DSH_FOCUS_IMAGE: 'DSH-NOPE-IMAGE-b91e.exe', // 不在跑 → 不触发 dsh://open
  }
  const runLauncher = (cmd, args, env) => new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env: { ...process.env, ...hooks, ...env }, stdio: 'ignore', windowsHide: true })
    const timer = setTimeout(() => { child.kill(); reject(new Error('launcher 超时：' + cmd)) }, 20000)
    child.on('error', (err) => { clearTimeout(timer); reject(err) })
    child.on('exit', (code) => { clearTimeout(timer); resolve(code) })
  })
  const logOf = (name) => {
    const file = join(tmpdir(), 'dsh-turn-notify-launcher-' + name + '.log')
    rmSync(file, { force: true })
    return file
  }
  const linesOf = (file) => (readFileSync(file, 'utf8').match(/\[[\d:.]+] (.*)/g) ?? []).map((l) => l.replace(/^\[[^\]]+\] /, '').replace(/\r$/, ''))

  const vbsFile = (await import('node:url')).fileURLToPath(vbsPath)
  const ps1File = (await import('node:url')).fileURLToPath(ps1Path)
  const sysRoot = process.env.SystemRoot ?? 'C:\\Windows'
  const vbsLog = logOf('vbs') // logOf() 会先删旧文件：路径只取一次，读的时候不能再调
  let code = await runLauncher(join(sysRoot, 'System32', 'wscript.exe'), ['//nologo', '//B', vbsFile, 'dshfocus://focus/' + fakePort + '/session-vbs'], { DSH_FOCUS_LOG: vbsLog, DSH_FOCUS_SKIP_PS: '1' })
  let lines = linesOf(vbsLog)
  console.log('   vbs log →', lines.join(' | '))
  assert.equal(code, 0, '首跳 wscript 正常退出')
  assert.deepEqual(received, [{ url: '/turn-notify/focus', body: '{"sessionId":"session-vbs"}' }], '首跳的 POST 请求体必须是完好的 JSON（PowerShell 丢双引号那类回归）')
  assert.ok(lines.includes('vbs focus posted delivered=0'), '首跳记下投递回执：' + lines.join(' | '))
  assert.ok(lines.includes('vbs activate=False'), '标题不匹配时置前返回 False：' + lines.join(' | '))

  received.length = 0
  receipt = 0
  const ps1aLog = logOf('ps1a')
  code = await runLauncher(join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1File, 'dshfocus://focus/' + fakePort + '/session-ps?vbs=0'], { DSH_FOCUS_LOG: ps1aLog })
  lines = linesOf(ps1aLog)
  assert.equal(code, 0)
  assert.equal(received.length, 0, '带 vbs=<n> 标记时脚本链不重复 POST')
  assert.ok(lines.includes('focus posted by vbs delivered=0') && lines.includes('window not found'), '脚本链认首跳回执：' + lines.join(' | '))

  receipt = 1
  const ps1bLog = logOf('ps1b')
  code = await runLauncher(join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1File, 'dshfocus://focus?port=' + fakePort + '&session=session-ps'], { DSH_FOCUS_LOG: ps1bLog })
  lines = linesOf(ps1bLog)
  assert.equal(code, 0)
  assert.deepEqual(received, [{ url: '/turn-notify/focus', body: '{"sessionId":"session-ps"}' }], '脚本链自己的 POST：query 形式 URL、请求体完好')
  assert.ok(lines.includes('focus posted delivered=1'), '脚本链读到回执：' + lines.slice(-3).join(' | '))
  await new Promise((r) => fakeHost.close(r))
  console.log('LAUNCHER-LIVE-OK')
}

/** 独立仿真实例：裸 cordis 上下文 + 伪 webServer（捕获路由 handler）+ 平台通道兜底可观测（notifyCommand 写文件）。 */
let simSeq = 0
async function loadSim(overrides = {}) {
  const id = ++simSeq
  const OUT = join(tmpdir(), 'dsh-turn-notify-desktop-sim-' + id + '.out')
  rmSync(OUT, { force: true })
  writeFileSync(OUT, '')
  const routes = new Map()
  const ctx = new Context()
  ctx.provide('webServer', { register: (route) => { routes.set(route.path, route.handler); return () => routes.delete(route.path) } })
  const config = {
    platform: IS_WIN ? 'windows' : 'linux',
    notifySend: true,
    sound: false,
    bell: false,
    command: '',
    // 可观测兜底信号：经 runShellCommand（cmd /c 或 /bin/sh -c）执行——
    // 不用引号/竖线（cmd /c 的参数引号剥离会弄坏嵌套引号；路径无空格无需引号）
    notifyCommand: 'echo FALLBACK:{sessionId}>>' + OUT,
    soundCommand: '',
    notifyOnQuestion: false,
    questionTitleTemplate: '{title}',
    questionBodyTemplate: '提问：{question}',
    questionSoundFile: '',
    clickToFocus: true,
    webUrl: 'http://127.0.0.1:3080',
    deepLinkHash: '#dsh-focus=',
    notifyActivateActions: true,
    linuxClickBackend: 'notify-send',
    terminalNotifierPath: 'terminal-notifier',
    windowsClickMode: 'auto',
    balloonWaitMs: 300000,
    windowsToastAumid: 'auto',
    presenceTimeoutMs: 6000,
    appName: 'dsh',
    expireMs: 4000,
    titleTemplate: '{title}',
    bodyTemplate: '问：{question}',
    rootOnly: true,
    skipGoalRounds: true,
    goalQuietMs: 200,
    waitForSubagents: true,
    subagentQuietMs: 100,
    fallbackTitle: 'DSH',
    fallbackMessage: '回复结束',
    questionChars: 40,
    minRunMs: 0,
    desktopNotify: 'auto',
    desktopNotifyAckMs: 400,
    diagLog: false, // 测试实例不写用户机器上的真实诊断日志
    ...overrides,
  }
  ctx.plugin(plugin, config)
  await sleep(150) // 等 apply 经 fiber 注册完监听与路由
  const agent = { session: { id: 'desk-sim-' + id, header: {} } }
  const sess = agent.session
  const fireTurn = (title, question) => {
    ctx.emit('session/event', sess, { type: 'session/title', data: { title } })
    ctx.emit('session/event', sess, { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: question }] } })
    ctx.emit('agent/status', { agent, status: 'running' })
    ctx.emit('agent/status', { agent, status: 'idle' })
  }
  const makeRes = () => {
    let resolve
    const done = new Promise((r) => { resolve = r })
    const res = {
      code: 0, body: '',
      writeHead(c) { res.code = c; return res },
      end(b) { res.body = String(b ?? ''); resolve(res); return res },
    }
    return { res, done }
  }
  /** 打开一个 focus-wait 长轮询；返回挂起句柄（被唤醒时 resolve）。 */
  const openWaiter = (client, since, headers = {}) => {
    const { res, done } = makeRes()
    const handler = routes.get('/turn-notify/focus-wait')
    assert.ok(typeof handler === 'function', 'focus-wait 路由应已注册')
    void Promise.resolve(handler({ url: '/turn-notify/focus-wait?client=' + client + '&since=' + since, headers }, res)).catch(() => {})
    return { res, done }
  }
  const postJson = async (path, obj) => {
    const handler = routes.get(path)
    assert.ok(typeof handler === 'function', path + ' 路由应已注册')
    const { res, done } = makeRes()
    const chunks = []
    let endFn = null
    let errFn = null
    const emitter = { on(ev, fn) { if (ev === 'data') chunks.push(fn); if (ev === 'end') endFn = fn; if (ev === 'error') errFn = fn; return this } }
    void Promise.resolve(handler(emitter, res)).catch(() => {})
    await sleep(0)
    for (const fn of chunks) fn(Buffer.from(JSON.stringify(obj)))
    endFn?.()
    return await done
  }
  const outLines = () => readFileSync(OUT, 'utf8').trim().split('\n').filter(Boolean)
  return { routes, fireTurn, openWaiter, postJson, outLines, OUT }
}

const entriesOf = (res) => JSON.parse(res.body || '{"entries":[]}').entries ?? []

console.log('--- D1: desktop 在场 → notify 条目投递 + ack 抑制兜底 ---')
{
  const sim = await loadSim()
  const w = sim.openWaiter('desktop:d1', 0)
  await sleep(80)
  sim.fireTurn('桌面通知标题一', '第一个桌面通知问题')
  const r = await Promise.race([w.done, sleep(3000).then(() => null)])
  assert.ok(r !== null && r.code === 200, 'desktop waiter 应被 notify 条目唤醒')
  const entries = entriesOf(r)
  assert.equal(entries.length, 1, '应恰好投递 1 条 notify 条目')
  const e = entries[0]
  assert.equal(e.kind, 'notify')
  assert.equal(e.sessionId, 'desk-sim-1')
  assert.equal(e.title, '桌面通知标题一')
  assert.equal(e.body, '问：第一个桌面通知问题')
  assert.equal(e.silent, true, 'sound=false → 原生通知静音（配置如此）')
  assert.ok(typeof e.seq === 'number' && e.seq > 0)
  // 展示 ack → 抑制平台兜底
  const ackRes = await sim.postJson('/turn-notify/notify-ack', { seq: e.seq })
  assert.equal(ackRes.code, 204, 'notify-ack 应回 204')
  await sleep(1400) // > 3×desktopNotifyAckMs
  assert.equal(sim.outLines().length, 0, 'ack 已回，平台通道不得兜底（不得双发）')
  // 同一 seq 重复 ack 幂等无害
  await sim.postJson('/turn-notify/notify-ack', { seq: e.seq })
  console.log('DESKTOP-DELIVER-ACK-OK')
  console.log('--- D2: ack 超时 → 平台通道兜底 ---')
  const lastSeq = e.seq
  const w2 = sim.openWaiter('desktop:d1', lastSeq)
  await sleep(80)
  sim.fireTurn('桌面通知标题二', '第二个问题不回 ack')
  const r2 = await Promise.race([w2.done, sleep(3000).then(() => null)])
  assert.ok(r2 !== null, '第二个 notify 条目也应投给 desktop waiter')
  const e2 = entriesOf(r2)[0]
  assert.equal(e2.kind, 'notify')
  assert.equal(e2.title, '桌面通知标题二')
  // 不 ack → desktopNotifyAckMs(400ms) 后兜底；execFile 异步，轮询等 OUT
  let fallbackSeen = false
  for (let i = 0; i < 40; i++) {
    if (sim.outLines().some((l) => l.includes('desk-sim-1'))) { fallbackSeen = true; break }
    await sleep(100)
  }
  assert.ok(fallbackSeen, 'ack 超时后平台通道必须兜底（宁重复不丢失）')
  assert.ok(sim.outLines().length >= 1, '兜底 notifyCommand 应至少执行一次')
  console.log('ACK-TIMEOUT-FALLBACK-OK')
}

console.log('--- D3: 桌面不在场（仅浏览器）→ 直接平台通道 ---')
{
  const sim = await loadSim()
  const w = sim.openWaiter('browser-b1', 0, { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/140.0 Safari/537.36' })
  await sleep(80)
  sim.fireTurn('浏览器场景标题', '只有浏览器页面在线')
  let platformSeen = false
  for (let i = 0; i < 30; i++) {
    if (sim.outLines().length > 0) { platformSeen = true; break }
    await sleep(100)
  }
  assert.ok(platformSeen, '桌面不在场应立即走平台通道')
  // 浏览器 waiter 不得被 notify 条目唤醒（条目只投 desktop；本轮没有 desktop）
  const woke = await Promise.race([w.done.then(() => true), sleep(250).then(() => false)])
  assert.equal(woke, false, '浏览器 waiter 不应收到 notify 条目')
  console.log('BROWSER-ONLY-PLATFORM-OK')
}

console.log('--- D4: UA 兜底（client 无前缀 + Electron UA）---')
{
  const sim = await loadSim()
  const w = sim.openWaiter('plain-uuid-1', 0, { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Electron/37.2.6 Chrome/140.0.0.0 Safari/537.36' })
  await sleep(80)
  sim.fireTurn('UA 兜底标题', '无前缀但 UA 是 Electron')
  const r = await Promise.race([w.done, sleep(3000).then(() => null)])
  assert.ok(r !== null, 'Electron UA 的 waiter 应按 desktop 投递收到 notify 条目')
  const e = entriesOf(r)[0]
  assert.equal(e.kind, 'notify')
  assert.equal(e.title, 'UA 兜底标题')
  await sim.postJson('/turn-notify/notify-ack', { seq: e.seq })
  console.log('UA-FALLBACK-OK')
}

console.log('--- D5: clicked 回执 → 广播聚焦 + 协议激活 ---')
{
  const sim = await loadSim()
  const w = sim.openWaiter('browser-b2', 0)
  await sleep(80)
  const clicked = await sim.postJson('/turn-notify/clicked', { sessionId: 'desk-click-target' })
  assert.equal(clicked.code, 204, 'clicked 应回 204')
  const r = await Promise.race([w.done, sleep(2000).then(() => null)])
  assert.ok(r !== null, 'clicked 应广播聚焦唤醒浏览器 waiter')
  const entries = entriesOf(r)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].sessionId, 'desk-click-target')
  assert.equal(entries[0].kind, undefined, '聚焦条目不带 kind（老客户端兼容形态）')
  console.log('CLICKED-BROADCAST-OK（协议激活 spawn 已按平台执行，失败仅 warnOnce）')
}

console.log('--- D6: desktopNotify=off → 桌面在场也走平台通道 ---')
{
  const sim = await loadSim({ desktopNotify: 'off' })
  const w = sim.openWaiter('desktop:off1', 0)
  await sleep(80)
  sim.fireTurn('off 模式标题', '桌面在场但配置 off')
  let platformSeen = false
  for (let i = 0; i < 30; i++) {
    if (sim.outLines().length > 0) { platformSeen = true; break }
    await sleep(100)
  }
  assert.ok(platformSeen, 'off 模式必须走平台通道')
  const woke = await Promise.race([w.done.then(() => true), sleep(250).then(() => false)])
  assert.equal(woke, false, 'off 模式不得投递 notify 条目')
  console.log('OFF-MODE-PLATFORM-OK')
}

console.log('ALL-PASS')
// 显式退出：unref 定时器 + 伪 http 流回放不需要挂着进程
process.exit(0)
