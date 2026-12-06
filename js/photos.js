/**
 * 照片：加载、做成金框拍立得、沿树身螺旋排布。
 */
import * as THREE from 'three';
import { CONFIG, STATE } from './config.js';
import { mainGroup, clock, camera, renderer } from './scene.js';
import { Particle, particleSystem } from './particle.js';
import { createPlaceholderTexture } from './utils.js';

/**
 * 黄金角。照片沿螺旋排布时只按高度算角度会退化：
 * 当照片数正好是 loops 的倍数（例如 3 张 / 3 圈），每张相差整圈，
 * 结果所有照片叠在同一条竖线上。叠加黄金角可以保证任意数量都均匀散开。
 */
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

const photoMeshGroup = new THREE.Group();
const textureLoader = new THREE.TextureLoader();

// 框体几何/材质共享，每张照片只新建一个平面
//
// 框做成"回"字形的镂空边框（外框 1.4×1.4、内孔 1.18×1.18、厚 0.06），而不是
// 原来的实心 Box。原因：照片飞到镜头前会翻滚，实体 Box 从背面看就是一整块金板，
// 观感像掉了张卡片；镂空之后背面能直接透出照片的另一面（照片材质本来就
// DoubleSide），既有相框的厚度感，又不用为每张照片多挂一个背面副本
// （那会 +10 draw call，飞行期间不能增开销）。
/** 照片组的基准缩放：所有飞行曲线都以它为基线，避免被中途打断后尺寸漂移。
 *
 * 0.8 → 0.94（+17.5%）：树上那些小图在 1440 宽的屏上只有 60px 上下，用户说"糊"，
 * 一部分其实是"太小看不清"。注意飞出的尺寸由 fitHoverScale() 按屏高占比独立算，
 * 不乘这个基准，所以这里放大不会把飞出的照片跟着放大两次。
 */
const PHOTO_BASE_SCALE = 0.94;

/**
 * 相邻两张照片之间的间隔（毫秒）。
 *
 * 10 张 1400px 的 JPEG 一次性并发进来时，decode + 上传纹理会同瞬间占满主线程，
 * 正好撞在开场第一帧上 —— 用户看到的就是"打开的一瞬间卡住"。
 * 串行 + 70ms 间隔把峰值摊成一条斜线：峰值等待从"10 张同时"降到"1 张"，
 * 总耗时约 0.7 秒，全部落在开场演出的 3.2 秒里，视觉上察觉不到。
 */
const PHOTO_LOAD_GAP_MS = 70;

const FRAME_OUTER = 0.7;
const FRAME_INNER = 0.59;
const FRAME_GEO = (() => {
    try {
        const shape = new THREE.Shape();
        shape.moveTo(-FRAME_OUTER, -FRAME_OUTER);
        shape.lineTo(FRAME_OUTER, -FRAME_OUTER);
        shape.lineTo(FRAME_OUTER, FRAME_OUTER);
        shape.lineTo(-FRAME_OUTER, FRAME_OUTER);
        shape.closePath();

        const hole = new THREE.Path();
        hole.moveTo(-FRAME_INNER, -FRAME_INNER);
        hole.lineTo(-FRAME_INNER, FRAME_INNER);
        hole.lineTo(FRAME_INNER, FRAME_INNER);
        hole.lineTo(FRAME_INNER, -FRAME_INNER);
        hole.closePath();
        shape.holes.push(hole);

        return new THREE.ExtrudeGeometry(shape, { depth: 0.06, bevelEnabled: false, curveSegments: 1 });
    } catch (err) {
        // 极端情况下（老 WebGL 实现拒绝带洞的 Shape）退回实心 Box，外观会差一点但不至于没有框
        console.warn('[tree] 镂空相框几何构建失败，回退实心框：', err);
        return new THREE.BoxGeometry(1.4, 1.4, 0.06);
    }
})();
const FRAME_MAT = new THREE.MeshStandardMaterial({
    color: CONFIG.colors.champagneGold,
    // metalness=1 且场景没有环境贴图 → 金属面没有任何可反射的东西，会渲成纯黑。
    // 0.45 + 一点自发光，才有肉眼可见的香槟金边。
    metalness: 0.45,
    roughness: 0.32,
    // 金框自己微微发光：Bloom 阈值是 0.65，只靠环境反射的金属面压不过去，
    // 加上一点自发光之后每张照片都有了一圈"描边"，和灯串同色系，
    // 远看是一串悬在树上的发光相框，近看才认得出是照片。
    emissive: 0x3a2408,
    emissiveIntensity: 0.28,
});

let layoutQueued = false;

export function initPhotos() {
    mainGroup.add(photoMeshGroup);

    // 手势切换照片走事件，而不是让手势模块 import 照片模块：
    // gestures.js 只负责"识别到挥手"，切不切、切到哪儿是这里的事。
    // 这样摄像头那边改阈值时不会碰到照片布局，反之亦然。
    // 翻页走"随机但不重复"的牌堆，不再顺着螺旋顺序数
    // 翻页必须"换一张并飞出来"：以前只调 nextPhoto() 改聚焦对象，
    // 结果按钮点了没反应 —— 屏幕上还是上一张悬着，聚焦却飘走了。
    window.addEventListener('xmas:photo-next', () => burstPhoto());
    window.addEventListener('xmas:photo-prev', () => burstPhoto(prevPhoto()));

    // 双指捏合 → 照片旋转着飞出；摊开手掌 → 全部飞回原位。
    // 同一时刻只允许一张在外面：burstPhoto() 起飞前会把别的先收回去
    // （用户要的是"悬停在正前方一张"，多张叠在一起会互相挡）。
    window.addEventListener('xmas:photo-burst', (e) => burstPhoto(e?.detail?.index));
    window.addEventListener('xmas:photo-return', () => returnPhotos());
}

export function photoCount() {
    return photoMeshGroup.children.length;
}

/**
 * 启动时加载照片。
 *
 * 旧版本会盲扫 `./images/(1..200).jpg`，失败再试 `.png` —— 每次打开页面最多
 * 400 个 404，控制台和 Network 面板直接被刷满。现在改成读一个可选的
 * manifest.json：文件不存在就静默回退到示例图。
 */
export async function loadInitialPhotos() {
    const local = await readManifest();

    // 顺序必须与 manifest 一致 —— 卡片的「第 n / 共 m 张」和捏合翻页都靠数组下标，
    // 并发加载虽然也是按序 push，但串行能保证"下标 n 就绪时 n-1 一定已就位"，
    // 中途捏合不会抽到还在加载的空位。
    const list = local.length
        ? local.map((name) => ({ url: `./images/${name}?v=${encodeURIComponent(CONFIG.preload.assetVersion || '1')}`, name }))
        : CONFIG.preload.fallbackImages.map((url) => ({ url, name: url.split('/').pop() }));

    const startedAt = performance.now();
    let firstAt = 0;
    let ok = 0;

    for (let i = 0; i < list.length; i++) {
        if (await loadPhoto(list[i].url, list[i].name)) {
            ok++;
            if (!firstAt) {
                firstAt = performance.now();
                console.info(`[photos] 首张就位 @ ${(firstAt - startedAt).toFixed(0)}ms`);
            }
        }
        // 最后一张后面不用再等，省 70ms
        if (i < list.length - 1) await sleepMs(PHOTO_LOAD_GAP_MS);
    }

    if (list.length) {
        console.info(`[photos] 全部就位 @ ${(performance.now() - startedAt).toFixed(0)}ms（${ok}/${list.length} 张，串行 ${PHOTO_LOAD_GAP_MS}ms 间隔）`);
    }

    // 一张都没加载成功（离线、或者外链图床挂了）就用本地生成的占位图兜底
    if (photoCount() === 0) {
        console.info('[tree] 未加载到任何照片，已挂上占位图。把照片放进 ./images/ 并列进 manifest.json 即可替换。');
        for (let i = 0; i < CONFIG.photos.placeholderCount; i++) {
            addPhotoToScene(createPlaceholderTexture(i));
        }
    }
}

/** setTimeout 的 promise 版：串行加载的节拍器。 */
function sleepMs(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 照片材质的着色器预热。
 *
 * renderer.compile(scene) 只编译"已经在场景图里"的材质，而照片与相框是在
 * loadPhoto 成功回调里才 new 出来往场景里塞的 —— 第一张进来时必然会当场编译
 * 一次 MeshBasicMaterial + 一次金框 MeshStandardMaterial，那一帧掉 50~150ms。
 * 这里用两个一次性探针网格（在场景里存在不到 1ms）把它们提前编译掉。
 */
export function warmupPhotoMaterials() {
    try {
        const t0 = performance.now();
        const probe = new THREE.Group();
        const tex = createPlaceholderTexture(0);
        const photoProbe = new THREE.Mesh(
            new THREE.PlaneGeometry(1, 1),
            new THREE.MeshBasicMaterial({ map: tex, side: THREE.DoubleSide })
        );
        const frameProbe = new THREE.Mesh(FRAME_GEO, FRAME_MAT);
        probe.add(photoProbe, frameProbe);
        mainGroup.add(probe);
        renderer.compile(mainGroup, camera);
        mainGroup.remove(probe);
        photoProbe.geometry.dispose();
        photoProbe.material.dispose();
        tex.dispose();
        return performance.now() - t0;
    } catch (err) {
        console.warn('[tree] 照片材质预热失败，忽略：', err);
        return -1;
    }
}

async function readManifest() {
    try {
        const res = await fetch(CONFIG.preload.manifest, { cache: 'no-cache' });
        if (!res.ok) return [];
        const list = await res.json();
        return Array.isArray(list) ? list.filter((n) => typeof n === 'string') : [];
    } catch {
        // 没有 manifest 是完全正常的情况，不值得打扰用户
        return [];
    }
}

/** 加载一张图；无论成功失败都 resolve，这样调用方可以等「全部尝试完毕」。 */
/**
 * 贴图清晰度：照片"糊"的主因是默认的双线性过滤 + 没有各向异性过滤。
 * 斜挂在树上、又被放大到屏幕正前方时，默认设置会明显发软。
 * anisotropy 取显卡上限（RTX 5060 上 16），minFilter 用三线性 mipmap，
 * magFilter 保持线性（放大时不糊、也不出锯齿块）。
 * 全程保留 mipmap：显存多 1/3，但悬停大图不会因为省显存而掉回低清。
 */
function sharpenTexture(texture) {
    try {
        if (!texture) return texture;
        texture.colorSpace = THREE.SRGBColorSpace;
        texture.minFilter = THREE.LinearMipmapLinearFilter;
        texture.magFilter = THREE.LinearFilter;
        texture.generateMipmaps = true;
        const maxAniso = renderer?.capabilities?.getMaxAnisotropy?.() ?? 1;
        texture.anisotropy = Math.max(1, maxAniso);
        texture.needsUpdate = true;
        return texture;
    } catch (err) {
        console.warn('[tree] 贴图过滤设置失败，用默认值：', err);
        return texture;
    }
}

function loadPhoto(url, name = '') {
    return new Promise((resolve) => {
        textureLoader.load(
            url,
            (texture) => {
                sharpenTexture(texture);
                addPhotoToScene(texture, { name });
                resolve(true);
            },
            undefined,
            () => {
                console.warn(`[tree] 照片加载失败：${url}`);
                resolve(false);
            }
        );
    });
}

export function addPhotoToScene(texture, meta = null) {
    if (photoCount() >= CONFIG.photos.maxCount) {
        texture.dispose();
        return false;
    }

    // 按原图比例缩放，长边固定 1.2，避免照片被拉变形
    let width = 1.2;
    let height = 1.2;
    if (texture.image) {
        const aspect = texture.image.width / texture.image.height;
        if (aspect > 1) height = width / aspect;
        else width = height * aspect;
    }

    const frame = new THREE.Mesh(FRAME_GEO, FRAME_MAT);
    frame.scale.set(width / 1.2, height / 1.2, 1);

    // 照片只做单面：以前是 DoubleSide，从树背面看过去也能看到照片内容，像张悬空底片。
    const photo = new THREE.Mesh(
        new THREE.PlaneGeometry(width, height),
        new THREE.MeshBasicMaterial({ map: texture, side: THREE.FrontSide })
    );
    photo.position.z = 0.03;   // 落在 0.06 厚的框体中间：正面盖住内孔

    // 背板：跟相框同一份材质（香槟金 + 微弱自发光），挡住从背后露出来的画面。
    // 法线绕 Y 转 180°，朝后；z 压在框体背面上一点，避免和框体共面闪烁。
    const back = new THREE.Mesh(new THREE.PlaneGeometry(width, height), FRAME_MAT);
    back.rotation.y = Math.PI;
    back.position.z = -0.0015;   // 贴回框背 1.5mm：0 会与框背面 z-fight，-0.028 会露出 2.8mm 的缝

    const group = new THREE.Group();
    group.add(frame, photo, back);
    group.scale.setScalar(PHOTO_BASE_SCALE);
    // 记死基准尺寸：飞行曲线一律用这个值当起止，不要读 mesh.scale.x。
    // 读当前值的话，一趟「飞出（放大 2.3 倍）→ 收回」中途被打断，基准就会被记成 0.64，
    // 之后再飞出来只有 0.64×2.3，用户看到的就是「点按钮出来的照片比捏合的小」。
    group.userData.baseScale = PHOTO_BASE_SCALE;

    photoMeshGroup.add(group);
    const particle = new Particle(group, 'PHOTO');

    // 给照片挂上它自己的纹理和来源名：单击看大图时要靠这里把 3D 里的
    // 那张图还原成全屏，而不是再按文件名去 fetch 一次（上传的图根本没有 URL）。
    particle.texture = texture;
    particle.photoName = meta?.name || '';
    particleSystem.push(particle);

    queueLayout();
    return true;
}

/** 沿树的锥面把照片排成螺旋。
 * 每加一张就重排一次是 O(n²)，所以合并到下一个微任务里只跑一次。
 */
function queueLayout() {
    if (layoutQueued) return;
    layoutQueued = true;
    queueMicrotask(() => {
        layoutQueued = false;
        updatePhotoLayout();
    });
}

export function updatePhotoLayout() {
    const photos = particleSystem.filter((p) => p.type === 'PHOTO');
    if (!photos.length) return;

    const fullH = CONFIG.particles.treeHeight;
    const h = fullH * 0.9;
    const stepY = h / photos.length;

    photos.forEach((p, i) => {
        const y = -h / 2 + stepY * i + stepY / 2;
        const normalizedH = (y + fullH / 2) / fullH;

        // 比树身半径再外扩 3，让照片浮在装饰物外面
        const r = Math.max(CONFIG.particles.treeRadius * (1.0 - normalizedH), 1.0) + 3.0;
        const angle = normalizedH * Math.PI * 2 * CONFIG.photos.loops + i * GOLDEN_ANGLE;

        p.posTree.set(Math.cos(angle) * r, y, Math.sin(angle) * r);
    });
}

/* ================= 照片导航（鼠标 / 键盘 / 手势共用） ================= */

/** 按树的排布顺序（下→上）返回所有照片粒子。 */
export function getPhotoSpots() {
    return particleSystem.filter((p) => p.type === 'PHOTO');
}

/** 当前聚焦照片在螺旋里的下标；没在聚焦就是 -1。 */
export function currentPhotoIndex() {
    const photos = getPhotoSpots();
    return photos.findIndex((p) => p.mesh === STATE.focusTarget);
}

/** 聚焦第 index 张，越界按环形处理。返回实际下标。 */
export function focusPhotoAt(index) {
    const photos = getPhotoSpots();
    if (!photos.length) return -1;

    const i = ((index % photos.length) + photos.length) % photos.length;
    // mode 归 gestures.js 所有：这里写 FOCUS 会和手势每帧重算的 mode 打架，
    // 散开态挥手翻页时会闪一下放大（摄像头专家报的护栏问题）。只设焦点。
    STATE.focusTarget = photos[i].mesh;
    return i;
}

/**
 * 切上/下一张。
 * 当前没在聚焦（TREE 或 SCATTER）时，按方向从第一张或最后一张起步 ——
 * 用户挥手的第一下就应该看到照片，而不是"先攒一次再切"。
 */
export function stepPhoto(dir = 1) {
    const photos = getPhotoSpots();
    if (!photos.length) return -1;

    const cur = currentPhotoIndex();
    const next = cur < 0 ? (dir > 0 ? 0 : photos.length - 1) : cur + dir;
    return focusPhotoAt(next);
}

/* ---------- 随机但不重复：一副洗好的"索引牌" ---------- */

/**
 * 一轮里还没出过的照片下标（牌堆）。取空了再重洗，所以 10 张照片
 * 一定连着出 10 张不同的，出满一轮才会有重复。
 */
let deck = [];
/** 已经出过的顺序，prevPhoto() 靠它回退。只留最近 n*3 张，不无限增长。 */
let deckHistory = [];
/** 上一轮最后一张，重洗时用来避开"新一轮第一张刚好接上上一轮最后一张"。 */
let lastDeckTail = -1;

/** Fisher-Yates 洗牌：结果均匀，且不产生额外数组（就地把 deck 打乱）。 */
function reshuffleDeck(n) {
    deck.length = 0;
    for (let i = 0; i < n; i++) deck.push(i);

    for (let i = n - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        const tmp = deck[i];
        deck[i] = deck[j];
        deck[j] = tmp;
    }

    // 重洗后第一张不能等于上一轮最后一张 —— 否则视觉上像"连出两次同一张"
    if (deck.length > 1 && deck[0] === lastDeckTail) {
        const tmp = deck[0];
        deck[0] = deck[1];
        deck[1] = tmp;
    }
}

/**
 * 随机取下一张（一轮之内不重复），并把它设为聚焦对象。
 * @returns {number} 实际下发的下标，失败 -1
 */
export function nextPhoto() {
    try {
        const photos = getPhotoSpots();
        const n = photos.length;
        if (!n) return -1;

        // 照片数量变了（用户中途上传/删除）就重洗，旧下标可能越界
        if (deck.length && deck.some((i) => i >= n)) reshuffleDeck(n);
        if (!deck.length) reshuffleDeck(n);

        const idx = deck.shift();
        lastDeckTail = idx;

        // 历史栈记一笔，prevPhoto() 才有得退
        deckHistory.push(idx);
        if (deckHistory.length > n * 3) deckHistory.shift();

        return focusPhotoAt(idx);
    } catch (err) {
        console.warn('[tree] 随机切下一张失败：', err);
        return -1;
    }
}

/**
 * 回退到上一张（按实际出过的顺序，不是硬倒序）。
 * 刚进页面还没出过任何一张时，退化成随机取一张。
 * @returns {number} 实际下发的下标，失败 -1
 */
export function prevPhoto() {
    try {
        const photos = getPhotoSpots();
        const n = photos.length;
        if (!n) return -1;

        const cur = currentPhotoIndex();
        // 历史栈末尾就是"当前这张"；先去掉它，再取前一张
        if (deckHistory.length && deckHistory[deckHistory.length - 1] === cur) {
            deckHistory.pop();
        }

        if (deckHistory.length) {
            let idx = deckHistory[deckHistory.length - 1];
            if (idx >= n) idx = n - 1;
            // 退回的那张要重新放回牌堆，否则它在本轮里再也不会被随机到
            if (!deck.includes(idx)) deck.push(idx);
            return focusPhotoAt(idx);
        }

        return nextPhoto();
    } catch (err) {
        console.warn('[tree] 回退上一张失败：', err);
        return -1;
    }
}

/**
 * 当前悬在外面的那张照片的下标（正在飞出去或已悬停）。
 * 没有照片在外面时返回 -1 —— 给大图/状态条判断用。
 */
export function currentOutIndex() {
    const photos = getPhotoSpots();
    for (let i = 0; i < photos.length; i++) {
        const st = photos[i].flight;
        // 只有正在飞出或已悬停才算"在外面"；树上没动过的照片是 null / idle，
        // 以前写成 phase !== 'back'，结果永远返回下标 0，按钮计数一直是"第 1 张"。
        if (st && (st.phase === 'out' || st.phase === FLIGHT_HOVER)) return i;
    }
    return -1;
}

/** 当前聚焦照片的文件名（没有就空串），给大图标题用。 */
export function currentPhotoName() {
    const photos = getPhotoSpots();
    const cur = currentPhotoIndex();
    return cur >= 0 ? photos[cur].photoName || '' : '';
}

/**
 * 金框的呼吸。
 * 所有照片共用一份 FRAME_MAT，所以这里只改一个数就是全树同步 —— 
 * 逐张错相位反而会让树看起来在"抽动"。
 */
export function updatePhotoFrames() {
    const t = clock.elapsedTime;
    FRAME_MAT.emissiveIntensity = 0.3 + 0.16 * Math.sin(t * 1.9 + 1.2);
    updatePhotoFlights(tickFlightClock());
}

/* ================= 照片飞出 / 飞回（捏合甩出 · 摊手收回） ================= */

/**
 * 为什么状态挂在 Particle 上、而不是在模块里另建一张表：
 * Particle.update() 每帧都会把 mesh.position 往 posTree 插值，只改这里的坐标
 * 会被下一帧覆盖回去。给粒子挂 flight 标记，update() 看到它就整帧跳过，
 * 位置/旋转/缩放全权交给下面三个函数；飞回结束时清掉标记，常规插值自然接管，
 * 画面上不会有一帧跳变。
 */
const FLIGHT_OUT_MS = 820;      // 甩出：缓出，先快后慢；短于 700ms 会像"瞬移"而不是飞行
const FLIGHT_BACK_MS = 760;     // 飞回：缓入缓出，稳稳落回原位
const FLIGHT_HOVER = 'hover';   // 停在半空悬浮
/**
 * 悬停尺寸：不再用固定倍数，而是按相机参数反算「屏幕上该多大」。
 * 用户的原话是"飞出的照片太小"——固定 2.3 倍在 1440×900 上只占屏高 ~35%，
 * 在手机上更小。改成按可视尺寸算：竖边占屏高 56%~62%，宽照片另外卡
 * 不超过可视宽 78%（竖屏手机是宽度先到上限，所以取两者较小值）。
 */
const HOVER_FILL_H = 0.59;      // 相框竖边 / 屏幕可视高度，56%~62% 取中
const HOVER_FILL_W = 0.78;      // 相框横边 / 屏幕可视宽度上限
const HOVER_DIST = 9.5;         // 悬停距离（世界单位），与 anchor.dist 一致
const FRAME_SPAN = 1.4;         // 相框外框边长：FRAME_OUTER 0.7 的两倍
const HOVER_SCALE = 2.3;        // 兜底倍数：拿不到相机参数时退回旧行为

/**
 * 算出"让照片在屏幕上占到目标比例"所需的 group 缩放。
 * 透视相机在距离 d 处的可视高度 = 2·d·tan(fov/2)，与屏幕像素无关，
 * 所以这个值是自适应的：换分辨率、换 fov、竖屏横屏都成立。
 * @param {THREE.PerspectiveCamera} cam 场景相机（取 fov / aspect）
 * @returns {number} group 缩放（不是相对基准的倍数，直接喂给 mesh.scale）
 */
function fitHoverScale(cam) {
    try {
        const fov = ((cam && Number.isFinite(cam.fov) ? cam.fov : 50) * Math.PI) / 180;
        const visibleH = 2 * HOVER_DIST * Math.tan(fov / 2);
        const aspect = cam && Number.isFinite(cam.aspect) && cam.aspect > 0
            ? cam.aspect
            : window.innerWidth / Math.max(1, window.innerHeight);
        const visibleW = visibleH * aspect;
        const byHeight = (HOVER_FILL_H * visibleH) / FRAME_SPAN;
        const byWidth = (HOVER_FILL_W * visibleW) / FRAME_SPAN;
        // 下限保底：极端窄屏（aspect < 0.3）时也不至于缩成邮票
        return Math.max(1.2, Math.min(byHeight, byWidth));
    } catch (err) {
        console.warn('[tree] 悬停尺寸自适应失败，退回固定倍数：', err);
        return PHOTO_BASE_SCALE * HOVER_SCALE;
    }
}
const FLIGHT_RECTIFY_START = 0.72;  // 飞出进度到这里开始把朝向揉正（1.0 时正对镜头）

// 全部预分配：每帧只做数值运算，不产生临时对象，也不碰 GC
const _axis = new THREE.Vector3();
const _scaleTmp = new THREE.Vector3();
const _quatTmp = new THREE.Quaternion();
const _eulerTmp = new THREE.Euler();
const _quatRolled = new THREE.Quaternion();   // 翻滚到当前的角度
const _quatFacing = new THREE.Quaternion();   // 正对镜头的角度

// 悬浮锚点用到的临时量：
// 照片要"飘在镜头前"，而照片的父级 mainGroup 一直在自转 —— 局部坐标里定死一个点，
// 树转过去照片就跟着转走、跑到侧面去。所以每帧按当前相机姿态反算一次局部坐标。
const _invMain = new THREE.Matrix4();
const _fwd = new THREE.Vector3();
const _right = new THREE.Vector3();
const _upAxis = new THREE.Vector3(0, 1, 0);
const _world = new THREE.Vector3();
const _anchorLocal = new THREE.Vector3();

/**
 * 把「镜头前 dist 处、右偏 right、上抬 up」的世界点换算成 mainGroup 的局部坐标。
 * @param {{dist:number,right:number,up:number}} anchor
 * @param {THREE.Vector3} out
 */
function resolveAnchorLocal(anchor, out) {
    camera.getWorldDirection(_fwd);
    _right.crossVectors(_fwd, _upAxis).normalize();
    _world.copy(camera.position)
        .addScaledVector(_fwd, anchor.dist)
        .addScaledVector(_right, anchor.right);
    _world.y += anchor.up;
    _invMain.copy(mainGroup.matrixWorld).invert();
    out.copy(_world).applyMatrix4(_invMain);
}

/** 墙钟 dt：main.js 的 clock.getDelta() 已被主循环消费，这里自己算一份。 */
let lastFlightAt = 0;
function tickFlightClock() {
    const now = performance.now();
    const dt = lastFlightAt ? Math.min((now - lastFlightAt) / 1000, 0.1) : 1 / 60;
    lastFlightAt = now;
    return dt;
}

function easeOutCubic(t) {
    return 1 - Math.pow(1 - t, 3);
}

function easeInOutQuad(t) {
    return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
}

/**
 * 让第 index 张照片旋转着飞出。
 * @param {number} [index] 缺省 = 当前聚焦那张，再缺省 = 第一张
 * @returns {number} 实际下发的下标，失败 -1
 */
export function burstPhoto(index) {
    try {
        const photos = getPhotoSpots();
        if (!photos.length) return -1;

        // 没指定下标就走牌堆：一次捏合 = 随机飞出一张没出过的
        const i = Number.isInteger(index) && index >= 0 && index < photos.length
            ? (focusPhotoAt(index), index)
            : nextPhoto();
        if (i < 0) return -1;
        const p = photos[i];
        if (!p || !p.mesh) return -1;

        // 切图时先把上一张收回去：不然点「下一张」会一张张叠在半空，
        // currentOutIndex() 也会一直返回最早那张的下标。
        returnPhotos(p);

        const cur = p.flight;

        // 起飞基线只认第一次：连续捏同一张时，归位目标必须是最初那个原位，
        // 否则会越飞越偏（第二捏拿"飞出去的位置"当原点）。
        const state = {
            phase: 'out',
            t: 0,
            dur: FLIGHT_OUT_MS,
            hoverT: 0,
            startPos: (cur && cur.startPos) ? cur.startPos : p.mesh.position.clone(),
            startQuat: (cur && cur.startQuat) ? cur.startQuat : p.mesh.quaternion.clone(),
            // 基线只认创建时记死的 0.8，不读当前 mesh.scale（会被中途打断的飞行带偏）
            startScale: p.mesh.userData.baseScale ?? ((cur && cur.startScale) || 0.8),
            // 悬停目标尺寸按相机现算：换窗口大小/竖屏时下一次飞出就用新值
            hoverScale: fitHoverScale(camera),
            fromPos: p.mesh.position.clone(),
            fromQuat: p.mesh.quaternion.clone(),
            fromScale: p.mesh.scale.x,
            outPos: new THREE.Vector3(),
            spinAxis: new THREE.Vector3(),
            spinTotal: 0,
        };

        // 落点：正对镜头前方正中，横向/纵向都不偏。
        // 之前 right 随机 ±4.5、up 随机 ±3，照片会飘到画面边上，用户说"要停在视角正前方"。
        // dist 固定 9.5：照片宽 1.2（1.4 框 ×0.8 缩放再 ×1.18），在默认 50° FOV 下约占屏高 40%，
        // 再近就顶满屏、再远就糊成一小块。坐标每帧按当前相机姿态重算（见 updatePhotoFlights），
        // 所以树在自转、用户拖视角时，照片始终正对眼前。
        state.anchor = {
            dist: HOVER_DIST,
            right: 0,
            up: 0,
        };
        resolveAnchorLocal(state.anchor, state.outPos);

        // 连续翻滚：轴以照片自身 Y 为主（左右翻，最容易看出"在转"），掺一点 X/Z
        // 让每一张的翻滚面不完全一样。总转角 720°~990°，飞完至少转两整圈 ——
        // 之前只转不到 180° 再突然停住，观感就是"平移了一下"，用户直接说不是旋转。
        _axis.set((Math.random() - 0.5) * 0.5, 1, (Math.random() - 0.5) * 0.5).normalize();
        state.spinAxis.copy(_axis);
        state.spinTotal = (Math.random() > 0.5 ? 1 : -1) * Math.PI * (4 + Math.random() * 1.5);

        p.flight = state;
        console.info(`[tree] 照片飞出：第 ${i + 1}/${photos.length} 张 ${p.photoName || ''}`);
        return i;
    } catch (err) {
        console.warn('[tree] 照片飞出失败：', err);
        return -1;
    }
}

/**
 * 所有在飞的照片一起飞回原位（摊开手掌）。
 * @returns {number} 被收回的张数
 */
export function returnPhotos(keep) {
    try {
        let n = 0;
        for (const p of particleSystem) {
            if (p.type !== 'PHOTO' || !p.flight) continue;
            // keep：正在切到的那一张不要被顺手收回去（否则切图瞬间新旧两张一起飞）
            if (keep && p === keep) continue;
            const st = p.flight;
            st.phase = 'back';
            st.t = 0;
            st.dur = FLIGHT_BACK_MS;
            st.fromPos.copy(p.mesh.position);
            st.fromQuat.copy(p.mesh.quaternion);
            st.fromScale = p.mesh.scale.x;
            n++;
        }
        if (n) console.info(`[tree] 照片归位：${n} 张`);
        return n;
    } catch (err) {
        console.warn('[tree] 照片归位失败：', err);
        return 0;
    }
}

/** 每帧推进一条飞行曲线；只有正在飞的那几张有开销，静止时是纯判断。 */
function updatePhotoFlights(dt) {
    for (const p of particleSystem) {
        const st = p.flight;
        if (!st) continue;
        const mesh = p.mesh;

        // 注意：不要用 STATE.mode 判断该不该收回照片。
        // 手势线程每帧都会按手掌姿态重算 mode（捏合→FOCUS、松手→SCATTER），
        // 靠它兜底会在照片刚飞出来的 0.6 秒内把它收走，用户看到的正是「飞出来又没了」。
        // 收回只由三条明确路径触发：摊掌/攥拳（gestures.js）、切形态按钮、收回按钮。
        if (st.phase === FLIGHT_HOVER) {
            // 悬浮：正对视角正中，不自转，只做"风里飘着"的轻微摇晃。
            // 之前是 0.6 rad/s 持续自转，用户说悬停后一直在转很晃眼，只要呼吸感。
            // 用 st.hoverT 这个累计时钟（每帧 += dt）而不是 performance.now()，
            // 掉帧/切后台回来时相位是连续的，不会突然跳一下。
            resolveAnchorLocal(st.anchor, _anchorLocal);
            st.hoverT += dt;
            const ht = st.hoverT;

            // 尺寸锁在起飞时算好的值：窗口在悬停期间被拖动也不会忽大忽小
            if (st.hoverScale) mesh.scale.setScalar(st.hoverScale);

            // 位置：0.03 量级微漂（在 dist 9.5 处约合屏宽 0.3%，肉眼几乎不位移）
            mesh.position.set(
                _anchorLocal.x + Math.sin(ht * 0.8) * 0.03,
                _anchorLocal.y + Math.sin(ht * 1.13 + 1.2) * 0.025,
                _anchorLocal.z + Math.cos(ht * 0.95) * 0.02
            );

            // 朝向：先每帧对镜头回正，再叠摇晃。
            // 不能用一个固定的"起飞完的朝向"当基准 —— 照片是 mainGroup 的子级，
            // 树的自转会把它的世界朝向一起带歪（实测 3 秒偏了 85°，照片变侧面对着人）。
            // lookAt 吃世界坐标，内部换算到局部，所以父级怎么转它都正对镜头。
            mesh.lookAt(camera.position);
            _quatFacing.copy(mesh.quaternion);

            // 摇晃：yaw 峰峰 0.05 rad（≈2.9°）、pitch ±0.011 rad，
            // 看得出在"呼吸"但不晃眼；合计不超过 ±3°（用户要的"轻微摇晃"）。
            _eulerTmp.set(
                0.011 * Math.sin(ht * 0.9 + 0.7),
                0.019 * Math.sin(ht * 1.1) + 0.006 * Math.sin(ht * 2.7),
                0.007 * Math.sin(ht * 0.6 + 0.4)
            );
            _quatTmp.setFromEuler(_eulerTmp);
            mesh.quaternion.copy(_quatFacing).multiply(_quatTmp);
            continue;
        }

        st.t += dt * 1000;
        const raw = Math.min(1, st.t / st.dur);

        if (st.phase === 'out') {
            resolveAnchorLocal(st.anchor, _anchorLocal);
            const e = easeOutCubic(raw);
            mesh.position.lerpVectors(st.fromPos, _anchorLocal, e);
            // 绕自身轴连续翻滚：角度按缓动曲线增长，总转角 spinTotal（≥720°）。
            // 用绝对角度而不是逐帧累加，拖慢到 30fps 时转角也不会少。
            mesh.quaternion.copy(st.fromQuat)
                .multiply(_quatTmp.setFromAxisAngle(st.spinAxis, st.spinTotal * e));

            // 末段 28% 把翻滚"收"进正对镜头的姿势：
            // 翻滚停在哪个角度是随机的，直接停会斜着挂在眼前（用户看着像"歪了个框"）。
            // 这里不是冻结旋转 —— 是边转边把朝向揉正，进 hover 时正好正面朝你。
            if (raw > FLIGHT_RECTIFY_START) {
                const k = easeOutCubic(Math.min(1, (raw - FLIGHT_RECTIFY_START) / (1 - FLIGHT_RECTIFY_START)));
                _quatRolled.copy(mesh.quaternion);
                mesh.lookAt(camera.position);   // lookAt 吃世界坐标，内部会换算到 mainGroup 局部
                _quatFacing.copy(mesh.quaternion);
                mesh.quaternion.copy(_quatRolled).slerp(_quatFacing, k);
            }
            // 放大到约 2.3 倍再飞：dist 9.5 + 默认 50° FOV 下，1.12 单位宽的照片
            // 渲染出来只有 ~13% 屏高（远处一个小方块，看不清脸）。
            // 2.3 倍后约 29% 屏高 —— 人像能看清，又不至于把树整个糊住。
            // 放大到 hoverScale 再飞：这个值是按「屏高 56%~62%」反算的绝对缩放
            // （见 fitHoverScale），不是相对基准的倍数，所以基准放大不会叠加两次。
            _scaleTmp.setScalar(THREE.MathUtils.lerp(st.fromScale, st.hoverScale ?? st.startScale * HOVER_SCALE, e));
            mesh.scale.copy(_scaleTmp);
            if (raw >= 1) {
                st.phase = FLIGHT_HOVER;
                st.hoverT = 0;
            }
        } else {
            const e = easeInOutQuad(raw);
            mesh.position.lerpVectors(st.fromPos, st.startPos, e);
            mesh.quaternion.copy(st.fromQuat).slerp(st.startQuat, e);
            _scaleTmp.setScalar(THREE.MathUtils.lerp(st.fromScale, st.startScale, e));
            mesh.scale.copy(_scaleTmp);
            if (raw >= 1) {
                // 三样都精确落在起飞前记录的基线上，再清标记让 update() 接管
                mesh.position.copy(st.startPos);
                mesh.quaternion.copy(st.startQuat);
                mesh.scale.setScalar(st.startScale);
                p.flight = null;
            }
        }
    }
}

export function handleImageUpload(event) {
    const files = Array.from(event.target.files || []).filter((f) => f.type.startsWith('image/'));

    // 必须在任何早退之前清空：否则用户选了一个筛完为空的文件夹（比如里面都是
    // 浏览器报不出 MIME 的 .heic），再选同一个文件夹时 change 事件根本不会触发，
    // 按钮看起来就像坏了。
    event.target.value = '';

    if (!files.length) return;

    const room = CONFIG.photos.maxCount - photoCount();
    if (room <= 0) {
        console.warn(`[tree] 已达到 ${CONFIG.photos.maxCount} 张上限，忽略本次选择`);
        return;
    }
    if (files.length > room) {
        console.warn(`[tree] 选中 ${files.length} 张，只加载前 ${room} 张（上限 ${CONFIG.photos.maxCount}）`);
    }

    files.slice(0, room).forEach((file) => {
        // 用 object URL 而不是 FileReader 的 base64：后者会把整张图以字符串
        // 形式多留一份在内存里，选文件夹时很容易把内存吃满。
        const url = URL.createObjectURL(file);
        textureLoader.load(
            url,
            (texture) => {
                sharpenTexture(texture);
                addPhotoToScene(texture, { name: file.name });
                URL.revokeObjectURL(url);
            },
            undefined,
            () => {
                console.warn(`[tree] 无法读取 ${file.name}`);
                URL.revokeObjectURL(url);
            }
        );
    });
}
