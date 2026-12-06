/**
 * 树身：装饰物（方块 / 球 / 拐杖糖）、顶端的星星、悬浮金尘。
 *
 * 装饰物和金尘全部走 InstancedMesh：同一种「几何体 + 材质」的组合只提交一次
 * draw call。合起来 3500 个粒子从 3500 次 draw call 降到 6 次，
 * 这是中低端设备能跑满帧的关键。
 */
import * as THREE from 'three';
import { CONFIG } from './config.js';
import { mainGroup, camera, clock, bloomPass } from './scene.js';
import { Particle, particleSystem, registerInstancedMesh } from './particle.js';
import { createCaneTexture, createGlowTexture } from './utils.js';

/**
 * 逐实例的色板。
 *
 * 只有一个 InstancedMesh 时所有实例共用材质的 color —— 整棵树是一个色号，
 * Bloom 之后就是一整片均匀的橙色，看不出层次。setColorAt 逐实例乘一个色，
 * 只多一条 instanceColor 缓冲（3 个 float/实例），draw call 不变：
 * 1500 个装饰物 ≈ 18KB，换来临界处有暖白、香槟、深琥珀三种金在互相咬。
 */
const PALETTE = {
    gold: [0xfff2c8, 0xffd966, 0xffc247, 0xffe9a8, 0xffb347],
    green: [0x0d3d1e, 0x082a12, 0x11492a],
    red: [0xc01722, 0x8f0f18, 0xe0402f],
};

let star = null;

/**
 * 出场动画用的两个可调乘子（由 main.js 的开场状态机每帧写入）。
 *
 * starReveal：0 → 1.2 → 1，顶星从无到有并弹一下。
 * introBloomMul：开场 1.6 → 1.0。开场瞬间所有粒子都在镜头前挤成一团高光，
 *   辉光按常规强度会糊成一片白；先抬高再收束，读起来是「光从远处收进树里」。
 */
let starReveal = 1;
let introBloomMul = 1;

/** 开场降密用：每种装饰物的 { mesh, total }，切档只改 mesh.count。 */
const densityTargets = [];

export function setStarReveal(v) { starReveal = v; }
export function setIntroBloom(v) { introBloomMul = v; }

export function createTree() {
    const caneCurve = new THREE.CatmullRomCurve3([
        new THREE.Vector3(0, -0.5, 0),
        new THREE.Vector3(0, 0.3, 0),
        new THREE.Vector3(0.1, 0.5, 0),
        new THREE.Vector3(0.3, 0.4, 0),
    ]);

    const geo = {
        // 球体分段从 32×32 降到 16×10：单个球从 2048 个三角降到 320 个，
        // 300 多个球省掉约 60 万三角。装饰物在屏幕上只有十几像素，
        // 这个分段数看不出棱角，是这笔账里最划算的一刀。
        sphere: new THREE.SphereGeometry(0.5, 16, 10),
        box: new THREE.BoxGeometry(0.55, 0.55, 0.55),
        // 针叶用五棱锥而不是方块：方块翻转后总有一面正对镜头，读成一张张纸屑；
        // 锥体从任何角度看都是"带尖头的簇"，5 段一共 10 个三角，比方块还便宜。
        needle: new THREE.ConeGeometry(0.26, 0.9, 5),
        cane: new THREE.TubeGeometry(caneCurve, 16, 0.08, 8, false),
    };

    const mat = {
        gold: new THREE.MeshStandardMaterial({
            color: CONFIG.colors.champagneGold,
            metalness: 1.0, roughness: 0.1,
            envMapIntensity: 2.0,
            emissive: 0x443300, emissiveIntensity: 0.3,
        }),
        // 深绿几乎不吃光，单靠环境光会渲成一片焦黑 —— 抬一点基础色 + 自发光，
        // 才能在深蓝背景上分出"暗底 / 受光面"两档，颗粒感才出得来。
        green: new THREE.MeshStandardMaterial({
            color: 0x0f4423,
            metalness: 0.15, roughness: 0.75,
            emissive: 0x04260f, emissiveIntensity: 0.45,
        }),
        red: new THREE.MeshPhysicalMaterial({
            color: CONFIG.colors.accentRed,
            metalness: 0.3, roughness: 0.2, clearcoat: 1.0,
            emissive: 0x330000,
        }),
        // 拐杖糖在远处只剩一根白棍，会变成视觉噪点：调暖、缩小、减量
        cane: new THREE.MeshStandardMaterial({ map: createCaneTexture(), color: 0xffe4c6, roughness: 0.5 }),
    };

    // 每种装饰物的出现权重，加起来是 1。
    // 针叶（绿方块）必须占大头：它是"树"的本体，少了就只剩一堆挂件悬在空中；
    // 金球再往上加会糊成一片发光团，所以压在 1/4 左右，靠体积和数量取胜。
    // scale 是各自的尺寸区间：球体原本和针叶一样大，挂在树上有拳头那么粗，
    // 把绿针叶全盖住了 —— 现在针叶放大、挂件缩小，才有"针叶拖着灯球"的层次。
    const kinds = [
        { type: 'BOX',          geo: geo.needle, mat: mat.green, weight: 0.44, scale: [0.55, 1.05], palette: PALETTE.green },
        { type: 'GOLD_BOX',     geo: geo.box,    mat: mat.gold,  weight: 0.18, scale: [0.30, 0.62], palette: PALETTE.gold  },
        { type: 'GOLD_SPHERE',  geo: geo.sphere, mat: mat.gold,  weight: 0.24, scale: [0.26, 0.52], palette: PALETTE.gold  },
        { type: 'RED',          geo: geo.sphere, mat: mat.red,   weight: 0.10, scale: [0.28, 0.50], palette: PALETTE.red   },
        { type: 'CANE',         geo: geo.cane,   mat: mat.cane,  weight: 0.015, scale: [0.32, 0.52] },
    ];

    // InstancedMesh 的容量必须提前确定，所以先掷骰子决定每种各有几个
    const assignments = rollKinds(kinds, CONFIG.particles.count);

    // 开场降密用：记下每种装饰物的容量，切档时只改 count，不动 buffer
    densityTargets.length = 0;

    const color = new THREE.Color();

    kinds.forEach((kind, k) => {
        const total = assignments[k];
        if (!total) return;

        const instanced = makeInstancedMesh(kind.geo, kind.mat, total);
        densityTargets.push({ mesh: instanced, total });

        for (let i = 0; i < total; i++) {
            const holder = new THREE.Object3D();
            const [sMin, sMax] = kind.scale;
            holder.scale.setScalar(sMin + Math.random() * (sMax - sMin));
            holder.rotation.set(Math.random() * 6, Math.random() * 6, Math.random() * 6);
            particleSystem.push(new Particle(holder, kind.type, false, { mesh: instanced, index: i }));

            if (!kind.palette) continue;
            // 注意必须给每个实例都写一次色：setColorAt 建出来的 instanceColor
            // 初值是 0（黑），漏写的实例会被乘成全黑，看上去像凭空少了粒子。
            color.setHex(kind.palette[(Math.random() * kind.palette.length) | 0]);
            instanced.setColorAt(i, color);
        }

        if (instanced.instanceColor) instanced.instanceColor.needsUpdate = true;
    });

    star = createStar();
    mainGroup.add(star);
}

/** 按权重把 total 个名额分配给各种装饰物。 */
function rollKinds(kinds, total) {
    const counts = new Array(kinds.length).fill(0);

    for (let i = 0; i < total; i++) {
        let r = Math.random();
        let k = 0;
        while (k < kinds.length - 1 && (r -= kinds[k].weight) >= 0) k++;
        counts[k]++;
    }

    return counts;
}

/**
 * 开场降密：只改每个 InstancedMesh 的 `count`，不重建几何、材质或实例矩阵。
 *
 * 为什么用 count 而不是切低配档：切档会重新分配 buffer / VAO，
 * 那正好是我们想避开的一次性尖峰。容量按满配建一次（这块钱本来就要付），
 * 之后 drop 到 0.29 只是「少画一些」，buffer 原封不动。
 *
 * 注意 updateParticles 仍然会更新全部实例的矩阵 —— CPU 侧不变，
 * 省的是 GPU 的顶点处理和片元，用 ?perf=1 看到的 triangles 会按比例掉。
 */
export function setTreeDensity(ratio) {
    const r = Math.max(0, Math.min(1, ratio));
    for (let i = 0; i < densityTargets.length; i++) {
        const d = densityTargets[i];
        d.mesh.count = Math.max(1, Math.round(d.total * r));
    }
}

function makeInstancedMesh(geometry, material, count, tag) {
    const mesh = new THREE.InstancedMesh(geometry, material, count);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    // 粒子散开后会远超初始包围球，交给 GPU 画就好，不值得每帧重算
    mesh.frustumCulled = false;
    mainGroup.add(mesh);
    return registerInstancedMesh(mesh, tag);
}

/**
 * 让星星始终正对镜头。
 *
 * 星星是一个沿 Z 轴挤出的扁平五角星，而整棵树是持续自转的 —— 每转过 90°
 * 就会看到它的侧面，变成一块没有形状的金片。做成 billboard 之后，
 * 无论树怎么转、用户怎么拖动视角，星星都保持完整的五角形。
 */
export function updateStar() {
    if (!star) return;

    star.lookAt(camera.position);

    // 开场缩放：0 表示还没长出来。给个下限避免 scale=0 时矩阵退化，
    // 某些驱动对零缩放的法线矩阵会吐 NaN，整颗星消失。
    const reveal = Math.max(0.0001, starReveal);
    star.scale.setScalar(reveal);

    // 轻微的明暗呼吸，让树顶不至于死板。基准值拉到 1.7 是为了让星体稳稳压过
    // Bloom 的 0.65 阈值 —— 它现在就是全画面唯一的光源感，靠自发光撑起光晕。
    const pulse = (1.7 + 0.45 * Math.sin(clock.elapsedTime * 1.6)) * reveal;
    star.material.emissiveIntensity = pulse;

    // 星体亮度上来了，辉光却还是固定值，看起来像"灯泡亮了但灯罩没变"。
    // 让 Bloom 跟着星芒一起呼吸（幅度很小，只在 0.50–0.68 之间），
    // 整棵树的"金雾"就有了统一的心跳。开场时再乘一个收束系数。
    if (bloomPass) {
        bloomPass.strength = (0.59 + 0.09 * Math.sin(clock.elapsedTime * 1.6)) * introBloomMul;
    }

    const glow = star.userData.glow;
    if (glow) {
        // 光晕的频率和本体错开：两层同频会读成"整盏灯在闪"，错开后才是"火苗在动"
        const g = 0.28 + 0.08 * Math.sin(clock.elapsedTime * 1.1);
        glow.material.opacity = g;
        glow.scale.setScalar(11.5 + 1.0 * Math.sin(clock.elapsedTime * 1.1));
    }
}

function createStar() {
    const shape = new THREE.Shape();
    const points = 5;
    const outerRadius = 1.5;
    const innerRadius = 0.7;

    for (let i = 0; i < points * 2; i++) {
        const angle = (i * Math.PI) / points + Math.PI / 2;
        const r = i % 2 === 0 ? outerRadius : innerRadius;
        const x = Math.cos(angle) * r;
        const y = Math.sin(angle) * r;
        if (i === 0) shape.moveTo(x, y);
        else shape.lineTo(x, y);
    }
    shape.closePath();

    const geometry = new THREE.ExtrudeGeometry(shape, {
        depth: 0.4,
        bevelEnabled: true,
        bevelThickness: 0.1,
        bevelSize: 0.1,
        bevelSegments: 2,
    });
    geometry.center();

    const material = new THREE.MeshStandardMaterial({
        color: 0xffdd88,
        emissive: 0xffaa00, emissiveIntensity: 1.0,
        metalness: 1.0, roughness: 0,
    });

    const star = new THREE.Mesh(geometry, material);
    star.position.set(0, CONFIG.particles.treeHeight / 2 + 1.2, 0);

    // 光晕曾经是一张加色的 Sprite，试下来是负收益：整个场景走 Reinhard + exposure 2.2，
    // 加色片一旦铺开就把亮度推过 1，被色调映射压成一块发褐的圆饼，而且贴图边界会
    // 在深蓝背景上画出一个能看见直径的圆。现在完全交给 Bloom：本体自发光够亮就行。
    const glow = null;
    star.userData.glow = glow;

    return star;
}

/** 悬浮的金色尘埃，只在「散开」状态下可见。 */
export function createDust() {
    const count = CONFIG.particles.dustCount;
    if (!count) return;

    const geometry = new THREE.TetrahedronGeometry(0.08, 0);
    // 金色尘埃走加色混合：原来是不透明的半透明片，和深蓝背景混出来是脏灰色；
    // 加色之后暗处不会被压脏，亮处自然叠成"浮在空气里的金粉"。
    const material = new THREE.MeshBasicMaterial({
        color: 0xffd98a,
        blending: THREE.AdditiveBlending,
        transparent: true,
        opacity: 0.55,
        depthWrite: false,
    });
    const instanced = makeInstancedMesh(geometry, material, count, 'dust');

    for (let i = 0; i < count; i++) {
        const holder = new THREE.Object3D();
        holder.scale.setScalar(0.5 + Math.random());
        particleSystem.push(new Particle(holder, 'DUST', true, { mesh: instanced, index: i }));
    }
}

/* ================= 螺旋灯串 ================= */

let garland = null;
let garlandMat = null;
let garlandCount = 0;
/** 开场「灯串依次亮起」的进度：用 drawRange 从底往上放点，0 = 全灭。 */
let garlandReveal = 1;

export function setGarlandReveal(v) {
    garlandReveal = THREE.MathUtils.clamp(v, 0, 1);
    if (!garland) return;
    // drawRange 是零成本开关：不改 buffer、不重传顶点，只改一次绘制数量，
    // 灯点本来就按高度从底到顶写进 buffer，截断前面一段正好读成"从下往上亮"。
    garland.geometry.setDrawRange(0, Math.floor(garlandCount * garlandReveal));
}

/**
 * 沿树身螺旋的灯串光点。
 *
 * 装饰球只挂在锥面上，越往上越稀，树身中段读起来是「空的绿锥 + 几个金球」；
 * 补一条连续的灯带，整棵树立刻有了「缠绕感」，这是最便宜的一次「特效变多」：
 * 一个 Points = 1 次 draw call，位置一次算好写进 buffer，之后每帧只改一个材质参数。
 * 灯点的颜色在暖白和深琥珀之间随机，Bloom 会把它们连成一条流动的金线。
 */
export function createGarland() {
    const count = CONFIG.particles.garlandCount || 900;
    if (!count) return;
    garlandCount = count;

    const positions = new Float32Array(count * 3);
    const colors = new Float32Array(count * 3);
    const color = new THREE.Color();

    const turns = CONFIG.particles.garlandTurns;
    const [bandStart, bandEnd] = CONFIG.particles.garlandBand;
    const fullH = CONFIG.particles.treeHeight;

    for (let i = 0; i < count; i++) {
        // 密度呼吸：底部密、顶部稀。直接用 i/count 会让灯点在锥面上等距，
        // 侧看像一道均匀的栅栏；把参数压到 1.2 次方，下半段走得更慢、点更挤，
        // 上半段加速散开 —— 这正是真实彩灯的缠法（越往上圈越小、越不舍得绕）。
        const u = i / count;
        const t = Math.pow(u, 1.2);
        const normH = bandStart + (bandEnd - bandStart) * t;
        const y = -fullH / 2 + normH * fullH;

        // 半径跟锥面走，再外扩一点让灯点浮在针叶外面，不被绿锥吃掉
        const r = CONFIG.particles.treeRadius * (1 - normH) + 0.45 + (Math.random() - 0.5) * 0.3;
        const angle = t * Math.PI * 2 * turns + (Math.random() - 0.5) * 0.12;

        positions[i * 3] = Math.cos(angle) * r;
        positions[i * 3 + 1] = y + (Math.random() - 0.5) * 0.3;
        positions[i * 3 + 2] = Math.sin(angle) * r;

        // 亮度分层：每 5 个点里放一个更亮的"灯泡"，其余是暗金底光。
        // 再叠一层随高度 normH 的呼吸 0.85~1.15：顶部略亮、底部略暗。
        // 原来整串亮度一致，灯点又按锥面等距排，侧看就是一排均匀珠子，
        // 没有"缠在树上、越往上越亮"的通透感。
        const bright = i % 5 === 0;
        // 30% 的灯点给色偏：暖白 / 金两色随机。全串一个色在 Bloom 下会糊成
        // 一条金带，掺两个相邻色才有珠子一颗颗的颗粒感。
        const roll = Math.random();
        const hue = roll < 0.15 ? 0xfff1c9 : roll < 0.30 ? 0xffc84a : (bright ? 0xfff3c4 : 0xd9a63c);
        color.setHex(hue);
        const heightBreathe = 0.85 + 0.30 * normH;
        const k = (bright ? 1 : 0.55 + Math.random() * 0.2) * heightBreathe;
        colors[i * 3] = color.r * k;
        colors[i * 3 + 1] = color.g * k;
        colors[i * 3 + 2] = color.b * k;
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));

    garlandMat = new THREE.PointsMaterial({
        size: 0.62,
        map: createGlowTexture(),
        vertexColors: true,
        blending: THREE.AdditiveBlending,
        transparent: true,
        opacity: 0.9,
        depthWrite: false,
        sizeAttenuation: true,
    });

    garland = new THREE.Points(geometry, garlandMat);
    // 灯串偶尔会被瞬移到树外的粒子绕开，关掉视锥剔除省一次包围球重算
    garland.frustumCulled = false;
    mainGroup.add(garland);
}

/** 灯串的呼吸：整体透明度 + 点大小反向摆动，读起来像"电流在走"。 */
export function updateGarland() {
    if (!garlandMat) return;
    const t = clock.elapsedTime;
    // 乘 garlandReveal：开场时灯串还没亮，呼吸幅度也得一起压到 0，
    // 否则 drawRange 截断之后剩下的前段会先闪一下再"补亮"。
    garlandMat.opacity = (0.72 + 0.2 * Math.sin(t * 1.7)) * garlandReveal;
    garlandMat.size = 0.55 + 0.12 * Math.sin(t * 2.3 + 0.8);
}
