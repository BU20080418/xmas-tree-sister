/**
 * MediaPipe 手势识别。
 *
 * 设计前提：这一整块都是「锦上添花」。没有摄像头、用户拒绝授权、模型加载失败，
 * 都只会让手势失效，绝不能影响 3D 场景的渲染。
 *
 * 2026-12 修的一版：真实环境里「摄像头已授权、光线正常、手也举了，就是一直
 * 未检测到手」，原因基本只有三类，这一版把三类都做了自动处理，并把真实原因
 * 直接写在状态条上，不用再开 F12 猜：
 *   1. 选错了摄像头 —— 笔记本的红外/Windows Hello 摄像头、OBS 虚拟摄像头在位
 *      图上就是全黑或近红外，MediaPipe 永远认不出手。现在会枚举设备，自动避开
 *      可疑设备，并在界面上给一个可手动切换的下拉框。
 *   2. 视频根本没在播 —— 驱动刚起时 currentTime 停住不动，检测循环每帧都跳过，
 *      表现同样是「一直未检测到手」。现在会盯 currentTime，卡住就重新 play()。
 *   3. 画面是黑帧/太暗 —— 现在每几十帧采样一次亮度，全黑、偏暗、正常分三档提示，
 *      并在调试信息里给出平均亮度。
 */
import { FilesetResolver, HandLandmarker } from '@mediapipe/tasks-vision';
import { CONFIG, STATE } from './config.js';
import { particleSystem } from './particle.js';
import { setStatus, setDebug } from './ui.js';

const WASM_PATH = './vendor/mediapipe/wasm';
const MODEL_PATH = './vendor/models/hand_landmarker.task';
const CAMERA_KEY = 'grand-luxury-tree:camera';

const MODE_LABEL = {
    TREE: '握拳 · 聚成树',
    SCATTER: '张开 · 星云',
    FOCUS: '捏合 · 看照片',
};

// 手势切照片的进度：照片是异步加载的，总数要等粒子进场后才知道，先占位
if (typeof STATE.focusIndex !== 'number') STATE.focusIndex = 0;
if (typeof STATE.focusTotal !== 'number') STATE.focusTotal = 0;
let focusPhotoIndex = -1; // 当前聚焦在第几张（-1 = 还没看过，第一次捏合落到 0）
let pinchReleased = true; // 捏合是否已松开过（防止一直捏着就连续飞出好几张）

// 双指捏合 → 照片旋转飞出；摊开手掌 → 飞回来。
// 手势只负责派事件，动画全在 photos.js，两个文件通过 xmas:* 事件总线对接。
const photoBurst = {
    flying: false,    // 是否有照片还在外面：决定摊掌要不要收
    lastBurstAt: 0,   // 上次派发 burst 的时刻，500ms 冷却挡阈值抖动
    lastReturnAt: 0,  // 上次派发 return 的时刻，同样冷却
    returnedAt: 0,    // 最近一次收回的时刻（0 = 没收回过），状态条用它显示「照片回来了」
};
// 散开态左右挥手翻页：只留上一帧的手心 x 与时刻，算横向速度
const swipeWatch = { x: 0, at: 0, firedAt: 0 };

// 连续出错多少帧才提示用户（偶发单帧失败不值得打扰）
const ERROR_LIMIT = 30;

// 名字里带这些的多半是红外/虚拟摄像头：位图全黑或近红外，手部模型认不出来
const SUSPECT_CAMERA = /(infrared|\bir\b|红外|windows hello|virtual|obs|manycam|snap camera|droidcam|epocam|splitcam|unity capture)/i;
// 虚拟摄像头单独一类：它名字里就有 virtual / 直播软件，选中它基本等于「没有画面」，
// 但用户不知道，只会以为是自己的手不配合。UI 上要明确标出来。
const VIRTUAL_CAMERA = /(virtual\s*camera|virtualcam|webcastmate|obs\s*virtual|obs-camera|manycam|splitcam|snap\s*camera|droidcam|epocam|unity\s*capture)/i;

function isVirtualCamera(label) {
    return VIRTUAL_CAMERA.test(String(label ?? ''));
}

let handLandmarker = null;
let vision_ = null;
let video = null;
let currentStream = null;
let currentCameraId = '';
let currentCameraLabel = '';

let lastVideoTime = -1;
let consecutiveErrors = 0;
let loopStarted = false;

// 诊断与自动回退用的状态
let currentDelegate = 'GPU';
let cpuFallbackTried = false;
const diag = { frames: 0, detected: 0, zeroSize: 0, lastLog: 0, detectMs: 0 };

/*
 * 摄像头链路的状态机。三种「看起来都是没画面」的原因必须分开处理，否则会互相打架：
 *   playBlocked   —— 自动播放被策略拦住，只有用户手势能解除，重连摄像头毫无用处
 *   cameraDead    —— getUserMedia 连续失败/设备被拔掉，看门狗不该继续空转重连
 *   reconnectLock —— 看门狗每帧都在跑，不加锁会同时发起多路 getUserMedia
 *   autoSwitchTried —— 自动避开红外/虚拟摄像头只做一次，避免在两路设备之间来回跳
 */
let playBlocked = false;
let playArmArmed = false;
let cameraDead = false;
let reconnectLock = false;
let reconnectCount = 0;
let autoSwitchTried = false;
let lastStartUsedSaved = false;

// 画面亮度探针（每 20 帧采一次，48×36 足够判断黑白）
const probe = { canvas: null, ctx: null, tick: 0, mean: 0, contrast: 0, measured: false };
// 视频是否真的在播（currentTime 不前进 = 黑屏或卡死）
const playWatch = { lastTime: 0, stuck: 0 };

/* ---------------- 识别状态回调（给 UI 用，别让 UI 自己猜亮度） ----------------
 * state: 'BLACK_FRAME' | 'DARK' | 'NO_HAND' | 'TRACKING' | 'ERROR'
 * luma:  0–255 的平均亮度；deviceLabel: 当前设备名；reason: 一句人话。
 * 体验设计师在 js/ui.js 里注册后按 state 渲染，两边只通过这个对象对接。 */
const gestureState = { state: '', luma: 0, reason: '', lastEmitAt: 0 };
let gestureSink = null;

/**
 * 注册识别状态回调（可传 null 注销）。返回取消函数，方便 UI 卸载。
 * 同时会在 window 上派发 'tree:gesture-state' 事件，两种接法都行。
 */
export function onGestureState(fn) {
    gestureSink = typeof fn === 'function' ? fn : null;
    return () => {
        if (gestureSink === fn) gestureSink = null;
    };
}

function gesturePayload(state, reason) {
    return {
        state,
        luma: Math.round(probe.mean),
        deviceLabel: currentCameraLabel || '',
        reason,
    };
}

/**
 * 发布一次识别状态。同状态、亮度差 <3、文案相同就不重复发（每帧都发会把
 * UI 变成打字机）。没有注册回调时退回状态条，保证老路径照常工作。
 */
function emitGestureState(state, reason) {
    try {
        const luma = Math.round(probe.mean);
        const same =
            state === gestureState.state &&
            reason === gestureState.reason &&
            Math.abs(luma - gestureState.luma) < 3;
        if (same) return;
        gestureState.state = state;
        gestureState.luma = luma;
        gestureState.reason = reason;
        // 每次状态切换留一条取证（?diag=1 才发，每状态每秒最多一条）
        shipDiag({ stage: 'gs-' + state, luma });

        const payload = gesturePayload(state, reason);
        if (gestureSink) {
            try {
                gestureSink(payload);
            } catch (err) {
                // UI 渲染失败不能把识别循环带下水；退回 setStatus 的结构化通道
                console.warn('[tree] 状态回调异常', err);
                gestureSink = null;
            }
        }
        if (!gestureSink) {
            /*
             * ui.js 的约定是 setStatus(text, { reason, luma })：
             * 它按 reason 查 REASON_COPY 渲染「标题 + 动作」，阈值判定留在这边。
             * 它表里的正常态叫 OK（不是 TRACKING），这里做一次映射，
             * 对外回调仍然报 TRACKING，两边都不改契约。
             */
            setStatus(reason, {
                reason: state === 'TRACKING' ? 'OK' : state,
                luma: Math.round(probe.mean),
            });
        }
        try {
            window.dispatchEvent(new CustomEvent('tree:gesture-state', { detail: payload }));
        } catch {
            // 老浏览器没有 CustomEvent 构造器，回调已经发过了
        }
    } catch (err) {
        console.warn('[tree] 状态发布异常', err);
    }
}

// 亮度分档的连续采样计数：低亮度样本连续够数才判 BLACK_FRAME
// lowStreak 记「连续几次采样偏黑」，since 记这串偏黑是从什么时候开始的（墙钟）
const lumaWatch = { lowStreak: 0, since: -1 };
// BLACK_FRAME 下把检测降到 2fps，亮度采样照常跑（否则永远发现不了恢复）
const detectGate = { slow: false, last: 0, runAt: 0, intervalMs: 1000 / 12, hasHand: false };

// 鼠标左键按住 = 正在拖动视角。指针事件用捕获阶段，避免被 canvas 的 stopPropagation 吃掉。
let draggingWithPointer = false;
if (typeof window !== 'undefined') {
    window.addEventListener('pointerdown', (e) => {
        if (e.pointerType === 'mouse' && e.button === 0) draggingWithPointer = true;
    }, true);
    window.addEventListener('pointerup', () => { draggingWithPointer = false; }, true);
    window.addEventListener('pointercancel', () => { draggingWithPointer = false; }, true);
}

/* ---------------- 调试回传（本机默认开启，?diag=0 关闭） ----------------
 * 现场排查时最缺的是「页面里到底看到了什么」：分辨率、亮度、delegate、有没有手、
 * 手多大。这些数据每秒按阶段各回传一条到 serve.py，写进 diag.log，不用再去让人
 * 念 console。只有从 localhost 访问时才开，线上页面不会往任何地方发数据。
 * 每个阶段每秒最多一条，整页最多 400 条，回传失败只计数、永不抛错 ——
 * 这条链路永远不能影响手势主循环。 */
const DIAG_ENABLED =
    /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(location.hostname) &&
    !/(?:[?&])diag=0(?:[&#]|$)/.test(location.search);
const DIAG_MAX = 400;
const diagShip = { fails: 0, sent: 0, lastStage: new Map() };

function shipDiag(extra) {
    if (!DIAG_ENABLED || diagShip.fails > 5 || diagShip.sent >= DIAG_MAX) return;
    const stage = extra.stage;
    const now = performance.now();
    const prev = diagShip.lastStage.get(stage) ?? 0;
    if (prev && now - prev < 1000) return;
    diagShip.lastStage.set(stage, now);
    diagShip.sent++;

    try {
        const payload = {
            t: Date.now(),
            stage,
            vw: video?.videoWidth ?? 0,
            vh: video?.videoHeight ?? 0,
            ct: Number((video?.currentTime ?? 0).toFixed(2)),
            paused: !!video?.paused,
            ready: video?.readyState ?? -1,
            frames: diag.frames,
            detected: diag.detected,
            zeroSize: diag.zeroSize,
            mean: Number(probe.mean.toFixed(1)),
            contrast: Number(probe.contrast.toFixed(1)),
            delegate: currentDelegate,
            ms: Number(diag.detectMs.toFixed(1)),
            cam: currentCameraLabel,
            status: document.getElementById('status-info')?.textContent ?? '',
            ...extra,
        };
        fetch('/__diag', { method: 'POST', body: JSON.stringify(payload), keepalive: true }).catch(
            () => {
                diagShip.fails++;
            }
        );
    } catch {
        diagShip.fails++;
    }
}

let lastStatusText = '';
let lastNoHandText = '';

/* ---------------- 环境体检与提示 ---------------- */

/**
 * 状态条默认是 nowrap + ellipsis（CSS 只给了一行高），可操作的提示一旦被截断，
 * 用户就只剩半句话可看。长提示临时改成换行 —— 只动内联样式，不改 style.css，
 * 避免和体验设计师的改动撞车。
 */
function statusLine(text, wrap = false) {
    try {
        setStatus(text);
        const el = document.getElementById('status-info');
        if (!el) return;
        el.style.whiteSpace = wrap ? 'normal' : '';
        el.style.lineHeight = wrap ? '1.4' : '';
    } catch {
        // 状态条永远不能影响主流程
    }
}

/** 页面是否被嵌在 iframe 里（跨域读 window.top 会抛错，能抛就说明在框架里）。 */
function isEmbedded() {
    try {
        return window.self !== window.top;
    } catch {
        return true;
    }
}

/** iframe 的 Permissions-Policy 是否明确禁了摄像头。读不到返回 null，不猜。 */
function iframeCameraPolicy() {
    if (!isEmbedded()) return null;
    try {
        const policy = document.permissionsPolicy || document.featurePolicy;
        if (policy && typeof policy.allowsFeature === 'function') {
            return policy.allowsFeature('camera');
        }
    } catch {
        // 跨域 iframe 上取策略会抛，交给 getUserMedia 的报错兜底
    }
    return null;
}

/**
 * 启动前的环境体检：file://、http 非 localhost、iframe 没给权限，
 * 这三种情况下 getUserMedia 要么不存在、要么必失败，而且报错文案完全不像
 * 「摄像头坏了」。必须在加载 8MB 模型之前拦下来，直接告诉用户在哪儿改。
 */
function environmentBlocker() {
    if (location.protocol === 'file:') {
        return '这是双击打开的网页（file://）· 请运行 serve.py 后再访问';
    }
    if (window.isSecureContext === false) {
        const host = location.hostname || location.host || '当前地址';
        return `当前地址 ${host} 不是 localhost · 浏览器只对 https / localhost 开放摄像头`;
    }
    if (iframeCameraPolicy() === false) {
        return '页面被嵌在框架里，外层没给摄像头权限 · 需要在 iframe 上加 allow="camera"';
    }
    return '';
}

/**
 * 建 HandLandmarker。
 *
 * delegate 默认 GPU，但 Windows 上部分集显/老驱动会让 GPU delegate「创建成功、
 * 推理全空」—— 不抛异常、不出手，只表现为永远「未检测到手」。所以这里把
 * 置信度门槛调低，并允许运行期自动回退 CPU。
 */
function createLandmarker(vision, delegate) {
    return HandLandmarker.createFromOptions(vision, {
        baseOptions: { modelAssetPath: MODEL_PATH, delegate },
        runningMode: 'VIDEO',
        numHands: 1,
        minHandDetectionConfidence: 0.25,
        minHandPresenceConfidence: 0.25,
        minTrackingConfidence: 0.25,
    });
}

/** @returns {Promise<boolean>} 手势是否成功启用 */
export async function initGestures() {
    video = document.getElementById('webcam');

    // 设备清单统一由 refreshCameraPicker 上报：它总在授权之后跑，label 才有内容，
    // 能直接看出是不是选到了红外/虚拟摄像头。这里再报一次会和它抢 1 秒节流窗口。

    // 环境不满足时 getUserMedia 必失败，先拦住并说清楚怎么改（也省掉 8MB 模型加载）
    const blocker = environmentBlocker();
    if (blocker) {
        console.warn('[tree] 摄像头环境不满足：', blocker);
        disableWebcamUI(blocker);
        return false;
    }

    try {
        vision_ = await FilesetResolver.forVisionTasks(WASM_PATH);
    } catch (err) {
        console.warn('[tree] 手势模型加载失败，仅鼠标模式可用', err);
        disableWebcamUI('手势模型加载失败 · 鼠标仍可操作');
        return false;
    }

    try {
        handLandmarker = await createLandmarker(vision_, 'GPU');
        currentDelegate = 'GPU';
    } catch (gpuErr) {
        // GPU delegate 在某些驱动上连创建都会失败，直接退 CPU
        console.warn('[tree] GPU 手势模型创建失败，改走 CPU', gpuErr);
        try {
            handLandmarker = await createLandmarker(vision_, 'CPU');
            currentDelegate = 'CPU';
            cpuFallbackTried = true;
        } catch (err) {
            console.warn('[tree] 手势模型加载失败，仅鼠标模式可用', err);
            disableWebcamUI('手势模型加载失败 · 鼠标仍可操作');
            return false;
        }
    }

    if (!navigator.mediaDevices?.getUserMedia) {
        // 环境体检已经排除了 file:// 和 http 非 localhost，走到这里基本就是浏览器太旧
        disableWebcamUI('这个浏览器不给网页摄像头权限 · 换 Chrome / Edge 打开，鼠标仍可操作');
        return false;
    }

    // 先绑好下拉：第一路摄像头打不开时（被占用/黑帧/权限拒绝），用户手里
    // 至少要有一个能换设备的控件，而不是一块只在 hover 时出现的死下拉。
    setupCameraPicker();
    // 状态条上的「重试」按钮由 ui.js 广播，这里接住才能真正重开摄像头
    installRetryListener();

    try {
        await startCamera(savedCameraId());
        if (!loopStarted) {
            loopStarted = true;
            // 不依赖一次性 loadeddata：循环靠 currentTime 自驱动，事件迟到早到都不影响
            requestAnimationFrame(predictWebcam);
        }
        setStatus(playBlocked ? '点一下页面任意位置，开启摄像头画面' : '摄像头已开启，伸手试试');
        return true;
    } catch (err) {
        console.warn('[tree] 摄像头不可用', err);
        disableWebcamUI(cameraErrorMessage(err));
        return false;
    }
}

function cameraErrorMessage(err) {
    const name = err?.name ?? '';
    if (name === 'NotAllowedError' || name === 'SecurityError') {
        // 同一个 NotAllowedError，在 iframe 里和普通页面里成因完全不同
        if (isEmbedded()) return '框架里没给摄像头权限 · 外层 iframe 需要 allow="camera"';
        return '摄像头权限被拒绝 · 点地址栏左侧的摄像头图标改成"允许"再刷新';
    }
    if (name === 'NotReadableError' || name === 'TrackStartError') return '摄像头被别的程序占用 · 关掉会议/直播软件后刷新';
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return '没找到摄像头 · 鼠标仍可操作';
    if (name === 'OverconstrainedError') return '这个摄像头不支持所选分辨率 · 在右上角换一路试试';
    return '摄像头不可用 · 鼠标仍可操作';
}

/* ---------------- 摄像头 ---------------- */

function savedCameraId() {
    try {
        return localStorage.getItem(CAMERA_KEY) || '';
    } catch {
        return '';
    }
}

function rememberCameraId(id) {
    try {
        localStorage.setItem(CAMERA_KEY, id);
    } catch {
        // 隐私模式存不了，无所谓
    }
}

/** 停掉上一路流，避免同时占着两个摄像头（Windows 上直接报 NotReadableError）。 */
function stopStream() {
    try {
        currentStream?.getTracks().forEach((t) => {
            // 主动 stop 不该被当成「摄像头被拔了」，先摘监听
            t.removeEventListener?.('ended', onTrackEnded);
            t.stop();
        });
    } catch {
        // 停不掉也不影响下一步
    }
    currentStream = null;
    // 换设备/断流时画面已经不可信，骨架留着就是上一路的残影
    clearSkeleton();
}

/** 设备被拔掉/被别的程序抢走：画面会永远停在最后一帧，看门狗不该再重连。 */
function onTrackEnded() {
    cameraDead = true;
    emitGestureState('ERROR', '摄像头已断开（被拔掉或被别的程序抢走）· 插回后刷新页面');
    shipDiag({ stage: 'track-ended' });
}

/**
 * 打开摄像头。deviceId 为空时用系统默认设备。
 * 分辨率不再死磕 640×480：高一点的画质能显著提高远处小手的检出率，
 * 模型内部会自己缩放到 224，代价可以忽略。
 */
async function startCamera(deviceId) {
    stopStream();
    try {
        video.srcObject = null;
    } catch {
        // 清不掉也无所谓，下面会覆盖
    }
    lastVideoTime = -1;
    playWatch.lastTime = 0;
    playWatch.stuck = 0;
    playBlocked = false;
    cameraDead = false;
    reconnectCount = 0;
    diag.frames = 0;
    diag.detected = 0;
    diag.lastLog = 0;
    diag.zeroSize = 0;
    probe.measured = false;
    probe.mean = 0;
    // 换设备/重连必须把亮度分档和识别状态归零，否则会把上一路的「全黑」
    // 带到新设备上，新设备第一帧还没来得及测光就先背上一个 BLACK_FRAME。
    lumaWatch.lowStreak = 0;
    lumaWatch.since = -1;
    detectGate.slow = false;
    detectGate.last = 0;
    detectGate.runAt = 0;
    detectGate.intervalMs = 1000 / (CONFIG.gestures.detectHzIdle || 12);
    detectGate.hasHand = false;
    gestureState.state = '';
    gestureState.reason = '';
    lastNoHandText = '';
    lastStatusText = '';
    // 照片飞出/挥手翻页的计数也随设备重来：新摄像头到手时手的位置是跳变的，
    // 不归零会被算成一次「甩手」，莫名其妙翻一张。
    pinchReleased = true;
    photoBurst.flying = false;
    photoBurst.lastBurstAt = 0;
    photoBurst.lastReturnAt = 0;
    photoBurst.returnedAt = 0;
    swipeWatch.x = 0;
    swipeWatch.at = 0;
    swipeWatch.firedAt = 0;
    // 黑帧自检也按设备重来：别让上一路的「已试过 2 次」堵死新设备的自愈
    flatWatch.hits = 0;
    flatWatch.attempts = 0;
    flatWatch.tried.clear();
    flatWatch.busy = false;
    // 用户上次手动选过的设备就尊重他的选择，不再自动跳走
    lastStartUsedSaved = !!deviceId && deviceId === savedCameraId();

    const base = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } };
    const attempts = deviceId
        ? [{ video: { ...base, deviceId: { exact: deviceId } } }, { video: base }]
        : [{ video: base }];

    let lastErr = null;
    let fellBack = false;
    for (const constraints of attempts) {
        try {
            const stream = await navigator.mediaDevices.getUserMedia(constraints);
            currentStream = stream;
            video.style.display = '';
            // 这一次的要求：预览窗只给骨架，不给真实画面（人脸不出镜）
            ensureSkeletonCanvas();
            if (skeleton.canvas) skeleton.canvas.style.visibility = '';
            hideVideoPicture();
            video.srcObject = stream;
            // 有些内核 autoplay 不生效，显式 play 一次；失败不致命，但必须记住原因
            await tryPlay();
            await waitForFirstFrame(video, 3000);
            const track = stream.getVideoTracks()[0];
            await resolveCurrentCamera(track, deviceId);
            track?.addEventListener?.('ended', onTrackEnded);
            currentCameraLabel = track?.label ?? currentCameraLabel;
            if (currentCameraId) rememberCameraId(currentCameraId);
            if (fellBack) {
                console.warn('[tree] 上次使用的摄像头不可用，已回退到系统默认设备');
                shipDiag({ stage: 'fallback', requested: deviceId, actual: currentCameraId });
            }
            console.info(
                `[tree] 摄像头：${currentCameraLabel || '(未命名)'} · ${video.videoWidth}×${video.videoHeight}` +
                    ` · ${playBlocked ? '等待用户点击播放' : 'playing'}`
            );
            await refreshCameraPicker();
            await maybeAvoidSuspectCamera();
            return;
        } catch (err) {
            lastErr = err;
            fellBack = true;
            console.warn('[tree] 打开摄像头失败，尝试下一组约束', constraints, err);
        }
    }
    // 全部失败：把死流的最后一帧也清掉，免得状态条说「已开启」而画面冻住
    try {
        video.srcObject = null;
    } catch {
        // 清不掉不影响状态判断
    }
    cameraDead = true;
    throw lastErr ?? new Error('camera failed');
}

/**
 * 确定当前设备的 deviceId。
 *
 * Chrome 授权后会填 getSettings().deviceId；Safari / Firefox 有时给空字符串。
 * 这时按 label 反查枚举列表。两者都拿不到就留空 —— 绝不能把上一次那个
 * 已经失效的 id 再写回 localStorage，否则每次启动都要先失败一次再回退。
 */
async function resolveCurrentCamera(track, requestedId) {
    const settingsId = track?.getSettings?.().deviceId || '';
    if (settingsId) {
        currentCameraId = settingsId;
        return;
    }
    const cameras = await listCameras();
    const byLabel = track?.label ? cameras.find((c) => c.label && c.label === track.label) : null;
    currentCameraId = byLabel?.id || '';
    if (!currentCameraId && requestedId) {
        // requestedId 这次没生效（否则 settings 里会有），不能拿它当当前设备
        console.info('[tree] 无法确认当前摄像头的 deviceId，跳过记忆');
    }
}

/** 显式 play 一次，并把「被自动播放策略拦截」和「普通失败」分开。 */
async function tryPlay() {
    if (!video) return false;
    try {
        await video.play();
        if (playBlocked) {
            playBlocked = false;
            playWatch.stuck = 0;
        }
        return true;
    } catch (err) {
        const name = err?.name ?? '';
        if (name === 'NotAllowedError') {
            playBlocked = true;
            statusLine('浏览器拦住了自动播放 · 点一下页面任意位置，画面才会开始', true);
            armPlayOnGesture();
        } else if (name !== 'AbortError') {
            // AbortError 是切换 srcObject 那一瞬间的正常现象，下一帧会自己好
            console.warn('[tree] video.play() 未成功', err);
        }
        return false;
    }
}

/** 自动播放只有用户手势能解锁：挂一次性监听，成功播放后自己摘掉。 */
function armPlayOnGesture() {
    if (playArmArmed) return;
    playArmArmed = true;

    const cleanup = () => {
        playArmArmed = false;
        window.removeEventListener('pointerdown', retry, true);
        window.removeEventListener('keydown', retry, true);
        window.removeEventListener('touchstart', retry, true);
    };
    const retry = async () => {
        cleanup();
        if (await tryPlay()) {
            setStatus('画面已开始，伸手试试');
            console.info('[tree] 用户手势解除了自动播放拦截');
        }
    };

    try {
        window.addEventListener('pointerdown', retry, true);
        window.addEventListener('keydown', retry, true);
        window.addEventListener('touchstart', retry, true);
    } catch {
        // 加不上监听就只能等下一次重连
    }
}

/** 等到真正出图（videoWidth 有值）再返回，最多等 timeout 毫秒。 */
function waitForFirstFrame(el, timeout = 3000) {
    if (el.videoWidth > 0) return Promise.resolve(true);
    return new Promise((resolve) => {
        const done = (ok) => {
            el.removeEventListener('loadedmetadata', onMeta);
            el.removeEventListener('loadeddata', onMeta);
            clearTimeout(timer);
            resolve(ok);
        };
        const onMeta = () => done(el.videoWidth > 0);
        const timer = setTimeout(() => done(el.videoWidth > 0), timeout);
        el.addEventListener('loadedmetadata', onMeta);
        el.addEventListener('loadeddata', onMeta);
    });
}

async function listCameras() {
    try {
        if (!navigator.mediaDevices?.enumerateDevices) return [];
        const devices = await navigator.mediaDevices.enumerateDevices();
        return devices
            .filter((d) => d.kind === 'videoinput')
            .map((d, i) => ({
                id: d.deviceId,
                label: d.label || '',
                // 未授权时 label 全是空串：编号至少让用户能逐个试，而不是面对三个「摄像头」
                display: d.label || `摄像头 ${i + 1}（未授权，名称不可见）`,
            }));
    } catch {
        return [];
    }
}

/** 从候选设备里挑一路「像真摄像头」的，避开红外/虚拟设备。 */
function pickSaneCamera(cameras, savedId) {
    if (savedId && cameras.some((c) => c.id === savedId)) return savedId;
    // 三级优先：物理且名字正常 → 至少不是虚拟摄像头 → 列表第一个
    const physical = cameras.find((c) => !isVirtualCamera(c.label) && !SUSPECT_CAMERA.test(c.label));
    if (physical) return physical.id;
    const notVirtual = cameras.find((c) => !isVirtualCamera(c.label));
    if (notVirtual) return notVirtual.id;
    return cameras[0]?.id ?? '';
}

let pickerBound = false;

function setupCameraPicker() {
    const select = document.getElementById('cam-select');
    if (!select || pickerBound) return;
    pickerBound = true;
    select.addEventListener('change', async () => {
        const id = select.value;
        if (!id || id === currentCameraId) return;
        setStatus('正在切换摄像头…');
        // 用户自己选了，后续就别再自动跳走
        autoSwitchTried = true;
        try {
            await startCamera(id);
            setStatus('摄像头已切换，伸手试试');
        } catch (err) {
            console.warn('[tree] 切换摄像头失败', err);
            statusLine(cameraErrorMessage(err), true);
            await refreshCameraPicker();
        }
    });
    // 插拔摄像头后列表要跟着变，否则用户得刷新页面才知道设备换了
    try {
        navigator.mediaDevices?.addEventListener?.('devicechange', () => {
            refreshCameraPicker();
        });
    } catch {
        // 不支持 devicechange 的浏览器就算了
    }
    refreshCameraPicker();
}

/** 授权后再枚举，label 才有内容；同时把当前设备高亮出来。 */
async function refreshCameraPicker() {
    const select = document.getElementById('cam-select');
    if (!select) return;
    const cameras = await listCameras();
    if (!cameras.length) {
        select.disabled = true;
        select.innerHTML = '';
        select.append(new Option('未找到摄像头', ''));
        shipDiag({ stage: 'cameras', camCount: 0, camList: [] });
        return;
    }
    // 只有一路时下拉没有意义，禁掉但保留名字，用户至少知道自己在用哪个
    select.disabled = cameras.length < 2;
    // 不用 innerHTML 拼设备名：label 来自驱动，虚拟摄像头可以往里塞 HTML
    const selectedId =
        currentCameraId ||
        cameras.find((c) => c.label && c.label === currentCameraLabel)?.id ||
        '';
    select.innerHTML = '';
    for (const c of cameras) {
        // 虚拟摄像头要单独标：它平时没有宿主程序喂画面，选中就是一片黑，
        // 用户却只会觉得「摄像头坏了 / 手举得不对」。
        const tag = isVirtualCamera(c.label)
            ? '（虚拟摄像头 · 可能无画面）'
            : c.label && SUSPECT_CAMERA.test(c.label)
              ? '（疑似红外/虚拟）'
              : '';
        const text = c.display.length > 22 ? `${c.display.slice(0, 22)}…` : c.display;
        select.append(new Option(`${text}${tag}`, c.id, false, c.id === selectedId));
    }

    // 设备清单本身也是关键证据：笔记本常挂着红外/虚拟摄像头，名字却叫 "HD Camera"
    shipDiag({ stage: 'cameras', camCount: cameras.length, camList: cameras.map((c) => c.label) });
}

/**
 * 默认设备可能是红外/Windows Hello/虚拟摄像头：这类设备位图常是全黑或近红外，
 * MediaPipe 永远认不出手 —— 这正是「授权了、光线正常、就是没手」的第一大原因。
 * 名字可疑就自动换一路；换不到就把原因留在状态条上。
 */
async function maybeAvoidSuspectCamera() {
    if (autoSwitchTried || lastStartUsedSaved) return;
    if (!currentCameraId || !SUSPECT_CAMERA.test(currentCameraLabel)) return;

    const cameras = await listCameras();
    const target = pickSaneCamera(cameras.filter((c) => c.id !== currentCameraId), '');
    const targetCam = cameras.find((c) => c.id === target);
    // 全是可疑设备时换了也白换，别让画面闪一下
    if (!target || (targetCam && SUSPECT_CAMERA.test(targetCam.label))) return;

    autoSwitchTried = true;
    console.info('[tree] 当前设备疑似红外/虚拟摄像头，自动切换', currentCameraLabel, '→', targetCam?.label);
    shipDiag({ stage: 'auto-switch', from: currentCameraLabel, to: targetCam?.label ?? '' });
    statusLine(
        `当前是 ${shortName(currentCameraLabel)}（疑似红外/虚拟，画面常全黑）· 已自动切到 ${shortName(targetCam?.label || '另一路')}`,
        true
    );
    try {
        await startCamera(target);
    } catch (err) {
        console.warn('[tree] 自动切换摄像头失败，回到原设备', err);
        // 切过去时已经把原流 stop 掉了：这里必须把原设备重新拉起来，
        // 否则画面直接变成一块死图，看门狗还会因为 cameraDead 不再重连。
        try {
            await startCamera(currentCameraId);
            statusLine('自动切换摄像头失败 · 已回到原来的设备，可在右上角手动换一路', true);
        } catch {
            statusLine('自动切换摄像头失败 · 在预览右上角手动换一路试试', true);
        }
    }
}

/* ---------------- 主循环 ---------------- */

function disableWebcamUI(message) {
    /*
     * 只藏视频画面，不藏整个 #webcam-wrapper —— 状态条和摄像头下拉都在里面，
     * 一起藏掉的话用户连「照着提示操作」和「换一路试试」都做不到，只能对着
     * 一棵没有手势的树猜。失败时这块黑框就是诊断面板。
     */
    try {
        const vid = document.getElementById('webcam');
        if (vid) vid.style.display = 'none';
        // 骨架层也一起收掉，否则黑底上会留一格上一帧的手
        clearSkeleton();
        if (skeleton.canvas) skeleton.canvas.style.visibility = 'hidden';
    } catch {
        // 藏不掉也不影响提示
    }
    statusLine(message, true);
    refreshCameraPicker();
    // 手势没起来时这条日志就是唯一的线索：到底是模型、授权，还是设备被占用
    shipDiag({ stage: 'disabled', reason: message });
    // 结构化上报给 UI：ERROR 状态不该只活在一行文字里
    emitGestureState('ERROR', message);
}

/* ---------------- 手部骨架预览 ---------------- */

/*
 * 用户不想让预览窗里出现真实人脸，只要「用线连成的手掌」。
 *
 * 做法：video 继续在后台解码（亮度采样、MediaPipe 都读它的像素，藏起来不影响），
 * 上面盖一层运行时创建的 canvas，把 21 个关键点按骨架连线画出来。
 *
 * 三件必须做对的事，错一件骨架就会整体偏或者左右反：
 *   1. 视频是 object-fit: cover —— 画面被裁切过，关键点是按「视频原始比例」
 *      给的，直接乘容器尺寸会整体偏移。这里自己算 cover 的缩放和偏移。
 *   2. video 有 scaleX(-1) 镜像 —— 点也必须镜像，否则左手画成右手。
 *   3. 每帧不能 new 对象 —— 点、路径全走模块级临时量，尺寸只在变化时改。
 */
const HAND_BONES = [
    [0, 1], [1, 2], [2, 3], [3, 4],          // 拇指
    [0, 5], [5, 6], [6, 7], [7, 8],          // 食指
    [5, 9], [9, 10], [10, 11], [11, 12],     // 中指
    [9, 13], [13, 14], [14, 15], [15, 16],   // 无名指
    [13, 17], [17, 18], [18, 19], [19, 20],  // 小指
    [0, 17]                                  // 掌根
];

const SKELETON_LINE = 'rgba(245, 206, 128, 1)';    // 跟 UI 主题金一致，不透明，缩到小窗里也不发灰
const SKELETON_JOINT = 'rgba(126, 231, 235, 1)';    // 关节点用青色，像是「线连的」
const SKELETON_DARK = 'rgba(0, 0, 0, 0.55)';        // 描边，深色底上也不糊

const skeleton = {
    canvas: null,
    ctx: null,
    w: 0,
    h: 0,
    dpr: 0,
    cost: 0,          // 最近一次绘制耗时（ms）
    draws: 0,         // 累计绘制帧数，用来算平均
    costSum: 0,
    hiddenVideo: false
};

/** 懒创建覆盖层 canvas；容器尺寸变了才改分辨率，避免每帧重设。 */
function ensureSkeletonCanvas() {
    try {
        if (!skeleton.canvas) {
            const host = document.getElementById('webcam-wrapper');
            if (!host) return null;
            const cv = document.createElement('canvas');
            cv.id = 'hand-skeleton';
            // 样式写在行内：这一层是我这个文件的私有件，不去动别人的 CSS
            cv.setAttribute('aria-hidden', 'true');
            cv.style.cssText = [
                'position:absolute',
                'inset:0',
                'width:100%',
                'height:100%',
                'pointer-events:none',
                // 画布本身彻底透明：底色交给 CSS 的 #webcam-wrapper，骨架线才不糊在黑方块上
                'background:transparent'
            ].join(';');
            // 插在 video 后面、debug-info / 下拉之前：这两样得压在骨架上面，
            // 否则分辨率、亮度、换设备入口全被这层黑底盖掉
            const vid = document.getElementById('webcam');
            if (vid && vid.parentNode === host) host.insertBefore(cv, vid.nextSibling);
            else host.appendChild(cv);
            skeleton.canvas = cv;
            skeleton.ctx = cv.getContext('2d');
        }
        const cv = skeleton.canvas;
        if (!cv) return null;
        const cw = cv.clientWidth || 280;
        const ch = cv.clientHeight || 210;
        // 上限 2：4K 屏 DPR 3 时画布会白烧一倍像素，骨架线 2px 看不出差别
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        if (skeleton.w !== cw || skeleton.h !== ch || skeleton.dpr !== dpr) {
            skeleton.w = cw;
            skeleton.h = ch;
            skeleton.dpr = dpr;
            cv.width = Math.max(1, Math.round(cw * dpr));
            cv.height = Math.max(1, Math.round(ch * dpr));
            skeleton.ctx?.setTransform(dpr, 0, 0, dpr, 0, 0);
        }
        return cv;
    } catch {
        return null;
    }
}

/** 把 video 画面藏掉（保留元素和解码）：露出真实人脸就违背了这次的用意。 */
function hideVideoPicture() {
    try {
        if (!video || skeleton.hiddenVideo) return;
        // 骨架层没建起来就别藏视频，否则预览窗只剩一块黑底，比露脸更让人慌
        if (!skeleton.canvas) return;
        video.style.visibility = 'hidden';
        skeleton.hiddenVideo = true;
    } catch {
        // 藏不住也只是画面还在，不影响骨架层
    }
}

/** 清屏：没检测到手时调用，别把上一帧的骨架留在黑底上当残影。 */
function clearSkeleton() {
    try {
        if (!skeleton.ctx) return;
        skeleton.ctx.clearRect(0, 0, skeleton.w, skeleton.h);
    } catch {
        // 清不掉就等下一帧
    }
}

/**
 * 画一只手的骨架。
 * @param {Array<{x:number,y:number}>|null} landmarks 归一化坐标（0–1），空表示没手
 */
export function drawHandSkeleton(landmarks) {
    const t0 = performance.now();
    try {
        const cv = ensureSkeletonCanvas();
        const ctx = skeleton.ctx;
        if (!cv || !ctx) return;
        const cw = skeleton.w;
        const ch = skeleton.h;
        ctx.clearRect(0, 0, cw, ch);

        // 空态开关交给 CSS：没手时显示手掌轮廓与「把手放进画面」
        const host = cv.parentElement;
        const hasHand = !!(landmarks && landmarks.length >= 21);
        if (host) host.classList.toggle('cam-empty', !hasHand);

        if (!hasHand) return;

        // 复刻 object-fit: cover：等比放大到铺满，再居中裁掉多余部分
        const vw = video.videoWidth || 0;
        const vh = video.videoHeight || 0;
        if (!vw || !vh) return;
        const scale = Math.max(cw / vw, ch / vh);
        const dw = vw * scale;
        const dh = vh * scale;
        const ox = (cw - dw) / 2;
        const oy = (ch - dh) / 2;
        const mirrored = true; // 与 #webcam 的 scaleX(-1) 保持一致

        // 先算一次屏幕坐标，避免连线时对同一个点重复换算
        const px = skeleton.px || (skeleton.px = new Float32Array(21));
        const py = skeleton.py || (skeleton.py = new Float32Array(21));
        for (let i = 0; i < 21; i++) {
            const lm = landmarks[i];
            let x = ox + lm.x * dw;
            if (mirrored) x = cw - x;
            px[i] = x;
            py[i] = oy + lm.y * dh;
        }

        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';

        // 线：先描一层深色底，再压金色，任何背景上都看得清
        for (let pass = 0; pass < 2; pass++) {
            ctx.beginPath();
            for (let b = 0; b < HAND_BONES.length; b++) {
                const [a, c] = HAND_BONES[b];
                ctx.moveTo(px[a], py[a]);
                ctx.lineTo(px[c], py[c]);
            }
            ctx.strokeStyle = pass === 0 ? SKELETON_DARK : SKELETON_LINE;
            ctx.lineWidth = pass === 0 ? 6 : 3;
            // 里面那层金线带 6px 辉光；外圈深色描边不加，免得糊成一团
            ctx.shadowColor = pass === 1 ? 'rgba(185, 138, 60, 0.85)' : 'transparent';
            ctx.shadowBlur = pass === 1 ? 6 : 0;
            ctx.stroke();
        }

        // 关节点不带辉光，清掉上一笔的阴影再画
        ctx.shadowBlur = 0;
        ctx.shadowColor = 'transparent';

        // 关节点：掌心 0 号点画大一点，其余小圆点
        for (let i = 0; i < 21; i++) {
            ctx.beginPath();
            ctx.arc(px[i], py[i], i === 0 ? 4.5 : 3, 0, Math.PI * 2);
            ctx.fillStyle = SKELETON_JOINT;
            ctx.fill();
            ctx.lineWidth = 1;
            ctx.strokeStyle = 'rgba(0, 0, 0, 0.5)';
            ctx.stroke();
        }

        skeleton.draws++;
        skeleton.cost = performance.now() - t0;
        skeleton.costSum += skeleton.cost;
        if (skeleton.draws % 120 === 0) {
            console.info(
                `[tree] 骨架绘制 ${skeleton.draws} 帧 · 单帧 ${skeleton.cost.toFixed(2)}ms` +
                    ` · 平均 ${(skeleton.costSum / skeleton.draws).toFixed(2)}ms · ${cw}×${ch}@${skeleton.dpr}x`
            );
        }
    } catch {
        // 画骨架永远不能影响检测和场景
    }
}

function predictWebcam() {
    // rAF 必须排在最前：一旦 detectForVideo 抛错（video 尚未就绪、GPU 上下文
    // 丢失、ROI 异常），循环就再也排不上队，手势会在余下的整个会话里静默失效。
    requestAnimationFrame(predictWebcam);

    if (!handLandmarker || !video) {
        shipDiag({ stage: 'boot' });
        return;
    }

    // 自动播放被策略拦住：只有用户手势能解除，重连摄像头是纯粹的徒劳
    if (playBlocked) {
        playWatch.stuck++;
        if (playWatch.stuck % 120 === 0) shipDiag({ stage: 'play-blocked' });
        // 画面没在播就画不出手：擦掉旧骨架，别让上一帧的手臂定在黑底上
        clearSkeleton();
        return;
    }

    // 视频卡住不动（没 play / 驱动挂了）时，currentTime 会一直相等，检测循环
    // 每帧都 return —— 表现就是永远「未检测到手」。先重试 play，确认不是暂停
    // 之后才重连；重连也限次，避免每 1.5 秒发一次 getUserMedia。
    if (video.paused || video.currentTime === playWatch.lastTime) {
        playWatch.stuck++;
        if (playWatch.stuck > 90) {
            playWatch.stuck = 0;
            if (video.paused) {
                tryPlay();
                return;
            }
            if (cameraDead || reconnectLock) return;
            if (reconnectCount >= 3) {
                statusLine('摄像头画面一直不更新 · 拔插摄像头或关掉占用它的软件后刷新页面', true);
                return;
            }
            shipDiag({ stage: 'stuck' });
            clearSkeleton();
            statusLine('视频画面没有更新 · 正在重连摄像头…');
            reconnectCamera();
            return;
        }
    } else {
        playWatch.lastTime = video.currentTime;
        playWatch.stuck = 0;
        reconnectCount = 0;
    }

    if (video.currentTime === lastVideoTime) return;

    // 摄像头给出 0×0（驱动刚起、或被别的软件占着）时，MediaPipe 不报错，
    // 只会一直返回空结果 —— 看起来就是「摄像头有画面但识别不到手」。
    if (!video.videoWidth || !video.videoHeight) {
        diag.zeroSize++;
        shipDiag({ stage: 'no-size' });
        clearSkeleton();
        return;
    }

    lastVideoTime = video.currentTime;

    // 每 20 帧量一次亮度：全黑帧和"太暗"要分开提示，否则用户会一直以为是模型问题
    if (++probe.tick >= CONFIG.gestures.lumaSampleEvery) {
        probe.tick = 0;
        measureBrightness();
        classifyLuma();
        checkFlatFrame();
    }

    // BLACK_FRAME 下只保留 2fps 检测：黑画面里 HandLandmarker 不可能认出任何东西，
    // 每帧全量推理只是白烧 GPU。亮度采样在上面，恢复能立刻被发现。
    if (detectGate.slow) {
        const nowMs = performance.now();
        if (nowMs - detectGate.last < CONFIG.gestures.blackFrameDetectIntervalMs) return;
        detectGate.last = nowMs;
    }

    // 拖动视角时手在鼠标上，没有手势可读：跳过推理，别和 OrbitControls 抢主线程。
    // （实测：拖动时每帧推理 29ms，帧率从 32 掉到 22）
    if (draggingWithPointer) return;

    // 识别节流：单次 detectForVideo 约 28–29ms 且同步，每帧都调会把主线程吃满。
    // 没手 12Hz、检到手 24Hz —— 只影响反应速度，不影响画面。
    const gateNow = performance.now();
    if (gateNow - detectGate.runAt < detectGate.intervalMs) return;
    detectGate.runAt = gateNow;

    let result;
    const t0 = performance.now();
    try {
        result = handLandmarker.detectForVideo(video, performance.now());
    } catch (err) {
        // 偶发一帧失败无所谓，下一帧再来；连续失败才值得提醒
        if (++consecutiveErrors === ERROR_LIMIT) {
            console.warn(`[tree] 手势识别连续 ${ERROR_LIMIT} 帧出错，已降级为鼠标操作`, err);
            setStatus('手势识别异常 · 鼠标仍可操作');
        }
        return;
    }
    diag.detectMs = performance.now() - t0;

    // 自适应节奏：检到手就提频跟踪，手离开就降频省主线程
    detectGate.hasHand = (result.landmarks?.length ?? 0) > 0;
    detectGate.intervalMs = 1000 / (detectGate.hasHand
        ? (CONFIG.gestures.detectHzHand || 24)
        : (CONFIG.gestures.detectHzIdle || 12));

    consecutiveErrors = 0;
    diag.frames++;
    if (result.landmarks?.length) diag.detected++;

    // 预览窗只画骨架，不显示真实画面；没有手时这一句会顺手把上一帧擦干净
    drawHandSkeleton(result.landmarks?.[0] ?? null);
    shipDiag({ stage: 'detect', hands: result.landmarks?.length ?? 0 });

    // 每约 3 秒打一条诊断：按 F12 就能判断是没画面、没手，还是 delegate 失效
    if (diag.frames - diag.lastLog >= 90) {
        diag.lastLog = diag.frames;
        console.info(
            `[tree] diag camera ${video.videoWidth}x${video.videoHeight} · frames ${diag.frames} · hand ${diag.detected}` +
                ` · delegate ${currentDelegate} · ${diag.detectMs.toFixed(1)}ms · 亮度 ${probe.mean.toFixed(0)}` +
                ` · 设备 ${currentCameraLabel || 'unknown'}`
        );
    }

    // GPU 跑了 120 帧（约 4 秒）一个手都没认出来，多半是 delegate 静默失效。
    // 但画面全黑/还没测到光时不能怪 GPU：那种输入切 CPU 一样认不出，只会白折腾。
    if (
        !cpuFallbackTried &&
        currentDelegate === 'GPU' &&
        diag.frames >= 120 &&
        diag.detected === 0 &&
        probe.measured &&
        probe.mean >= 18
    ) {
        swapToCpu();
    }

    processGestures(result);
}

/** 采样当前帧，算平均亮度与对比度（0–255）。 */
function measureBrightness() {
    if (!probe.canvas) {
        probe.canvas = document.createElement('canvas');
        probe.canvas.width = 48;
        probe.canvas.height = 36;
        probe.ctx = probe.canvas.getContext('2d', { willReadFrequently: true });
    }
    if (!probe.ctx) return;
    try {
        probe.ctx.drawImage(video, 0, 0, 48, 36);
        const { data } = probe.ctx.getImageData(0, 0, 48, 36);
        let sum = 0;
        const values = [];
        for (let i = 0; i < data.length; i += 4) {
            const luma = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
            values.push(luma);
            sum += luma;
        }
        const mean = sum / values.length;
        const variance = values.reduce((acc, v) => acc + (v - mean) ** 2, 0) / values.length;
        probe.mean = mean;
        probe.contrast = Math.sqrt(variance);
        // 关键：没测过光和「测出来是黑的」必须分开。mean 初值是 0，
        // 不标记的话，正常画面在第一次采样前也会被状态条报成「画面全黑」。
        probe.measured = true;
    } catch {
        // 跨域/未出图时读不到像素，忽略这一轮
    }
}

/**
 * 把亮度归成三档，并维护 BLACK_FRAME 的连续采样判定。
 *
 * 判定用的是「采样次数」而不是 rAF 帧数：亮度每 20 帧采一次，
 * blackFrameFrames=90 ⇒ 90/20=5 次连续全黑，折合约 100 帧 ≈ 3.3 秒 @30fps。
 * 阈值全部来自 CONFIG.gestures，不在这里硬编码。
 */
function classifyLuma() {
    try {
        const g = CONFIG.gestures;
        const need = Math.max(1, Math.ceil(g.blackFrameFrames / Math.max(1, g.lumaSampleEvery)));
        // 采样次数够 ≠ 时间够：后台标签页里 rAF 被压到 1fps，100 帧要跑 100 秒。
        // 所以再压一条墙钟下限，按 30fps 折算 blackFrameFrames 该花的时间（90 帧 = 3 秒）。
        const needMs = (g.blackFrameFrames / 30) * 1000;
        const now = performance.now();

        /*
         * 挡板盖住镜头时，很多摄像头输出的不是 0 而是「均匀的 16」——只看
         * 亮度阈值会把它判成 DARK（让用户去开灯），方向就错了。
         * 所以「低亮度 + 几乎没有对比度」一律按 BLACK_FRAME 处理：
         * 全黑的房间仍有噪点和轮廓，均匀无细节只可能是遮挡/无信号。
         */
        const flat = probe.contrast < 1.0;
        const looksBlack = probe.mean < g.blackFrameLuma || (flat && probe.mean < g.darkLuma);

        if (looksBlack) {
            if (!lumaWatch.lowStreak) lumaWatch.since = now;
            lumaWatch.lowStreak++;
        } else {
            lumaWatch.lowStreak = 0;
            lumaWatch.since = -1;
        }

        const heldMs = lumaWatch.since >= 0 ? now - lumaWatch.since : 0;
        const blackConfirmed = lumaWatch.lowStreak >= need && heldMs >= needMs;

        // 还没确认是不是挡板之前不要报 DARK —— 挡板用户会先看到 3 秒「请开灯」，
        // 方向完全错了。这段时间交给 processGestures 的 NO_HAND 文案兜着。
        if (looksBlack && !blackConfirmed) return;

        if (blackConfirmed) {
            // 画面黑着的时候手部坐标是上一帧残留的，继续用会让树卡在旧手势上
            STATE.hand.detected = false;
            if (!detectGate.slow) {
                detectGate.slow = true;
                // 这里不写状态条：紧接着的 BLACK_FRAME 会把挡板提示盖上去，
                // 写了也是闪一下就没。降频是内部行为，留在控制台即可。
                console.info('[tree] 画面全黑，识别循环降到 2fps 省电（亮度回到 25 自动恢复）');
            }
            const cam = shortName(currentCameraLabel || '未命名');
            emitGestureState(
                'BLACK_FRAME',
                `画面是黑的（亮度 ${Math.round(probe.mean)}）· 先推开摄像头前面的物理挡板/盖板，看看镜头是不是被贴纸或保护膜挡住 · 当前：${cam}`
            );
            shipDiag({ stage: 'black-frame', luma: Number(probe.mean.toFixed(1)) });
            return;
        }

        if (probe.mean < g.darkLuma) {
            detectGate.slow = false;
            emitGestureState(
                'DARK',
                `光线不足（亮度 ${Math.round(probe.mean)}）· 开灯或正对光源，别背光`
            );
            return;
        }

        // 亮度回到正常：恢复 30fps，并清掉黑/暗状态，让下一帧重新报 NO_HAND / TRACKING
        if (detectGate.slow) {
            detectGate.slow = false;
            console.info('[tree] 亮度恢复正常，识别循环回到 30fps');
        }
        if (gestureState.state === 'BLACK_FRAME' || gestureState.state === 'DARK') {
            gestureState.state = '';
            lumaWatch.lowStreak = 0;
            lumaWatch.since = -1;
        }
    } catch (err) {
        console.warn('[tree] 亮度分档异常', err);
    }
}

/**
 * 一整块均匀的黑（平均≈16、对比度<1）不代表「房间暗」，而是这一路摄像头根本没
 * 看到东西：镜头遮光板关着、选中的是红外模组、或者驱动只送了一帧占位图。
 * 这种画面 MediaPipe 永远认不出手，所以直接换下一个设备，并把原因写在状态条上。
 */
const flatWatch = { hits: 0, attempts: 0, tried: new Set(), busy: false };

async function checkFlatFrame() {
    try {
        if (!video?.videoWidth) return;
        // 它是每 20 帧被调一次、自己不 await 的：切设备要好几秒，不挡住重入
        // 就会并发发出两路 getUserMedia，Windows 上直接 NotReadableError。
        if (flatWatch.busy || reconnectLock || cameraDead) return;

        if (probe.mean >= 40 || probe.contrast >= 1.0) {
            flatWatch.hits = 0;
            return;
        }
        // 连续 3 次采样（约 3 秒）都是死画面才算数，切设备的瞬间也会黑一下
        if (++flatWatch.hits < 3) return;
        flatWatch.hits = 0;
        if (currentCameraId) flatWatch.tried.add(currentCameraId);

        // 物理摄像头全黑，十有八九是挡板/贴纸盖着镜头 —— 这时候换设备只是在
        // 几路摄像头之间瞎切，真正的解是让用户把那块挡板推开。
        // 只有当前本来就是虚拟/红外设备时，才值得自动换一路。
        const currentIsVirtual =
            isVirtualCamera(currentCameraLabel) || SUSPECT_CAMERA.test(currentCameraLabel);
        if (!currentIsVirtual) {
            flatWatch.attempts = 2; // 本次会话不再自动换设备
            emitGestureState(
                'BLACK_FRAME',
                `画面全黑（亮度 ${Math.round(probe.mean)}）· 先推开摄像头前面的物理挡板/盖板，看看镜头是不是被贴纸或保护膜挡住`
            );
            return;
        }

        const flatTip = `画面是一整块黑（亮度 ${probe.mean.toFixed(0)} / 对比度 ${probe.contrast.toFixed(1)}）`;
        const cameras = await listCameras();
        // 绝不把虚拟摄像头当备胎：它平时没有宿主程序喂画面，切过去只会更黑
        const next = cameras.find(
            (c) => !flatWatch.tried.has(c.id) && !isVirtualCamera(c.label) && !SUSPECT_CAMERA.test(c.label)
        );

        if (!next || flatWatch.attempts >= 2) {
            statusLine(`${flatTip} · 检查镜头遮光板，或用下拉框换摄像头`, true);
            return;
        }

        flatWatch.attempts++;
        flatWatch.busy = true;
        statusLine(`画面全黑 · 正在切换到 ${shortName(next.display || next.label)}`, true);
        try {
            await startCamera(next.id);
            statusLine('已切换到另一路摄像头 · 伸手试试（原来的画面全黑）', true);
        } catch (err) {
            console.warn('[tree] 自动切换摄像头失败', err);
            statusLine(cameraErrorMessage(err), true);
        } finally {
            flatWatch.busy = false;
        }
    } catch (err) {
        // 这条自动保护永远不能把手势循环带下水
        console.warn('[tree] 黑帧自检异常', err);
    }
}

let retryBound = false;

/**
 * UI 的「重试」按钮走 xmas:retry-camera：我们接了就先 preventDefault，
 * 自己重开摄像头；没人接 UI 会整页刷新兜底。这样按钮永远有反应。
 */
function installRetryListener() {
    if (retryBound) return;
    retryBound = true;
    try {
        // 照片可能由界面按钮/单击触发飞出，不经过 firePhotoBurst，
        // 这里同步一下标记，摊掌/攥拳才收得回来。
        window.addEventListener('xmas:photo-burst', () => {
            photoBurst.flying = true;
            photoBurst.returnedAt = 0;
        });
        window.addEventListener('xmas:retry-camera', (e) => {
            e.preventDefault();
            retryCamera();
        });
    } catch {
        // 加不上监听就让它走刷新兜底
    }
}

async function retryCamera() {
    setStatus('正在重新打开摄像头…', 'hint');
    cameraDead = false;
    reconnectCount = 0;
    try {
        // 还留着流就直接重连，流已经没了就按上次记住的设备重新取
        if (currentStream) await reconnectCamera();
        else await startCamera(savedCameraId());
        statusLine('摄像头已重新打开 · 伸手试试', true);
    } catch (err) {
        console.warn('[tree] 重试打开摄像头失败', err);
        disableWebcamUI(cameraErrorMessage(err));
    }
}

async function reconnectCamera() {
    // 看门狗每帧都在跑：不加锁的话两帧内就能并发发出多路 getUserMedia
    if (reconnectLock) return;
    reconnectLock = true;
    reconnectCount++;
    try {
        await startCamera(currentCameraId);
        setStatus('摄像头已重连，伸手试试');
    } catch (err) {
        console.warn('[tree] 重连摄像头失败', err);
        cameraDead = true;
        statusLine(cameraErrorMessage(err), true);
    } finally {
        reconnectLock = false;
    }
}

/** GPU 识别不出手时，换 CPU 模型再试一次。 */
async function swapToCpu() {
    cpuFallbackTried = true;
    setStatus('切换 CPU 识别中…');
    try {
        const fresh = await createLandmarker(vision_, 'CPU');
        const old = handLandmarker;
        handLandmarker = fresh;
        currentDelegate = 'CPU';
        diag.frames = 0;
        diag.detected = 0;
        diag.lastLog = 0;
        lastVideoTime = -1;
        try { old?.close?.(); } catch { /* 旧实例关不掉不影响新实例 */ }
        console.info('[tree] 已切换为手势 CPU 模式');
    } catch (err) {
        console.warn('[tree] 切换 CPU 失败', err);
    }
}

/**
 * 用「相对比例」而非绝对像素距离判定手势，
 * 这样手离摄像头远近不同也能稳定识别。
 */
function processGestures(result) {
    if (!result.landmarks?.length) {
        STATE.hand.detected = false;
        setDebug(debugLine());
        // 把「为什么没手」直接写出来：黑帧、太暗、设备可疑，几种提示各不相同。
        // 有 UI 回调时由体验设计师按 state 渲染；没有就走状态条兜底。
        const text = noHandReason();
        // 丢手时清掉模式文案的去重记录，否则重新识别到手后 UI 会永远停在 NO_HAND
        lastStatusText = '';
        if (text !== lastNoHandText) {
            lastNoHandText = text;
            // 状态要跟着亮度档走，否则黑屏时 UI 会显示「请举手」误导用户
            const st =
                gestureState.state === 'BLACK_FRAME' || gestureState.state === 'DARK'
                    ? gestureState.state
                    : 'NO_HAND';
            emitGestureState(st, text);
        }
        return;
    }
    lastNoHandText = '';

    const lm = result.landmarks[0];
    const wrist = lm[0];
    const middleMCP = lm[9];   // 中指指根

    // 以「手腕→中指指根」为基准长度，抵消远近带来的尺度差异。
    // 这道门槛必须在写 STATE.hand 之前：手太小说明人离得很远或识别不稳，
    // 此时的坐标抖得厉害，一旦写进去就会直接甩动 SCATTER 模式下的视角。
    const handSize = Math.hypot(middleMCP.x - wrist.x, middleMCP.y - wrist.y);
    if (handSize < CONFIG.gestures.minHandSize) {
        STATE.hand.detected = false;
        setDebug(debugLine(handSize));
        shipDiag({ stage: 'tiny', handSize: Number(handSize.toFixed(4)) });
        if (lastNoHandText !== '手太小') {
            lastNoHandText = '手太小';
            emitGestureState('NO_HAND', '检测到手但太小 · 靠近摄像头或把手举高');
        }
        return;
    }

    STATE.hand.detected = true;

    // 取负号做镜像：预览画面用 CSS scaleX(-1) 翻转过（照镜子的直觉），
    // 而 MediaPipe 给的是未翻转的原始坐标。不翻的话，用户看着预览里手往右移，
    // 树却往反方向转 —— 画面和操作对不上。
    STATE.hand.x = -(middleMCP.x - 0.5) * 2;
    STATE.hand.y = (middleMCP.y - 0.5) * 2;

    const tips = [lm[8], lm[12], lm[16], lm[20]];
    const avgTipDist =
        tips.reduce((sum, t) => sum + Math.hypot(t.x - wrist.x, t.y - wrist.y), 0) / tips.length;

    const extensionRatio = avgTipDist / handSize;
    const pinchRatio = Math.hypot(lm[4].x - lm[8].x, lm[4].y - lm[8].y) / handSize;

    shipDiag({
        stage: 'hand',
        handSize: Number(handSize.toFixed(4)),
        ext: Number(extensionRatio.toFixed(2)),
        pinch: Number(pinchRatio.toFixed(2)),
    });

    setDebug(
        `size ${handSize.toFixed(3)} · ext ${extensionRatio.toFixed(2)} · pinch ${pinchRatio.toFixed(2)}` +
            ` · 亮度 ${probe.mean.toFixed(0)} · ${diag.detectMs.toFixed(1)}ms`
    );

    const g = CONFIG.gestures;

    // 比值回到 1.5 倍阈值以上就算「松手了」，松过之后才允许再捏一次飞下一张。
    // 否则用户捏着不放，阈值抖动会让同一张照片被重复触发。
    if (pinchRatio > g.pinchRatio * 1.5) pinchReleased = true;

    // 先判握拳：否则大拇指贴近食指时会被误判成「捏合」
    if (extensionRatio < g.fistExtensionRatio) {
        STATE.mode = 'TREE';
        STATE.focusTarget = null;
        // 攥拳 = 聚成树，飞在外面的照片必须一起收回去
        if (photoBurst.flying) firePhotoReturn(performance.now());
        photoBurst.returnedAt = 0;
    } else if (pinchRatio < g.pinchRatio) {
        // 捏合 = 让当前这张照片旋转飞出去（动画在 photos.js）。
        // 每松一次手再捏，就前进一张：依次把下一张飞出去。
        if (pinchReleased) {
            pinchReleased = false;
            // 捏合只让照片飞出来，形态一个字节都不动：
            // 树态该合着就合着、散开态该散着就散着。
            // （旧版设 FOCUS 会散、设 TREE 会合，两个方向都被用户抓到过。）
            STATE.focusTarget = null;
            firePhotoBurst(performance.now());
        }
    } else if (extensionRatio > g.openExtensionRatio) {
        STATE.mode = 'SCATTER';
        STATE.focusTarget = null;
        // 摊掌 = 把飞出去的照片收回来；没飞出去过就什么都不做，
        // 免得用户每摊一次手都收到一个没人要的事件。
        firePhotoReturn(performance.now());
        // 散开态挥手翻页已停用：
        // 用户双手摊开来回平移旋转时，手速经常过 1.2/s 的甩手阈值，
        // 于是不停派发 photo-next/prev → 一张接一张飞出来疯狂转、还自己抽搐换图。
        // 翻页现在只留在「上一张 / 下一张」按钮和键盘 ←/→ 上，手势不再参与。
        // handlePhotoSwipe() 保留函数本体，将来要做「停留 300ms 再挥手」的动态手势可直接复用。
    }

    let modeText;
    if (STATE.mode === 'FOCUS') {
        modeText = '照片飞出去了 · 摊开手掌收回来';
    } else if (STATE.mode === 'SCATTER' && photoBurst.returnedAt) {
        modeText = '照片回来了 · 张开成星云';
    } else {
        modeText = MODE_LABEL[STATE.mode] ?? STATE.mode;
    }
    if (modeText !== lastStatusText) {
        lastStatusText = modeText;
        emitGestureState('TRACKING', modeText);
    }
}

/* ---------------- 状态文案 ---------------- */

/**
 * 手势切照片：捏合一次 = 看下一张（循环）。
 *
 * 不再随机挑：演示时随机看着像 bug，用户也没法「一张一张翻」。
 * 顺序跟 images/manifest.json 一致（particleSystem 里 PHOTO 的加入顺序），
 * 换照片重开页面即按新顺序走。返回 THREE.Mesh 或 null。
 */
function nextFocusPhoto() {
    try {
        const photos = particleSystem.filter((p) => p.type === 'PHOTO');
        STATE.focusTotal = photos.length;
        if (!photos.length) {
            STATE.focusIndex = 0;
            return null;
        }
        focusPhotoIndex = (focusPhotoIndex + 1) % photos.length;
        STATE.focusIndex = focusPhotoIndex;
        return photos[focusPhotoIndex].mesh ?? null;
    } catch (err) {
        // 选照片出错不能让手势循环停摆：这一步失败就当没聚焦
        console.warn('[tree] 切换照片失败', err);
        return null;
    }
}

/**
 * 派发一个 xmas:* 事件。跨模块只走事件总线，不直接 import 渲染模块，
 * 这样 photos.js 怎么改都不会把识别循环带崩。全程 try/catch。
 */
function dispatchTreeEvent(name, detail) {
    try {
        window.dispatchEvent(new CustomEvent(name, { detail: detail ?? {} }));
        return true;
    } catch (err) {
        console.warn('[tree] 派发事件失败', name, err);
        return false;
    }
}

/** 捏合：让当前这张照片旋转飞出去。返回是否真的派发了（冷却中返回 false）。 */
function firePhotoBurst(now) {
    try {
        if (now - photoBurst.lastBurstAt < 500) return false;
        photoBurst.lastBurstAt = now;
        photoBurst.returnedAt = 0;
        // 每捏一次前进一张：捏 → 松手 → 再捏 = 依次把下一张飞出去
        const mesh = nextFocusPhoto();
        photoBurst.flying = true;
        // 没有照片时不带 index，渲染侧按「当前张」处理
        const payload = mesh && focusPhotoIndex >= 0 ? { index: focusPhotoIndex } : {};
        dispatchTreeEvent('xmas:photo-burst', payload);
        return true;
    } catch (err) {
        console.warn('[tree] 照片飞出失败', err);
        return false;
    }
}

/** 摊掌：把飞出去的照片收回来；没飞出去过就不发事件。 */
function firePhotoReturn(now) {
    try {
        if (!photoBurst.flying) return false;
        if (now - photoBurst.lastReturnAt < 500) return false;
        photoBurst.lastReturnAt = now;
        photoBurst.flying = false;
        photoBurst.returnedAt = now;
        dispatchTreeEvent('xmas:photo-return', {});
        return true;
    } catch (err) {
        console.warn('[tree] 照片收回失败', err);
        return false;
    }
}

/**
 * 散开态左右挥手翻页（捏合已经被「飞出」占用，翻页挪到这里）。
 *
 * 用「两帧之间的位移 / 时间」估横向速度（单位：画面宽度/秒），
 * 只留上一帧的 x，够判方向也不占内存。
 * 阈值 1.2/s + 800ms 冷却：正常伸展手掌远低于它，只有甩手才过线。
 */
function handlePhotoSwipe(now) {
    try {
        const x = STATE.hand.x;
        const dt = now - swipeWatch.at;
        if (swipeWatch.at > 0 && dt > 0 && dt < 300) {
            const v = (x - swipeWatch.x) / (dt / 1000);
            if (Math.abs(v) > 1.2 && now - swipeWatch.firedAt > 800) {
                swipeWatch.firedAt = now;
                dispatchTreeEvent(v > 0 ? 'xmas:photo-next' : 'xmas:photo-prev', {});
            }
        }
        swipeWatch.x = x;
        swipeWatch.at = now;
    } catch (err) {
        console.warn('[tree] 挥手翻页失败', err);
    }
}

function debugLine(handSize) {
    const res = video?.videoWidth ? `${video.videoWidth}×${video.videoHeight}` : '0×0';
    const size = handSize == null ? '' : ` · size ${handSize.toFixed(3)}`;
    return `${res} · 亮度 ${probe.mean.toFixed(0)} · ${currentDelegate} · ${diag.detectMs.toFixed(1)}ms${size}`;
}

/** 没检测到手时，给出最可能的那一条原因（按「用户能照做」排序）。 */
function noHandReason() {
    const res = video?.videoWidth;
    if (!res) return '摄像头还没有画面 · 检查设备是否被占用';

    // 还没测到光：先说清「在测」，不要拿初值 0 诬告画面全黑
    if (!probe.measured) return `已连接 ${res}×${video.videoHeight} · 正在测光，把手举到画面中间`;

    const g = CONFIG.gestures;
    const name = currentCameraLabel || '当前摄像头';
    const suspect = SUSPECT_CAMERA.test(name) ? '（疑似红外/虚拟摄像头）' : '';
    const tips = ' 点预览右上角的下拉换一路；笔记本优先选名字不带 IR / Windows Hello 的';

    // 全黑（阈值来自 config）：不是模型的问题，是这一路摄像头根本没出可见光画面
    if (probe.mean < g.blackFrameLuma) {
        return `画面全黑${suspect}（亮度 ${probe.mean.toFixed(0)}）· 先推开摄像头前面的物理挡板/盖板，再看镜头有没有被贴纸挡住`;
    }

    // 有亮度但几乎没有变化 = 镜头盖着 / 对着一面白墙 / 红外补光的灰画面
    if (probe.contrast < 1.5) {
        return `画面几乎没有细节（对比度 ${probe.contrast.toFixed(1)}）· 检查镜头有没有被挡住或对着白墙${tips}`;
    }

    // 偏暗：手部模型在低照度下基本失效
    if (probe.mean < g.darkLuma) {
        return `画面偏暗（亮度 ${probe.mean.toFixed(0)}）· 开灯或靠近一点`;
    }

    return `未检测到手 · ${res}×${video.videoHeight} · ${currentDelegate} · 亮度 ${probe.mean.toFixed(0)} · 举起一只手，掌心朝向镜头`;
}

function shortName(name) {
    const text = String(name ?? '');
    return text.length > 18 ? `${text.slice(0, 18)}…` : text;
}
