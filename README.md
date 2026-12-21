# 轮次提醒（dsh-turn-notify）

> 中文名「轮次提醒」；包名 `dsh-turn-notify`，在插件管理器中显示为中文名。

DSH bundle 插件：**agent 真正停下等你输入时**（可选：提问到达时也响一次）发出桌面通知与提示音，内容 = 会话标题 + 本轮回复的开头；点击通知直接回到对应会话。弥补 dsh 没有原生 turn 提示通道的问题。桌面客户端在场时改走原生通知。跨平台 **Linux / macOS / Windows**，三平台均在真内核 CI 上验证。

实现细节、平台注记与兼容依据见 [docs/INTERNALS.md](docs/INTERNALS.md)。

## 何时通知

- **goal 判别**：agent 由 running 转 idle 不等于在等你——goal 自动续跑恰在 idle 时注入下一轮。会自动续跑（phase active、armed、轮次未到上限）的轮次不响，进入 `goalQuietMs`（默认 3s）兜底窗口，窗口内重新 running 则取消；goal 完结/暂停/受阻、无 goal 的停止立即通知。重启/resume 后的 goal 一律视为不续跑。
- **子代理对齐（默认开）**：与 dsh web 会话列表的「进行中」状态逐字对齐——子树内仍有 subagent 在跑就不响，全部结束才响；根重新 running 作废挂起通知；subagent 创建到首跑的间隙有 `subagentQuietMs`（默认 500ms）兜底。`waitForSubagents: false` 恢复「根 idle 即通知」。
- **提问通知（默认关）**：真人提问进入会话的瞬间也响一次（会话标题 + 提问），用于从远程设备发消息时在桌面确认送达；steering 插话同样触发，goal 续跑注入与合成上下文不触发。开启：`notifyOnQuestion: true`，可用 `questionSoundFile` 换音效。
- **用户主动停止不响（默认开）**：点停止按钮或随父会话一并终止的轮次不通知；agent 出错、钩子中断等非用户主动的结束照常通知。

## 通知内容（模板化）

| 部位 | 默认 | 来源 |
|---|---|---|
| 标题 | `{title}` | 会话标题（首轮标题尚未生成时用 `fallbackTitle`） |
| 正文 | `{reply}` | 本轮回复的前 `replyChars` 字（默认 160）；没有回复用 `{question}`（前 `questionChars` 字，默认 80）；都没有用 `fallbackMessage` |

`titleTemplate` / `bodyTemplate` 可自由编排，占位符 `{title}` `{question}` `{reply}` `{sessionId}`；提问通知用 `questionTitleTemplate` / `questionBodyTemplate`。标题与正文的完整解析链见 INTERNALS 第 4 节。

## 通知通道

| 通道 | 默认 | Linux | macOS | Windows |
|---|---|---|---|---|
| desktopNotify（桌面客户端在场） | auto | Web Notification API | 同左 | 同左 |
| notifySend（平台通道） | 开 | notify-send | osascript | WinRT Toast / balloon |
| sound | 开 | paplay | afplay | 系统通知音 / SoundPlayer |
| bell | 关 | ASCII BEL | ASCII BEL | ASCII BEL |
| command | 关 | /bin/sh -c | /bin/sh -c | cmd /c |

- `platform`：auto（按宿主 OS）/ linux / macos / windows。
- `notifyCommand` / `soundCommand`：命令模板完全接管对应通道（占位符同上，高级用法）。
- `soundFile` 留空 = 平台默认音；显式配置时 Windows 静音通知、用 SoundPlayer 播该文件（点击自动落到 toast 模式）。
- `appName`（默认 dsh）：linux 通知归属应用名；`expireMs`（默认 4000）：linux 通知超时，macos/win 不支持则忽略。
- Windows 通知归属区显示「DeepSeek Harness」+ 小图标（`windowsAumidIcon`，默认开，写 HKCU 两个值，须在该 AUMID 首次发通知前注册）；`inlineIcon: true` 在正文左侧再放 48×48 图标。
- 桌面原生通知展示后 `desktopNotifyAckMs`（默认 1.5s）内无回执则平台通道兜底照发，宁重复不丢失；`desktopNotify: off` 恒走平台通道。

## 点击通知 → 回到会话

页面已开则**原地切换、零新标签页**；页面未开则深链新开并落到正确会话。

- **Linux**：页面在线 → 已开页面切换，不启动浏览器；离线 → xdg-open 深链新开。
- **Windows**：页面在线 → balloon 点击回调切会话并把浏览器窗口拉到前台（约 0.1~0.2 秒）；窗口收在托盘时经 `dsh://open` 让桌面端自己显示（约 0.3~1 秒）；离线 → toast 点击用浏览器打开深链。
- **macOS**：点击 = 系统用浏览器打开深链；浏览器已开时必然新开一个标签页，落地页聚焦正确会话、其它标签页同步切换。

排查「点击不跳转 / 该响没响」看 `%TEMP%\dsh-turn-notify.log`（`diagLog`，默认开）与 `%TEMP%\dsh-focus-raise.log`。

## 噪音过滤

| 项 | 默认 | 作用 |
|---|---|---|
| rootOnly | 开 | 只通知根会话（fork 属于顶层），子代理/后台任务不响 |
| waitForSubagents | 开 | 子树内仍有 subagent 在跑不响，全部结束才响 |
| subagentQuietMs | 500 | subagent 创建→首跑间隙的兜底窗口 |
| skipGoalRounds | 开 | goal 自动续跑轮不响 |
| goalQuietMs | 3000 | 续跑判定兜底窗口 |
| minRunMs | 0 | 运行不足该毫秒数的轮次跳过 |
| skipUserStops | 开 | 用户主动停止的轮次不响 |

## 配置

三层覆盖（后者胜）：Schema 默认值 → profile 组合层（bundle patch 行 / profile `cordis.patch.yml` 里 `id: turn-notify` 整行替换，需重启）→ `~/.dsh/settings.yaml` 顶层 `turn-notify:` 段（leaf 级合并，热生效）。全部字段的含义见 `src/index.ts` 里 Config schema 的 description。

```yaml
# ~/.dsh/settings.yaml 追加
turn-notify:
  sound: false
  notifyOnQuestion: false   # 提问到达时也通知
  replyChars: 160           # 正文取回复前多少字，0=不用回复
  bodyTemplate: "{reply}"    # 也可用 {title} {question} {sessionId}
  desktopNotify: auto       # auto=桌面在场走原生通知；off=恒平台通道
  skipUserStops: true       # 用户主动停止的轮次不通知
  diagLog: true             # 诊断日志 %TEMP%\dsh-turn-notify.log
```

## 安装 / 卸载

```bash
dsh plugin --profile <name> add github:LeoNardo-LB/dsh-turn-notify   # 安装 / 更新到最新提交
dsh plugin --profile <name> add /path/to/dsh-turn-notify              # 本地路径（开发）
dsh plugin --profile <name> remove dsh-turn-notify                    # 卸载
```

安装后**重启该 profile 的宿主进程**才加载（bundles 清单在启动时解析）；settings.yaml 的配置修改热生效。

> **不要手工覆盖 profile 的 `node_modules/dsh-turn-notify`。** profile 的 `pnpm-lock.yaml` 把 `github:` 依赖钉在首次安装时的提交上；手工覆盖的文件会在之后任何一次插件操作（安装/更新/链接别的插件，pnpm 按锁文件重装全部包）时被静默还原成旧提交，表现为「修复突然全部失效、回到旧版本」（2026-12-12 实际发生）。

## 宿主兼容

| dsh 版本 | 状态 |
|---|---|
| 0.3.0-rc.2 | ✅ 需插件 ≥ 0.2.2-dev.22（0.3 起路由默认要求凭据，dev.22 起 5 条路由显式匿名） |
| 0.2.1-rc.2 | ✅ 静态实证 + 实机通道验证 |
| 0.2.0-rc.1 | ✅ 静态实证 |
| 0.1.2-alpha.5 | ✅ 静态实证 |
| 0.1.1-rc.2 | ✅ 实机运行中 |

逐版本依据见 INTERNALS 第 10 节。

## 已知边界

- 桌面原生通知在 Windows 上的点击事件依赖 Electron 行为（历史 issue electron#18746）；若点击只置前不切会话，置 `desktopNotify: off`。
- `clickToFocus: false` 时平台通道的 toast 不带点击深链，但桌面原生通知点击仍会聚焦会话；需要严格无点击语义请配 `desktopNotify: off`。
- Windows balloon 模式每次通知驻留一个 PowerShell 进程（`balloonWaitMs`，默认 5 分钟），超时后通知中心里的卡片点击无效；要自定义音效请配 `soundFile`（自动落 toast 模式）。
- 前台置前是 best-effort：个别前台锁定策略下窗口不置前（会话已切换，手动切到浏览器即可）；浏览器的活动标签页无法从外部切换。
- 页面轮询刚中断的瞬间（如睡眠唤醒）会被判为离线，Linux/Windows(balloon) 会深链新开一个标签页。
- 桌面通知/提示音失败（无 DBUS、无声卡）只警告一次并静默降级；通道子进程 fire-and-forget（10s 超时），永不阻塞 agent loop。

## 版本与发版

开发版 `X.Y.Z-dev.n` → 测试版 `X.Y.Z-beta` → 正式版 `X.Y.Z`，递进必须走完全程；升版经 `scripts/version.sh dev|beta|stable`（`--push` 一并推送提交与标签）。完整规则见 [docs/VERSIONING.md](docs/VERSIONING.md)。

## 开发

```bash
pnpm install
pnpm run build        # tsc 编译 src/ → lib/（产物随仓库提交，提交前跑）
pnpm test             # 仿真测试：goal 判别 + 子代理对齐 + 浏览器端 + 平台脚本
```

各测试覆盖面与真机点击校验工具（`tests/macos-click.mjs`、`tests/windows-click.mjs`、`tests/windows-notify-smoke.cjs`）见 INTERNALS 第 9、12 节。

## License

MIT
