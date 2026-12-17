# 轮次提醒（dsh-turn-notify）

> 中文名「轮次提醒」；包名 `dsh-turn-notify`，在插件管理器中显示为中文名。

DSH bundle 插件：**提问到达时 + agent 真正停下等用户输入时发出通知**。
弥补 dsh 没有任何原生 turn 提示通道的问题（已核验至 0.2.1-rc.2）。
**桌面客户端在场时改走原生通道**（0.2.2-dev.16+）：webview 内
Web Notification API 弹原生通知，点击 = 置前桌面窗口 + 直达会话。

跨平台：**Linux**（notify-send + paplay）/ **macOS**（osascript + afplay）/
**Windows**（PowerShell WinRT Toast + SoundPlayer）。三平台均在真内核 CI 上验证。

## 何时通知（goal 判别）

agent 由 running 转 idle 不一定等于"等用户"——goal 自动续跑
（dsh-goal-round-driver）恰恰在 idle 时注入下一轮 <goal_round> 提示
让 agent 重新 running。判别逻辑：

1. 追踪每个会话的 goal 状态（live 事件 goal/changed 的完整 GoalView）。
   **会自动续跑** = phase active 且 activation armed 且轮次未到上限。
2. idle 时若判定会续跑 → 不立即通知，进入 goalQuietMs（默认 3000ms）
   兜底窗口；窗口内重新 running → 取消通知；窗口耗尽仍空闲 → 照常通知
   （判定失误的兜底，通知只是迟到不会丢）。
3. 其余情况——无 goal、goal 完结(complete)/暂停(paused)/受阻(blocked)、
   resume 后 disarmed、轮次到上限——都是真停，**立即通知**。

重启/resume 后的 active goal 一律 disarmed（不自动续跑），与 live 事件
追踪的可见范围一致，无需回放 durable 日志。

## 何时通知（子代理对齐，默认开）

主 agent 结束对话 ≠ 会话结束：后台 subagent 仍在跑时，dsh web 会话
列表的该会话依然显示"进行中"。本插件的通知时机与 web 的"进行中"
状态**逐字对齐**——web 官方判据（`dsh-client-ui-workspace` 的
`sessionStatuses` + `indexSubagentDescendants`）：

```
会话行"进行中" ⇔ 本会话 agent 在跑
              OR 任一 origin=subagent 的后代会话在跑（沿 parentSession
                 链向全部祖先记账，任意深度；fork 有 parentSession 但
                 无 origin，不算 subagent、属于顶层会话）
```

插件据此判定：

1. **根 agent idle 时子树内仍有 subagent 在跑 → 不通知**，等最后一个
   结束才响（纯事件驱动、无超时——与 web 一致，后台长跑任务期间
   web 也一直显示进行中）。嵌套 subagent（孙辈）沿血缘链同样向根
   记账；运行中被销毁（interrupt_agent / 工具侧收尾 dispose）同样
   计入子树静默。
2. **最后一个 subagent idle / 被销毁 → 子树静默 → 通知**（再过 goal
   判别门，见上节；两道门串联生效）。
3. **根重新 running（新提问 / steering / goal 续跑）→ 作废挂起通知**，
   该轮结束重新判定。
4. **竞态兜底**（subagentQuietMs，默认 500ms）：subagent 会话已创建
   （session/created）但首个 agent/status 尚未到达的微小间隙里根
   idle → 进兜底窗口；窗口内转 running 则继续等待，耗尽仍无动静则
   照常通知（通知只会迟到不会丢）。web 的行状态在这同一间隙里也是
   先 idle 后翻进行中——通知不可撤回，故取保守侧。
5. **机制层双通道对齐**（web 的「事件供延迟、拉取供真相」）：
   - **加载自举** = web 冷启动的 `session.list` 基线：经宿主 `agents`
     注册表自举存活 agent 的 running 位与血缘（判据逐字一致：
     `agents.get(id)?.status === 'running'`），只登记不触发——对齐
     web「首次观测只记录，加载时已 idle 的会话不挂提醒」；
   - **决策点权威重读** = web 重连重拉的收敛机制：每次 settle（通知
     唯一且不可撤回的出口）前重读注册表现值，修复事件漏收的
     running/idle 漂移；插件在进程内同步读，天然没有 web 端"拉取
     期间事件重放"（listMutations）的交错窗口。
6. `waitForSubagents: false` 可关闭整道门，恢复"根 idle 即通知"的
   旧行为。

`rootOnly` 的"根"判据同源修正：以 `header.origin !== 'subagent'` 为准
（此前用 parentSession 判根，把 fork 会话误当子代理静默——fork 在
web 会话列表是顶层行，照常通知）。

## 提问通知（默认关）

真人提问进入会话的瞬间也响一次（提示音 + 桌面通知），内容 = **会话标题
+ 提问文本**，与轮次结束通知通过 `questionBodyTemplate` 默认值
（"提问：{question}"）区分。**默认关闭**：自己刚发的消息无需提醒；
适用场景是从远程设备发消息、想在桌面确认送达，需要时显式开启。

- 只认真人输入（`source.kind === 'user'`）：steering 插话同样触发；
  goal 续跑注入（`'goal'`）、合成上下文（`'plugin'`）不触发。
- 首轮提问时会话标题尚未生成（异步），退回 `fallbackTitle`；恢复的既有
  会话经服务折叠读出真实标题（v0.1.2+），第二次提问起展示真实标题。
- 可用不同音效区分两种事件：`questionSoundFile` 指定提问专用提示音。
- 开启（默认关）：`notifyOnQuestion: true`。

## 轮次结束通知内容（模板化）

| 部位 | 默认 | 来源 |
|---|---|---|
| 标题 | `{title}` → 会话标题 | 三级解析：live `session/title` 追踪 → 宿主 `sessionTitle` 服务日志折叠（覆盖重启后恢复的既有会话——历史标题事件是构造种子、不经事件总线重播，只有折叠读得到）→ fallbackTitle。仅首轮新会话在标题异步生成前会落到 fallback |
| 正文 | `{reply}` → 本轮 DSH 回复的前 replyChars 字（默认 160，超出加 …） | assistant/message；取本轮最后一条（latest-wins），去掉 markdown/代码块、折叠空白。新提问进来时清空，避免中断轮次发旧回复 |
| 正文回退 | 没捕获到回复 → `{question}`（本轮提问前 questionChars 字，默认 80）| user/message；只统计真人输入（source.kind === 'user'）|
| 正文兜底 | 两者都没有 → fallbackMessage | — |

`titleTemplate` / `bodyTemplate` 可自由编排，占位符
`{title}` `{question}` `{reply}` `{sessionId}`。

## 通知通道

| 通道 | 默认 | Linux | macOS | Windows |
|---|---|---|---|---|
| desktopNotify（桌面 webview 在场） | auto | Web Notification API（页面内） | 同左 | 同左 |
| notifySend（平台通道） | 开 | notify-send | osascript | WinRT Toast（桌面端 Electron 壳恒走此项）/ balloon（网页端 auto） |
| sound | 开 | paplay | afplay | 系统通知音（默认）/ SoundPlayer |
| bell | 关 | ASCII BEL | ASCII BEL | ASCII BEL |
| command | 关 | /bin/sh -c | /bin/sh -c | cmd /c |

## Windows 通知外观（归属区图标，0.2.2-dev.17+）

Win11 toast 顶部那行「应用名 + 16px 小图标」是 shell 的**归属区**，XML 改不了：
应用名取 `HKCU\Software\Classes\AppUserModelId\<AUMID>` 的 `DisplayName`，
小图标取同键的 `IconUri`；正文左侧那张 48×48 图是另一回事（`appLogoOverride`）。

- 插件启动时幂等写入 `HKCU\Software\Classes\AppUserModelId\DeepSeek.Harness` 的
  `DisplayName=DeepSeek Harness` 与 `IconUri=<包内 icon.png>`（`windowsAumidIcon: false` 可关）；
- **注册必须发生在该 AUMID 第一次发通知之前**——shell 会缓存首次见到的归属信息，
  之后再写注册表不会补图标；换图标只改文件即可，不需要重启；
- 正文默认不放大图标（`inlineIcon: false`，正文通栏）；想恢复 48×48 左图置 `inlineIcon: true`。

## 桌面客户端原生通知（desktopNotify，0.2.2-dev.16+）

dsh 桌面 app（Electron）的内嵌页面与 web 页同源注入本插件 client 半，
长轮询 focus-wait 照常到达宿主。桌面在场时通知改走原生：

1. **在场判定**：页面自识别——dsh 桌面壳以 `dsh-app://` 协议服务前端，
   client.js 检测协议后上报 `client=desktop:<uuid>`；服务端另以 Electron
   UA 指纹兜底（桌面 webview 请求经 forwardWebRequest 转发、UA 保留）。
   app 退出 → 轮询停 → 在场失效 → 自动回退平台通道（正确语义）。
2. **投递（ack-based）**：服务端把 `{kind:'notify'}` 条目经同一条
   focus-wait 长轮询投给桌面页面（浏览器页面跳过该类型，不双响），
   页面 `new Notification(title, {body, silent})` 弹原生通知——归属
   桌面 app 本身（同官方更新通知身份）。展示后页面 POST
   `/turn-notify/notify-ack`；`desktopNotifyAckMs`（默认 1500ms）内
   无 ack（webview 断链/插件未加载）→ **平台通道兜底照发，宁重复不丢失**。
3. **点击语义**：OS 激活置前桌面窗口 + 页面 `sessions.open(sessionId)`
   定位会话 + POST `/turn-notify/clicked` → 宿主广播聚焦（浏览器标签页
   后台同步切，桌面优先）+ `start dsh://open` 协议激活幂等保险置前
   （桌面壳单实例 → focusPrimaryWindow；OS 激活已置前时无感）。
4. **静音判定**：sound=false → 通知静音；显式 soundFile → 通知静音 +
   宿主平台通道播该文件（单音源原则）；默认 → 通知自带系统音。
5. 桌面不在场 / `desktopNotify: off` → 平台通道，行为与旧版一致。

- `platform`：auto（默认，按宿主 OS）/ linux / macos / windows 显式指定。
- `notifyCommand` / `soundCommand`：命令模板完全接管对应通道
  （占位符同上；高级用法，如自定义通知客户端）。
- `appName`（默认 dsh）：linux 通知归属应用名。
- `expireMs`（默认 4000）：linux 通知超时；macos/win 不支持则忽略。
- `soundFile`：留空 = 平台默认音——linux freedesktop bell.oga /
  macos Glass.aiff；**windows = 通知自带的系统通知音（单音源，不额外
  发声）**。显式配置文件时 windows 会静音通知、用 SoundPlayer 播该文件
  （此时点击机制自动落到 toast 模式，见 `windowsClickMode`）。
- `notifyOnQuestion`（默认关）+ `questionTitleTemplate` /
  `questionBodyTemplate` / `questionSoundFile`：提问通知开关与
  内容/音效（见上节）。

Windows 实现注记：通知脚本经 PowerShell `-EncodedCommand`
（UTF-16LE base64）投递，规避引号转义问题，零第三方依赖。通知归属
（品牌显示，**零文件方案**）：`windowsToastAumid: auto`（默认）直接
以自有 AUMID（`dsh`）发送——未注册 AUMID 的显示名即字符串本身，
toast/balloon 归属都显示 **dsh**，不创建任何文件。

> ⚠️ 历史教训（dev.7–dev.9）：曾用"开始菜单 dsh.lnk（目标
> powershell -WindowStyle Hidden）+ 属性存储写入"注册 AUMID——该
> 模式与 LNK 木马投放器特征一致，被杀毒软件按
> `HEUR:Trojan/LNK.Agent.b` 正确地启发式报毒并删除（且脚本会重建
> 快捷方式，造成反复报毒）。已彻底移除；测试含无文件回归锁（任何
> 通知脚本不得包含 Start Menu / WScript.Shell / .lnk / 属性存储写入）。
> 曾装过 dev.7–dev.9 的机器：杀软已删掉该 lnk，无需其它清理。

Windows 验证状态（Linux pwsh 7.4 + 官方 Parser 三层工装
`tests/windows-pwsh.mjs`，CI 常跑）：编码往返无损（中日文/引号/
反斜杠/emoji）、对抗注入字符串下脚本语法零错误、真实执行精确停在
WinRT 类型加载——即解码/解析/转义全部正确，**仅 toast 的最终显示
仍需真 Windows 真机确认**；如有问题请提 issue。

## 实现注记（0.2.2-dev.18+）

- **DSH 0.3 路由准入（0.2.2-dev.22+）**：自 0.2.3-alpha.1 / 0.3 起，`webServer.register`
  注册的路由默认 `auth: 'required'`，没有页面凭据的请求直接 401（无人做准入决策时
  503）。本插件的端点要被桌面壳之外的进程调用——Windows 置前启动器
  （`focus-raise.vbs` / `.ps1` 的 POST `/turn-notify/focus`）、balloon 点击回调——都
  拿不到页面凭据，所以 5 条路由显式 `auth: 'anonymous'`。安全性不靠凭据而靠宿主的
  来源围栏（Host 须为回环/绑定地址或受信主机，`Sec-Fetch-Site: cross-site` 拒绝，
  Origin 若存在须与 Host 同源），对匿名路由照样生效；这些端点也只做"切换会话/回执"。
  0.2.2 及更早宿主的 `register` 原样保存路由对象、不认识 `auth` 字段，向前兼容。

- **切会话的 API**：DSH 0.2.2 客户端没有 `sessions.open`（会抛 `TypeError:
  sessions.open is not a function`，而且被重试逻辑吞掉），切换会话走
  `uiWorkspace.openSession(id)`；客户端两代都试，旧版才用 `sessions.open`。
- **为什么必须让 Electron 自己 show**：宿主进程带着 `ELECTRON_RUN_AS_NODE=1`，
  脚本里直接 `Start-Process 'dsh://open'` 会把 Electron 当 Node 跑（`Cannot find
  module ... dsh:\open`）而退出，窗口永远不会被 show；退化成 Win32 `ShowWindow`
  后，Chromium 仍认为页面 `hidden`（`document.visibilityState === 'hidden'`），
  渲染进程不刷新也不处理输入——就是"窗口假死但进程正常"。脚本启动时会先清掉
  `ELECTRON_RUN_AS_NODE` / `ELECTRON_NO_ATTACH_CONSOLE`，保证协议拉起的是真正的
  Electron 实例（实测 `hidden → visible`，260ms 内完成）。
- **置前**：`dsh://open` 的单实例转发在 Windows 前台锁下拿不到焦点，宿主收到
  `/turn-notify/clicked` 时改跑 `lib/focus-raise.ps1`（ALT 技巧 + `SetForegroundWindow`）；
  脚本缺失才回退协议激活。同一脚本也供 `dshfocus://` 协议复用（可选）。
- **点击只置前、不跳会话的根因（0.2.2-dev.20 修复）**：`focus-raise.ps1` 曾用
  `curl.exe -d $body` 发 JSON——PowerShell 给原生命令拼命令行时不转义参数里的
  双引号，服务端收到的是 `{sessionId:…}`（非法 JSON），聚焦条目被静默丢弃；
  脚本又无条件记 `focus posted`，日志上看不出失败。现改为请求体写入临时文件、
  `--data-binary @file` 原样发送，并读取服务端回执 `{delivered}`。
- **投递回执与补投**：`POST /turn-notify/focus` 回 `{ok, delivered}`（delivered =
  被唤醒的页面长轮询个数）。窗口收在托盘/被完全遮挡时桌面页面的长轮询是断开
  的（delivered=0，条目留队）——脚本拉起窗口后再补投几次直到 delivered>0
  （服务端对 3s 内同会话的重复投递只唤醒、不重复入队）。
- **页面唤醒重踢**：桌面窗口转后台后 Chromium 会掐断页面的长轮询，且续接代码
  不再执行；客户端在页面重新可见/获得焦点/`pageshow`/`online` 时立即补一轮
  长轮询（轮询代际保证不会续出并行轮询链）。
- **幽灵等待者**：客户端断开（连接被掐）即摘除长轮询等待者，在线判定
  （balloon 复用、`open`/`delivered`、桌面通知直投）不再被死连接骗过；
  桌面原生通知条目带时效，ack 超时后页面恢复也不再重放（否则重复弹窗）。
- **诊断日志**：`%TEMP%\dsh-turn-notify.log`（`diagLog`，默认开，上限 256KB）
  记录页面长轮询在线/离线、每次 focus 投递的唤醒数、通知/跳过决策——桌面宿主
  的 stdout 不落盘，排查"点击不跳转/该响没响"看它。
- **点击延迟与启动器两跳（0.2.2-dev.21）**：点击链路曾是 wscript → VBS →
  powershell.exe 5.1 → Add-Type 现场编译 → curl.exe，实测从启动到窗口置前
  约 1.1s（机器有负载更久），用户感知"点了要等 1~3 秒"。现在首跳就在 VBS 里
  做完用户真正等待的事：进程内 POST 投递（wscript 启动后约 30ms）+ ALT 解锁
  前台 + `WshShell.AppActivate` 轻量置前（可见但被遮挡的窗口，受控实测
  启动→前台 89ms）；`AppActivate` 看不到隐藏窗口（返回 False）= 窗口收在托盘，
  此时才 `dsh://open`（进程内 WMI 确认应用还在跑才会拉，过期通知不会把应用
  拉起来），随后它一可激活即置前。PowerShell 链退居兜底（前台锁、通知中心
  flyout 等场景），并认首跳带回执的 `?vbs=<n>` 标记不重复投递。
- **为什么不是原生 exe**：试过用系统自带 csc 编译一个小启动器（启动约 30ms），
  但开发机上 Smart App Control 直接拦截新编译的未签名程序（"An Application
  Control policy has blocked this file"）；wscript/powershell 是微软签名的
  宿主，不受影响，所以首跳选 VBS。
- **AppActivate 的边界**：它按标题精确/前缀/后缀匹配可见窗口，最小化的窗口
  不一定能恢复——这部分仍由脚本链的 `SwitchToThisWindow` 兜底；脚本链日志里的
  `fg-before=[…]` 记录它动手前的前台窗口，可据此判断首跳是否已置前成功。## 噪音过滤

- rootOnly（默认开）：只通知根会话（判据 `origin !== 'subagent'`，
  fork 属于顶层），子代理/后台任务不响。
- waitForSubagents（默认开）：与 web"进行中"对齐——子树内仍有
  subagent 在跑不响，全部结束才响（见上节）。
- subagentQuietMs（默认 500）：subagent 创建→首跑间隙的竞态兜底窗口。
- skipGoalRounds（默认开）：goal 自动续跑轮不响（见上）。
  置 false 恢复"每次 idle 都通知"。
- goalQuietMs（默认 3000）：续跑判定兜底窗口。
- minRunMs（默认 0）：运行不足该毫秒数的轮次跳过。
- skipUserStops（默认开）：用户点停止按钮终止的轮次不响——"被我自己打断的
  回复"没有提醒价值。判据是 `turn/end` 事件的 `reason.kind === 'aborted'` 且
  `reason.reason.kind` 为 `user`（点停止）或 `parent`（随父会话一并终止）；
  agent 出错、钩子中断（hook）等非用户主动的结束照常通知。置 false 恢复
  "每次 idle 都通知"。
## 配置

三层覆盖（后者胜）：Schema 默认值 → profile 组合层（bundle patch 行 /
profile cordis.patch.yml 里 id: turn-notify 整行替换，需重启）→
`~/.dsh/settings.yaml` 顶层 turn-notify: 段（leaf 级合并，**热生效**）。

```yaml
# ~/.dsh/settings.yaml 追加
turn-notify:
  sound: false
  questionChars: 30
  replyChars: 160            # 正文取回复前多少字，0=不用回复
  bodyTemplate: "{reply}"     # 也可用 {title} {question} {sessionId}
  windowsAumidIcon: true     # 注册归属区显示名+小图标（写 HKCU 两个值）
  inlineIcon: false          # true=正文左侧再放 48×48 大图标
  desktopNotify: auto        # auto=桌面在场走 webview 原生通知（默认）；off=恒平台通道
  desktopNotifyAckMs: 1500   # 原生投递的展示 ack 超时，超时平台通道兜底
  skipUserStops: true        # 用户主动停止的轮次结束不通知（默认开）
  diagLog: true              # 诊断日志 %TEMP%\dsh-turn-notify.log（默认开）
```

## 宿主兼容矩阵

| dsh 版本 | 状态 | 依据 |
|---|---|---|
| 0.3.0-rc.2 | ✅ 兼容，需插件 ≥ 0.2.2-dev.22 | **破坏性变更**：自 0.2.3-alpha.1 起 `webServer.register` 的路由默认 `auth: 'required'`（无页面凭据的请求 401；2026-12-15 在桌面版 0.3.0-rc.2 实测 `/turn-notify/*` 全部 401）。置前启动器与 balloon 点击回调拿不到页面凭据，dev.22 起 5 条路由显式 `auth: 'anonymous'`（宿主的 Host/Origin 来源围栏仍生效；0.2.2 忽略该字段）。订阅的五个事件、`turn/end` 载荷、goal `phase`/`activation`、`sessionTitle.get`、客户端 `sessions`/`uiWorkspace.openSession`、客户端模块格式在 0.3.0-alpha.1 与 0.2.2-rc.5 的 npm 产物间逐项比对无变化；官方 0.3.0-rc.1 升级说明列的两项插件适配项（agent-loop 工厂移除、SessionData 拆分）均不涉及本插件用到的面 |
| 0.1.1-rc.2（V1） | ✅ 实机运行中 | web profile bundle 挂载（github: 依赖），通知/提示音/聚焦/goal 静默全场景在用 |
| 0.1.2-alpha.5（V2） | ✅ 兼容（静态实证，实机验收待 V2 窗口） | 事件面 `session/event`、`goal/changed`、`session/disposed`、`agent/status` 两代全存活；`@deepseek-ai/dsh-agent` 包两代发布且仅类型引用；client 半为本地最小接口声明（零 runtime 包依赖），`dsh.client.inject` 的 runtime 行在 V2 为无害空引（arriveGraphRow 静默跳过） |
| 0.2.0-rc.1 | ✅ 兼容（静态实证） | `@deepseek-ai/dsh-agent` 0.1.7-rc.2 与 0.2.0-rc.1 npm 产物逐字节一致；订阅的五个事件（`session/event`、`goal/changed`、`session/created`、`session/disposed`、`agent/status`）两代出现处数完全相同；会话格式迁移链无新增（最高 v3→v4） |
| 0.2.1-rc.2 | ✅ 兼容（静态实证 + 实机通道验证） | 五事件在 dsh-session/dsh-goal/dsh-agent-loop 等包出现处数健在（1–15 处）；实机 focus-wait 长轮询 200（7.5s 挂起空返）+ click 端点响应正常（desktop profile 实测 2026-10-21）。**desktop 原生通道所依赖的三个事实面亦实证**：桌面 host 经同一 `collectIndexInjections()` 注入 client 半（dsh-desktop-host）；`forwardWebRequest` 对非静态路径转发至宿主 webserver 且仅删 host/origin/cookie/sec-fetch-site（**UA 保留**，桌面 webview 的相对 fetch 可达插件路由）；桌面壳注册 `dsh://` 协议、`dsh://open` → 单实例 → focusPrimaryWindow（restore/show/focus） |

## 安装 / 卸载

```bash
# git 安装（推荐）
dsh plugin --profile web add github:LeoNardo-LB/dsh-turn-notify
# 本地路径安装（开发）
dsh plugin --profile web add /path/to/dsh-turn-notify
# 卸载
dsh plugin --profile web remove dsh-turn-notify
# 更新到最新提交：让 profile 重新解析并重新钉住锁文件（插件管理器里"更新"等价）
dsh plugin --profile web add github:LeoNardo-LB/dsh-turn-notify

> **不要手工覆盖 profile 的 `node_modules/dsh-turn-notify`。** profile 的 `pnpm-lock.yaml`
> 把 `github:` 依赖钉在首次安装时的提交上；手工覆盖的文件会在之后任何一次插件
> 操作（安装/更新/链接别的插件，pnpm 按锁文件重装全部包）时被静默还原成旧提交，
> 表现为"修复突然全部失效、回到旧版本"（2026-12-12 实际发生）。
```

安装后**重启该 profile 的宿主进程**才加载（bundles 清单是启动时解析的；
settings.yaml 的配置修改则是热生效）。

已实测：dsh 0.1.1-rc.2。三平台 CI（Linux / windows-latest / macos-latest
真内核）：Linux 真机端到端（本地 link: + GitHub git 安装、通知/提示音/
goal 判别/模板）；**macOS 端到端**（CI osascript 通知真实提交通知中心、
afplay 真实播放系统音效）；Windows 至通知平台提交（headless Server 上
止于 Show() 的 RPC 边界，有桌面会话即显示；XmlDocument WinRT 激活已按
真内核 CI 发现修复）。

## 版本与发版

三阶段状态机：**开发版 `X.Y.Z-dev.n` → 测试版 `X.Y.Z-beta` → 正式版
`X.Y.Z`**，递进必须走完全程（dev/beta 均为预览版；正式版与它的
dev/beta 同号）。所有升版经 `scripts/version.sh dev|beta|stable` 完成，
非法跳转直接报错；`--push` 一并推送提交与标签。完整规则与状态机图见
[docs/VERSIONING.md](docs/VERSIONING.md)。

## 点击通知 → 回到会话（聚焦通道）

目标：**页面已开则复用（Linux 零浏览器启动），落地必达正确会话**。

聚焦通道（本插件经 webServer 服务的 register API 注册，不改任何宿主文件；
替代 dev.4 的转发白名单注入——那条路解析不到 dsh-api-remotes 的同一
模块实例，在所有平台都从未生效过）：

- **GET `/turn-notify/focus-wait?client=<uuid>&since=<seq>` 长轮询**：
  web 客户端插件在页面打开期间持续保持一个挂起请求（默认挂 7.5s、
  空返回后立即续接）。点击 → 服务端入队 → 挂起请求**立即**返回
  `{entries:[{seq,sessionId}]}` → 页面 `sessions.open` 切换会话。
  该轮询同时就是 presence：到达即记为“页面已开”。
- **POST `/turn-notify/focus`**：投递聚焦条目，响应 `{ok, delivered}`——
  `delivered` 是被本次投递唤醒的页面长轮询个数（0 = 页面当前不在线：条目
  留在队列里，等页面恢复后的首轮长轮询取走，保留 60s）。调用方：深链落地页
  广播、Windows 的 `focus-raise.ps1`（据回执补投）。同一会话 3s 内重复投递
  只唤醒、不重复入队。
- **POST `/turn-notify/click`**：balloon 点击回调入口（Windows）——
  入队聚焦 + 响应 `{open}`：页面在线 `false`（已开页面原地切换，
  零新标签页）；离线 `true`（回调进程 Start-Process 深链开浏览器）。
  **在线判定 = 瞬时真值**（当下是否有挂起的 focus-wait 请求），不用
  时间窗推断——页面刚关闭时时间窗会误判在线 → `open:false` → 点击
  无任何效果（真机反馈过的死点击）。

平台点击路径：

- **Linux**（`notify-send -A` 进程内回调）：页面在线（挂起长轮询）→
  入队分发已开页面，**零浏览器启动、不重复开标签页**；离线 →
  xdg-open 深链新开浏览器。
- **Windows**（`windowsClickMode: auto`，默认）：页面在线 → **NotifyIcon
  balloon**（shell 提升为 toast 显示，点击路由回 NotifyIcon——Win10/11
  兼容行为，真机已验证可路由）→ POST click 端点 → 已开页面原地切换
  （**零新标签页**）+ 点击进程把已有浏览器窗口**拉到前台**（注册表读
  默认浏览器，多窗口时优先标题含 " — DSH" 标记的窗口 → ShowWindow 恢复
  最小化 + SetForegroundWindow 置前，best-effort——浏览器禁无手势抢
  前台，没有这步页面切了用户也看不到）；
  页面离线 → WinRT toast protocol launch，点击 =
  系统用浏览器打开深链。`balloon` 恒用 balloon；`toast` 恒用
  protocol launch（配置自定义 soundFile 时自动落到 toast——balloon 的
  系统音不可静音/替换）。
- **macOS**：terminal-notifier `-open` 的点击 = 系统直接用浏览器打开
  深链 URL（无进程回调）。落地页读 `#dsh-focus=<sessionId>` 聚焦正确
  会话（带会话列表竞态重试：新页列表异步晚到，`open` 对未列出会话
  抛错，250ms 重试至列表到达、至多 15s），并 POST 广播让其它标签页
  同步切换（Windows toast 模式的落地页同此）。

**Windows 点击不弹黑色终端窗口**（0.2.2-dev.20+）：`dshfocus://` 的
注册命令改由 `wscript.exe //nologo //B` 承载 `lib/focus-raise.vbs`（GUI 子系统 +
`Run(..., 0)` 隐藏样式 + 批量模式不弹报错框）。此前命令直接写 `powershell.exe
-WindowStyle Hidden`：Windows Terminal 当默认终端后，窗口由 WT 创建，
`-WindowStyle Hidden` 只隐藏 conhost 自己的窗口，WT 窗口照样亮到脚本退出
（点击通知时那个黑框，1~2 秒）。所有 `reg` / PowerShell 子进程同时补了
`windowsHide`，Electron 主进程拉起它们时同样不建窗口。

**点击后多快出窗口**（0.2.2-dev.21+）：首跳在 VBS 里完成投递与置前——窗口
可见但被别的窗口挡住时，点击后约 0.1~0.2 秒到前台；窗口收在托盘时先
`dsh://open` 让 Electron 自己 show（约 0.3~1 秒），再立即置前。脚本链
`focus-raise.ps1` 随后启动做兜底置前与投递确认，不拖慢首跳。每一步都记在
`%TEMP%\dsh-focus-raise.log`（`vbs …` = 首跳，`ps …` = 脚本链）。

Windows 音效（单音源原则，默认 = 系统通知音）：默认（soundFile 留空）
用通知自带的系统通知音，不再叠 SoundPlayer；显式配置 soundFile 时才
静音通知 + SoundPlayer 播自定义文件；`sound: false` 全静音（balloon
尽力用无图标模式，toast 精确 `<audio silent="true"/>`）。

点击跳转的真机校验工具（CI 无法覆盖最后一环——runner 无桌面通知环境）：

- **macOS**：`node tests/macos-click.mjs` —— 自动发带 `-open` 深链的 terminal-notifier 通知，
  用辅助功能 API 自动点击卡片，本地监听器接住深链请求即 PASS（前置：brew 装
  terminal-notifier + 终端获得辅助功能授权；也可 10 秒内手动点）。
- **Windows 快速冒烟**（不想 clone 仓库时）：单文件 `tests/windows-notify-smoke.cjs`，
  零依赖（Node + 系统 PowerShell 5.1），`node windows-notify-smoke.js [标题] [正文]`——
  只验证卡片显示，不测点击。
- **Windows**：`node tests/windows-click.mjs [--auto]` —— 投递与插件同源的
  protocol-launch toast，点击（默认人工，`--auto` 尝试 UIA 自动点击会动鼠标）后
  默认浏览器打开深链，监听器收到即 PASS。

## 开发

验证矩阵：`node tests/goal-logic.mjs`（goal 判别仿真 + 聚焦通道路由级
验证：长轮询挂起/唤醒、balloon click 端点 open 语义，任意平台）、
`node tests/subagent-logic.mjs`（子代理对齐仿真：后台/并发/嵌套
subagent 等待、竞态兜底、挂起作废、运行中销毁、fork 顶层、goal 复合、
重载自举、决策点漂移修复——任意平台）、`node tests/client-logic.mjs`（浏览器端逻辑：
深链聚焦重试 / 长轮询消费 / 广播——直接驱动构建产物）、
`node tests/windows-pwsh.mjs [powershell/pwsh]`
（Windows 路径：toast 音源断言 + balloon 脚本解析/编码往返/关键内容）、
`node tests/macos-notify.mjs`（macOS 路径）；CI 三平台常跑。

包入口是编译产物 `lib/index.js`（Node 拒绝对 node_modules 下的 .ts 做
类型剥离，真实安装必须携带 JS；产物随仓库提交，git 安装即装即用、
无需 prepare 构建脚本）。

```bash
pnpm install          # 安装依赖（typescript / @types/node / cordis）
pnpm run build        # tsc 编译 src/ → lib/（提交前跑）
pnpm test             # 仿真测试：goal 判别 + 子代理对齐 + 浏览器端
```

## 已知边界

- **desktop 原生通知的 Windows 点击事件**：Electron 历史上有 renderer
  HTML5 Notification click 不触发的 issue（electron#18746，2019，OS X
  正常）。若当前壳复现：窗口照常被 OS 激活置前，但会话不切换、clicked
  不上报——真机验收（见上）覆盖此项；不可用时置 `desktopNotify: off`
  回退平台通道（balloon 点击链路不受影响）。
- desktop 原生通知 `clickToFocus: false` 语义差异：平台通道的 toast
  不带点击深链，而原生通知点击仍会聚焦会话（客户端不知晓该配置）；
  需要严格无点击语义时配 `desktopNotify: off`。
- UA 兜底依赖 Electron 默认 UA（含 `Electron/` token）；桌面壳若改写
  UA 去掉该 token，兜底失效——页面自识别（主判据）不受影响。
- desktop 原生通知的展示 ack 有 400ms 的客户端兜底定时器（个别平台
  show 事件缺失）；ack 端点幂等，重复到达无害。
- 子代理对齐依赖事件面 `session/created`（竞态兜底）与 `agents` 注册表
  （重载自举，判据同 web 的 session.list）；宿主缺失任一均优雅退化
  ——前者退回 agent/status 时机登记（微小竞态窗口回到旧行为），后者
  退化为纯 live 事件追踪，不影响既有通知。
- 桌面通知/提示音失败（如无 DBUS、无声卡）只警告一次并静默降级。
- 通道子进程 fire-and-forget（10s 超时），永不阻塞 agent loop。
- 首轮回复时标题常未生成（异步），退回 fallbackTitle；重启后恢复的既有
  会话标题经 sessionTitle 服务折叠读出（v0.1.2+），不再是兜底值。
- 提问文本为 live 追踪（不回放历史）；goal 判别不回放——与语义一致
  （重启后的 goal 一律 disarmed，本就该立即通知）。
- goal/changed 不含 turn 结束原因；如需区分 completed/aborted/error
  要另听 session/event 的 turn/end。
- pre-release 的 dsh 对事件面无兼容承诺；事件名/形状变更需跟进适配。
- 长轮询时序边界：页面开着但轮询刚中断（如系统睡眠唤醒瞬间）会被判为
  未开 → Linux/Windows(balloon) 深链新开一个标签页（同样定位到目标
  会话，之后恢复复用路径）。
- **Windows balloon 点击路由待真机验证**（shell 对 BalloonTip 的
  toast 提升与点击回传是 Win10/11 兼容行为）；不可靠时置
  `windowsClickMode: 'toast'` 退回 protocol launch——此时浏览器已开
  则点击必然新开一个标签页（浏览器打开 URL 的平台行为）。
- balloon 进程驻留 `balloonWaitMs`（默认 5 分钟，上限 1 小时，每次通知
  一个驻留 PowerShell 进程）；超时后通知中心里的残留卡片是死卡片
  （点击无效果）。balloon 的系统音不可静音/替换（要自定义音效请配
  soundFile，自动落 toast 模式）；balloon 归属经进程显式 AUMID 显示
  dsh（见 `windowsToastAumid` 注记）。
- **macOS 浏览器已开时，点击通知必然新开一个标签页**（terminal-notifier
  点击=系统用浏览器打开深链，无进程回调）；落地页聚焦正确会话、其它
  已开标签页同步切换。Linux/Windows(balloon) 不受此限。
- 前台置前（Windows）：balloon 点击进程经 SetForegroundWindow 拉起
  已开浏览器窗口（含 ALT 键技巧获取前台权限，best-effort；多窗口时
  优先标题含 " — DSH" 标记的窗口——客户端插件会给页面标题追加该标记，
  但仅当 dsh 标签页是其窗口的活动标签时才反映到窗口标题）；个别前台
  锁定策略下可能仍不置前——此时页面已切换，手动切到浏览器即就绪。
  浏览器**活动标签页**无法从外部切换（平台无此能力）：dsh 页在后台
  标签时，置前的是浏览器窗口，需再点一下 dsh 标签。
- 轮询抗后台钳制（dev.12+）：成功续接不走 setTimeout——Chrome 对后台
  标签页的 timer 钳制（后台 5 分钟后低至 1 次/分钟）会让点击聚焦在
  轮询间隙迟到最多一分钟（dsh 页在后台恰是最需要通知的场景）；网络
  响应回调不受钳制，同步直启下一轮零间隙，服务端挂起时长天然限速。
  Linux/macOS 复用路径不置前（无等价手段）。
- 多标签页同源都会收到聚焦条目并切换（有意的收敛语义：无论最后看哪个
  标签页，都在正确会话上）。

## License

MIT
