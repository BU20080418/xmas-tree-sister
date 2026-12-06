/**
 * 渲染性能打点：只在控制台 / diag.log 输出数据，不碰画面。
 *
 * 为什么必须关掉 renderer.info.autoReset：
 * EffectComposer 的每个 pass 都会调一次 renderer.render()，而 renderer.info
 * 默认在每次 render() 开头重置。开着 autoReset 时读到的只是最后一个全屏
 * pass（1 次 drawcall、2 个三角形），真实的绘制量完全看不到。
 * 所以这里关掉自动重置，在帧首手动 reset，帧尾读总量。
 *
 * 用法：
 *   - 默认每 5 秒往控制台打一行汇总；
 *   - 加 ?perf=1 改成每 1 秒，并把同一份数据 POST 到 serve.py 的 /__diag
 *     （没有 DevTools 时也能取证）；
 *   - 按 P 随时打印一份快照。
 */
import { renderer, scene, bloomPass, setRenderPixelRatio, setBloomScale } from './scene.js';
import { CONFIG, STATE } from './config.js';
import { particleSystem, instancedMeshes, getUpdatedLastFrame } from './particle.js';

const PERF_MODE = new URLSearchParams(location.search).has('perf');
const REPORT_SECONDS = PERF_MODE ? 1 : 5;
const MAX_SAMPLES = 180;

let windowStart = 0;
let windowFrames = 0;
let lastNow = 0;
let frameTimes = [];
let costSum = { particles: 0, snow: 0 };
let costSamples = 0;

/** 渲染后端指纹。fps 只有在硬件后端 + 可见窗口下才有意义。 */
let backend = null;
/** 与 rAF 并行的墙钟计时器：用来区分「真渲染慢」和「rAF 被节流」。 */
let timerTicks = 0;
let timerHandle = null;

/* ---------------- 自适应分辨率 ---------------- */

/**
 * 为什么不在画质档位里一次性定死 pixelRatio：
 * 同一档「high」在 4K 屏的 RTX 和 1080p 的核显上是两份完全不同的负载，
 * 而用户的机器上还同时跑着 MediaPipe。唯一可靠的做法是边跑边看：
 * 连续两秒低于 46 帧就降一档像素比，稳定高于 58 帧再慢慢加回去。
 * 分辨率是线性影响填充率的，降 15% 就能救回 5–8 帧，观感损失比砍粒子小得多。
 */
const adaptive = {
    enabled: true,
    base: 1,             // 启动时的像素比，作为回升上限
    current: 1,
    lastEvalAt: 0,
    sumMs: 0,
    frames: 0,
    changes: 0,
    /** 辉光兜底：像素比到底后仍卡时累计计数，够 3 次就关掉 Bloom */
    starvedChecks: 0,
    bloomOff: false,
    bloomStep: 0,      // 辉光降级档位：0=0.5 全尺寸，1=0.32，2=0.2
    /** 开场期间冻结自适应：否则它看到帧率富余会立刻把 0.8 顶回去 */
    paused: false,
};

/** 开场期间冻结/解冻自适应分辨率（?intro 降档时用）。 */
export function setAdaptivePaused(v) {
    adaptive.paused = v;
}

/**
 * 开场期间强制降档：压到指定像素比，并同步自适应记录的当前值。
 * 直接调 setRenderPixelRatio 会让 adaptive.current 滞后，第一次评估时就判错方向。
 */
export function forceRenderPixelRatio(value) {
    adaptive.paused = true;
    adaptive.current = value;
    setRenderPixelRatio(value);
}

/** 开场结束：分辨率回到自适应基准，交还给 tickAdaptive 自己管。 */
export function restoreRenderPixelRatio() {
    adaptive.current = adaptive.base;
    setRenderPixelRatio(adaptive.base);
    adaptive.paused = false;
    adaptive.lastEvalAt = performance.now();
    adaptive.sumMs = 0;
    adaptive.frames = 0;
}

function initAdaptiveQuality() {
    try {
        // 加 ?quality 强制档位时不自动变分辨率：调参的人要的是可复现的画面
        if (new URLSearchParams(location.search).has('quality')) {
            adaptive.enabled = false;
            return;
        }
        adaptive.base = renderer.getPixelRatio();
        adaptive.current = adaptive.base;
        adaptive.lastEvalAt = performance.now();
    } catch (err) {
        adaptive.enabled = false;
    }
}

function tickAdaptive(frameMs) {
    if (!adaptive.enabled) return;
    // 开场降档期间冻结：那时分辨率是我们自己压到 0.8 的，不是渲染撑不住
    if (adaptive.paused) return;
    // 切到后台时 rAF 被压到 1Hz，平均帧时间会飙到秒级 —— 这时降分辨率是纯误伤
    if (document.visibilityState !== 'visible') {
        adaptive.frames = 0;
        adaptive.sumMs = 0;
        adaptive.lastEvalAt = performance.now();
        return;
    }

    adaptive.sumMs += frameMs;
    adaptive.frames++;

    const now = performance.now();
    if (now - adaptive.lastEvalAt < 2000 || adaptive.frames < 30) return;

    const avgMs = adaptive.sumMs / adaptive.frames;
    const fps = 1000 / Math.max(0.001, avgMs);
    adaptive.sumMs = 0;
    adaptive.frames = 0;
    adaptive.lastEvalAt = now;

    const { low, high } = CONFIG.render.adaptiveFps;
    let next = adaptive.current;

    if (fps < low) next = Math.max(CONFIG.render.minPixelRatio, adaptive.current * 0.85);
    else if (fps > high) next = Math.min(adaptive.base, adaptive.current * 1.06);

    // 兜底一级：像素比已经降到底、帧率还起不来，说明瓶颈不在填充率，
    // 而在 Bloom 那十几个全屏 pass 上。
    //
    // 这里绝不能像旧版那样 bloomPass.enabled = false —— 辉光是这套画面的暖光基调，
    // 一关整棵树立刻"变平、发蓝、像没打灯"，用户的原话就是「运行到一半，光照效果没了」。
    // 现在改成逐级降辉光的后处理分辨率（0.5 → 0.32 → 0.2），柔光始终在，
    // 只是颗粒变粗；帧率回来（>52fps）再逐级升回 0.5。
    if (bloomPass && !bloomPass.enabled) {
        bloomPass.enabled = true;   // 兼容旧版留下的关闭状态：一次性救回来
        adaptive.bloomOff = false;
    }
    if (adaptive.current <= CONFIG.render.minPixelRatio + 0.001 && fps < 30) {
        adaptive.starvedChecks++;
        if (adaptive.starvedChecks >= 3 && adaptive.bloomStep < 2) {
            adaptive.bloomStep++;
            const scales = [0.5, 0.32, 0.2];
            setBloomScale(scales[adaptive.bloomStep]);
            adaptive.starvedChecks = 0;
            console.warn(
                `[perf] 像素比已到底仍只有 ${fps.toFixed(1)}fps，辉光降到 ${scales[adaptive.bloomStep]} 分辨率（不关辉光）`
            );
        }
    } else if (fps >= 52) {
        adaptive.starvedChecks = 0;
        if (adaptive.bloomStep > 0) {
            adaptive.bloomStep--;
            const scales = [0.5, 0.32, 0.2];
            setBloomScale(scales[adaptive.bloomStep]);
            console.info(`[perf] 帧率回到 ${fps.toFixed(1)}fps，辉光恢复到 ${scales[adaptive.bloomStep]}`);
        }
    }

    if (Math.abs(next - adaptive.current) < 0.02) return;

    adaptive.current = next;
    adaptive.changes++;
    setRenderPixelRatio(next);
    console.info(
        `[perf] 自适应分辨率 → ${next.toFixed(2)}（实测 ${fps.toFixed(1)}fps，第 ${adaptive.changes} 次调整）`
    );
}

export function initPerf() {
    try {
        renderer.info.autoReset = false;
        lastNow = performance.now();
        windowStart = lastNow;
        backend = detectBackend();

        // 每 100ms 一次。后台标签页里浏览器会把 setInterval 压到 1Hz，
        // 而 rAF 会被压得更狠 —— 两个数字一起看就知道 fps 是不是被节流出来的。
        timerHandle = setInterval(() => { timerTicks++; }, 100);

        window.addEventListener('keydown', (e) => {
            if (e.key.toLowerCase() !== 'p') return;
            if (e.metaKey || e.ctrlKey || e.altKey) return;
            if (e.target instanceof HTMLInputElement) return;
            printReport('手动', true);
        });

        initAdaptiveQuality();

        console.info(
            `[perf] 渲染后端 ${JSON.stringify(backend)} · 可见性 ${document.visibilityState} · 焦点 ${document.hasFocus()}`
        );
        console.info(
            `[perf] 打点已启用（${PERF_MODE ? '每秒输出 + 写入 diag.log' : '每 5 秒输出'}，按 P 打印快照）`
        );
    } catch (err) {
        console.warn('[perf] 初始化失败', err);
    }
}

/** 读取 WebGL 真实后端。llvmpipe / SwiftShader / Basic Render = 软件渲染。 */
function detectBackend() {
    try {
        const gl = renderer.getContext();
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        return {
            vendor: gl.getParameter(gl.VENDOR),
            renderer: gl.getParameter(gl.RENDERER),
            unmaskedVendor: ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : null,
            unmaskedRenderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : null,
            hardware: ext
                ? !/swiftshader|llvmpipe|software|basic render/i.test(
                      String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL))
                  )
                : null,
        };
    } catch (err) {
        return { error: String(err) };
    }
}

/** 帧首调用：手动清零，让整帧所有 pass 的绘制量累加在一起。 */
export function beginFrame() {
    try {
        renderer.info.reset();
    } catch (err) {
        // 打点本身不能把渲染循环弄挂
    }
}

/**
 * 帧尾调用。
 * @param {{particles:number, snow:number}} cost 本帧 JS 耗时（毫秒）
 */
export function recordFrame(cost) {
    const now = performance.now();
    const frameMs = now - lastNow;
    lastNow = now;

    windowFrames++;
    frameTimes.push(frameMs);
    if (frameTimes.length > MAX_SAMPLES) frameTimes.shift();

    costSum.particles += cost.particles;
    costSum.snow += cost.snow;
    costSamples++;

    tickAdaptive(frameMs);

    if (now - windowStart < REPORT_SECONDS * 1000) return;
    printReport('自动', false);
    windowStart = now;
    windowFrames = 0;
    timerTicks = 0;
}

function printReport(reason, forcePost) {
    try {
        const elapsed = Math.max(0.001, (performance.now() - windowStart) / 1000);
        const fps = windowFrames / elapsed;
        const avgParticles = costSum.particles / Math.max(1, costSamples);
        const avgSnow = costSum.snow / Math.max(1, costSamples);
        const frameAvg = frameTimes.length
            ? frameTimes.reduce((a, b) => a + b, 0) / frameTimes.length
            : 0;
        const report = collect({
            fps,
            frameAvg,
            avgParticles,
            avgSnow,
            timerPerSec: timerTicks / elapsed,
        });

        console.log(
            `%c[perf ${reason}] fps ${fps.toFixed(1)} | 帧 ${frameAvg.toFixed(1)}ms | ` +
            `drawcall ${report.calls} | 三角 ${fmt(report.triangles)} | 点 ${fmt(report.points)} | ` +
            `几何 ${report.geometries} 纹理 ${report.textures} 程序 ${report.programs} | ` +
            `粒子 ${report.particleTotal}(${report.particleDetail}) | ` +
            `本帧更新 ${report.updatedLastFrame} | ` +
            `GPU 缓冲≈${report.bufferMB.toFixed(2)}MB 纹理≈${report.textureMB.toFixed(2)}MB | ` +
            `JS 粒子 ${avgParticles.toFixed(2)}ms 雪 ${avgSnow.toFixed(2)}ms | ` +
            `rAF ${fps.toFixed(1)}/s vs 计时器 ${report.timerPerSec.toFixed(1)}/s | ` +
            `${report.visibility} focus=${report.focused} hw=${report.backend?.hardware}`,
            'color:#7fd1ff'
        );
        console.table(report.byType);

        if (PERF_MODE || forcePost) postReport(reason, report);
    } catch (err) {
        console.warn('[perf] 报告失败', err);
    }
}

function collect(extra = {}) {
    const info = renderer.info;
    const byType = {};
    for (const p of particleSystem) byType[p.type] = (byType[p.type] || 0) + 1;

    const buffers = estimateBuffers();
    const textures = estimateTextures();
    const size = renderer.domElement;

    return {
        calls: info.render.calls,
        triangles: info.render.triangles,
        points: info.render.points,
        lines: info.render.lines,
        geometries: info.memory.geometries,
        textures: info.memory.textures,
        programs: info.programs ? info.programs.length : 0,
        ...extra,
        particleTotal: particleSystem.length,
        updatedLastFrame: getUpdatedLastFrame(),
        byType,
        particleDetail: Object.entries(byType).map(([k, v]) => `${k}${v}`).join('/'),
        bufferBytes: buffers.bytes,
        bufferMB: buffers.bytes / 1048576,
        textureBytes: textures.bytes,
        textureMB: textures.bytes / 1048576,
        quality: CONFIG.activeQuality || '?',
        mode: STATE.mode,
        canvas: `${size.width}x${size.height}@${renderer.getPixelRatio()}`,
        instancedMeshes: instancedMeshes.length,
        backend,
        visibility: document.visibilityState,
        focused: document.hasFocus(),
    };
}

/**
 * 估算 GPU 缓冲区字节数：几何属性 + 实例矩阵 + 索引。
 * 浏览器不暴露真实显存占用，这个数字是可复现的下限，用来对比改动前后。
 */
function estimateBuffers() {
    let bytes = 0;
    const seen = new Set();

    const addGeo = (g) => {
        if (!g || !g.uuid || seen.has(g.uuid)) return;
        seen.add(g.uuid);
        for (const name of Object.keys(g.attributes)) {
            const attr = g.attributes[name];
            if (attr && attr.array) bytes += attr.array.byteLength;
        }
        if (g.index && g.index.array) bytes += g.index.array.byteLength;
    };

    for (const m of instancedMeshes) {
        addGeo(m.geometry);
        bytes += m.count * 16 * 4; // instanceMatrix：每实例 16 个 float
    }

    if (scene) {
        scene.traverse((o) => {
            if (o.isPoints || o.isMesh) addGeo(o.geometry);
        });
    }

    // 照片的几何挂在 Group 的子 Mesh 上，单独遍历一次（去重靠 uuid）
    for (const p of particleSystem) {
        if (p.mesh && p.mesh.isGroup) {
            p.mesh.traverse((c) => { if (c.isMesh) addGeo(c.geometry); });
        }
    }

    return { bytes };
}

/** 估算纹理像素占用（RGBA8，未计 mipmap，属于下限）。 */
function estimateTextures() {
    let bytes = 0;
    const seen = new Set();

    const addTex = (t) => {
        if (!t || !t.image || seen.has(t.uuid)) return;
        seen.add(t.uuid);
        const w = t.image.width || t.image.videoWidth || 0;
        const h = t.image.height || t.image.videoHeight || 0;
        bytes += w * h * 4;
    };

    if (scene) {
        scene.traverse((o) => {
            const mats = Array.isArray(o.material) ? o.material : (o.material ? [o.material] : []);
            for (const m of mats) addTex(m.map);
        });
        addTex(scene.environment);
    }

    return { bytes };
}

function fmt(n) {
    if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
    if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
    return String(n);
}

/** 写进 diag.log，路径是本项目的临时取证文件，随服务端一起被 .gitignore 忽略。 */
function postReport(reason, report) {
    try {
        const body = '[perf] ' + JSON.stringify({ reason, ...report });
        fetch('/__diag', { method: 'POST', body, keepalive: true }).catch(() => {});
    } catch (err) {
        // 没有 serve.py（file:// 打开）时 fetch 会失败，忽略
    }
}
