/**
 * 界面：加载遮罩、上传按钮、首次引导、保存图片、快捷键、状态条。
 *
 * 状态条的设计原则（2026-12 改版）：
 *   1. 只讲两件事：「发生了什么」和「现在该做什么」，一句人话，不出现
 *      delegate / 分辨率 / getUserMedia 这类词；
 *   2. 技术细节不丢，但折进细节行，按 D 才显示（调阈值时仍然用得上）；
 *   3. 摄像头没画面 / 被占用 / 权限被拒时，提示必须留在屏幕上，且带一个
 *      「刷新页面」按钮 —— 这三类问题用户改完设置都需要刷新一次；
 *   4. 文案表集中在 STATUS_RULES，gestures.js 只回传事实，改话术不用动识别逻辑。
 */
import * as THREE from 'three';
import { CONFIG, STATE } from './config.js';
import { initAudioButton } from './audio.js';
import { initCodeViewer } from './code-viewer.js';
import { camera, renderer } from './scene.js';
import { handleImageUpload, photoCount } from './photos.js';
import { saveImage } from './capture.js';
import { isDemoMode } from './demo.js';
import { particleSystem } from './particle.js';

const SEEN_KEY = 'grand-luxury-tree:onboarded';

let statusEl = null;
let debugEl = null;
let onboardingEl = null;
/** 最近一次状态（引导卡里的摄像头状态行要跟着它走） */
let lastStatus = { tone: 'hint', title: '正在连接摄像头…', action: '' };
/** 打开引导前的焦点，关闭时还回去 */
let onboardingOpener = null;

/* ---------- 状态文案表 ---------- *
 * 顺序即优先级：先匹配到的规则生效。
 * 每条规则：re 命中原始提示，tone 决定颜色，title 是主句，action 是下一步，
 * reload 显示「刷新页面」，camAttention 强制展开摄像头下拉框，
 * detail 让原始技术串在按 D 时可见。
 */
const STATUS_RULES = [
    {
        // 自动换过一路之后的成功提示：原文里带着「原来的画面全黑」，
        // 必须排在「全黑」规则前面，否则会被误判成黑帧错误。
        re: /已切换到另一路|摄像头已切换/,
        tone: 'ok',
        title: '已经换到另一路摄像头',
        action: '现在这路画面能用了，伸手试试',
    },
    {
        // 自动播放被浏览器策略拦住，不是设备问题，别让用户去翻设置
        re: /点一下页面任意位置|开启摄像头画面/,
        tone: 'warn',
        title: '浏览器拦住了自动播放',
        action: '就在这个页面上随便点一下，画面马上出来',
    },
    {
        re: /正在加载|加载手势/,
        tone: 'hint',
        title: '正在加载手势识别…',
        action: '先拖一拖画面看看树，模型好了会自动接上',
    },
    {
        re: /还没有照片/,
        tone: 'warn',
        title: '还没有照片',
        action: '先点「选择照片」挑几张，再来看',
    },
    {
        re: /全黑|红外|虚拟摄像头/i,
        tone: 'error',
        title: '这个摄像头拍不到画面',
        action: '在右上角换一个摄像头；笔记本自带的红外摄像头只有黑白画面，认不出手',
        // 黑帧时把当前设备名常显出来，用户才知道下拉框里该避开哪一个
        context: (raw) => {
            const device = extractDeviceLabel(raw);
            return device ? `当前：${device}` : '';
        },
        camAttention: true,
        retry: true,
    },
    {
        re: /偏暗|太暗/,
        tone: 'warn',
        title: '画面太暗，认不出手',
        action: '把房间的灯打开，或者让手靠近光源',
    },
    {
        re: /还没有画面|没有画面/,
        tone: 'warn',
        title: '摄像头还没有出画面',
        action: '看看预览框是不是黑的；是的话换一个摄像头',
        camAttention: true,
    },
    {
        re: /太小/,
        tone: 'warn',
        title: '看到手了，但离得太远',
        action: '再靠近摄像头一点，或者把手抬到画面中间',
    },
    {
        re: /未检测到手|还没看到你的手|检测不到手/,
        tone: 'hint',
        title: '还没看到你的手',
        action: '手心朝向镜头，整只手都进画面，离近一点再慢慢动',
    },
    {
        re: /拒绝|允许后刷新/,
        tone: 'error',
        title: '还没允许使用摄像头',
        action: '点地址栏左边的锁形图标，把「摄像头」改成允许，再刷新页面',
        reload: true,
    },
    {
        re: /占用/,
        tone: 'warn',
        title: '摄像头正被别的软件用着',
        action: '关掉会议、直播、相机这类程序，然后刷新页面',
        reload: true,
    },
    {
        re: /不支持摄像头/,
        tone: 'error',
        title: '这个浏览器打不开摄像头',
        action: '换 Chrome 或 Edge 再试；现在用鼠标、触摸一样能玩',
    },
    {
        re: /没找到摄像头|未找到摄像头/,
        tone: 'warn',
        title: '没找到摄像头',
        action: '检查摄像头有没有插好；没有摄像头也能用鼠标和触摸玩',
    },
    {
        re: /不支持所选分辨率|分辨率/,
        tone: 'warn',
        title: '这个摄像头不支持当前清晰度',
        action: '在右上角换一个摄像头，或者刷新页面',
        reload: true,
    },
    {
        re: /没有更新|正在重连/,
        tone: 'warn',
        title: '画面卡住了，正在自动重连',
        action: '等两三秒；还没恢复就刷新页面',
        reload: true,
    },
    {
        re: /断开/,
        tone: 'error',
        title: '摄像头断开了',
        action: '检查线有没有松，然后刷新页面',
        reload: true,
    },
    {
        re: /识别异常/,
        tone: 'warn',
        title: '手势识别出了点问题',
        action: '鼠标、触摸照常能用；刷新可以重新加载手势',
        reload: true,
    },
    {
        re: /手势模型|模型加载失败/,
        tone: 'error',
        title: '手势识别没有加载成功',
        action: '鼠标和触摸照样能玩；想用手势就刷新页面再试',
        reload: true,
    },
    {
        re: /正在切换|切换 CPU|识别中/,
        tone: 'hint',
        title: '正在换一路画面，马上好',
        action: '稍等一两秒',
    },
    {
        re: /画面已开始|已开启|已重连|已切换/,
        tone: 'ok',
        title: '摄像头已就绪',
        action: '举起一只手，离镜头一臂远，手心朝向镜头',
    },
    {
        re: /聚成树|星云|看照片/,
        tone: 'ok',
        title: null, // 手势确认：主句直接用原始文本（如「握拳 · 聚成树」）
        action: '',
    },
    {
        re: /摄像头不可用/,
        tone: 'warn',
        title: '摄像头没有打开成功',
        action: '刷新页面再试；鼠标和触摸随时能玩',
        reload: true,
    },
];

/* ---------- 按 reason 渲染的文案表 ---------- *
 * gestures.js 通过 setStatus(text, { reason, luma }) 上报结构化原因时，
 * 走这张表，优先级高于下面的字符串匹配。阈值判定在 gestures.js 里做，
 * 这里只负责「原因 → 用户能照做的一句话」，不自己采样。
 */
const REASON_COPY = {
    // 摄像头挡板/盖板挡住、贴纸遮住：本次事故的真因，出现频率最高
    BLACK_FRAME: {
        tone: 'error',
        title: '画面是黑的',
        action: '先推开摄像头前面那块挡板/盖板，看看镜头是不是被贴纸或保护膜挡住了',
        sub: '如果是笔记本，点上面的下拉换一路，别选红外或虚拟摄像头',
        camAttention: true,
        camFlash: true,
        retry: true,
    },
    // 光线不足：跟「黑」分开说，否则用户会去撬挡板
    DARK: {
        tone: 'warn',
        title: '画面太暗，认不出手',
        action: '把房间的灯打开，或者让手靠近光源；挡板确认是打开的',
        retry: true,
    },
    // 画面正常但没有手：这才是「请举手」该出现的时候
    NO_HAND: {
        tone: 'hint',
        title: '还没看到你的手',
        action: '手心朝向镜头，整只手都进画面，离近一点再慢慢动',
    },
    OK: {
        tone: 'ok',
        title: '摄像头已就绪',
        action: '举起一只手，离镜头一臂远，手心朝向镜头',
    },
};

/**
 * 亮度均值 → 原因。只给 luma 不给 reason 时用它兜底。
 * < 8 是遮挡/挡板，8~25 是光线不足，> 25 才允许报「未检测到手」。
 */
function classifyLuma(luma) {
    if (typeof luma !== 'number' || !Number.isFinite(luma)) return null;
    if (luma < 8) return 'BLACK_FRAME';
    if (luma < 25) return 'DARK';
    return 'OK';
}

/** 从原始提示里抠出设备名，黑帧时告诉用户「当前是哪一路」。 */
function extractDeviceLabel(raw) {
    const m =
        raw.match(/当前：\s*([^·（(]+)/) ||
        raw.match(/正在切换到\s*([^·（(]+)/) ||
        raw.match(/换一个摄像头：\s*([^·（(]+)/);
    return m ? m[1].trim() : '';
}

/**
 * detail 只留诊断数据：分辨率 · delegate · 亮度。
 * 原始串里的动作提示（如「举起一只手，掌心朝向镜头」）一律不进 detail ——
 * 否则同一屏会和 action 说两遍，而且两句话的用词还打不出统一。
 */
function sanitizeDetail(raw) {
    const text = String(raw || '');
    const bits = [];

    const size = text.match(/(\d{2,5})\s*[×x]\s*(\d{2,5})/);
    if (size) bits.push(`${size[1]}×${size[2]}`);

    const delegate = text.match(/\b(CPU|GPU)\b/);
    if (delegate) bits.push(delegate[1]);

    const luma = text.match(/亮度\s*([\d.]+)/);
    if (luma) bits.push(`亮度 ${luma[1]}`);

    return bits.join(' · ');
}

/** 把 gestures.js 的原始提示翻译成「标题 + 动作」。匹配不上就原样显示。 */
function describeStatus(raw, opts) {
    const text = String(raw ?? '');
    const options = typeof opts === 'string' ? { tone: opts } : opts || {};

    // 结构化原因优先：reason 显式给了就用，没给就按亮度分类
    const reasonKey = options.reason || classifyLuma(options.luma);
    const copy = reasonKey ? REASON_COPY[reasonKey] : null;
    if (copy) {
        const device = extractDeviceLabel(text);
        return {
            tone: options.tone || copy.tone,
            title: copy.title,
            action: copy.action || '',
            sub: copy.sub || '',
            reload: !!copy.reload,
            retry: !!copy.retry,
            camAttention: !!copy.camAttention,
            camFlash: !!copy.camFlash,
            context: device ? `当前：${device}` : '',
            detail: sanitizeDetail(text),
        };
    }

    for (const rule of STATUS_RULES) {
        if (!rule.re.test(text)) continue;
        return {
            tone: options.tone || rule.tone,
            title: rule.title ?? text,
            action: rule.action || '',
            sub: '',
            reload: !!rule.reload,
            retry: !!rule.retry,
            camAttention: !!rule.camAttention,
            camFlash: false,
            context: rule.context ? rule.context(text) : '',
            detail: sanitizeDetail(text),
        };
    }
    return {
        tone: options.tone || 'info',
        title: text || '准备中…',
        action: '',
        sub: '',
        reload: false,
        retry: false,
        camAttention: false,
        camFlash: false,
        context: '',
        detail: '',
    };
}

function renderStatus(info) {
    if (!statusEl) return;
    statusEl.dataset.tone = info.tone;
    statusEl.replaceChildren();

    const dot = document.createElement('span');
    dot.className = 'status-dot';
    dot.setAttribute('aria-hidden', 'true');

    const body = document.createElement('span');
    body.className = 'status-body';

    const title = document.createElement('span');
    title.className = 'status-title';
    title.textContent = info.title;
    body.appendChild(title);

    if (info.context) {
        const context = document.createElement('span');
        context.className = 'status-context';
        context.textContent = info.context;
        body.appendChild(context);
    }

    if (info.action) {
        const action = document.createElement('span');
        action.className = 'status-action';
        action.textContent = info.action;
        body.appendChild(action);
    }

    if (info.sub) {
        const sub = document.createElement('span');
        sub.className = 'status-sub';
        sub.textContent = info.sub;
        body.appendChild(sub);
    }

    if (info.retry) {
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'status-reload status-retry';
        retry.textContent = '重试';
        retry.title = '重新打开摄像头';
        retry.addEventListener('click', () => retryCamera());
        body.appendChild(retry);
    }

    if (info.reload) {
        const reload = document.createElement('button');
        reload.type = 'button';
        reload.className = 'status-reload';
        reload.textContent = '刷新页面';
        reload.addEventListener('click', () => location.reload());
        body.appendChild(reload);
    }

    // 原始技术串只在按 D 时可见，给调参用，不打扰普通用户
    if (info.detail && info.detail !== info.title) {
        const detail = document.createElement('span');
        detail.className = 'status-detail';
        detail.textContent = info.detail;
        body.appendChild(detail);
    }

    statusEl.append(dot, body);
    // 黑帧/没画面时强制展开摄像头下拉框，否则用户根本找不到「换一个」
    document.body.classList.toggle('cam-attention', info.camAttention);
    // 挡板挡住这一类问题上，下拉框还要闪一下，把视线引过去
    document.body.classList.toggle('cam-flash', !!info.camFlash);

    lastStatus = info;
    syncOnboardingCam(info);
}

/**
 * 「重试」的落地方式：先广播 xmas:retry-camera，让 gestures.js 有机会自己
 * 重新取流（它 listen 后调 e.preventDefault() 即可）；没人接就整页刷新，
 * 保证按钮永远有效，不会点了没反应。
 */
function retryCamera() {
    try {
        const ev = new CustomEvent('xmas:retry-camera', { cancelable: true });
        const handled = !window.dispatchEvent(ev) || ev.defaultPrevented;
        if (handled) {
            setStatus('正在重新打开摄像头…', 'hint');
            return;
        }
    } catch {
        // CustomEvent 不可用时直接走刷新
    }
    location.reload();
}

/*
 * 引导卡盖住状态条时，卡片里要有一行同样的结论 ——
 * 否则用户开着摄像头等了半天，看不到「摄像头已就绪 / 没打开」这类反馈。
 */
function syncOnboardingCam(info) {
    if (!onboardingEl || onboardingEl.hidden) return;
    const box = document.getElementById('onboarding-cam');
    const text = document.getElementById('onboarding-cam-text');
    if (!box || !text) return;

    const tone = info.tone === 'info' ? 'hint' : info.tone || 'hint';
    box.dataset.tone = tone;

    // 卡片上只放结论，不带「怎么办」那半句（太长会把卡片撑爆）；
    // 具体做法在关掉卡片后的状态条里，位置固定，不会丢。
    text.textContent = info.title || '摄像头正在准备…';
}

/* ---------- 初始化 ---------- */

export function initUI() {
    statusEl = document.getElementById('status-info');
    debugEl = document.getElementById('debug-info');
    onboardingEl = document.getElementById('onboarding');

    document.getElementById('file-input').addEventListener('change', handleImageUpload);
    document.getElementById('folder-input').addEventListener('change', handleImageUpload);
    document.getElementById('save-btn').addEventListener('click', onSave);
    document.getElementById('help-btn').addEventListener('click', () => toggleOnboarding(true, { fromHelp: true }));
    document.getElementById('onboarding-close').addEventListener('click', () => toggleOnboarding(false));

    // 点卡片外面的空白也算「我看到了」，和 Esc 一致
    onboardingEl.addEventListener('click', (e) => {
        if (e.target === onboardingEl) toggleOnboarding(false);
    });
    onboardingEl.addEventListener('keydown', trapOnboardingFocus);

    window.addEventListener('keydown', onKeyDown);

    // 「收回照片」：把飞出去的相框全部收回树上（工具栏按钮 + 手机浮层都走这里）
    const recallBtn = document.getElementById('recall-photo-btn');
    if (recallBtn) {
        recallBtn.addEventListener('click', () => {
            window.dispatchEvent(new CustomEvent('xmas:photo-return'));
            setStatus('照片收回树上了', 'ok');
        });
    }

    wireModeButtons();
    watchWebcamVisibility();
    initMobileToolbar();
    initSideTools();
    reportMobileLayout();
    initPhotoInteraction();
    initIntro();
    setStatus('正在初始化…');

    /*
     * 首次进入不抢在加载遮罩前面弹：等遮罩淡出（约 0.8s）、树开始转之后再说规则。
     * 顺序反了的话，用户第一眼看到的是说明书，而不是他要看的展品。
     */
    if (!isDemoMode() && !hasSeenOnboarding()) {
        window.setTimeout(() => {
            if (document.hidden || !onboardingEl || !onboardingEl.hidden) return;
            toggleOnboarding(true, { greet: true });
        }, 900);
    }
}

/* ---------- 首次引导 ---------- */

function hasSeenOnboarding() {
    // 隐私模式下 localStorage 会直接抛异常，读不到就当没看过，无伤大雅
    try {
        return localStorage.getItem(SEEN_KEY) === '1';
    } catch {
        return false;
    }
}

function markOnboarded() {
    try {
        localStorage.setItem(SEEN_KEY, '1');
    } catch {
        // 存不下就算了，下次再弹一遍也不是什么大问题
    }
}

/**
 * @param {boolean} show
 * @param {{fromHelp?: boolean, greet?: boolean}} [opts]
 *        fromHelp：从「操作说明」进来，措辞改成复习而不是初次介绍
 */
function toggleOnboarding(show, { fromHelp = false, greet = false } = {}) {
    if (!onboardingEl) return;
    const wasOpen = !onboardingEl.hidden;
    if (show === wasOpen) return;

    if (show) {
        // 模态弹出时开场卡别压在上面（它本来就该在 1.3s 前退场，这里是兜底）
        closeIntroCard('onboarding');
        onboardingOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null;

        const eyebrow = document.getElementById('onboarding-eyebrow');
        const title = document.getElementById('onboarding-title');
        const startBtn = document.getElementById('onboarding-close');
        if (fromHelp) {
            eyebrow.textContent = '操作说明';
            title.textContent = '手势速查';
            startBtn.textContent = '知道了';
        } else {
            eyebrow.textContent = greet ? '第一次来' : '手势速查';
            title.textContent = '用手势控制这棵树';
            startBtn.textContent = '开始';
        }

        onboardingEl.hidden = false;
        document.body.classList.add('onboarding-open');
        syncOnboardingCam(lastStatus);
        // 焦点进入卡片：读屏要能念出标题，键盘用户的 Tab 从这里开始
        requestAnimationFrame(() => startBtn.focus({ preventScroll: true }));
        return;
    }

    onboardingEl.hidden = true;
    document.body.classList.remove('onboarding-open');
    markOnboarded();

    if (onboardingOpener && onboardingOpener !== document.body && document.contains(onboardingOpener)) {
        onboardingOpener.focus({ preventScroll: true });
    } else {
        document.getElementById('help-btn')?.focus({ preventScroll: true });
    }
    onboardingOpener = null;
}

/* Tab 只在卡片里转圈：模态框打开后，背后的按钮不该再被键盘摸到 */
function trapOnboardingFocus(e) {
    if (!onboardingEl || onboardingEl.hidden) return;
    if (e.key === 'Escape') {
        e.preventDefault();
        toggleOnboarding(false);
        return;
    }
    if (e.key !== 'Tab') return;

    const focusable = onboardingEl.querySelectorAll(
        'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
    );
    if (!focusable.length) return;

    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
    }
}

/* ---------- 形态按钮（T / S 的触摸替代） ---------- */

function wireModeButtons() {
    const group = document.getElementById('mode-group');
    if (!group) return;

    // 演示模式自己循环形态，按钮点下去只会和它打架
    if (isDemoMode()) {
        group.hidden = true;
        return;
    }

    group.querySelectorAll('button[data-mode]').forEach((btn) => {
        btn.addEventListener('click', () => switchMode(btn.dataset.mode));
    });

    syncModeButtons();
    // 手势也能改形态，按钮要跟着亮，否则用户以为自己点空了。
    // 500ms 一次，页面在后台时直接跳过，几乎不占资源。
    window.setInterval(() => {
        if (!document.hidden) syncModeButtons();
    }, 500);
}

function switchMode(mode) {
    // 换形态一律先把飞出来的照片收回去：攥拳/散开时它原本会一直吊在视野正中
    // （用户反馈「攥拳之后照片还停在中间」「散开之后也不走」）。
    if (mode !== 'FOCUS') window.dispatchEvent(new CustomEvent('xmas:photo-return'));
    if (mode === 'FOCUS') {
        const photos = particleSystem.filter((p) => p.type === 'PHOTO');
        if (!photos.length) {
            setStatus('还没有照片 · 先点「选择照片」挑几张', 'warn');
            return;
        }
        // 「看照片」只是一个动作，不切形态：
        // 树态就保持树态、散开态就保持散开态，只有那张照片飞到镜头前。
        // 之前两版都错在把 FOCUS 当成一种形态 —— 设成 FOCUS 树会散，设回 TREE 树会合，
        // 用户两次反馈的「炸开」「自动合起来」都是这一个原因。
        STATE.focusTarget = null;
        window.dispatchEvent(new CustomEvent('xmas:photo-burst', { detail: {} }));
    } else {
        STATE.mode = mode;
        STATE.focusTarget = null;
    }
    syncModeButtons();
}

function syncModeButtons() {
    const group = document.getElementById('mode-group');
    if (!group || group.hidden) return;
    group.querySelectorAll('button[data-mode]').forEach((btn) => {
        btn.setAttribute('aria-pressed', btn.dataset.mode === STATE.mode ? 'true' : 'false');
    });

    // 手机上主栏只露一个键，键面直接写当前形态，否则用户不知道现在在哪一档
    const toggle = document.getElementById('mode-toggle');
    if (toggle) {
        const cur = group.querySelector(`button[data-mode='${STATE.mode}']`);
        if (cur) toggle.textContent = cur.textContent;
    }
}

/* ---------- 摄像头预览被隐藏时，状态条挪到预览的位置 ---------- */

function watchWebcamVisibility() {
    const wrapper = document.getElementById('webcam-wrapper');
    if (!wrapper || typeof MutationObserver !== 'function') return;
    const sync = () => {
        document.body.classList.toggle('webcam-off', wrapper.style.display === 'none');
    };
    new MutationObserver(sync).observe(wrapper, { attributes: true, attributeFilter: ['style'] });
    sync();
}

/* ---------- 保存图片 ---------- */

async function onSave(e) {
    const btn = e.currentTarget;
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = '保存中…';

    try {
        const ok = await saveImage();
        btn.textContent = ok ? '已保存' : '保存失败';
    } catch (err) {
        console.error('[tree] 保存图片失败', err);
        btn.textContent = '保存失败';
    }

    setTimeout(() => {
        btn.textContent = label;
        btn.disabled = false;
    }, 1600);
}

/* ---------- 快捷键 ---------- */

function onKeyDown(e) {
    // 在输入框里打字时不触发快捷键
    if (e.target instanceof HTMLInputElement) return;
    // 照片正悬在眼前时，左右键就是换上一张 / 下一张；没有照片时让位给原来的快捷键
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        if (navVisible) {
            dispatchPhotoStep(e.key === 'ArrowRight' ? 1 : -1);
            e.preventDefault();
        }
        return;
    }
    // 引导卡开着时快捷键一律让路，只认 Esc（真正的循环焦点在 trapOnboardingFocus 里）
    if (onboardingEl && !onboardingEl.hidden) {
        if (e.key === 'Escape') toggleOnboarding(false);
        return;
    }
    // 放过一切组合键：Cmd/Ctrl+S 是「保存网页」，不该把树炸开；
    // Cmd+H 是 macOS 的隐藏窗口，Ctrl+D 是加书签，都不该被我们截胡。
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    // 演示模式接管了形态切换，按键掺和进来只会打架
    if (isDemoMode()) return;

    if (e.key === 'Escape') {
        toggleOnboarding(false);
        return;
    }

    switch (e.key.toLowerCase()) {
        case 'h':
            // 隐藏全部 UI，方便截图 / 录屏当壁纸
            document.body.classList.toggle('ui-hidden-all');
            break;
        case 'd':
            // 手势调试数值默认藏起来，需要调阈值时按 D 打开
            document.body.classList.toggle('debug-visible');
            break;
        case 't':
        case 's':
            switchMode(e.key.toLowerCase() === 't' ? 'TREE' : 'SCATTER');
            break;
    }
}

/* ---------- 状态显示 ---------- */

/**
 * 面向用户的一行提示。
 * @param {string} text 原始提示（可以带技术细节）
 * @param {'ok'|'warn'|'error'|'hint'|'info'|{tone?:string, reason?:string, luma?:number}} [opts]
 *        需要强制语气时传字符串；gestures.js 有结构化结论时传对象，
 *        如 setStatus('画面全黑 · 亮度 3', { reason: 'BLACK_FRAME', luma: 3 })。
 *        reason 取值：BLACK_FRAME / DARK / NO_HAND / OK。
 */
export function setStatus(text, opts) {
    if (!statusEl) return;
    renderStatus(describeStatus(String(text ?? '').trim(), opts));
}

/** 当前状态的原始结论，调试与握手用。 */
export function getStatus() {
    return lastStatus;
}

/** 手势原始数值，只有按过 D 才可见。 */
export function setDebug(text) {
    if (debugEl) debugEl.textContent = text;
}

/* ---------- 开场：标题卡 + HUD 依次入场 ----------
 * 3D 那边（js/main.js）在 3000ms 派发 xmas:intro-done，这里只负责 DOM 层的
 * 淡出与 HUD 入场。错开用 data-ready 配 CSS transition-delay，不堆 setTimeout。
 * ?intro=0 跳过（自动化验收用），?intro=1 强制播，同一标签页只播一次。
 */
const INTRO_DONE_EVENT = 'xmas:intro-done';
const HUD_READY_SELECTORS = ['h1', '.h1-sub', '.controls-wrapper', '#status-panel', '#side-tools', '#photo-nav'];
const INTRO_FALLBACK_MS = 5200;
/* 欢迎卡在场时长：0ms 淡入（300ms 完成）→ 3000ms 起淡出（400ms）→ 3400ms 移除。
   用户要求「1.2 秒内出现、3 秒后淡出」，所以这里按页面时间卡 3000ms。 */
const INTRO_CARD_HOLD_MS = 3000;
const INTRO_CARD_FADE_MS = 400;

function setHudReady(ready) {
    const value = ready ? 'true' : 'false';
    for (const selector of HUD_READY_SELECTORS) {
        document.querySelectorAll(selector).forEach((el) => el.setAttribute('data-ready', value));
    }
    document.body.dataset.hud = ready ? 'on' : 'off';
}

function resolveIntroMode() {
    // 首帧脚本（index.html 里那段）已经把结论写在 <html data-intro>，优先听它的
    const flagged = document.documentElement.getAttribute('data-intro');
    if (flagged === 'off') return 'skip';
    if (flagged === 'on') return 'force';

    try {
        const param = new URLSearchParams(window.location.search).get('intro');
        if (param === '0') return 'skip';
        if (param === '1') return 'force';
    } catch (err) {
        console.warn('[ui] 解析 intro 参数失败', err);
    }
    return 'auto';
}

let introCardTimer = 0;
let introCardGone = false;

/* 卡片只在最前面 3 秒存在：3000ms 起淡出 400ms、3400ms 前移除。
 * 3D 演出也有 3 秒，卡片和它同时退场，用户不会只看到一张静态标题。
 * 点页面任意处 = 只关卡片，不打断 3D 演出；Esc / 空格 / 回车才是跳过整段开场。
 */
function closeIntroCard(reason) {
    const card = document.getElementById('intro-card');
    if (!card || introCardGone) return;
    introCardGone = true;
    window.clearTimeout(introCardTimer);
    window.removeEventListener('pointerdown', onIntroPointer, true);
    card.classList.add('is-out');
    document.body.classList.remove('intro-playing');
    window.setTimeout(() => card.remove(), INTRO_CARD_FADE_MS + 60);
    if (reason === 'skip') window.dispatchEvent(new CustomEvent('xmas:intro-skip'));
}

/* 点任意处关闭卡片（捕获阶段，免得被 canvas / 按钮吃掉） */
function onIntroPointer() {
    closeIntroCard('dismiss');
}

function initIntro() {
    const card = document.getElementById('intro-card');
    const mode = resolveIntroMode();

    let seen = false;
    try {
        seen = window.sessionStorage.getItem('xmas-intro-seen') === '1';
    } catch (err) {
        seen = false; // 隐私模式下 sessionStorage 会抛异常，当没看过
    }

    const shouldPlay = mode === 'force' || (mode === 'auto' && !seen);
    if (!card || !shouldPlay) {
        if (card) card.remove();
        introCardGone = true;
        setHudReady(true);
        document.documentElement.setAttribute('data-intro', 'done');
        return;
    }

    document.body.classList.add('intro-playing');
    setHudReady(false);
    try {
        window.sessionStorage.setItem('xmas-intro-seen', '1');
    } catch (err) {
        console.warn('[ui] 记录开场状态失败', err);
    }

    // 卡片节拍按「页面时间」算，不是按 initIntro 被调用的时间：
    // 0ms 淡入（300ms）→ 3000ms 淡出（400ms）→ 3400ms 移除。
    // initUI 本身可能 1.2s 才跑到，那就按剩余时间接着算，别让卡片赖着不走。
    const elapsed = performance.now();
    if (elapsed >= INTRO_CARD_HOLD_MS) {
        closeIntroCard('timeline');
    } else {
        introCardTimer = window.setTimeout(() => closeIntroCard('timeline'), Math.max(0, INTRO_CARD_HOLD_MS - elapsed));
    }

    let finished = false;
    let guardTimer = 0;

    const finish = () => {
        if (finished) return;
        finished = true;
        window.clearTimeout(guardTimer);
        window.removeEventListener(INTRO_DONE_EVENT, onIntroDone);
        window.removeEventListener('keydown', onIntroKey, true);
        // 3D 演完就把欢迎卡一起收掉，别让半透明的卡压在刚亮起来的树上
        closeIntroCard('timeline');
        setHudReady(true);
        // data-intro 从 on 变 done：CSS 里「播放中藏 HUD」的规则失效，靠 transition 入场
        document.documentElement.setAttribute('data-intro', 'done');
        hideLoader();
    };

    const onIntroDone = () => finish();

    const skip = () => {
        closeIntroCard('skip');
        // 3D 收到 xmas:intro-skip 会在 100ms 内派发 intro-done；
        // 万一没派（旧版本 / 3D 还没接），自己放行，不留黑屏
        window.setTimeout(() => finish(), 1200);
    };

    const onIntroKey = (event) => {
        if (event.key === 'Escape' || event.key === ' ' || event.key === 'Enter') {
            event.preventDefault();
            event.stopPropagation();
            skip();
        }
    };

    window.addEventListener(INTRO_DONE_EVENT, onIntroDone);
    window.addEventListener('keydown', onIntroKey, true);
    // 点任意处只关卡片（不动 3D 演出），捕获阶段监听，按钮和画布也收得到
    window.addEventListener('pointerdown', onIntroPointer, true);

    // 3D 那边挂了就没人派事件，不能一直黑着，兜个底
    guardTimer = window.setTimeout(() => {
        console.warn('[ui] 没收到 xmas:intro-done，按超时放行 HUD');
        finish();
    }, INTRO_FALLBACK_MS);
}

export function hideLoader() {
    const loader = document.getElementById('loader');
    if (!loader) return;
    loader.style.opacity = '0';
    setTimeout(() => loader.remove(), 800);
}

/* ---------- 点照片：在 3D 里飞出来，悬停时给「上一张 / 下一张」 ---------- *
 * 单击不弹网页查看器（用户明确否了那条路）：射线捡起照片 → 派发 xmas:photo-burst，
 * 由 photos.js 把它甩到镜头前。这里只负责两件事：
 *   1) 点得中：按住→抬起的位移超过阈值就算拖动（在转树），不算点击；
 *   2) 悬停时把翻页按钮亮出来，照片收回就把按钮收掉，不留一个点不动的空壳。
 */

const CLICK_SLOP_PX = 8;         // 超过这个位移算拖动，不算点击
const CLICK_MAX_MS = 700;        // 按太久算长按，不算点击
const PHOTO_NAV_POLL_MS = 300;   // 悬停状态没有事件可听，用低频轮询兜底

let downX = 0;
let downY = 0;
let downAt = 0;
let downOn = false;

const raycaster = new THREE.Raycaster();
const pointerNdc = new THREE.Vector2();

/** 翻页按钮的引用，initPhotoInteraction 里取一次。 */
let navEl = null;
let navPrev = null;
let navNext = null;
let navCount = null;
let navVisible = false;
let navTimer = 0;
let navLastIndex = -2;

/** 当前场景里所有照片粒子，按粒子系统里的顺序（也就是树的螺旋顺序）。 */
function photoParticles() {
    return particleSystem.filter((p) => p.type === 'PHOTO' && p.mesh);
}

/** 射线捡照片：命中的可能是照片本体，也可能是相框，往上找到粒子本体。 */
function pickPhotoIndexAt(clientX, clientY) {
    if (!camera || !renderer) return -1;
    const rect = renderer.domElement.getBoundingClientRect();
    if (!rect.width || !rect.height) return -1;
    pointerNdc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    pointerNdc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointerNdc, camera);

    const photos = photoParticles();
    const targets = [];
    const owner = new Map();
    photos.forEach((p, index) => {
        owner.set(p.mesh, index);
        targets.push(p.mesh);
    });
    const hits = raycaster.intersectObjects(targets, true);
    for (const hit of hits) {
        let node = hit.object;
        while (node) {
            if (owner.has(node)) return owner.get(node);
            node = node.parent;
        }
    }
    return -1;
}

function onCanvasPointerDown(e) {
    // 只认主键 / 触摸，右键拖是 OrbitControls 的平移
    if (e.button !== undefined && e.button !== 0) return;
    downOn = true;
    downX = e.clientX;
    downY = e.clientY;
    downAt = performance.now();
}

function onCanvasPointerUp(e) {
    if (!downOn) return;
    downOn = false;
    const moved = Math.hypot(e.clientX - downX, e.clientY - downY);
    if (moved > CLICK_SLOP_PX) return;          // 在转树，不是在点照片
    if (performance.now() - downAt > CLICK_MAX_MS) return;
    if (onboardingEl && !onboardingEl.hidden) return;
    if (document.body.classList.contains('ui-hidden-all')) return;
    if (isDemoMode()) return;

    const index = pickPhotoIndexAt(e.clientX, e.clientY);
    if (index < 0) return;
    // 走事件总线：ui.js 不认识飞行逻辑，photos.js 也不该反过来 import 界面
    try {
        window.dispatchEvent(new CustomEvent('xmas:photo-burst', { detail: { index } }));
    } catch (err) {
        console.warn('[tree] 单击照片飞出失败：', err);
    }
}

/** 派发翻页事件；photos.js 已经接好了 xmas:photo-next / xmas:photo-prev。 */
function dispatchPhotoStep(step) {
    try {
        window.dispatchEvent(new CustomEvent(step > 0 ? 'xmas:photo-next' : 'xmas:photo-prev'));
    } catch (err) {
        console.warn('[tree] 切换照片失败：', err);
    }
}

/**
 * 现在是不是有照片悬在镜头前？
 * 不能只问「有没有聚焦目标」：照片飞回原位后 focusTarget 仍然留着，
 * 那样按钮会一直亮着一个点不动的空壳。真正该看的飞行阶段：
 * out（正在飞出）/ hover（悬停）才给按钮，back（正在飞回）就收起来。
 */
function hoveredPhotoIndex() {
    const photos = photoParticles();
    for (let i = 0; i < photos.length; i++) {
        const flight = photos[i].flight;
        if (!flight) continue;
        if (flight.phase === 'out' || flight.phase === 'hover') return i;
    }
    return -1;
}

/**
 * 按当前悬停状态开/关这组按钮，并刷新「第 n / 共 m 张」。
 * 只在状态真的变了才动 DOM —— 300ms 一次的轮询不能每拍都写一次文本。
 */
function syncPhotoNav() {
    if (!navEl) return;
    const index = hoveredPhotoIndex();
    const visible = index >= 0;

    if (visible !== navVisible) {
        navVisible = visible;
        navEl.hidden = !visible;
        // 藏起来的同时禁用：键盘 Tab 不会停在看不见的按钮上
        if (navPrev) navPrev.disabled = !visible;
        if (navNext) navNext.disabled = !visible;
    }
    if (!visible) {
        navLastIndex = -2;
        return;
    }
    if (index === navLastIndex) return;
    navLastIndex = index;

    let total = 0;
    try {
        total = photoCount();
    } catch {
        total = 0;
    }
    if (navCount) {
        navCount.textContent = total ? `第 ${index + 1} / ${total} 张` : `第 ${index + 1} 张`;
    }
    // 读屏用户听得到现在是第几张，而不是只听到「上一张 下一张」
    navEl.setAttribute(
        'aria-label',
        `切换照片，当前第 ${index + 1} 张${total ? `，共 ${total} 张` : ''}`
    );
}

function initPhotoInteraction() {
    if (!renderer) return;

    navEl = document.getElementById('photo-nav');
    navPrev = document.getElementById('photo-nav-prev');
    navNext = document.getElementById('photo-nav-next');
    navCount = document.getElementById('photo-nav-count');

    if (navPrev) navPrev.addEventListener('click', () => dispatchPhotoStep(-1));
    if (navNext) navNext.addEventListener('click', () => dispatchPhotoStep(1));

    renderer.domElement.addEventListener('pointerdown', onCanvasPointerDown);
    renderer.domElement.addEventListener('pointerup', onCanvasPointerUp);
    // 指针被系统收走（切窗口、手势打断）时这次点击作废
    renderer.domElement.addEventListener('pointercancel', () => { downOn = false; });

    // 飞出/收回都立刻对一次，轮询只负责「自然收尾」这种没有事件的情况
    window.addEventListener('xmas:photo-burst', syncPhotoNav);
    window.addEventListener('xmas:photo-return', () => window.setTimeout(syncPhotoNav, 0));

    syncPhotoNav();
    navTimer = window.setInterval(syncPhotoNav, PHOTO_NAV_POLL_MS);
    // 页面进后台时停掉轮询，回来再续上（省电，也免得后台计时器被节流成怪节奏）
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
            window.clearInterval(navTimer);
            navTimer = 0;
        } else if (!navTimer) {
            navTimer = window.setInterval(syncPhotoNav, PHOTO_NAV_POLL_MS);
            syncPhotoNav();
        }
    });
}

/**
 * 手势换照片时让状态条报一句「第几张」，不然用户不知道是自己换成功了还是没反应。
 * @param {number} index 从 1 开始
 * @param {number} total
 */
export function setPhotoProgress(index, total) {
    const i = Math.max(1, Math.min(Number(index) || 1, Number(total) || 1));
    const t = Math.max(i, Number(total) || i);
    setStatus(`换到第 ${i} 张 / 共 ${t} 张 · 再捏一下换下一张`, 'ok');
}

/* ---------- 手机端：工具栏收成三个键 ---------- */
/*
 * 390×844 上，原来三排按钮（文件夹/照片、保存/说明、三种形态+收回）竖着叠起来
 * 差不多 200px 高，正好压在树顶和飞出来的照片上。这里把后两排收进浮层：
 * 主栏只留「选择照片 / 换形态 / ⋯」，换形态和保存说明各自弹一层，点空白收起。
 * 桌面端没有这两个按钮（CSS 里 display:none），行为与之前完全一致。
 */
function initMobileToolbar() {
    try {
        const sheets = [
            { btn: document.getElementById('mode-toggle'), panel: document.getElementById('mode-group') },
            { btn: document.getElementById('more-toggle'), panel: document.getElementById('save-group') },
        ].filter((s) => s.btn && s.panel);
        if (!sheets.length) return;

        const isOpen = (panel) => panel.dataset.open === 'true';

        const closeAll = () => {
            sheets.forEach(({ btn, panel }) => {
                panel.dataset.open = 'false';
                btn.setAttribute('aria-expanded', 'false');
            });
        };

        // 点同一个键是收起，点另一个键是换层，两个浮层不会同时开着
        const toggle = (target) => {
            const willOpen = !isOpen(target);
            sheets.forEach(({ btn, panel }) => {
                const on = panel === target && willOpen;
                panel.dataset.open = on ? 'true' : 'false';
                btn.setAttribute('aria-expanded', on ? 'true' : 'false');
            });
        };

        sheets.forEach(({ btn, panel }) => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                toggle(panel);
            });
            // 浮层里点了任何按钮/文件选择就收起：留着它只会挡住树
            panel.addEventListener('click', (e) => {
                if (e.target.closest('button, label')) closeAll();
            });
        });

        /*
         * 点空白收起用 pointerdown + 捕获阶段：比 click 早，也不会被画布上的
         * 拖拽/拾取逻辑吃掉。只认浮层内部和 #controls 之外的落点。
         */
        document.addEventListener('pointerdown', (e) => {
            if (!sheets.some(({ panel }) => isOpen(panel))) return;
            if (e.target.closest('#controls, .mode-group, #save-group')) return;
            closeAll();
        }, true);

        window.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') closeAll();
        });

        // 转屏 / 拉宽到桌面尺寸时清掉状态，免得残留一个看不见的展开标记
        window.addEventListener('resize', () => {
            if (window.innerWidth > 720) closeAll();
        });

        closeAll();
    } catch (err) {
        console.warn('[ui] 手机工具栏初始化失败', err);
    }
}

/* ---------- 手机首帧分辨率 ---------- */
/*
 * 手机 dpr 常见 2.5–3.5，按原值渲染等于把 390×844 的屏放大到 1170×2532 再降采样，
 * 填充率直接翻 9 倍，帧率必崩。这里在模块顶层把画质表里的 pixelRatio 就地压到 1.5：
 *   - 为什么是这里：applyQuality()（main.js:28）读的就是这张表，而 ui.js 的模块体
 *     比 main.js 的函数体先跑完，压在这里才生效；事后再调 setPixelRatio 会和
 *     perf.js 的 adaptive.base 打拉锯（它记的仍是旧值，降完还会爬回去）。
 *   - 为什么不改 perf.js：minPixelRatio / maxFps 的兜底逻辑原样保留，跑不动照样往下掉。
 */
/* ---------- 手机布局自检 ---------- */
/*
 * 真机截图拿不到（headless Edge 最小窗口约 500 宽），就让页面自己量：
 * 地址后加 ?layout=1，或在控制台敲 window.__mobileLayoutReport()，
 * 直接吐出「横向有没有溢出 / 底部控件有没有超出视口 / 翻页条和工具栏有没有叠」。
 */
function reportMobileLayout() {
    const measure = () => {
        try {
            const vv = window.visualViewport;
            const vh = vv ? vv.height : window.innerHeight;
            const box = (el) => {
                if (!el) return null;
                const r = el.getBoundingClientRect();
                if (!r.height) return null;          // 隐藏的浮层不计入
                return { top: Math.round(r.top), bottom: Math.round(r.bottom), h: Math.round(r.height) };
            };
            const controls = box(document.getElementById('controls'));
            const nav = box(document.getElementById('photo-nav'));
            const info = {
                view: window.innerWidth + '×' + Math.round(vh),
                dpr: window.devicePixelRatio,
                renderDpr: Number(CONFIG.render.activePixelRatio || CONFIG.render.pixelRatio || 0).toFixed(2),
                scrollOverflowX: document.documentElement.scrollWidth - window.innerWidth,
                controls,
                nav,
                controlsBelowView: controls ? controls.bottom > vh : null,
                navBelowView: nav ? nav.bottom > vh : null,
                navOverlapControls: !!(nav && controls && nav.bottom > controls.top && nav.top < controls.bottom),
            };
            console.info('[ui] 手机布局自检', info);
            return info;
        } catch (err) {
            console.warn('[ui] 布局自检失败', err);
            return null;
        }
    };
    window.__mobileLayoutReport = measure;
    if (location.search.includes('layout')) window.setTimeout(measure, 1200);
    return measure;
}

if (typeof CONFIG === 'object' && CONFIG && CONFIG.quality) {
    const coarse = window.matchMedia?.('(pointer: coarse)').matches;
    if (coarse) {
        const CAP = 1.5;
        for (const tier of Object.values(CONFIG.quality)) {
            if (tier && typeof tier.pixelRatio === 'number') {
                tier.pixelRatio = Math.min(tier.pixelRatio, CAP);
            }
        }
    }
}


/**
 * 右下角工具条：音乐 / 暂停旋转 / 查看代码。
 * 三件事本身不属于排版，但都要用状态条说话，所以统一挂在这里接。
 * 播放器细节在 js/audio.js，代码面板在 js/code-viewer.js，这里只接线。
 */
function initSideTools() {
    const musicBtn = document.getElementById('tool-music');
    const rotBtn = document.getElementById('tool-rotation');
    const rotIcon = document.getElementById('tool-rotation-icon');
    const codeBtn = document.getElementById('tool-code');

    if (musicBtn) {
        initAudioButton(musicBtn, {
            onMissing: () => {
                setStatus('还没放音乐 · 把 music.mp3 放进 assets/audio/ 再点一次', 'warn');
            },
            onBlocked: () => {
                setStatus('浏览器没让放声音 · 再点一下音符试试', 'warn');
            },
        });
    }

    if (rotBtn) {
        rotBtn.addEventListener('click', () => {
            window.dispatchEvent(new CustomEvent('xmas:toggle-rotation'));
        });

        // 真正的状态在 main.js 手里，这里只跟着它的回报改图标，不自己猜
        window.addEventListener('xmas:rotation-state', (event) => {
            const on = !!(event.detail && event.detail.on);
            rotBtn.setAttribute('aria-pressed', on ? 'false' : 'true');
            rotBtn.setAttribute('aria-label', on ? '暂停旋转' : '继续旋转');
            rotBtn.title = on ? '暂停旋转' : '继续旋转';
            if (rotIcon) rotIcon.textContent = on ? '\u23f8' : '\u25b6';
            setStatus(on ? '旋转继续' : '旋转暂停', 'ok');
        });
    }

    if (codeBtn) {
        initCodeViewer(codeBtn);
    }
}
