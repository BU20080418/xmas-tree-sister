/**
 * Three.js 场景搭建：渲染器、相机、灯光、环境贴图、Bloom 后期、鼠标轨道控制。
 *
 * 这里导出的 scene / camera / mainGroup 等是 ES Module 的 live binding，
 * 其他模块 import 后拿到的始终是 initScene() 赋值之后的实例。
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

import { CONFIG, STATE } from './config.js';

export let scene;
export let camera;
export let renderer;
export let composer;
export let controls;
/** Bloom pass 单独导出：星芒呼吸和「聚树时辉光变亮」都要在线改它的 strength。 */
export let bloomPass;

/**
 * Bloom 的后处理分辨率相对主画的比值。
 * 辉光本来就是低频信息，半分辨率肉眼几乎看不出来，但填充率直接砍到 1/4 ——
 * 这是整套后处理里最划算的一刀，弱显卡和手机全靠它。
 */
let bloomScale = 0.5;

/**
 * 辉光的后处理分辨率。
 *
 * 之前 perf 在"像素比到底还卡"时直接把 bloomPass.enabled=false ——
 * 用户看到的结果就是「运行到一半光照效果没了」（辉光=这套画面的暖光基调，
 * 关掉整棵树立刻变平）。现在改成只降辉光的后处理分辨率，柔光还在，
 * 只是细腻度下降；帧率回来再升回去，永不带"永久关闭"。
 */
export function setBloomScale(scale) {
    bloomScale = Math.max(0.18, Math.min(1, scale));
    const pr = renderer.getPixelRatio();
    bloomPass.setSize(
        window.innerWidth * pr * bloomScale,
        window.innerHeight * pr * bloomScale
    );
    CONFIG.render.bloomScale = bloomScale;
}
export function getBloomScale() {
    return bloomScale;
}

// 后处理预热用的极小尺寸。只是为了让 program / VAO / mip 链先建一遍，
// 不参与任何显示，所以 64 这个量级足够，再小反而会让 mip 级数塌掉。
const WARMUP_SIZE = 64;

/** 整棵树（装饰物 + 金尘 + 照片）都挂在这个 group 上，方便整体旋转。 */
export let mainGroup;

/**
 * 夜空球壳与星空的总开关（?sky=0 关掉）。
 *
 * 留着开关不是为了好看：天球是一次全屏填充，在核显/手机上它是开场里
 * 唯一一个"每个像素都要付费"的东西；关掉之后画面退回纯色背景，
 * 亮度直方图不变、对比度掉一档，但能救回 3–5 帧。用户机器跑不动时
 * 有这条退路，比硬扛好。
 */
const SKY_ENABLED = new URLSearchParams(location.search).get('sky') !== '0';

export const clock = new THREE.Clock();

/**
 * 默认视距。config 里写的是 50，但实测 1440×900 下树只占画面高度 62%，
 * 左右两大片空天，"一棵树"看着像"远处一个摆件"。
 * 收到 43.5：可视高度 = 2·43.5·tan(21°) ≈ 33.4，树连同顶星约 27 单位 → 占比 81%。
 * 顶星（y≈12.6）和树底（y=-12）都在 ±16.7 的纵向视野内，不会出框。
 * 开场动画从这里往前推：INTRO_CAM_Z(68) → CAMERA_DISTANCE。
 */
export const CAMERA_DISTANCE = 43.2;

export function initScene() {
    const container = document.getElementById('canvas-container');

    scene = new THREE.Scene();
    scene.background = new THREE.Color(CONFIG.colors.bg);
    scene.fog = new THREE.FogExp2(CONFIG.colors.fog, 0.015);

    camera = new THREE.PerspectiveCamera(42, window.innerWidth / window.innerHeight, 0.1, 1000);
    camera.position.set(0, 3.05, CAMERA_DISTANCE);

    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
    renderer.setSize(window.innerWidth, window.innerHeight);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, CONFIG.render.pixelRatio));
    renderer.toneMapping = THREE.ReinhardToneMapping;
    renderer.toneMappingExposure = 2.2;
    container.appendChild(renderer.domElement);

    // GPU 掉上下文（驱动重启、笔记本切换独显/核显、长时间挂着后在后台被回收）
    // 之后，EffectComposer 的那几个 render target 会变成空壳，
    // 表现就是"画面还在、树也在，但暖光/辉光全没了"——正是用户反馈的
    // 「运行到一半，光照效果没了」。这里必须 preventDefault 才会有 restored 事件，
    // 恢复后重新走一遍尺寸与辉光设置，并顺手把 enabled 抢回来。
    renderer.domElement.addEventListener('webglcontextlost', (e) => {
        e.preventDefault();
        console.warn('[scene] WebGL 上下文丢失，等待恢复…');
    }, false);
    renderer.domElement.addEventListener('webglcontextrestored', () => {
        try {
            const pr = renderer.getPixelRatio();
            if (composer) composer.setSize(window.innerWidth, window.innerHeight);
            if (bloomPass) {
                bloomPass.enabled = true;
                bloomPass.setSize(window.innerWidth * pr * bloomScale, window.innerHeight * pr * bloomScale);
            }
            console.info('[scene] WebGL 上下文已恢复，辉光与后处理尺寸已重建');
        } catch (err) {
            console.warn('[scene] 上下文恢复后重建失败：', err);
        }
    }, false);

    mainGroup = new THREE.Group();
    scene.add(mainGroup);

    setupEnvironment();
    if (SKY_ENABLED) {
        createNightSky();
        createStarfield();
    }
    setupLights();
    setupControls();
    setupPostProcessing();

    window.addEventListener('resize', onResize);
}

/**
 * 渐变夜空：一个巨大的球壳，用顶点色从"地平线的深蓝"渐变到"天顶的近黑"。
 *
 * 纯色 background 在 144 缩放里是一块死板的板子 —— 树冠上方的暗区和下方
 * 一样黑，整张画面没有纵深。顶点色球壳只多 1 次 draw call（2016 个三角），
 * 却给了画面一个"天"：树顶的金光有地方散开，画面下半截也沉得下去。
 *
 * 不开雾（fog:false）：FogExp2 会把 300 米外的球壳染成雾色，渐变直接消失。
 */
function createNightSky() {
    const R = 300;
    const geometry = new THREE.SphereGeometry(R, 32, 16);
    const position = geometry.attributes.position;
    const colors = new Float32Array(position.count * 3);

    const zenith = new THREE.Color(0x02040c);   // 天顶：近黑蓝
    const horizon = new THREE.Color(0x0d2038);  // 地平：一点点冷蓝
    const below = new THREE.Color(0x04080f);    // 地面以下：压到底

    const c = new THREE.Color();
    for (let i = 0; i < position.count; i++) {
        const y = position.getY(i) / R;         // -1 → 1
        if (y >= 0) {
            // 指数 0.7：让亮度集中在靠近地平的一圈，天顶迅速暗下去，
            // 这比线性渐变更像真实夜空（线性会读成一块灰蓝的布）
            c.copy(horizon).lerp(zenith, Math.pow(y, 0.7));
        } else {
            c.copy(horizon).lerp(below, Math.pow(-y, 0.5));
        }
        colors[i * 3] = c.r;
        colors[i * 3 + 1] = c.g;
        colors[i * 3 + 2] = c.b;
    }
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));

    const material = new THREE.MeshBasicMaterial({
        vertexColors: true,
        side: THREE.BackSide,
        depthWrite: false,
        fog: false,
    });

    const sky = new THREE.Mesh(geometry, material);
    // 球壳永远包着相机，视锥剔除算包围球反而是浪费
    sky.frustumCulled = false;
    sky.renderOrder = -1;      // 先画天，后面的东西自然压上去
    scene.add(sky);
}

/**
 * 星空：200 个点，关闭 sizeAttenuation。
 *
 * 开了之后 size 是"世界单位"，星星在 200 米外会缩成不足一个像素、
 * 时隐时现地闪（亚像素采样）；关掉之后 size 直接是像素，画面缩放时
 * 星星大小恒定，这才像"远处的星"而不是"近处飘的灰"。
 */
function createStarfield() {
    const COUNT = 200;
    const positions = new Float32Array(COUNT * 3);

    for (let i = 0; i < COUNT; i++) {
        const r = 180 + Math.random() * 90;
        const theta = Math.random() * Math.PI * 2;
        // 只铺在上半球（phi 上限取到 0.15π 附近），地平线以下不点星
        const phi = Math.acos(0.12 + Math.random() * 0.88);
        positions[i * 3] = r * Math.sin(phi) * Math.cos(theta);
        positions[i * 3 + 1] = r * Math.cos(phi);
        positions[i * 3 + 2] = r * Math.sin(phi) * Math.sin(theta);
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));

    const material = new THREE.PointsMaterial({
        color: 0xdceaff,
        size: 1.7,
        sizeAttenuation: false,
        transparent: true,
        opacity: 0.85,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        fog: false,
    });

    const stars = new THREE.Points(geometry, material);
    stars.frustumCulled = false;
    scene.add(stars);
}

function setupEnvironment() {
    const pmrem = new THREE.PMREMGenerator(renderer);
    scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    pmrem.dispose();
}

function setupLights() {
    scene.add(new THREE.AmbientLight(0xffffff, 0.6));

    const innerLight = new THREE.PointLight(0xffaa00, 2, 20);
    innerLight.position.set(0, 5, 0);
    mainGroup.add(innerLight);

    const spotGold = new THREE.SpotLight(0xffcc66, 1200);
    spotGold.position.set(30, 40, 40);
    spotGold.angle = 0.5;
    spotGold.penumbra = 0.5;
    scene.add(spotGold);

    // 蓝色背光，营造月光感
    const spotBlue = new THREE.SpotLight(0x6688ff, 800);
    spotBlue.position.set(-30, 20, -30);
    scene.add(spotBlue);

    const fill = new THREE.DirectionalLight(0xffeebb, 0.8);
    fill.position.set(0, 0, 50);
    scene.add(fill);

    // 暖色轮廓光（rim）：从树的右后上方打过来，只在球体的边缘留下一道金边。
    // 之前树和背景之间是一道硬切的分界 —— 深绿针叶直接撞进午夜蓝的夜空。
    // 加一盏低角度背光之后，轮廓上出现一条 1–2 像素的暖边，整棵树"从背景里
    // 浮出来"了。DirectionalLight 不增加 draw call，代价只是着色器里多一次光照循环。
    const rim = new THREE.DirectionalLight(0xff9a3c, 1.5);
    rim.position.set(-26, 9, -30);
    scene.add(rim);
}

/**
 * 鼠标 / 触摸控制。
 * 之前的版本 import 了 OrbitControls 却从未实例化，所以没有摄像头时整个项目是不能交互的。
 */
function setupControls() {
    controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.06;
    controls.enablePan = false;
    controls.minDistance = CONFIG.camera.minDistance;
    controls.maxDistance = CONFIG.camera.maxDistance;
    // 视点对准树身中段（树 y 从 -12 到 +12，顶星在 12.6）。
    // 原来是 (0,2,0)：视平线压在树的上半段，整棵树在画面里偏下，
    // 于是"把树放大"时先撞到底边 —— 拉近只会裁掉树根，并不能占到更多画面。
    controls.target.set(0, 3.05, 0);

    // 用户拖拽时暂停树的自转，松手后恢复，避免两种旋转叠加导致晕眩。
    controls.addEventListener('start', () => { STATE.userControllingCamera = true; });
    controls.addEventListener('end', () => { STATE.userControllingCamera = false; });

    controls.update();
}

function setupPostProcessing() {
    // Bloom 在所有档位都保留：这套「香槟金辉光」是项目的整个视觉基调，
    // 关掉之后画面会立刻发灰发平。它的开销主要跟分辨率走，
    // 所以低配档是靠降 pixelRatio 和粒子数来省，而不是砍掉辉光。
    const pr = renderer.getPixelRatio();

    // —— 小尺寸预热 ——
    // 实测 `[intro] 预热 1431ms：编译 18 / 后处理首渲 1397`：着色器编译只有 18ms，
    // 1.4 秒全花在 Bloom 那 5 级 mip 的 render target 首次分配 + 全屏 pass 首次建 FBO 上。
    // 所以先用 64×64 把整条链跑一遍：FBO 只有几十 KB，但要编译的 program、
    // 要建的 VAO、要走的 setSize→mip 链一次不少。之后切回真实尺寸时只剩内存分配。
    //
    // 注意：EffectComposer 的构造函数就会按当前 drawingBufferSize 分配 render target，
    // 所以 64×64 的 target 必须在构造时就塞进去 —— 构造完再 setSize 就晚了，
    // 那时大 FBO 已经分配完，这一趟预热等于没做。
    const warmupTarget = new THREE.WebGLRenderTarget(WARMUP_SIZE, WARMUP_SIZE, {
        type: THREE.HalfFloatType,
    });
    composer = new EffectComposer(renderer, warmupTarget);
    composer.addPass(new RenderPass(scene, camera));

    bloomPass = new UnrealBloomPass(
        new THREE.Vector2(WARMUP_SIZE, WARMUP_SIZE * bloomScale),
        1.5, 0.4, 0.85
    );
    bloomPass.threshold = 0.65;
    bloomPass.strength = 0.5;
    bloomPass.radius = 0.4;
    composer.addPass(bloomPass);

    try {
        const t0 = performance.now();
        composer.setSize(WARMUP_SIZE, WARMUP_SIZE);
        bloomPass.setSize(WARMUP_SIZE * bloomScale, WARMUP_SIZE * bloomScale);
        composer.render();
        const warmMs = performance.now() - t0;
        console.info(`[scene] 小尺寸预热 ${warmMs.toFixed(0)}ms @ ${WARMUP_SIZE}×${WARMUP_SIZE}`);
        CONFIG.render.warmupComposerMs = Math.round(warmMs);
    } catch (err) {
        // 预热失败只是慢一点，绝不能挡住渲染循环
        console.warn('[scene] 小尺寸预热失败，忽略：', err);
    }

    // 切回真实尺寸：如果上面把 program 缓存住了，这里应该只剩 FBO 分配。
    composer.setSize(window.innerWidth, window.innerHeight);
    bloomPass.setSize(
        window.innerWidth * pr * bloomScale,
        window.innerHeight * pr * bloomScale
    );
}

/**
 * 自适应分辨率用：同时改主画和合成的像素比。
 *
 * 只改 renderer 不行 —— EffectComposer 自己缓存了一份 pixelRatio，
 * 两边不一致时后处理会把画面按旧尺寸重采样，看起来像糊了一层。
 * bloom 走独立尺寸，最后单独再压一次 scale。
 */
export function setRenderPixelRatio(value) {
    const pr = Math.max(0.65, Math.min(value, window.devicePixelRatio || 1));
    renderer.setPixelRatio(pr);
    composer.setPixelRatio(pr);
    composer.setSize(window.innerWidth, window.innerHeight);
    bloomPass.setSize(
        window.innerWidth * pr * bloomScale,
        window.innerHeight * pr * bloomScale
    );
    CONFIG.render.activePixelRatio = pr;
}

function onResize() {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
    composer.setSize(window.innerWidth, window.innerHeight);

    // composer.setSize 会把每个 pass 拉回全分辨率，所以 bloom 必须在它之后再压回去。
    const pr = renderer.getPixelRatio();
    bloomPass.setSize(
        window.innerWidth * pr * bloomScale,
        window.innerHeight * pr * bloomScale
    );
}
