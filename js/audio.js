/**
 * 背景音乐：《Merry Christmas Mr. Lawrence》
 *
 * 三个硬性要求（用户提的，别改）：
 *   1. 暂停之后再播，必须从暂停的位置继续，不能从头放 —— 所以全程只建一个
 *      Audio 对象，靠它自己的 currentTime 记住位置，任何地方都不许重设
 *      currentTime，也不许为了「重载」而 new Audio()；
 *   2. 音源按 mp3 → m4a → ogg → wav 依次探测（用 loadedmetadata / error
 *      事件问浏览器要结果，不靠 fetch 猜 MIME —— 猜错了会拿到 404 的
 *      HTML 页面当音频解）；
 *   3. 文件不存在时按钮要变哑巴样并在点击时给一句人话，不能让用户对着
 *      一个按了没反应的音符猜。
 */

// 顺序就是优先级：mp3 兼容性最好，wav 最大，放最后。
const CANDIDATES = [
    'assets/audio/music.mp3',
    'assets/audio/music.m4a',
    'assets/audio/music.ogg',
    'assets/audio/music.wav',
];

const BASE_VOLUME = 0.55;
const FADE_MS = 400;
// 探测超时：文件存在但服务器卡住时不能把按钮永远锁在「探测中」
const PROBE_TIMEOUT_MS = 6000;

let audio = null;
let resolvedUrl = null;
let probePromise = null;
let fadeRaf = 0;
let button = null;
let hooks = {};

/**
 * 试一个地址：能读出元数据就算命中。
 * 临时对象用完就摘掉 src 并 load()，让它立刻停止占用连接。
 */
function probeOnce(url) {
    return new Promise((resolve) => {
        const el = new Audio();
        let settled = false;

        const finish = (ok) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            el.removeEventListener('loadedmetadata', onReady);
            el.removeEventListener('error', onError);
            el.removeAttribute('src');
            try {
                el.load();
            } catch (err) {
                // 探测用的临时对象，摘 src 失败也不影响主播放器
            }
            resolve(ok ? url : null);
        };

        const onReady = () => finish(true);
        const onError = () => finish(false);
        const timer = setTimeout(() => finish(false), PROBE_TIMEOUT_MS);

        el.addEventListener('loadedmetadata', onReady);
        el.addEventListener('error', onError);
        el.preload = 'metadata';
        el.src = url;
    });
}

/** 依次探测候选地址；结果缓存，避免每次点击都重扫四个文件 */
function resolveSource() {
    if (resolvedUrl) return Promise.resolve(resolvedUrl);
    if (probePromise) return probePromise;

    probePromise = (async () => {
        for (const url of CANDIDATES) {
            const hit = await probeOnce(url);
            if (hit) {
                resolvedUrl = hit;
                return hit;
            }
        }
        return null;
    })();

    return probePromise;
}

/** 主播放器：只建一次，之后只在它身上 play/pause */
function ensureAudio(url) {
    if (audio) return audio;

    audio = new Audio(url);
    audio.loop = true;
    audio.preload = 'auto';
    audio.volume = BASE_VOLUME;
    audio.addEventListener('play', syncUI);
    audio.addEventListener('pause', syncUI);
    return audio;
}

function cancelFade() {
    if (fadeRaf) {
        cancelAnimationFrame(fadeRaf);
        fadeRaf = 0;
    }
}

/** 400ms 淡入：从 0 升到基准音量，避免第一下炸耳朵 */
function fadeIn() {
    cancelFade();
    if (!audio) return;

    const start = performance.now();
    audio.volume = 0;

    const step = (now) => {
        if (!audio) return;
        // rAF 的时间戳可能早于淡入起点（两套 clock 混用），不夹到 0 会算出负音量，
        // HTMLMediaElement.volume 直接抛 IndexSizeError —— 淡入当场断掉、音乐变静音。
        const k = Math.max(0, Math.min(1, (now - start) / FADE_MS));
        audio.volume = BASE_VOLUME * k;
        if (k < 1) {
            fadeRaf = requestAnimationFrame(step);
        } else {
            fadeRaf = 0;
        }
    };

    fadeRaf = requestAnimationFrame(step);
}

function markMissing() {
    if (!button) return;
    button.classList.add('is-missing');
    button.classList.remove('is-playing');
    button.setAttribute('aria-pressed', 'false');
    button.setAttribute('aria-label', '未放置音乐');
    button.title = '未放置音乐 · 把 music.mp3 放进 assets/audio/';
}

function clearMissing() {
    if (!button) return;
    button.classList.remove('is-missing');
    button.setAttribute('aria-label', '播放背景音乐');
    button.title = '圣诞快乐，劳伦斯先生';
}

function syncUI() {
    if (!button || button.classList.contains('is-missing')) return;
    const playing = !!(audio && !audio.paused);
    button.classList.toggle('is-playing', playing);
    button.classList.toggle('is-paused', !playing);
    button.setAttribute('aria-pressed', playing ? 'true' : 'false');
    button.setAttribute('aria-label', playing ? '暂停背景音乐' : '播放背景音乐');
    button.title = playing ? '暂停音乐' : '播放音乐';
}

async function toggle() {
    // 没文件时点一下：再探一次（用户可能刚把文件拷进来），同时立刻给提示
    if (button && button.classList.contains('is-missing')) {
        resolvedUrl = null;
        probePromise = null;
        hooks.onMissing?.();
        const url = await resolveSource();
        if (!url) return;
        clearMissing();
        ensureAudio(url);
    }

    const url = resolvedUrl || (await resolveSource());
    if (!url) {
        markMissing();
        hooks.onMissing?.();
        return;
    }

    const el = ensureAudio(url);

    if (el.paused) {
        fadeIn();
        try {
            await el.play();
        } catch (err) {
            // 浏览器策略拦下（极少见：点击已经算用户手势），别静默失败
            cancelFade();
            el.volume = BASE_VOLUME;
            hooks.onBlocked?.(err);
        }
    } else {
        cancelFade();
        el.pause();
        // 暂停立刻收声，但 currentTime 原样留着 —— 下次接着放
        el.volume = BASE_VOLUME;
    }

    syncUI();
}

/**
 * 把按钮接上一个音乐控制器。
 * @param {HTMLButtonElement} btn 右下角 ♪ 按钮
 * @param {{onMissing?: Function, onBlocked?: Function}} options
 */
export function initAudioButton(btn, options = {}) {
    if (!btn) return null;

    button = btn;
    hooks = options || {};

    button.classList.add('is-paused');
    button.addEventListener('click', () => {
        toggle();
    });

    // 用户点之前就先把「有没有音乐」这件事查清楚，按钮状态才对得上
    resolveSource().then((url) => {
        if (!url) {
            markMissing();
            return;
        }
        clearMissing();
        syncUI();
    });

    return {
        toggle,
        isPlaying: () => !!(audio && !audio.paused),
        pause: () => {
            cancelFade();
            if (audio && !audio.paused) audio.pause();
        },
        // 只给调试用：看一眼当前用的是哪个音源
        source: () => resolvedUrl,
    };
}

/**
 * 开场动画结束后自动播放背景音乐。
 *
 * 浏览器对"没被用户手势激活就发声"一律拦（NotAllowedError）。用户点过「关闭引导」通常
 * 就已经算一次手势，所以先直接试；被拦就挂一次性的 pointerdown/keydown 兜底 —— 这样
 * 用户随便点一下画面（拖视角、点照片都算）音乐就起来了，不会出现"点了按钮才知道有音乐"。
 */
export function autoPlayMusic() {
    let armed = false;

    const attempt = async () => {
        if (!button) return false;
        try {
            const url = resolvedUrl || (await resolveSource());
            if (!url) {
                markMissing();
                return false;
            }
            const el = ensureAudio(url);
            if (!el.paused) {
                syncUI();
                return true;
            }
            fadeIn();
            await el.play();
            syncUI();
            return true;
        } catch (err) {
            cancelFade();
            return err && err.name === 'NotAllowedError' ? false : false;
        }
    };

    const armOnce = () => {
        if (armed) return;
        armed = true;
        const retry = () => { attempt(); };
        ['pointerdown', 'keydown', 'touchstart'].forEach((t) => {
            window.addEventListener(t, retry, { once: true, passive: true });
        });
    };

    return attempt().then((ok) => { if (!ok) armOnce(); }).catch(armOnce);
}
