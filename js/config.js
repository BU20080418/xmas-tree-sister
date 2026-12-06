/**
 * 全局配置与运行时状态。
 * 想调效果基本只改这一个文件就够了。
 */

export const CONFIG = {
    colors: {
        bg: 0x050d1a,            // 深邃午夜蓝
        fog: 0x050d1a,
        champagneGold: 0xffd966,
        deepGreen: 0x03180a,
        accentRed: 0x990000,
    },

    /**
     * 粒子数量按设备能力分档。
     * 全部装饰物 + 金尘都走 InstancedMesh，所以数量再大也只有个位数 draw call，
     * 真正的瓶颈是每帧要在 JS 里合成多少个矩阵 —— 手机上降档就是降这个。
     */
    quality: {
        // count 从 1500 提到 2400：装饰物是 InstancedMesh，数量涨 60% 不增加 draw call，
        // 只多一份顶点和一次矩阵写入。1500 颗撒在 24 米高的锥体里，中间是能直接看穿的，
        // 补到 2400 才有"枝叶密实"的观感。低端档仍然守住 1000 颗以内。
        high:   { count: 2400, dustCount: 2000, snowCount: 1000, garlandCount: 900, pixelRatio: 2 },
        medium: { count: 1600, dustCount: 1200, snowCount: 600,  garlandCount: 600, pixelRatio: 1.5 },
        low:    { count: 1000, dustCount: 700,  snowCount: 400,  garlandCount: 380, pixelRatio: 1 },
    },

    particles: {
        // count / dustCount / snowCount 由 applyQuality() 在启动时按设备填入
        treeHeight: 24,
        treeRadius: 7.2,   // 原来是 8：底径 16 配 24 的高，侧影是个矮胖的圆锥；
                           // 收到 7.2 之后高宽比接近真实枞树，摆动时也不容易被画幅切掉

        /**
         * 树形排布：实心针叶锥 + 锥面上的螺旋灯串。
         * 一条"分层圆环"的老路已经试过：9 层薄环之间必然是空的，侧看就是九个呼拉圈
         * 叠起来，底部还留一圈空心裙边。所以改成按材质分工：
         *   - 针叶方块（约 2/3）：整锥体积内均匀撒点，把树填成实体；
         *   - 装饰球/拐杖糖（约 1/3）：只挂锥面，其中一部分强制对齐螺旋线。
         */
        garlandTurns: 2.6,         // 灯串从底绕到顶绕几圈
        garlandBand: [0.16, 0.96], // 灯串的起止高度（占全高的比例）。
                                   // 底部起点不能压太低：最下面那圈半径等于底径，
                                   // 透视下会跑到轮廓外面，读成一个悬空的金环。
        garlandRatio: 0.42,        // 装饰物里被钉到灯串上的比例，剩下的随意挂在锥面
        needleDensityPow: 0.72,    // 针叶高度分布指数：<1 表示底部更密，接近真实枞树
    },

    render: {
        // pixelRatio / activePixelRatio 由 applyQuality() 与自适应分辨率填入
        /**
         * 帧率上限。0 = 跟随显示器刷新率（推荐）。
         *
         * 用户在 165Hz 屏幕上要的是「稳」，而不是「锁 60」—— 硬锁 60 时
         * rAF 只能每 3 帧渲染一次（144/3=48），反而比满跑更抖。真正决定
         * 「卡不卡」的是下面这套自适应分辨率：跑不动就降像素比，跑得动再加回来。
         * ?fps=60 可以强行封顶，?fps=0 显式关掉。
         */
        maxFps: 0,
        /** 自适应：低于 low 降分辨率，高于 high 且有余量时升回去 */
        adaptiveFps: { low: 46, high: 58 },
        // 自适应分辨率的上下限：低于 45 帧就降像素比，回升后慢慢加回来
        minPixelRatio: 0.7,
    },

    camera: {
        z: 50,
        minDistance: 15,
        maxDistance: 120,
    },

    photos: {
        maxCount: 120,           // 上限，防止选中一个上千张的文件夹后显存爆掉
        loops: 3,                // 照片沿树身螺旋绕几圈
        placeholderCount: 5,     // 一张照片都加载不到时挂几张占位图
    },

    preload: {
        // 换过照片就把这一串改掉（任意字符串）：图片 URL 会带上它绕开浏览器缓存
        assetVersion: '20261206-sister',
        /**
         * 把照片放进 ./images/，再建一个 images/manifest.json 列出文件名即可自动加载。
         * 参考 images/manifest.example.json。没有这个文件就静默跳过 —— 不会产生 404 刷屏。
         */
        manifest: './images/manifest.json',

        // 没有任何本地照片时的兜底示例图（来自 Unsplash）
        fallbackImages: [
            './images/sample-01.jpg',
            './images/sample-02.jpg',
            './images/sample-03.jpg',
        ],
    },

    gestures: {
        fistExtensionRatio: 1.5,   // 低于此值判定为握拳
        openExtensionRatio: 1.7,   // 高于此值判定为张开
        pinchRatio: 0.35,          // 低于此值判定为捏合
        minHandSize: 0.02,         // 手太小（太远）时忽略，避免抖动

        /*
         * 画面亮度分档（0–255，取 48×36 缩略图的平均亮度）。
         * 分档不是为了好看：全黑和「暗」对用户来说是两件完全不同的事 ——
         * 全黑基本是物理挡板/镜头贴纸/选到红外或虚拟摄像头，让用户去「开灯」
         * 是把他引到错误的方向；暗才是灯不够。2026-12-05 这次「一直未检测到手」
         * 的真因就是挡板，所以这一档必须在代码里有名字、有常量、有文案。
         */
        blackFrameLuma: 8,         // 低于此值 = BLACK_FRAME（挡板/遮挡）
        darkLuma: 25,              // 8–25 = DARK（光线不足）；高于此值才算正常
        blackFrameFrames: 90,      // 连续多少帧（30fps ≈ 3 秒）才判定 BLACK_FRAME，防误报

        // 亮度采样的间隔帧数：90 帧 / 20 = 5 次采样，即 5 次连续全黑才下结论
        lumaSampleEvery: 20,
        // BLACK_FRAME 下把 HandLandmarker 降到 2fps（500ms 一次），省电省 GPU
        blackFrameDetectIntervalMs: 500,

        /*
         * 识别节奏（不改变任何画面效果，只决定多久喂一帧给 HandLandmarker）。
         * 实测（RTX 5060 / 1440×900）：单次 detectForVideo 约 28–29ms，且它是同步的，
         * 每帧都调 = 主线程被占满，空闲态只有 32fps；限到 15Hz 立刻回到 151fps、10Hz 到 181fps。
         * 检不到手时没有动作可跟，12Hz 足够发现「手伸进来」；
         * 检到手后跟踪要跟得上，给 24Hz。两个数都只影响反应速度，不影响渲染。
         */
        detectHzHand: 24,
        detectHzIdle: 12,
    },
};

    /** 运行时状态，模块之间共享读写。 */
export const STATE = {
    mode: 'TREE',                  // TREE | SCATTER | FOCUS
    focusTarget: null,
    hand: { detected: false, x: 0, y: 0 },
    rotation: { x: 0, y: 0 },
    userControllingCamera: false,  // 鼠标拖拽期间暂停自转
    autoRotate: true,              // 树的自转开关（右下角「暂停旋转」按钮切换）
};

/**
 * 按设备能力挑一档画质，并把结果写回 CONFIG.particles。
 *
 * 判断依据有意保守：手机上跑满 1500 个装饰物 + 2000 粒金尘 + Bloom 会直接掉到
 * 十几帧，宁可少一点也要保证顺滑 —— 卡顿比粒子少更劝退。
 * 想强制某一档可以加 URL 参数：?quality=high|medium|low
 */
export function applyQuality() {
    const forced = new URLSearchParams(location.search).get('quality');
    // 必须用 hasOwnProperty：CONFIG.quality 是普通对象字面量，?quality=toString
    // 之类会顺着原型链取到函数，通过真值判断后解构出一堆 undefined，
    // 最终 setPixelRatio(NaN) 把画布尺寸变成 0，用户看到的是一片空白。
    const valid = forced !== null && Object.prototype.hasOwnProperty.call(CONFIG.quality, forced);
    const tier = valid ? forced : detectTier();

    const { count, dustCount, snowCount, garlandCount, pixelRatio } = CONFIG.quality[tier];
    Object.assign(CONFIG.particles, { count, dustCount, snowCount, garlandCount });
    Object.assign(CONFIG.render, { pixelRatio });
    CONFIG.activeQuality = tier;

    return tier;
}

function detectTier() {
    // 粗略指针 = 触摸屏，基本等同于手机 / 平板
    const isTouch = window.matchMedia?.('(pointer: coarse)').matches;
    const cores = navigator.hardwareConcurrency || 4;
    const narrow = Math.min(window.innerWidth, window.innerHeight) < 500;

    if (isTouch && (narrow || cores <= 4)) return 'low';
    if (isTouch || cores <= 4) return 'medium';
    return 'high';
}
