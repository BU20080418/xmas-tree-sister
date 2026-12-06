/**
 * 入口：按顺序搭好场景，先跑起渲染循环，再去后台加载手势模型。
 */
import { CONFIG, STATE, applyQuality } from './config.js';
import { initScene, composer, controls, camera, mainGroup, clock, CAMERA_DISTANCE, renderer, scene, bloomPass } from './scene.js';
import {
    createTree, createDust, createGarland, updateStar, updateGarland,
    setGarlandReveal, setStarReveal, setIntroBloom, setTreeDensity,
} from './tree.js';
import { createSnow, updateSnow, setSnowOpacity } from './snow.js';
import { initPhotos, loadInitialPhotos, updatePhotoFrames, warmupPhotoMaterials } from './photos.js';
import { updateParticles, updateIntroParticles } from './particle.js';
import { initGestures } from './gestures.js';
import { initUI, hideLoader, setStatus } from './ui.js';
import { initDemo, isDemoMode, updateDemo } from './demo.js';
import { particleSystem } from './particle.js';
import { initPerf, beginFrame, recordFrame, forceRenderPixelRatio, restoreRenderPixelRatio } from './perf.js';
import { autoPlayMusic } from './audio.js';
// 单击照片不再弹网页大图：ui.js 射线捡起后派发 xmas:photo-burst，照片旋转飞出到镜头正中。
// js/photo-view.js 是旧的大图弹层实现，已停用且不打包（会和 3D 飞出路径抢同一个 pointerup）。

/** 帧率上限，0 = 跟随显示器。取值来自 URL：?fps=60 / ?fps=0 */
const maxFps = (() => {
    const raw = new URLSearchParams(location.search).get('fps');
    if (raw === null) return CONFIG.render.maxFps || 0;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : 0;
})();
let lastRenderAt = 0;

/* ================= 出场动画（3.2 秒编排） ================= */

/**
 * 开场开关：默认播。?intro=0 直接跳到结束（自动化验收用，免得截图都要等 3 秒），
 * ?intro=1 强制播（手机省电策略偶尔会压帧，用这个复现）。
 */
const INTRO_ENABLED = new URLSearchParams(location.search).get('intro') !== '0';

// 预热时机：默认在开场前（loader 转圈时把 program / FBO 建掉）。
// ?warm=late 改成开场结束后再预热，用来对比「开场前白等」和「树亮起时卡一下」哪个更值。
const WARM_LATE = new URLSearchParams(location.search).get('warm') === 'late';

/**
 * 开场的相机起点。
 *
 * 默认视距是 CONFIG.camera.z = 50（整棵树刚好入画）。开场从 68 起步，
 * 也就是比默认更远 —— 先给观众一整片星空和远处那团打旋的金色噪点，
 * 再用 0.4 秒推进到 50，让树的轮廓在推镜中"长满"画幅。
 * 反过来（从 40 往 50 拉）也能走，但那是"后退"，观众会先看到一棵巨大的
 * 半成品树再看着它缩小，观感是解构而不是揭示。
 */
const INTRO_CAM_Z = 68;
const INTRO_CAM_Y = 6.0;     // 开场视点略高，落定时降到 0.6，读成"低头看树 → 平视"
const INTRO_DURATION = 3.2;

/**
 * 开场降档的两个旋钮（只在 INTRO_ENABLED 时生效）。
 *
 * INTRO_DENSITY：装饰物只画 29%（2400 → 700）—— 用的是 InstancedMesh.count，
 *   容量还是按满配分配的，所以不省首帧上传，省的是开场的绘制量。
 * INTRO_PIXEL_RATIO：填充率降 36%，同时让预热在更小的 FBO 上完成（这一步才省首帧）。
 */
const INTRO_DENSITY = 0.29;
// 开场压到 0.8：实测 0.7 并没有更好（相对 base 只降 26%，0.8 能降 38%），
// 那两帧的瓶颈是首次分配而不是填充率，压太低只是更糊。
const INTRO_PIXEL_RATIO = 0.8;

/** 开场前留给 ui.js 决定「弹不弹引导卡」的时间（毫秒）。 */
const INTRO_ARM_MS = 900;

/* ================= 开场启动门 ================= */

/**
 * 起表条件：连续 3 帧 dt < 28ms（≈35fps 以上）。
 *
 * 为什么不是"第一帧之后就开始"：第一帧要编译 45 个 drawcall 的着色器、上传
 * 10 张 1400px 纹理、分配 Bloom 各级 render target，本机实测 0.6–1.5 秒。
 * 那一帧被算进 3.2 秒里，演出直接从三分之一处开头，弱机上干脆跳完。
 * 为什么不是"等固定 500ms"：机器之间差两倍，快机白等、慢机不够。
 * 连续 3 帧是"已经稳了"的最小证据，一帧尖峰（GC、纹理上传）不会误判。
 */
const GATE_FRAMES = 3;
const GATE_DT_MS = 28;

/** 兜底：1200ms 还等不到就强制开播，避免省电模式 / 后台标签页永远不开场。 */
const GATE_TIMEOUT_MS = 1200;

const introGate = { good: 0, dts: [], readyAt: 0 };

/**
 * 开场启动打点。
 * 浏览器不能写文件，改成在起表 / 跳过时发一条 `[intro-timing] <json>` 的
 * console.info，由 _diag 里的 CDP 脚本原样落到 _diag/intro_timing.log。
 */
const introTimingLog = [];

function recordIntroTiming(tag, ms, extra = null) {
    const row = { t: Math.round(performance.now()), tag, ms: Math.round(ms) };
    if (extra) Object.assign(row, extra);
    introTimingLog.push(row);
    return row;
}

function flushIntroTiming(forced) {
    try {
        console.info('[intro-timing] ' + JSON.stringify({ forced: !!forced, rows: introTimingLog }));
    } catch {
        /* 打点失败不影响渲染 */
    }
}

/**
 * 渲染预热：把着色器编译 + 后处理链首渲从"开场第一帧"挪到"开场之前"。
 *
 * 实测分成两块：`场景首帧`（实例网格的 VAO / buffer 首次分配，450~570ms）
 * 和 `后处理首渲`（Bloom 5 级 mip 的 FBO 首次分配，320~360ms）。
 * 之前一直把它们算在一起，才以为"后处理要 1.4 秒"——其实是场景首帧占了大头。
 *
 * 两块必须一口气跑完（见下面 warmupRenderer 的注释，拆两帧反而翻倍）。
 */
const warmup = { t0: 0, compile: 0, scene: 0, composer: 0, material: 0 };

/**
 * 预热必须同步一口气跑完，不能拆到两帧。
 *
 * 试过中间隔一帧（让 loader 多转一下）：后处理首渲从 330ms 涨到 1180ms，
 * 单帧 max 反而从 1 秒回到 2.5 秒 —— 中间那帧之后 GPU 上下文像是被挂起了，
 * FBO 分配要重新走一遍慢路径。所以这里保持同步执行，只在日志里分段计时。
 */
function warmupRenderer() {
    try {
        // 方案 B 时才需要在这里把 Bloom 打开：开场期间它被关着，第一次真渲染就是这里。
        if (WARM_LATE && bloomPass) bloomPass.enabled = true;

        warmup.t0 = performance.now();

        const tCompile = performance.now();
        renderer.compile(scene, camera);
        warmup.compile = performance.now() - tCompile;

        // 把"场景自己首帧"单独量出来：实例网格的 VAO / buffer 首次分配都在这一步，
        // 它是 1 秒里最大的那一块，不拆开就会误判成"后处理太贵"。
        const tScene = performance.now();
        renderer.render(scene, camera);
        warmup.scene = performance.now() - tScene;

        const tComposer = performance.now();
        composer.render();
        warmup.composer = performance.now() - tComposer;

        const tMat = performance.now();
        warmupPhotoMaterials();
        warmup.material = performance.now() - tMat;

        const total = performance.now() - warmup.t0;
        recordIntroTiming('warmup', total, {
            compile: Math.round(warmup.compile),
            scene: Math.round(warmup.scene),
            composer: Math.round(warmup.composer),
            material: Math.round(warmup.material),
            // setupPostProcessing 里那趟 64×64 预热的耗时，用来判断 shader 有没有被缓存住
            pretouch: CONFIG.render.warmupComposerMs || 0,
        });
        console.info(`[intro] 预热 ${total.toFixed(0)}ms：编译 ${warmup.compile.toFixed(0)} / 场景首帧 ${warmup.scene.toFixed(0)} / 后处理首渲 ${warmup.composer.toFixed(0)} / 照片材质 ${warmup.material.toFixed(0)}（小尺寸预热 ${CONFIG.render.warmupComposerMs || 0}ms）`);
    } catch (err) {
        console.warn('[tree] 渲染预热失败，忽略：', err);
    }
}

const intro = { startAt: 0, armAt: 0, done: !INTRO_ENABLED };
const introMarks = new Set();

/** 各阶段只打一次时间戳（Chief 要的是 performance.now 的绝对时刻）。 */
function markOnce(key, label) {
    if (introMarks.has(key)) return;
    introMarks.add(key);
    console.info(`[intro] ${label} @ ${performance.now().toFixed(0)}ms`);
}

function boot() {
    const tier = applyQuality();
    console.info(
        `[tree] 画质档位：${tier}（装饰物 ${CONFIG.particles.count} / 金尘 ${CONFIG.particles.dustCount} / 雪花 ${CONFIG.particles.snowCount}）` +
        ' · 可用 ?quality=high|medium|low 强制指定'
    );

    // 要在 initUI 之前确定，否则首次引导会盖在演示画面上
    initDemo(pickRandomPhoto);

    initScene();
    initPerf();

    // 方案 B：开场期间先不跑 Bloom，让开场 3.2 秒只付「基础渲染」的钱，
    // Bloom 的 5 级 mip 留到 warmupRenderer() 里一次性建（?warm=late）。
    if (WARM_LATE && bloomPass) bloomPass.enabled = false;

    // 开场降档：像素比压到 0.8（填充率降 36%），预热也跟着在更小的 FBO 上做。
    // 必须放在 initPerf() 之后 —— adaptive.base 要记真实分辨率，不能记成 0.8。
    if (INTRO_ENABLED) forceRenderPixelRatio(INTRO_PIXEL_RATIO);

    // 开场：先把相机摆到远处，并锁住轨道控制，避免用户一开始就把视点拖走。
    // 这里必须在 createTree 之前设置 —— 粒子在构造时就按"树在原点"算好了
    // 汇聚起点，相机晚一帧到位，第一帧就会闪一下默认视距。
    if (INTRO_ENABLED) {
        camera.position.set(0, INTRO_CAM_Y, INTRO_CAM_Z);
        camera.lookAt(0, 3.05, 0);
        controls.enabled = false;
        armIntroSkip();
    }

    createTree();

    // 光效自检：辉光被人为关掉（旧版自适应兜底、扩展、上下文丢失残留）时抢回来。
    // 用户对这套画面的第一印象就是"暖光"，它不能静默消失。
    setInterval(() => {
        if (bloomPass && !bloomPass.enabled) {
            bloomPass.enabled = true;
            console.warn('[tree] 检测到辉光被关闭，已自动恢复');
        }
    }, 5000);
    // 容量按满配建好了，这里只把绘制数量降到开场密度（不动 buffer，见 setTreeDensity）
    if (INTRO_ENABLED) setTreeDensity(INTRO_DENSITY);
    createDust();
    createSnow();
    initPhotos();
    createGarland();

    // 开场首帧就摆到「远处的球壳」上。否则第一帧所有实例都还挤在原点，
    // 会先闪一团亮球再散开 —— 等于把开场动画的第一个镜头毁了。
    if (INTRO_ENABLED) updateIntroParticles(0, 0, 0);

    // 预热放在这里：树/金尘/雪/灯串都已入场景，照片还没开始加载。
    // 用户反馈的"打开一瞬间卡"有一半就是这一帧 —— 着色器编译 + 后处理链首渲。
    // 但预热是同步的（本机实测 665ms，其中后处理首渲 649ms），直接跑会让用户
    // 对着白屏干等；所以先让浏览器把 loader / 标题卡真正画出来，再开始预热。
    // rAF 负责"这一帧的样式已经交给合成器"，setTimeout 让出主线程让 paint 落地。

    initUI();

    // 右下角「暂停旋转」：按钮只派发事件，改状态的逻辑留在这里，
    // 免得 UI 直接动 STATE 和渲染线程抢同一份旋转量。
    // DOM 层（标题卡的「点击跳过」）派发这个事件，走与键盘/点击同一条收尾路径
    window.addEventListener('xmas:intro-skip', () => {
        if (intro.done || !intro.startAt) return;
        intro.startAt = performance.now() - INTRO_DURATION * 1000 - 1;
        recordIntroTiming('skip-card', 0);
        console.info('[intro] 由标题卡跳过');
    });

    window.addEventListener('xmas:toggle-rotation', () => {
        STATE.autoRotate = !STATE.autoRotate;
        window.dispatchEvent(new CustomEvent('xmas:rotation-state', { detail: { on: STATE.autoRotate } }));
    });
    // initPhotoView();  // 停用重复实现，见上方注释

    // 关键：先让画面动起来再做别的。
    // 旧版本要 await 完 MediaPipe 才调 animate()，模型下载失败就是一片永久黑屏。
    // 现在多一层：等 loader 先上屏 → 预热（同步 950ms 左右）→ 再进渲染循环。
    // 顺序反了的话，用户看到的是"白屏 1 秒"，而不是"转圈的 loader 1 秒"。
    // 80ms 是给浏览器留的绘制窗口：rAF 回调后立刻 setTimeout(0)，任务会插在
    // paint 之前，loader 照样白屏 —— 必须让出一整帧再动手。
    requestAnimationFrame(() => {
        setTimeout(() => {
            if (WARM_LATE) {
                // 方案 B：开场期间不预热，开场结束后再做
                startBootAfterWarmup();
            } else {
                // 默认：loader 显示期间一次性预热（拆两帧反而更慢，见 warmupRenderer 注释）
                warmupRenderer();
                startBootAfterWarmup();
            }
        }, 80);
    });
}

/** 预热之后才真正开始渲染循环 —— 两边（默认 / 方案 B）共用。 */
function startBootAfterWarmup() {
    animate();
    hideLoader();

    loadInitialPhotos();

    if (isDemoMode()) return;

    setStatus('正在加载手势模型…');
    initGestures().then((ok) => {
        if (ok) return;
        console.info('[tree] 手势不可用，可用鼠标拖拽旋转、滚轮缩放，T / S 切换形态');
    });
}

/** 随机挑一张照片作为 FOCUS 目标。 */
function pickRandomPhoto() {
    const photos = particleSystem.filter((p) => p.type === 'PHOTO');
    return photos.length ? photos[Math.floor(Math.random() * photos.length)].mesh : null;
}

let firstFrameAt = 0;

function animate() {
    requestAnimationFrame(animate);

    // 第一帧到达时刻：改前改后的卡顿对比就靠这个数和下面的 rAF p50/p95/max
    if (!firstFrameAt) {
        firstFrameAt = performance.now();
        recordIntroTiming('first-frame', firstFrameAt);
    }

    // 帧率上限：0（默认）时完全不介入，跟随显示器刷新率。
    // 想锁 60 可以加 ?fps=60；这里不做时间累加，是因为高刷屏上硬锁
    // 只能靠"每 N 帧渲染一次"，平均帧率会落在 48/72 这种半拍上，比不锁更抖。
    if (maxFps > 0) {
        const now = performance.now();
        if (now - lastRenderAt < 1000 / maxFps - 1) return;
        lastRenderAt = now;
    }

    const dt = Math.min(clock.getDelta(), 0.1); // 切回标签页时 dt 会很大，钳一下防止粒子瞬移

    let particleMs = 0;
    let snowMs = 0;

    if (!intro.done) {
        const stats = updateIntro(dt);
        particleMs = stats.particleMs;
        snowMs = stats.snowMs;
    } else {
        updateDemo(dt, pickRandomPhoto);
        updateRotation(dt);

        // 必须在 updateParticles 之前刷新：FOCUS 模式要把世界坐标换算回 mainGroup
        // 的局部坐标，而 matrixWorld 默认要等到 render() 才更新 —— 那样用的就是上一帧
        // 的朝向，被选中的照片在树旋转时会跟着飘而不是钉在镜头前。
        mainGroup.updateMatrixWorld(true);

        const particleStart = performance.now();
        updateParticles(dt, STATE.mode, STATE.focusTarget);
        particleMs = performance.now() - particleStart;

        const snowStart = performance.now();
        updateSnow(dt);
        snowMs = performance.now() - snowStart;

        updateStar();
        updateGarland();
        updatePhotoFrames();
        // updatePhotoView();

        controls.update();
    }

    // 手动 reset + 帧尾读总量：否则 renderer.info 只反映最后一个后处理 pass
    beginFrame();
    composer.render();
    recordFrame({ particles: particleMs, snow: snowMs });
}

/* ================= 出场动画状态机 ================= */

/**
 * 开场 3.2 秒的时间轴（秒）：
 *
 *   0.00–0.40  相机从 (0,6,68) 推进到 (0,2,50)
 *   0.40–2.20  粒子从远处球壳螺旋汇聚成树（easeOutCubic + 剩余漩涡角）
 *   1.70–2.60  树身自下而上「点亮」（按粒子高度错开，带 30% 过冲）
 *   2.20–2.60  灯串按参数 t 依次亮起（drawRange 从底往上放）
 *   2.40–3.20  顶星 0 → 1.2 → 1；同时 Bloom 1.6 → 1.0 收束
 *   2.20–3.00  雪从 0.3 恢复到 0.8
 *   3.20       dispatch xmas:intro-done（HUD 靠这个时间点淡入）
 *
 * 全部是"进度 → 绝对状态"的纯函数，不依赖帧率、不做增量积分；
 * 中途掉帧最多是动画变短，不会出现粒子落后再猛追的抽搐。
 */
/** 缓存的引导层句柄（initUI 之后才存在，所以第一次用时再取）。 */
let guideEl = null;

/** 引导卡片这次加载中出现过没有。出现过就必须等它关掉再开播。 */
let guideSeen = false;

/** 引导卡片是否还盖在画面上（顺带记下它出现过）。 */
function guideOpen() {
    if (!guideEl) guideEl = document.getElementById('onboarding');
    if (!guideEl) return false;
    if (!guideEl.hidden) guideSeen = true;
    return !guideEl.hidden;
}

/**
 * 开场播放中一次点击 / 一次按键直接跳到结尾（用户要「可跳过」）。
 * 直接改起始时间比另设 skip 标志干净：下一帧的 t 越界，收尾分支自然会跑一遍，
 * 相机位置、辉光、雪量、星芒全都走同一条收尾路径，不会留下半播放的中间态。
 */
let skipHandler = null;

function armIntroSkip() {
    if (skipHandler) return;
    skipHandler = () => {
        if (intro.done || !intro.startAt) return;
        intro.startAt = performance.now() - INTRO_DURATION * 1000 - 1;
        recordIntroTiming('skip-manual', 0);
        console.info('[intro] 手动跳过');
    };
    window.addEventListener('keydown', skipHandler);
    window.addEventListener('pointerdown', skipHandler, { passive: true });
}

function disarmIntroSkip() {
    if (!skipHandler) return;
    window.removeEventListener('keydown', skipHandler);
    window.removeEventListener('pointerdown', skipHandler);
    skipHandler = null;
}

/**
 * 把开场冻在原地：粒子留在球壳上缓慢自转，画面是「夜空 + 星点」，
 * 正好给引导卡当背景，也不会让 3.2 秒演出躲在遮罩后面白跑一遍。
 * 冻结期间不记 startAt —— 否则用户看完引导回来，开场直接从 3.2 秒处开头一步跳到结尾。
 */
function freezeIntro(dt) {
    intro.startAt = 0;
    updateIntroParticles(dt, 0, 0);
    updateSnow(dt);
    updateStar();
    updateGarland();
    return { particleMs: 0, snowMs: 0 };
}

function updateIntro(dt) {
    if (!intro.armAt) intro.armAt = performance.now();

    // 两道冻结：①开机 900ms 内 ui.js 还没决定要不要弹引导卡（实测页面 191ms 就跑进来，
    // 引导卡 1.1 秒后才弹）；②引导卡已经弹出来还没被关掉。
    const decidingGuide = !guideSeen && performance.now() - intro.armAt < INTRO_ARM_MS;
    if (decidingGuide || guideOpen()) return freezeIntro(dt);

    // 启动门：连续 3 帧 dt < 28ms 才真正起表（见 GATE_* 常量的注释）。
    // 首帧的着色器编译、纹理上传、Bloom render target 分配全部落在门内，
    // 不会再被算进 3.2 秒的编排出。
    if (!intro.startAt) {
        const dtMs = dt * 1000;
        introGate.dts.push(Math.round(dtMs));
        if (introGate.dts.length > 24) introGate.dts.shift();
        if (dtMs < GATE_DT_MS) introGate.good++;
        else introGate.good = 0;

        // 兜底计时不能从 armAt（第一帧）算：用户可能盯着引导卡看 10 秒，
        // 一关掉就立刻被判"超时强制开播"，等于启动门在有人看卡片时永远不生效。
        // 真正的起点是"冻结解除、可以开播"的第一帧。
        if (!introGate.readyAt) introGate.readyAt = performance.now();
        const waited = performance.now() - introGate.readyAt;
        const recent = introGate.dts.slice(-8).join('/');

        if (introGate.good >= GATE_FRAMES) {
            intro.startAt = performance.now();
            recordIntroTiming('gate-pass', waited, { dts: recent });
            flushIntroTiming(false);
            console.info(`[intro] 开场 @ ${intro.startAt.toFixed(0)}ms（启动门：连续 ${GATE_FRAMES} 帧 < ${GATE_DT_MS}ms，最近 dt ${recent}ms）`);
        } else if (waited > GATE_TIMEOUT_MS) {
            intro.startAt = performance.now();
            recordIntroTiming('gate-timeout', waited, { dts: recent });
            flushIntroTiming(true);
            console.warn(`[intro] 开场 @ ${intro.startAt.toFixed(0)}ms（启动门兜底 ${GATE_TIMEOUT_MS}ms 到达：最近 dt ${recent}ms）`);
        } else {
            // 等门期间不黑屏：粒子留在球壳上缓慢自转，正好当"冰点帧"的过渡画面
            return freezeIntro(dt);
        }
    }

    // 用墙钟而不是累加 dt：dt 被 Math.min(..., 0.1) 钳过，掉到 5fps 的机器上
    // 累加会让 3.2 秒的编排走成 6 秒，HUD 的淡入时间点跟着一起漂。
    // 开场是一次性演出，宁可掉帧也要在 3.2 秒准时结束。
    const t = (performance.now() - intro.startAt) / 1000;

    // 开场期间强制树形、清掉聚焦目标：手势和演示都被挡住，避免抢镜
    STATE.mode = 'TREE';
    STATE.focusTarget = null;

    // —— 相机推进 ——
    const camP = Math.min(1, t / 0.4);
    const camE = 1 - Math.pow(1 - camP, 3);           // easeOutCubic
    camera.position.z = INTRO_CAM_Z + (CAMERA_DISTANCE - INTRO_CAM_Z) * camE;
    camera.position.y = INTRO_CAM_Y + (3.05 - INTRO_CAM_Y) * camE;
    camera.lookAt(0, 3.05, 0);
    if (camP >= 1) markOnce('cam', `相机落定 z=${CAMERA_DISTANCE}`);

    // —— 粒子汇聚 + 点亮 ——
    const gather = clamp01((t - 0.4) / 1.8);
    const light = clamp01((t - 1.7) / 0.9);
    const particleStart = performance.now();
    updateIntroParticles(dt, gather, light);
    const particleMs = performance.now() - particleStart;
    if (gather >= 1) markOnce('gather', '汇聚完成');
    if (light >= 1) markOnce('light', '树身点亮');

    // —— 灯串依次亮起 ——
    setGarlandReveal(clamp01((t - 2.2) / 0.4));
    if (t >= 2.6) markOnce('garland', '灯串全亮');

    // —— 顶星：0 → 1.2 → 1 ——
    const starP = clamp01((t - 2.4) / 0.45);
    const starEase = 1 - Math.pow(1 - starP, 3);
    const settle = clamp01((t - 2.85) / 0.35);
    setStarReveal(starEase * 1.2 - 0.2 * settle);

    // —— Bloom 收束 1.6 → 1.0 ——
    setIntroBloom(1.6 - 0.6 * clamp01((t - 2.0) / 1.0));

    // —— 雪：开场压到 0.3，2.2s 之后再放回来 ——
    setSnowOpacity(t < 2.2 ? 0.3 : 0.3 + 0.5 * clamp01((t - 2.2) / 0.8));

    const snowStart = performance.now();
    updateSnow(dt);
    const snowMs = performance.now() - snowStart;

    updateStar();
    updateGarland();

    if (t >= INTRO_DURATION) {
        intro.done = true;
        controls.enabled = true;          // 交还轨道控制
        setGarlandReveal(1);
        setStarReveal(1);
        setIntroBloom(1);
        setSnowOpacity(0.8);

        // 切回满配 + 恢复分辨率。这一下要改 2400 个实例的绘制数量和整套 FBO 尺寸，
        // 是开场结束后唯一可能再卡一帧的地方，所以必须单独计时。
        const tSwitch = performance.now();
        setTreeDensity(1);
        restoreRenderPixelRatio();
        const switchMs = performance.now() - tSwitch;
        recordIntroTiming('density-switch', switchMs);
        console.info(`[intro] 切回满配 ${switchMs.toFixed(0)}ms`);

        // 方案 B（?warm=late）：预热推迟到开场结束，开场 3.2 秒全程不被打断。
        // 用 setTimeout 而不是当场调用，避免把「树刚亮起」这一帧本身拉长。
        if (WARM_LATE) {
            setTimeout(() => {
                warmupRenderer();
            }, 120);
        }
        markOnce('done', '出场动画完成');
        disarmIntroSkip();
        recordIntroTiming('intro-done', performance.now() - intro.startAt);
        flushIntroTiming(false);
        // 体验设计师靠这个事件淡入 HUD，时间点必须是 3.2s 这一刻
        window.dispatchEvent(new CustomEvent('xmas:intro-done'));
        // 开场演完就放音乐（被浏览器拦则等用户第一次点击再补）
        autoPlayMusic();
    }

    return { particleMs, snowMs };
}

/** 就地为开场动画写的 clamp：避免为了一个函数每次 new 一个临时向量/数组。 */
function clamp01(v) {
    return v < 0 ? 0 : v > 1 ? 1 : v;
}

/** 手势散开时由手的位置驱动旋转，否则缓慢自转。 */
function updateRotation(dt) {
    if (STATE.mode === 'SCATTER' && STATE.hand.detected) {
        const targetY = STATE.hand.x * Math.PI * 0.9;
        const targetX = STATE.hand.y * Math.PI * 0.25;
        STATE.rotation.y += (targetY - STATE.rotation.y) * 3.0 * dt;
        STATE.rotation.x += (targetX - STATE.rotation.x) * 3.0 * dt;
    } else if (!STATE.userControllingCamera && STATE.autoRotate) {
        const spin = STATE.mode === 'TREE' ? 0.3 : 0.1;
        STATE.rotation.y += spin * dt;
        if (STATE.mode === 'TREE') {
            STATE.rotation.x += (0 - STATE.rotation.x) * 2.0 * dt;
        }
    }

    mainGroup.rotation.y = STATE.rotation.y;
    mainGroup.rotation.x = STATE.rotation.x;
}

boot();
