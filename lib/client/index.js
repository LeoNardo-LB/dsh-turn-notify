export const inject = ['sessions'];
/** 版本字符串（tsc 直跑等未注入场景退回 unknown）。 */
const TN_VERSION = typeof __TN_VERSION__ === 'string' ? __TN_VERSION__ : 'unknown';
/** 深链 hash 前缀（与服务端 deepLinkHash 配置一致）。 */
export const FOCUS_HASH_PREFIX = '#dsh-focus=';
/** 会话列表竞态重试参数：间隔与总预算（约 15s）。 */
const RETRY_MS = 250;
const RETRY_MAX = 60;
/** 轮询失败（断连/服务重启）后的退避。 */
const POLL_ERROR_BACKOFF_MS = 2000;
/** 桌面 app 内嵌页面判定：桌面壳以 dsh-app:// 协议服务前端（preload 另暴露 __DSH_LOCALE__）；浏览器页面是 http(s)。 */
const isDesktopPage = () => window.location.protocol === 'dsh-app:' || '__DSH_LOCALE__' in window;
const NativeNotification = window.Notification;
/** 活着的原生通知对象：Electron 把 click 路由到 JS 对象上，被 GC 掉后
 * 通知中心里的卡片点了就没有反应，所以要保留引用（close 或超时再释放）。 */
const liveNotifications = new Set();
export function apply(ctx) {
    // 每行前缀带版本（与宿主端一致，调试时任意一行可识别版本）
    const log = (...a) => console.log('[turn-notify/client v' + TN_VERSION + ']', ...a);
    const sessions = ctx.sessions;
    /**
     * 切到指定会话：DSH 0.2.2 是 uiWorkspace.openSession(id)（旧版才有
     * sessions.open）。两者都试，避免版本差异下静默失败。
     */
    const openSession = (sessionId) => {
        const ui = typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : undefined;
        if (ui !== undefined && ui !== null && typeof ui.openSession === 'function') {
            ui.openSession(sessionId);
            return;
        }
        if (sessions !== undefined && sessions !== null && typeof sessions.open === 'function') {
            sessions.open(sessionId);
            return;
        }
        throw new Error('no session-open API (uiWorkspace.openSession / sessions.open)');
    };
    let stopped = false;
    /** 定位到会话；列表未列出时按 RETRY_MS 重试（新开页面列表竞态）。 */
    const focusSession = (sessionId, from) => {
        let attempts = 0;
        const attempt = () => {
            if (stopped)
                return;
            try {
                openSession(sessionId);
                window.focus();
                log('focused session', sessionId, 'via', from);
            }
            catch (err) {
                // 会话列表尚未到达（新开页面）：open 对未列出会话抛错，重试到列表到达
                if (++attempts < RETRY_MAX) {
                    setTimeout(attempt, RETRY_MS);
                }
                else {
                    log('open failed after retries (session unknown):', sessionId, String(err));
                }
            }
        };
        attempt();
    };
    /** desktop 原生通知（{kind:'notify'} 条目）：弹出 + 展示 ack + 点击聚焦/置前回执。 */
    const showNativeNotify = (e) => {
        if (NativeNotification === undefined) {
            log('Notification API 不可用，跳过原生通知 seq=' + e.seq + '（服务端超时后平台通道兜底）');
            return;
        }
        const fire = () => {
            if (NativeNotification === undefined || NativeNotification.permission !== 'granted') {
                log('通知权限未授予，跳过原生通知 seq=' + e.seq + '（服务端超时后平台通道兜底）');
                return;
            }
            const title = typeof e.title === 'string' && e.title.length > 0 ? e.title : 'DSH';
            const body = typeof e.body === 'string' ? e.body : '';
            let notification;
            try {
                notification = new NativeNotification(title, { body, silent: e.silent === true });
            }
            catch (err) {
                log('Notification 构造失败:', String(err));
                return;
            }
            const ack = () => {
                fetch('/turn-notify/notify-ack', {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ seq: e.seq }),
                }).catch(() => { });
            };
            // 展示回执以 show 事件为准；个别平台事件缺失时短定时器兜底
            //（ack 端点幂等，重复到达无害）
            // 保留引用：通知中心里的卡片可能在几分钟后才被点，GC 掉就没有 click 了
            liveNotifications.add(notification);
            notification.addEventListener('close', () => { liveNotifications.delete(notification); });
            setTimeout(() => { liveNotifications.delete(notification); }, 30 * 60 * 1000);
            if (liveNotifications.size > 8) {
                for (const old of [...liveNotifications].slice(0, liveNotifications.size - 8)) {
                    liveNotifications.delete(old);
                }
            }
            notification.addEventListener('show', ack);
            setTimeout(ack, 400);
            notification.addEventListener('click', () => {
                if (typeof e.sessionId === 'string' && e.sessionId.length > 0)
                    focusSession(e.sessionId, 'native-notify');
                window.focus();
                fetch('/turn-notify/clicked', {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({}),
                }).catch(() => { });
            });
        };
        if (NativeNotification.permission === 'granted') {
            fire();
        }
        else if (typeof NativeNotification.requestPermission === 'function') {
            // Electron 桌面壳的权限检查器对非 media 权限一律放行；保险起见
            // 显式请求一次（浏览器路径不走本函数）
            NativeNotification.requestPermission().then((p) => {
                if (p === 'granted')
                    fire();
            }).catch(() => { });
        }
    };
    // ---- 1) 长轮询：点击聚焦 + presence ----
    let lastSeq = 0;
    // desktop 页面上报 client=desktop:<uuid>（服务端据此路由原生通知/置前）
    const clientKind = isDesktopPage() ? 'desktop:' : '';
    const clientId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : Math.random().toString(36).slice(2);
    /**
     * 轮询代际：每个在途请求持有一代，续接/重踢即换代——被取代的旧请求返回后
     * 直接退出，不会各自再续接出第二条并行轮询链（条目按 seq 去重是第二道保险）。
     */
    let pollGen = 0;
    let pollStartedAt = 0;
    let pollAbort;
    let backoff;
    /** 在途请求超过该时长即视为"可能已被后台冻结卡住"，唤醒事件到来时另起一轮。 */
    const STALE_POLL_MS = 1000;
    const poll = async () => {
        if (stopped)
            return;
        const gen = ++pollGen;
        pollStartedAt = Date.now();
        const controller = typeof AbortController === 'function' ? new AbortController() : undefined;
        pollAbort?.abort();
        pollAbort = controller;
        let ok = false;
        try {
            const res = await fetch('/turn-notify/focus-wait?client=' + clientKind + clientId + '&since=' + lastSeq, { signal: controller?.signal });
            if (gen !== pollGen || stopped)
                return;
            if (res.ok) {
                ok = true;
                const data = await res.json().catch(() => null);
                if (gen !== pollGen)
                    return;
                if (data !== null && Array.isArray(data.entries)) {
                    for (const e of data.entries) {
                        // 去重守卫：只消费比本地进度新的条目（服务端已按 since 过滤，
                        // 此处防中间层/旧响应重放导致重复聚焦）
                        if (typeof e.seq !== 'number' || e.seq <= lastSeq)
                            continue;
                        lastSeq = e.seq;
                        if (e.kind === 'notify') {
                            // desktop 原生通知条目：仅桌面页面渲染（浏览器页面的通知
                            // 由宿主平台通道负责，跳过避免双响）
                            if (clientKind !== '')
                                showNativeNotify(e);
                            continue;
                        }
                        if (typeof e.sessionId === 'string' && e.sessionId.length > 0)
                            focusSession(e.sessionId, 'focus-wait');
                    }
                }
            }
        }
        catch {
            /* 连接中断/服务重启/被新一轮轮询取代：退避后重试 */
        }
        if (stopped || gen !== pollGen)
            return;
        // 成功续接不经过 setTimeout：Chrome 对后台标签页的 timer 有钳制
        // （普通 1s、后台 5 分钟后密集钳制至 1 次/分钟）——点击条目若在轮询
        // 间隙入队，要等被钳制的 timer 才能取到，迟到最多一分钟（dsh 页在后
        // 台恰是最需要通知的场景）。网络响应回调不受钳制，同步直启零间隙；
        // 服务端每次挂起 ~pollHoldMs，无热循环。
        if (ok) {
            void poll();
            return;
        }
        backoff = setTimeout(() => { backoff = undefined; void poll(); }, POLL_ERROR_BACKOFF_MS);
    };
    /**
     * 立即续接一轮长轮询：退避定时器在等 → 取消并马上发；在途请求已陈旧
     * （桌面窗口在托盘/最小化/被完全遮挡期间，Chromium 掐断页面的长轮询且
     * 续接代码不再执行，窗口恢复可见也不会自己醒）→ 换代另起。
     */
    const kick = () => {
        if (stopped)
            return;
        if (backoff !== undefined) {
            clearTimeout(backoff);
            backoff = undefined;
            void poll();
            return;
        }
        if (Date.now() - pollStartedAt >= STALE_POLL_MS)
            void poll();
    };
    // 页面重新可见/获得焦点/从 bfcache 与休眠恢复/网络恢复 → 补一轮长轮询。
    // 实测（Electron 桌面壳）：窗口隐藏后页面的首次长轮询返回即停摆，此后
    // 不再有请求——点击通知时服务端无等待者可唤醒，条目入队后永远没人取，
    // 表现即"点了通知只置前窗口、不跳转会话"。
    const onWake = () => {
        if (document.visibilityState === 'hidden')
            return;
        kick();
    };
    const wakeTargets = [[document, 'visibilitychange'], [document, 'resume'], [window, 'focus'], [window, 'pageshow'], [window, 'online']];
    for (const [target, ev] of wakeTargets) {
        const t = target;
        if (typeof t?.addEventListener === 'function')
            t.addEventListener(ev, onWake);
    }
    void poll();
    ctx.effect(() => () => {
        stopped = true;
        if (backoff !== undefined)
            clearTimeout(backoff);
        pollAbort?.abort();
        for (const [target, ev] of wakeTargets) {
            const t = target;
            if (typeof t?.removeEventListener === 'function')
                t.removeEventListener(ev, onWake);
        }
    }, 'turn-notify-client: focus poll');
    // ---- 2) 深链：本页从通知打开 → 聚焦 + 广播其它已开标签页 ----
    const hash = window.location.hash;
    if (typeof hash === 'string' && hash.startsWith(FOCUS_HASH_PREFIX)) {
        const sessionId = decodeURIComponent(hash.slice(FOCUS_HASH_PREFIX.length));
        history.replaceState(null, '', window.location.pathname + window.location.search);
        if (sessionId.length > 0) {
            focusSession(sessionId, 'deep-link');
            fetch('/turn-notify/focus', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionId }),
            }).catch(() => { }); // 广播失败不影响本页聚焦
        }
    }
    // ---- 3) 稳定标题标记：Windows 点击链路据此定位含 dsh 标签页的浏览器窗口 ----
    // 置前脚本在多个浏览器窗口中优先选择标题含 " — DSH" 的那个（即 dsh
    // 标签页为活动标签页的窗口）；标记追加一次，SPA 改标题可能覆盖，无碍。
    if (!(document.title || '').includes(' — DSH')) {
        document.title = (document.title || 'DSH') + ' — DSH';
    }
    log('loaded; client=' + clientKind + clientId);
}
