// dsh-turn-notify goal 判别逻辑仿真测试（无外部依赖，可移植）
// 裸 cordis 上下文 + 手工事件序列，验证：
//   A goal 续跑抑制 + 完结即响（标题/提问内容正确）
//   B 兜底——看似续跑但没人来，窗口耗尽后照常通知
//   C disarmed（resume 后）→ 立即通知
//   D 模板渲染（titleTemplate/bodyTemplate 占位符）
//   E 提问通知（v0.1.1）：真人提问进入会话即通知（会话标题+提问）
//   G 子代理（parentSession 有值）不触发任何通知（rootOnly 回归锁）
//   H0 路由准入：5 条 /turn-notify 路由显式 auth:'anonymous'（DSH 0.3 默认 required）
// 运行：先 pnpm run build，再 node tests/goal-logic.mjs（无需实验 flag）
import { Context } from '@deepseek-ai/cordis'
import * as plugin from '../lib/index.js'
import { strict as assert } from 'node:assert'
import { writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const OUT = join(tmpdir(), 'dsh-turn-notify-sim.out')
rmSync(OUT, { force: true })
writeFileSync(OUT, '')

const ctx = new Context()
// 伪造宿主 sessionTitle 服务：模拟恢复会话的日志折叠读（构造种子里的标题
// 不经 session/event 重播，只有服务折叠能读到）
ctx.provide('sessionTitle', { get: (s) => (s.id === 'sim-session-2' ? { title: 'Folded:sim-session-2' } : undefined) })
const config = {
  platform: 'linux',
  notifySend: false,
  sound: false,
  bell: false,
  command: 'echo "NOTIFY|{title}|{question}|{sessionId}" >> ' + OUT,
  notifyCommand: '',
  soundCommand: '',
  notifyOnQuestion: true,
  questionTitleTemplate: 'Q|{title}',
  questionBodyTemplate: '新问|{question}',
  questionSoundFile: '',
  appName: 'dsh',
  expireMs: 4000,
  titleTemplate: '[{sessionId}] {title}',
  bodyTemplate: '问：{question}',
  rootOnly: true,
  skipGoalRounds: true,
  goalQuietMs: 800,
  waitForSubagents: true,
  subagentQuietMs: 300,
  fallbackTitle: 'DSH',
  fallbackMessage: '回复结束',
  questionChars: 40,
  minRunMs: 0,
  diagLog: false, // 测试实例不写用户机器上的真实诊断日志（%TEMP%\dsh-turn-notify.log）
  presenceTimeoutMs: 600, // → pollHoldMs=300ms：H2 空轮询挂起时长短且确定
}
// 版本日志（v0.2.2-dev.8+）：每行前缀 [turn-notify v<版本>]——任意一行
// 日志即可识别运行版本。捕获 apply 期间的 loaded 行做断言。
const pkgVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
const captured = []
const origLog = console.log
console.log = (...a) => { captured.push(a.map(String).join(' ')); origLog(...a) }
ctx.plugin(plugin, config)
// cordis 的 apply 经 fiber 异步执行（探针实测 loaded 行 ~50ms 内打印），
// 捕获窗口必须覆盖等待期——restore 放在 sleep 之后
await sleep(150) // 等 apply 注册完监听再发事件
console.log = origLog
assert.ok(
  captured.some((l) => l.includes('[turn-notify v' + pkgVersion + ']') && l.includes('loaded;')),
  '启动 loaded 行前缀应带插件版本 ' + pkgVersion + '（实际：' + (captured.find((l) => l.includes('loaded')) ?? '(无)') + '）',
)

const agent = { session: { id: 'sim-session-1', header: {} } }
const sess = agent.session
const emitStatus = (status) => ctx.emit('agent/status', { agent, status })
const emitGoal = (operation, goal) => ctx.emit('goal/changed', { agent, change: { operation, goal } })
const emitUser = (text) => ctx.emit('session/event', sess, {
  type: 'user/message',
  data: { source: { kind: 'user' }, content: [{ type: 'text', text }] },
})

console.log('--- A: goal 续跑抑制 + 完结即响 ---')
// 标题先于提问到达（验证提问通知能展示会话标题；首轮真实场景
// 里标题常在提问后才生成，那时走 fallbackTitle——由 B/C 段覆盖）
ctx.emit('session/event', sess, { type: 'session/title', data: { title: 'Goal 抑制测试' } })
emitUser('请帮我调研 goal 通知的抑制行为，这是仿真提问')
emitGoal('create', { phase: 'active', activation: 'armed', roundsStarted: 0, maxGoalRounds: 3 })
emitStatus('running')
emitStatus('idle')            // → 应回静默窗口，无 NOTIFY
await sleep(300)
emitStatus('running')          // 续跑到来 → 取消窗口
emitGoal('edit', { phase: 'active', activation: 'armed', roundsStarted: 1, maxGoalRounds: 3 })
emitStatus('idle')            // 又进窗口
await sleep(300)              // 窗口内没有 running…
emitGoal('complete', { phase: 'complete', activation: 'disarmed', roundsStarted: 2, maxGoalRounds: 3 })
emitStatus('idle')            // 完结 → 立即 NOTIFY
await sleep(100)

console.log('--- B: 兜底——看似续跑但没人来，窗口耗尽后照常通知 ---')
emitGoal('edit', { phase: 'active', activation: 'armed', roundsStarted: 2, maxGoalRounds: 3 })
emitStatus('idle')
await sleep(1200)             // > 800ms 兜底 → NOTIFY

console.log('--- C: disarmed（resume 后）→ 立即通知 ---')
emitGoal('edit', { phase: 'active', activation: 'disarmed', roundsStarted: 2, maxGoalRounds: 3 })
emitStatus('idle')
await sleep(100)

console.log('--- G: 子代理不通知（rootOnly）---')
const beforeG = readFileSync(OUT, 'utf8').trim().split('\n').filter(Boolean).length
// origin: 'subagent' 是宿主 dsh-subagent childSessionMeta 的盖章字段；
// 官方"根"判据看 origin 而非 parentSession（fork 也有 parentSession）
const childAgent = { session: { id: 'sim-child-1', header: { parentSession: 'sim-session-1', origin: 'subagent' } } }
// 子会话里的用户消息（理论上不会有，防御性验证）与 idle 都不得产生通知
ctx.emit('session/event', childAgent.session, {
  type: 'user/message',
  data: { source: { kind: 'user' }, content: [{ type: 'text', text: '子代理内部消息' }] },
})
ctx.emit('agent/status', { agent: childAgent, status: 'running' })
ctx.emit('agent/status', { agent: childAgent, status: 'idle' })
await sleep(100)
const afterG = readFileSync(OUT, 'utf8').trim().split('\n').filter(Boolean).length
assert.equal(afterG, beforeG, '子代理的轮次结束与提问都不得触发通知')
console.log('SUBAGENT-FILTERED-OK（通知数不变：' + beforeG + ' → ' + afterG + '）')

console.log('--- H: 聚焦通道（focus-wait 长轮询 + focus 广播入队）---')
// 伪造 webServer 服务捕获两条路由的 handler，在 HTTP 语义层驱动：
//   H1 GET focus-wait 挂起期间 POST focus → 挂起请求被唤醒并带回条目
//   H2 GET focus-wait 无新条目 → 挂起至 pollHoldMs 后空返回（config.presenceTimeoutMs=600 → hold=300ms）
const routes = new Map()
const routeAuth = new Map()
ctx.provide('webServer', { register: (route) => { routes.set(route.path, route.handler); routeAuth.set(route.path, route.auth); return () => routes.delete(route.path) } })
await sleep(50)
const waitHandler = routes.get('/turn-notify/focus-wait')
const postHandler = routes.get('/turn-notify/focus')
assert.ok(typeof waitHandler === 'function', 'focus-wait 路由应已注册')
assert.ok(typeof postHandler === 'function', 'focus 路由应已注册')
//   H0 路由准入：DSH 0.2.3-alpha.1 / 0.3 起注册路由默认 auth:'required'（无页面凭据
//      的请求 401）。置前启动器（focus-raise.vbs/.ps1）与 balloon 点击回调拿不到页面
//      凭据，5 条路由必须显式声明匿名，否则点击通知后不切换会话（2026-12-15 实测 401）
for (const p of ['/turn-notify/focus-wait', '/turn-notify/focus', '/turn-notify/click', '/turn-notify/notify-ack', '/turn-notify/clicked']) {
  assert.equal(routeAuth.get(p), 'anonymous', '路由须显式匿名准入（DSH 0.3 默认 required）：' + p)
}
console.log('ROUTE-AUTH-OK：5 条路由均显式匿名准入（0.3 默认 required 的回归锁）')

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
// H1: 挂起 → 唤醒
const h1 = makeRes()
let h1result = null
const h1p = Promise.resolve(waitHandler({ url: '/turn-notify/focus-wait?client=t1&since=0' }, h1.res)).then(() => h1.done).then((r) => { h1result = r })
await sleep(120)
assert.equal(h1result, null, '无新条目时 focus-wait 必须挂起（长轮询），不得立即返回')
const bodyChunks = []
const bodyEmitter = {
  on(ev, fn) { if (ev === 'data') bodyChunks.push(fn); if (ev === 'end') this._end = fn; if (ev === 'error') this._err = fn; return this },
  _end: null, _err: null, _dataFns: null,
}
// 直接以 data/end 事件回放 JSON body（模拟 http 流）
const postRes = makeRes()
const postP = Promise.resolve(postHandler(bodyEmitter, postRes.res))
await sleep(0)
for (const fn of bodyChunks) fn(Buffer.from(JSON.stringify({ sessionId: 'sim-focus-1' })))
bodyEmitter._end()
await postP
await postRes.done
assert.equal(postRes.res.code, 200, 'POST focus 应回 200 投递回执')
assert.deepEqual(JSON.parse(postRes.res.body), { ok: true, delivered: 1 }, '回执 delivered = 被唤醒的挂起长轮询个数（置前脚本据此确认送达）')
await h1p
assert.ok(h1result !== null && h1result.code === 200, '唤醒后 focus-wait 应回 200')
const payload = JSON.parse(h1result.body)
assert.equal(payload.entries.length, 1, '唤醒应带回恰好 1 条聚焦条目')
assert.equal(payload.entries[0].sessionId, 'sim-focus-1', '聚焦条目应含正确 sessionId')
assert.ok(typeof payload.entries[0].seq === 'number' && payload.entries[0].seq > 0, '条目应带递增 seq')
// seq 基数 = Date.now()（跨重启单调，dev.9+）：后续挂起用例的 since 必须
// 取动态最大 seq（写死小整数会小于全部条目 → wait 不挂起、立即返回）
const maxSeq = payload.entries[0].seq
assert.ok(maxSeq > 1_000_000_000, 'seq 应为 Date.now() 基数（重启后仍大于旧客户端 lastSeq，防点击被吞）')
console.log('FOCUS-WAKE-OK：挂起被 POST 唤醒并带回条目')
// H2: 无新条目 → 挂起至超时空返回（keepAlive 保事件循环：hold 定时器是 unref 的，
// 真实进程有 http server 常驻、测试进程需要自持）
const keepAlive = setInterval(() => {}, 1000)
const h2 = makeRes()
const h2p = Promise.resolve(waitHandler({ url: '/turn-notify/focus-wait?client=t1&since=' + payload.entries[0].seq }, h2.res)).then(() => h2.done)
const t0 = Date.now()
const h2result = await Promise.race([h2p, sleep(5000).then(() => { throw new Error('focus-wait 空轮询超时未返回') })])
clearInterval(keepAlive)
assert.ok(Date.now() - t0 >= 400, '空轮询应挂起至少 pollHoldMs-余量（实际 ' + (Date.now() - t0) + 'ms）')
assert.equal(h2result.code, 200, '超时空返回也是 200')
assert.equal(JSON.parse(h2result.body).entries.length, 0, '空返回应无条目')
console.log('FOCUS-HOLD-OK：空轮询挂起 ' + (Date.now() - t0) + 'ms 后空返回')

// H3: balloon 点击回调端点 POST /turn-notify/click
const clickHandler = routes.get('/turn-notify/click')
assert.ok(typeof clickHandler === 'function', 'click 路由应已注册')
const postJson = (handler, obj) => {
  const { res, done } = makeRes()
  const chunks = []
  let endFn = null
  let errFn = null
  const emitter = { on(ev, fn) { if (ev === 'data') chunks.push(fn); if (ev === 'end') endFn = fn; if (ev === 'error') errFn = fn; return this } }
  const p = Promise.resolve(handler(emitter, res))
  return (async () => {
    await sleep(0)
    for (const fn of chunks) fn(Buffer.from(JSON.stringify(obj)))
    if (endFn) endFn()
    await p
    return await done
  })()
}
// 在线判定为瞬时真值（当下是否有挂起的 focus-wait）——与时间窗无关
const click1 = await postJson(clickHandler, { sessionId: 'sim-click-1' })
assert.equal(click1.code, 200, 'click 应回 200')
assert.equal(JSON.parse(click1.body).open, true, '无挂起 wait 时 open=true（调用方需深链开浏览器）')
// 挂起 wait（页面在线）→ open:false 且入队（wait 立即唤醒带回条目）
// since 必须取 click1 入队后的最大 seq（= maxSeq+1）：既无待取条目可挂起，
// 唤醒过滤（seq > since）也能带回 click2 的新条目
const keepAlive3 = setInterval(() => {}, 1000)
const h3 = makeRes()
void Promise.resolve(waitHandler({ url: '/turn-notify/focus-wait?client=t2&since=' + (maxSeq + 1) }, h3.res)).then(() => h3.done)
await sleep(150)
const click2 = await postJson(clickHandler, { sessionId: 'sim-click-2' })
assert.equal(JSON.parse(click2.body).open, false, '页面在线（挂起 wait）时 open=false（已开页面原地切换，零新标签页）')
const h3result = await Promise.race([h3.done, sleep(3000).then(() => null)])
clearInterval(keepAlive3)
assert.ok(h3result !== null, 'click 入队应唤醒挂起的 wait')
const clickEntries = JSON.parse(h3result.body).entries
assert.ok(clickEntries.some((e) => e.sessionId === 'sim-click-2'), '唤醒条目应含 click 的会话')
// 回归锁（#1 真机反馈）：页面刚关闭（presence 时间窗内仍“新鲜”，但已无
// 挂起 wait）→ 必须 open:true——旧的时间窗判定在此误判 open:false，
// 导致点击无任何效果（既不开浏览器、页面也不存在）
const clickStale = await postJson(clickHandler, { sessionId: 'sim-click-stale' })
assert.equal(JSON.parse(clickStale.body).open, true, 'presence 新鲜但无挂起 wait → open:true（瞬时真值，防死点击）')
// 非法 body → open:true 兜底
const click3 = await postJson(clickHandler, {})
assert.equal(JSON.parse(click3.body).open, true, '非法 body open=true 兜底（调用方开深链）')
console.log('CLICK-ROUTE-OK：在线 open=false 入队唤醒 / 离线 open=true / 非法兜底')

// H4: 客户端断开 → 等待者立即摘除。桌面窗口转后台后 Chromium 掐断页面的长轮询，
// 不摘除就是"幽灵等待者"：在线判定（open/delivered/桌面通知直投）全被它骗过，
// 点击后"投递成功"却无人响应。
const makeResWithClose = () => {
  let resolve
  const done = new Promise((r) => { resolve = r })
  const res = {
    code: 0, body: '', onClose: null,
    on(ev, fn) { if (ev === 'close') res.onClose = fn; return res },
    writeHead(c) { res.code = c; return res },
    end(b) { res.body = String(b ?? ''); resolve(res); return res },
  }
  return { res, done }
}
const NO_PENDING = 999999999999999 // 大于一切 seq（Date.now() 基数）：挂起等待
// 对照组：等待者在 → 投递回执 delivered=1
const h4c = makeRes()
void Promise.resolve(waitHandler({ url: '/turn-notify/focus-wait?client=t4c&since=' + NO_PENDING }, h4c.res))
await sleep(80)
const dCtrl = await postJson(postHandler, { sessionId: 'sim-h4-control' })
assert.equal(JSON.parse(dCtrl.body).delivered, 1, 'H4 对照：挂起的页面长轮询应被唤醒（delivered=1）')
// 实验组：客户端已断开 → 等待者立即摘除，投递回执如实报 delivered=0
const h4 = makeResWithClose()
void Promise.resolve(waitHandler({ url: '/turn-notify/focus-wait?client=t4d&since=' + NO_PENDING }, h4.res))
await sleep(80)
h4.res.onClose() // 模拟连接被掐断（http ServerResponse 的 close 事件）
const dGone = await postJson(postHandler, { sessionId: 'sim-h4-gone' })
assert.equal(JSON.parse(dGone.body).delivered, 0, 'H4 客户端已断开：等待者必须立即摘除（不得报 delivered=1）')
await sleep(400) // > pollHoldMs(300ms)：被摘除的等待者不得再往死连接写响应
assert.equal(h4.res.code, 0, 'H4 断开的等待者：挂起定时器应随摘除一并清除')
console.log('DEAD-WAITER-OK：客户端断开即摘除等待者')

// H5: 同会话 3s 内重复投递只唤醒、不重复入队（置前脚本的补投确认不得造成重复切换）
const d1 = await postJson(postHandler, { sessionId: 'sim-dedupe' })
const d2 = await postJson(postHandler, { sessionId: 'sim-dedupe' })
assert.equal(JSON.parse(d1.body).delivered, 0, 'H5 无页面在线时 delivered=0（条目留队，等页面恢复后取走）')
assert.equal(JSON.parse(d2.body).delivered, 0, 'H5 同上')
const h5 = makeRes()
void Promise.resolve(waitHandler({ url: '/turn-notify/focus-wait?client=t5&since=0' }, h5.res))
const h5r = await Promise.race([h5.done, sleep(2000).then(() => null)])
assert.ok(h5r !== null && h5r.code === 200, 'H5 since=0 应立即带回队列全部条目')
assert.equal(JSON.parse(h5r.body).entries.filter((e) => e.sessionId === 'sim-dedupe').length, 1, 'H5 3s 内同会话重复投递只入队 1 条')
console.log('FOCUS-DEDUPE-OK：重复投递不重复入队')
console.log('--- F: 恢复会话标题读穿（服务折叠兜底）---')
const agent2 = { session: { id: 'sim-session-2', header: {} } }
const sess2 = agent2.session
// 不发任何 session/title 事件（模拟恢复：标题只在历史种子里）
ctx.emit('session/event', sess2, {
  type: 'user/message',
  data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第二个会话提问' }] },
})
ctx.emit('agent/status', { agent: agent2, status: 'idle' })
await sleep(100)

const out = readFileSync(OUT, 'utf8').trim()
const lines = out.split('\n').filter(Boolean)
console.log('=== NOTIFY lines (' + lines.length + ') ===')
for (const l of lines) console.log(l)
console.log('=== 断言 ===')
assert.equal(lines.length, 6, '恰好 6 次通知（A 提问1+完结1 + B 兜底1 + C 1 + F 提问1+完结1）')
assert.equal(lines[0], 'NOTIFY|Q|Goal 抑制测试|新问|请帮我调研 goal 通知的抑制行为，这是仿真提问|sim-session-1', 'E 提问通知内容（会话标题+提问）')
assert.equal(lines[1], 'NOTIFY|[sim-session-1] Goal 抑制测试|问：请帮我调研 goal 通知的抑制行为，这是仿真提问|sim-session-1', 'A/D 轮次结束通知（模板渲染与内容）')
assert.equal(lines[4], 'NOTIFY|Q|Folded:sim-session-2|新问|第二个会话提问|sim-session-2', 'F 提问通知标题来自服务折叠（恢复会话）')
assert.equal(lines[5], 'NOTIFY|[sim-session-2] Folded:sim-session-2|问：第二个会话提问|sim-session-2', 'F 轮次结束通知标题来自服务折叠')
console.log('--- U: 用户主动停止不通知（skipUserStops，默认开）---')
// agent-loop 在置 idle 前同步追加 turn/end（session/event 是 @mode emit）：
// 用户点停止 = aborted/user；随父会话一并终止 = aborted/parent；
// 完成 = completed；钩子中断等非用户主动 = aborted/hook、blocked、error…
const agent3 = { session: { id: 'sim-session-3', header: {} } }
const sess3 = agent3.session
const countNotify = () => readFileSync(OUT, 'utf8').trim().split('\n').filter(Boolean).length
const emitEnd3 = (kind, cause) => ctx.emit('session/event', sess3, {
  type: 'turn/end',
  data: { turn: 1, reason: cause === undefined ? { kind } : { kind, reason: { kind: cause } } },
})
const beforeU = countNotify()
ctx.emit('agent/status', { agent: agent3, status: 'running' })
emitEnd3('aborted', 'user')
ctx.emit('agent/status', { agent: agent3, status: 'idle' })
await sleep(250)
assert.equal(countNotify(), beforeU, 'U1 用户点停止的轮次结束不得通知')
ctx.emit('agent/status', { agent: agent3, status: 'running' })
emitEnd3('aborted', 'parent')
ctx.emit('agent/status', { agent: agent3, status: 'idle' })
await sleep(250)
assert.equal(countNotify(), beforeU, 'U2 随父会话一并终止的轮次结束不得通知')
ctx.emit('agent/status', { agent: agent3, status: 'idle' })
await sleep(250)
assert.equal(countNotify(), beforeU, 'U3 同一空闲期再次进入决策点也不得补响')
ctx.emit('agent/status', { agent: agent3, status: 'running' })
emitEnd3('completed')
ctx.emit('agent/status', { agent: agent3, status: 'idle' })
await sleep(250)
assert.equal(countNotify(), beforeU + 1, 'U4 停止后重新提问并正常跑完 → 照常通知')
ctx.emit('agent/status', { agent: agent3, status: 'running' })
emitEnd3('aborted', 'hook')
ctx.emit('agent/status', { agent: agent3, status: 'idle' })
await sleep(250)
assert.equal(countNotify(), beforeU + 2, 'U5 钩子中断不是用户主动停止 → 照常通知')
// U6：goal 静默窗口到点走 notifyNow（通知唯一出口）——同样跳过
ctx.emit('goal/changed', { agent: agent3, change: { operation: 'edit', goal: { phase: 'active', activation: 'armed', roundsStarted: 0, maxGoalRounds: 3 } } })
ctx.emit('agent/status', { agent: agent3, status: 'running' })
emitEnd3('aborted', 'user')
ctx.emit('agent/status', { agent: agent3, status: 'idle' }) // → 进 goalQuietMs=800ms 静默窗口
await sleep(1300)
assert.equal(countNotify(), beforeU + 2, 'U6 goal 兜底窗口耗尽也不得通知（用户终止）')
ctx.emit('goal/changed', { agent: agent3, change: { operation: 'complete', goal: { phase: 'complete', activation: 'disarmed', roundsStarted: 1, maxGoalRounds: 3 } } })
console.log('USER-STOP-SKIP-OK：user/parent 终止不通知；completed/hook 照常；goal 窗口同样跳过')

// U7：关掉 skipUserStops → 旧行为（终止也通知）
const OUT2 = join(tmpdir(), 'dsh-turn-notify-sim2.out')
writeFileSync(OUT2, '')
const ctx2 = new Context()
ctx2.plugin(plugin, { ...config, command: 'echo "NOTIFY|{title}|{sessionId}" >> ' + OUT2, skipUserStops: false })
await sleep(150)
const agent5 = { session: { id: 'sim-session-5', header: {} } }
ctx2.emit('agent/status', { agent: agent5, status: 'running' })
ctx2.emit('session/event', agent5.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } })
ctx2.emit('agent/status', { agent: agent5, status: 'idle' })
await sleep(250)
assert.equal(readFileSync(OUT2, 'utf8').trim().split('\n').filter(Boolean).length, 1, 'U7 skipUserStops=false 时用户终止照常通知（旧行为）')
console.log('USER-STOP-OPT-OUT-OK')

console.log('--- N: 桌面原生通知条目有时效（ack 超时后平台通道已兜底，迟到的重放 = 重复弹窗）---')
const routes3 = new Map()
const ctx3 = new Context()
ctx3.provide('webServer', { register: (route) => { routes3.set(route.path, route.handler); return () => routes3.delete(route.path) } })
ctx3.plugin(plugin, { ...config, notifySend: true, sound: false, command: '', desktopNotify: 'auto', desktopNotifyAckMs: 0 })
await sleep(150)
const wait3 = routes3.get('/turn-notify/focus-wait')
assert.ok(typeof wait3 === 'function', 'N: 聚焦通道应已注册')
const agentFor = (id) => { const a = { session: { id, header: {} } }; ctx3.emit('agent/status', { agent: a, status: 'running' }); return a }
const endIdle = (a) => {
  ctx3.emit('session/event', a.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  ctx3.emit('agent/status', { agent: a, status: 'idle' })
}
const desktopPresence = async (tag) => {
  // 桌面页面刚轮询过（presence 新鲜）但长轮询已被掐断：桌面在场、无等待者
  const g = makeResWithClose()
  void Promise.resolve(wait3({ url: '/turn-notify/focus-wait?client=desktop:' + tag + '&since=' + NO_PENDING }, g.res))
  await sleep(60)
  g.res.onClose()
}
await desktopPresence('n1')
endIdle(agentFor('sim-n-stale')) // → desktop 通知条目入队；ack 0ms 即超时 → 平台通道兜底已发
await sleep(700) // > 条目时效（desktopNotifyAckMs + 500ms）
const late = makeRes()
void Promise.resolve(wait3({ url: '/turn-notify/focus-wait?client=desktop:n2&since=0' }, late.res))
const lateRes = await Promise.race([late.done, sleep(3000).then(() => null)])
assert.ok(lateRes !== null && lateRes.code === 200, 'N: 过期条目不投递 → 挂起到期后空返回')
assert.equal(JSON.parse(lateRes.body).entries.filter((e) => e.kind === 'notify').length, 0, 'N: 过期的 desktop 通知条目不得重放（平台通道已兜底，重放即重复弹窗）')
// 对照：新鲜条目照常投递（同一请求里只带新条目）
await desktopPresence('n3')
endIdle(agentFor('sim-n-fresh'))
const fresh = makeRes()
void Promise.resolve(wait3({ url: '/turn-notify/focus-wait?client=desktop:n4&since=0' }, fresh.res))
const freshRes = await Promise.race([fresh.done, sleep(3000).then(() => null)])
assert.ok(freshRes !== null && freshRes.code === 200, 'N: 新鲜条目应立即返回')
const freshNotify = JSON.parse(freshRes.body).entries.filter((e) => e.kind === 'notify')
assert.equal(freshNotify.length, 1, 'N: 恰好 1 条新鲜的 desktop 通知条目')
assert.equal(freshNotify[0].sessionId, 'sim-n-fresh', 'N: 投递的是新条目（过期的旧条目已被滤掉）')
console.log('NOTIFY-ENTRY-TTL-OK：过期通知条目不重放')

console.log('ALL-PASS')