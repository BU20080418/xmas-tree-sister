/**
 * 单个粒子的行为：在「树形」「散开」「聚焦」三种目标位置之间插值。
 */
import * as THREE from 'three';
import { CONFIG } from './config.js';
import { camera, mainGroup, clock } from './scene.js';
import { damp } from './utils.js';

/**
 * 复用的临时对象。
 * 原来的实现每个粒子每帧都 `new THREE.Vector3(s,s,s)`，FOCUS 模式下还要再
 * `new THREE.Matrix4().invert()` —— 3500 个粒子 × 60fps 就是每秒二十多万个
 * 一次性对象，GC 压力全浪费在这上面了。
 */
const _tmpScale = new THREE.Vector3();
const _tmpTarget = new THREE.Vector3();
// 照片跟锥面的关系：1.02 倍锥半径 + 0.02 外移，正好贴住不穿模
const PHOTO_CONE_GAP = 1.02;
// 树上小照片的放大系数：基准 0.94 → 1.12（+19%），远看能认出画面内容
const PHOTO_TREE_SCALE_BOOST = 1.30;   // 树上照片比原尺寸放大 30%：1.55 时压到相邻两张，缩一点更透气
const _invMatrix = new THREE.Matrix4();
const _camLocal = new THREE.Vector3();
const _worldPos = new THREE.Vector3();
const _worldDir = new THREE.Vector3();
const _tmpDir = new THREE.Vector3();
const _tmpToCam = new THREE.Vector3();

/** FOCUS 模式下被选中照片飞到的位置（世界坐标）。 */
const FOCUS_WORLD_POS = new THREE.Vector3(0, 2, 35);

export const particleSystem = [];

/** 所有 InstancedMesh，每帧统一置一次 needsUpdate。 */
export const instancedMeshes = [];

/** 金尘专用的 InstancedMesh：TREE 模式下整组隐藏，跳过逐粒子更新。 */
const dustMeshes = new Set();

/** 上一帧的形态，用来只在切换的那一帧做一次性的显隐处理。 */
let lastMode = null;

export function registerInstancedMesh(mesh, tag) {
    instancedMeshes.push(mesh);
    if (tag === 'dust') dustMeshes.add(mesh);
    return mesh;
}

export class Particle {
    /**
     * @param {THREE.Object3D} mesh
     *   照片是真正在场景图里的 Group；装饰物和金尘则是**游离的 Object3D**
     *   —— 它不进场景图，只当一个持久的变换容器（位置 / 旋转 / 缩放），
     *   每帧把合成好的矩阵写进对应 InstancedMesh 的第 index 个实例。
     *   这样 3500 个粒子从 3500 次 draw call 压缩到 6 次。
     * @param {{mesh: THREE.InstancedMesh, index: number} | null} instanced
     */
    constructor(mesh, type, isDust = false, instanced = null) {
        this.mesh = mesh;
        this.type = type;
        this.isDust = isDust;
        this.instanced = instanced;

        this.posTree = new THREE.Vector3();
        this.posScatter = new THREE.Vector3();
        this.baseScale = mesh.scale.x;

        /**
         * 飞出/飞回时的接管标记（photos.js 写入）。
         * 非空表示这张照片正被脚本手动驱动位置与旋转，本类的 update() 直接跳过它，
         * 否则每帧的 lerp(posTree) 会把飞出去的坐标立刻拉回来。
         * 归位动画结束时 photos.js 会把它置回 null，插值自然接管。
         */
        this.flight = null;

        const speedMult = type === 'PHOTO' ? 0.3 : 2.0;
        this.spinSpeed = new THREE.Vector3(
            (Math.random() - 0.5) * speedMult,
            (Math.random() - 0.5) * speedMult,
            (Math.random() - 0.5) * speedMult
        );

        this.calculatePositions();
        this.initIntroState();
    }

    /**
     * 出场动画的起始状态（一次性算好，之后开场状态机只读不写）。
     *
     * introFrom：远处随机球壳上的出发位置。半径 18–34 是为了让粒子一开始就在
     *   画幅边缘之外，镜头推近时才"涌"进画面；全挤在树内部就只剩一团噪点。
     * introSpin：汇聚时的额外旋转角。乘 (1-ease) 衰减到 0 —— 这样粒子走的是
     *   一段向内收紧的弧线（漩涡），而不是所有点沿直线插值成"球体塌陷"。
     * lightDelay：自下而上的点亮延迟，取粒子在树上的归一化高度。
     */
    initIntroState() {
        const r = 18 + Math.random() * 16;
        const theta = Math.random() * Math.PI * 2;
        const phi = Math.acos(2 * Math.random() - 1);
        this.introFrom = new THREE.Vector3(
            r * Math.sin(phi) * Math.cos(theta),
            r * Math.cos(phi) * 0.8 + 3,
            r * Math.sin(phi) * Math.sin(theta)
        );
        this.introSpin = (Math.random() < 0.5 ? -1 : 1) * (0.9 + Math.random() * 1.7);

        const h = CONFIG.particles.treeHeight;
        const normY = THREE.MathUtils.clamp((this.posTree.y + h / 2) / h, 0, 1);
        // 照片固定在最后一批亮：Chief 要求汇聚途中别点亮照片，
        // 「照片落到螺旋位再亮起来」才读得出"挂上去"这个动作。
        this.lightDelay = this.type === 'PHOTO' ? 0.82 : normY * 0.62 + Math.random() * 0.08;
    }

    calculatePositions() {
        this.randomizeScatterPosition(this.isDust ? 12 : 8, this.isDust ? 20 : 12);

        if (this.type === 'PHOTO') {
            // 照片的树形位置由 photos.js 的 updatePhotoLayout() 统一排布
            this.posTree.set(0, 0, 0);
            return;
        }

        const h = CONFIG.particles.treeHeight;
        const rBase = CONFIG.particles.treeRadius;
        const { garlandTurns, garlandBand, garlandRatio, needleDensityPow } = CONFIG.particles;

        // 按材质分工，而不是让所有粒子共用一套撒点规则：
        //   针叶方块 → 填满整个锥体体积，树才是"实心"的；
        //   装饰球/拐杖糖 → 只贴锥面，一部分钉到螺旋灯串上。
        // 混在一起随机会出现两种毛病：装饰球埋进树心里看不见，针叶浮在表面像纸屑。
        const isOrnament = this.type === 'GOLD_SPHERE' || this.type === 'RED' || this.type === 'CANE';

        let t;
        let angle;
        let r;
        let onGarland = false;
        let garlandArm = 1;

        if (isOrnament) {
            if (Math.random() < garlandRatio) {
                // 双螺旋：一条主螺旋（外圈、正向）+ 一条反向螺旋（内圈、相位差 180°）。
                // 单螺旋侧看只有一条线，树身中段是空的；两条反向缠绕之后，
                // 交叉处会自然形成菱形的"藤编"结构，锥体一下就有了体积感。
                // 两条半径不同（0.95 / 0.78）是必须的：等半径会互相穿模，
                // 在交叉点叠成一颗特别亮的球，Bloom 之后就是一个白斑。
                onGarland = true;
                garlandArm = Math.random() < 0.5 ? 1 : -1;
                t = garlandBand[0] + Math.random() * (garlandBand[1] - garlandBand[0]);
                angle = garlandArm * t * garlandTurns * Math.PI * 2 + (garlandArm > 0 ? 0 : Math.PI);
            } else {
                // 疏密呼吸：指数压到 0.65，装饰物更贴底部堆一圈，
                // 往上是渐稀的"星星点点"。原来 0.8 时上下一半厚，
                // 侧看像一排排挂零件的货架。
                t = Math.pow(Math.random(), 0.65);
                // 底部 8% 密度减半：锥底边缘是半径最大的一圈，往外散时最容易
                // 掉到雪面上，截图上就是"树底下面还有零散装饰球"。半数的点
                // 重抛到 8% 以上，底沿立刻收干净，又不至于让底部空一圈。
                if (t < 0.08 && Math.random() < 0.5) t = 0.08 + Math.random() * 0.92;
                // 下界钳死：任何装饰物都不许贴到树底或更低
                t = Math.max(t, 0.02);
                angle = Math.random() * Math.PI * 2;
            }
        } else {
            // 针叶：体积内均匀撒点。半径取 sqrt(rand) 是必须的 —— 直接 rand 会让点
            // 挤在轴线上，横截面变成一个中心发亮的圆饼。
            t = Math.pow(Math.random(), needleDensityPow);
            angle = Math.random() * Math.PI * 2;
        }

        // 锥面半径随高度收敛。指数 0.85 让中上部保持一点胖度（顶不尖），
        // 底部 t→0 时严格等于 rBase —— 原来靠 Math.max(...,0.5) 兜底，
        // 底部只是"没超太多"，不是"收得回来"。
        const rMax = rBase * Math.pow(1 - t, 0.85);

        if (onGarland) {
            r = rMax * (garlandArm > 0 ? 0.95 : 0.78);
        } else if (isOrnament) {
            // 上限压到 0.95：球自己有半径 0.5，贴到 1.0 就有一半挂在锥面外，
            // 远看就是"树底一圈飘点"。
            r = rMax * (0.82 + Math.random() * 0.13);
            // 底部抖动上限 0.06，且越靠下越收紧 —— 树底要收成一个稳的圆盘。
            r += (Math.random() * 2 - 1) * 0.06 * (1 - Math.min(1, t / 0.25));
        } else {
            r = rMax * Math.sqrt(Math.random()) * 0.97;
        }

        // 底盘收口。t→0 时锥半径回到 rBase=8，相机只要略高于树心，这个半径 8 的
        // 大圆盘就会被俯视"摊开"成一条两三百像素高的弧 —— 截图上树底下面那一片
        // 零散绿锥和彩球，就是同一个圆盘的前沿被投影到了很低的位置，不是真的掉出去。
        // 底部 18% 内把半径收到 55%，锥底变成一个窄盘，底部立刻收干净。
        const footCollar = 0.55 + 0.45 * Math.min(1, t / 0.18);
        r *= footCollar;

        this.posTree.set(Math.cos(angle) * r, t * h - h / 2, Math.sin(angle) * r);
    }

    /** 在一个球壳里均匀取点，作为散开时的位置。 */
    randomizeScatterPosition(minR, spread) {
        const r = minR + Math.random() * spread;
        const theta = Math.random() * Math.PI * 2;
        const phi = Math.acos(2 * Math.random() - 1);
        this.posScatter.set(
            r * Math.sin(phi) * Math.cos(theta),
            r * Math.sin(phi) * Math.sin(theta),
            r * Math.cos(phi)
        );
    }

    /**
     * 把照片的落位吸到树身锥面上。
     *
     * photos.js 的 updatePhotoLayout() 用的是「锥半径 + 3.0 外扩」，本意是让照片
     * 浮在装饰球外面；但 3.0 个世界单位在 14 号的锥面上太远，侧看就有好几张
     * 照片悬在树的轮廓外、像贴在空气里。这里不改 photos.js（那是摄像头专家的
     * 文件），而是在每帧取落位目标时把半径重算成「该高度的锥半径 × 1.02」，
     * 再沿法线外移 0.02，正好贴着树面挂住。
     *
     * 只改 x/z 的半径，角度和高度完全沿用 photos.js 的螺旋分布。
     */
    coneTarget(vec) {
        const h = CONFIG.particles.treeHeight;
        const rBase = CONFIG.particles.treeRadius;
        const t = THREE.MathUtils.clamp((vec.y + h / 2) / h, 0, 1);
        const rCone = rBase * (1 - t) * PHOTO_CONE_GAP + 0.02;
        const len = Math.hypot(vec.x, vec.z) || 1;
        vec.x = (vec.x / len) * rCone;
        vec.z = (vec.z / len) * rCone;
        return vec;
    }

    /**
     * 把照片相框从亮白改成深金细边（只动共享材质一次）。
     *
     * 相框和照片是 Group 里的两个 Mesh，相框材质由 photos.js 创建并共享给所有照片，
     * 所以拿到任意一张的相框材质、改一次就全部生效。emissive 清零是关键：
     * photos.js 的 updatePhotoFrames() 每帧只调 emissiveIntensity，颜色为黑时
     * 乘出来还是黑，于是相框既不发光也不参与 Bloom —— 远看是「有画面的小照片」，
     * 不是一圈亮白卡片。
     */
    toneFrame() {
        if (this._frameToned || this.type !== 'PHOTO') return;
        this._frameToned = true;
        try {
            this.mesh.traverse((child) => {
                if (!child.isMesh || !child.material) return;
                // 照片自己的材质是带 map 的，相框不带贴图 —— 按这个区分
                if (child.material.map) return;
                const m = child.material;
                if (m.userData && m.userData.photoFrameToned) return;
                if (m.userData) m.userData.photoFrameToned = true;
                // 深棕 0x3a2a12 在深色背景上直接读成黑框：改回暖金，并留一点自发光让它有描边
                if (m.color) m.color.setHex(0xc79a52);
                if (m.emissive) m.emissive.setHex(0x2a1a00);
                m.emissiveIntensity = 0.22;
            });
        } catch (err) {
            console.warn('[particle] 相框描边色设置失败', err);
        }
    }

    update(dt, mode, focusTargetMesh) {
        // 正在飞出/悬浮/飞回：位置、旋转、缩放全归 photos.js 驱动，
        // 这里一旦插手就会和动画互相拉扯（表现为抖动或原地不动）。
        if (this.flight) return;

        const isFocused = mode === 'FOCUS' && this.mesh === focusTargetMesh;

        let target;
        if (isFocused) {
            // 把世界坐标换算回 mainGroup 的局部坐标，这样树怎么转照片都停在镜头前
            _invMatrix.copy(mainGroup.matrixWorld).invert();
            target = _tmpTarget.copy(FOCUS_WORLD_POS).applyMatrix4(_invMatrix);
        } else if (mode === 'SCATTER' || mode === 'FOCUS') {
            target = this.posScatter;
        } else {
            // 照片要贴在锥面上，不能飘在 photos.js 的外扩半径里（见 coneTarget 注释）
            target = this.type === 'PHOTO'
                ? this.coneTarget(_tmpTarget.copy(this.posTree))
                : this.posTree;
        }

        this.mesh.position.lerp(target, damp(isFocused ? 5.0 : 2.0, dt));

        if (mode === 'SCATTER') {
            this.mesh.rotation.x += this.spinSpeed.x * dt;
            this.mesh.rotation.y += this.spinSpeed.y * dt;
            this.mesh.rotation.z += this.spinSpeed.z * dt;
        } else if (mode === 'TREE') {
            if (this.type === 'PHOTO') {
                this.toneFrame();
                // 照片法线 = 径向向外，再朝相机偏（lerp 0.92 ≈ 几乎正对镜头，避免侧看成一条白边）。
                // 0.35（≈17°）时侧面的照片仍然只剩一条边，实测大半张数看不清脸；
                // 树在自转、用户又不动，只有"基本朝着相机"才谈得上任何视角都看得到正脸。
                // 不取 1.0（纯 billboard）是怕正对相机时像浮在树上的贴纸、
                // 且相邻照片在树侧面互相穿模 —— 0.72 保留一点贴面感。
                const p = this.mesh.position;
                // 照片一律朝「锥面外侧」：法线 = 该点径向（水平方向），不再朝相机偏。
                // 原来虽然把 _tmpDir 往相机方向 lerp 了 0.92，但 lookAt 收的是世界坐标、
                // 这里传的是 mainGroup 局部坐标，父级一旋转方向就歪，结果看上去全部朝内、
                // 只剩背板。改成：径向方向用 mainGroup 的旋转转成世界方向，再加到世界位置上。
                _tmpDir.set(p.x, 0, p.z);
                if (_tmpDir.lengthSq() < 1e-6) _tmpDir.set(0, 0, 1);
                _tmpDir.normalize();
                this.mesh.getWorldPosition(_worldPos);
                _worldDir.copy(_tmpDir).transformDirection(mainGroup.matrixWorld);
                this.mesh.lookAt(_worldPos.add(_worldDir));
            } else {
                const k = damp(1.0, dt);
                this.mesh.rotation.x = THREE.MathUtils.lerp(this.mesh.rotation.x, 0, k);
                this.mesh.rotation.z = THREE.MathUtils.lerp(this.mesh.rotation.z, 0, k);
                this.mesh.rotation.y += 0.5 * dt;
            }
        }

        if (isFocused) this.mesh.lookAt(camera.position);

        this.mesh.scale.lerp(_tmpScale.setScalar(this.targetScale(mode, isFocused)), damp(4, dt));

        if (this.instanced) {
            this.mesh.updateMatrix();
            this.instanced.mesh.setMatrixAt(this.instanced.index, this.mesh.matrix);
        }
    }

    targetScale(mode, isFocused) {
        if (this.isDust) {
            // 金尘只在散开时出现，聚成树时缩到 0 藏起来
            if (mode === 'TREE') return 0;
            return this.baseScale * (0.8 + 0.4 * Math.sin(clock.elapsedTime * 4 + this.mesh.id));
        }
        if (mode === 'SCATTER' && this.type === 'PHOTO') return this.baseScale * 2.5;
        if (mode === 'FOCUS') return isFocused ? 4.5 : this.baseScale * 0.8;
        // 树上的小照片再放大一档（0.94 → 1.12，+19%）。
        // 只在 TREE 态放大，散开/悬停的尺寸不受影响 —— 那两条本来就有自己的倍数。
        if (mode === 'TREE' && this.type === 'PHOTO') return this.baseScale * PHOTO_TREE_SCALE_BOOST;
        return this.baseScale;
    }
}

/** 上一帧实际跑过 update 的粒子数，打点用。 */
let updatedLastFrame = 0;

export function getUpdatedLastFrame() {
    return updatedLastFrame;
}

/** 每帧更新全部粒子，最后统一提交实例矩阵。 */
export function updateParticles(dt, mode, focusTarget) {
    // 金尘在 TREE 模式下缩放为 0、本来就不该被看见，但旧实现仍然每帧
    // 为 2000 个粒子合成矩阵再整块上传 —— 实测占了粒子更新一半以上的时间。
    // 切进 TREE 时先把 scale 压到 0 提交一次，然后整组 visible=false 并跳过更新；
    // 切回 SCATTER/FOCUS 时恢复显示，scale 从 0 淡入，观感和逐帧插值一致。
    if (mode !== lastMode) {
        if (mode === 'TREE') {
            for (const p of particleSystem) {
                if (!p.isDust || !p.instanced) continue;
                p.mesh.scale.setScalar(0);
                p.mesh.updateMatrix();
                p.instanced.mesh.setMatrixAt(p.instanced.index, p.mesh.matrix);
            }
        }
        for (const m of dustMeshes) {
            m.visible = mode !== 'TREE';
            // 刚恢复显示时先把归零后的矩阵传上去，避免闪一帧旧位置
            if (m.visible) m.instanceMatrix.needsUpdate = true;
        }
        lastMode = mode;
    }

    const skipDust = mode === 'TREE';

    // 相机在 mainGroup 局部坐标里的位置：每帧只算一次，供照片朝向用。
    // 树整体在自转，直接拿 camera.position（世界坐标）算朝向会随树一起转，
    // 照片就永远对着同一个世界方向，绕着树走过去只能看到侧边。
    _invMatrix.copy(mainGroup.matrixWorld).invert();
    _camLocal.copy(camera.position).applyMatrix4(_invMatrix);

    updatedLastFrame = 0;
    for (const p of particleSystem) {
        if (skipDust && p.isDust) continue;
        p.update(dt, mode, focusTarget);
        updatedLastFrame++;
    }

    for (const m of instancedMeshes) {
        if (skipDust && dustMeshes.has(m)) continue;
        m.instanceMatrix.needsUpdate = true;
    }
}

/* ================= 出场动画 ================= */

/**
 * 开场阶段的粒子驱动。
 *
 * 不复用 update() 的插值路径，是因为开场要的是「绝对位置由进度决定」：
 * 用 lerp 追赶目标位置时，粒子的实际轨迹取决于帧率和阻尼系数，慢机器上
 * 会落后一大截、在动画结束时忽然加速补上（读成"抽一下"）。这里直接算，
 * 3.2 秒的编排在任何帧率下都走同一条曲线。
 *
 * @param {number} dt      帧间隔
 * @param {number} gather  汇聚进度 0–1（0.4s–2.2s）
 * @param {number} light   点亮进度 0–1（1.7s–2.6s），按粒子的 lightDelay 错开
 */
export function updateIntroParticles(dt, gather, light) {
    const eased = 1 - Math.pow(1 - gather, 3);

    // 金尘是「散开态」的装饰，开场就让它飘在球壳里会拖慢节奏，先整组藏起来
    for (const m of dustMeshes) m.visible = false;

    for (const p of particleSystem) {
        if (p.isDust) continue;
        const mesh = p.mesh;

        // 起始点先绕 Y 轴转掉剩余的漩涡角，再向树上的目标位置插值
        const ang = p.introSpin * (1 - eased);
        const cos = Math.cos(ang);
        const sin = Math.sin(ang);
        const sx = p.introFrom.x * cos - p.introFrom.z * sin;
        const sz = p.introFrom.x * sin + p.introFrom.z * cos;

        // 照片落位也要吸到锥面上（与 update() 一致）。不这么做的话，开场把照片
        // 汇聚到 photos.js 的外扩半径上，演出一结束就"啪"地缩回树面。
        const tx = p.type === 'PHOTO' ? p.coneTarget(_tmpTarget.copy(p.posTree)) : p.posTree;

        mesh.position.set(
            sx + (tx.x - sx) * eased,
            p.introFrom.y + (tx.y - p.introFrom.y) * eased,
            sz + (tx.z - sz) * eased
        );

        // 点亮：0.3 倍起步（不是 0，否则前两秒整棵树是空的，没有"噪点汇聚"的过程感），
        // 过了延迟点之后在 0.34 个进度内弹到 1 倍，中段给 30% 过冲 —— 那一下"亮起来"
        // 全靠过冲，纯线性放大只会读成"树在无痛长大"。
        const local = THREE.MathUtils.clamp((light - p.lightDelay) / 0.34, 0, 1);
        const easedLocal = 1 - Math.pow(1 - local, 3);
        const grow = 0.3 + 0.7 * easedLocal;
        const overshoot = 1 + 0.3 * Math.sin(Math.PI * easedLocal);
        mesh.scale.setScalar(p.baseScale * grow * overshoot);

        // 汇聚越接近完成，自转越慢，落位那一刻刚好停住
        mesh.rotation.y += (0.6 + 1.4 * (1 - eased)) * dt;

        if (p.instanced) {
            mesh.updateMatrix();
            p.instanced.mesh.setMatrixAt(p.instanced.index, mesh.matrix);
        }
    }

    for (const m of instancedMeshes) m.instanceMatrix.needsUpdate = true;
}
