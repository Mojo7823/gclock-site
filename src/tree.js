import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { mulberry32, heightAt, uniforms, glslCommon, MAX_TREES, EYE, EYE_HEIGHT, EYE_Y } from './common.js';
import { glslWind } from './wind.js';
import { castShadow } from './shadow.js';
import windrise from './shapes/windrise.js';
import knotwood from './shapes/knotwood.js';

// How the canopy avoids both "bad" looks from the reference:
//  - every leaf card is a billboard that always faces the camera, so the crown never loses volume
//    (no card is ever seen edge-on, no backface culling question at all);
//  - every card gets its normal from a smooth proxy shape (the crown's ellipsoid blended with its
//    clump's sphere), not from the card itself, so light and shade fall across the crown as one
//    soft form instead of per-card noise.

const UP = new THREE.Vector3(0, 1, 0);

// Wind in the trees: one smooth displacement field over the rest position, shared by limbs and leaves,
// so leaves stay on their limbs and gust fronts roll through a crown from upwind. The base stays put,
// the bend grows with height². tree = base xyz, height H (attribute aTree on bark and leaf cards; models.js uses it too).
export const glslSway = /* glsl */ `
vec2 treeSwayG(vec3 p, vec4 tree, float g0) {
  // a crown averages out the small puffs (~9 m long: half a puff apart they cancel; they only flutter the leaves), else it jitters in a gale
  float g = 0.5 * (g0 + windGust(p.xz - uWindDir * 4.5));
  float t = clamp((p.y - tree.y) / tree.w, 0.0, 1.2), ph = hash12(tree.xz) * 6.283;
  // metres at the top of a 10 m tree (drag ~ speed^1.5, x up to ~1.8 in a gust): 0.07 at 3 m/s, 0.27 at 7, 0.6 at 12, capped 0.9;
  // smaller plants bend by the same angle, bigger trees are stiffer
  float amp = min(0.0144 * pow(uWindStrength, 1.5), 0.9) * min(tree.w * 0.1, pow(tree.w * 0.1, 0.3));
  float along = 0.3 + 1.1 * g + 0.3 * (0.4 + g) * sin(uWindPhase + ph); // steady lean + gusts pressing it over + rocking back
  float across = 0.25 * g * sin(uWindPhase * 2.0 + ph);
  return (uWindDir * along + vec2(-uWindDir.y, uWindDir.x) * across) * amp * t * t;
}
vec2 treeSway(vec3 p, vec4 tree) { return treeSwayG(p, tree, windGust(p.xz)); }
`;

// Bark shader factory: birch (warm grey with dark dashes) and brown wood (matching Windrise/Knotwood twigs).
function makeBarkMat(color, mark, snowCap = 0.72) {
  return new THREE.ShaderMaterial({
    uniforms: { ...uniforms, uColor: { value: new THREE.Color(color) }, uMark: { value: new THREE.Color(mark) } },
    vertexShader: glslCommon + glslWind + glslSway + /* glsl */ `
      attribute vec4 aTree;
      varying vec3 vNormal;
      varying vec3 vWorldPos;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        wp.xz += treeSway(wp.xyz, aTree);
        vWorldPos = wp.xyz;
        vNormal = normalize(mat3(modelMatrix) * normal);
        gl_Position = projectionMatrix * viewMatrix * wp;
      }`,
    fragmentShader: glslCommon + /* glsl */ `
      uniform vec3 uColor;
      uniform vec3 uMark;
      varying vec3 vNormal;
      varying vec3 vWorldPos;
      void main() {
        vec3 n = normalize(vNormal);
        float ndl = dot(n, uSunDir), shadow = mix(0.5, 1.0, shadowAt(vWorldPos + n * 0.1)); // half shade under its crown
        vec2 q = vec2(dot(vWorldPos.xz, vec2(0.7)), vWorldPos.y); // seamless 'around' coordinate
        float mark = max(step(0.72, vnoise(q * vec2(12.0, 22.0))), step(0.72, vnoise(q * vec2(2.5, 1.2) + 17.0))); // dashes, blots
        float lit = toon(ndl, 0.08) * shadow;
        vec3 albedo = mix(uColor, uMark, mark);
        albedo = mix(albedo, uGround, (0.15 + 0.3 * (1.0 - lit)) * (1.0 - uSnowCover)); // green bounce light from leaves and grass, stronger in shade
        if (uSnowCover > 0.01) {
          float snow = uSnowCover * smoothstep(0.56, 0.86, n.y + (vnoise(q * 2.5) - 0.5) * 0.24);
          albedo = mix(albedo, vec3(0.91, 0.95, 0.99), snow * ${snowCap.toFixed(2)});
        }
        gl_FragColor = vec4(applyFog(albedo * mix(uShadeColor, uSunColor, lit), vWorldPos), 1.0);
        #include <colorspace_fragment>
      }`,
  });
}
const barkMat = makeBarkMat('#bdb5a8', '#3b3835', 0.72);
const brownTwigMat = makeBarkMat('#7d583c', '#33231a', 0.62);

// Leaf palettes (ref resources/tree-variant.jpg): base, sunlit side / top, deep inside. Layout key `leaf`.
// Lit by the shared light like everything else, so they follow the time of day.
export const LEAVES = {
  green: ['#7ea82f', '#c2d84a', '#3b5a22'],
  lime: ['#9cbb1c', '#d8e84a', '#526f18'],
  gold: ['#dca21c', '#ffd448', '#8c5810'],
  amber: ['#d2721c', '#f7a63c', '#843614'],
};

// Card sprites, one 256 px cell each in a row: the first six are grey (= per-leaf brightness, tinted with the LEAVES palette in
// the shader, with varied foliage shapes per tree), the rest painted flowers for the converted plants (models.js) and spring clusters.
export const SPRITES = ['leaf', 'leaves', 'oak', 'birch', 'maple', 'stem', 'lilac', 'blue', 'pod', 'blossom', 'daisy', 'buttercup', 'lavender'];
const PAINTED = 6;

// A sprig of leaves around the origin: n leaves at radius r0..r0 + dr, len0..len0 + dlen long, grey brightness.
// shape: 'oval' (classic), 'oak' (broad wavy lobed), 'birch' (pointed diamond), 'maple' (3-lobed palmate).
function sprig(g, seed, n, r0, dr, len0, dlen, shape = 'oval') {
  const rand = mulberry32(seed);
  const leaves = Array.from({ length: n }, () => ({ a: rand() * Math.PI * 2, r: r0 + rand() * dr, k: rand() }))
    .sort((p, q) => p.r - q.r); // inner leaves first, outer ones overlap them
  for (const { a, r, k } of leaves) {
    const len = len0 + k * dlen;
    const v = Math.round(255 * (0.55 + 0.45 * (r / Math.max(1, r0 + dr)) * (0.7 + 0.3 * rand()))); // outer leaves catch more light
    g.save();
    g.rotate(a);
    g.translate(r, 0);
    g.rotate((rand() - 0.5) * 0.9);
    g.beginPath();
    if (shape === 'oak') {
      const w = len * 0.48;
      g.moveTo(-len * 0.5, 0);
      g.bezierCurveTo(-len * 0.25, -w * 0.95, -len * 0.05, -w * 0.55, len * 0.12, -w);
      g.bezierCurveTo(len * 0.32, -w * 0.95, len * 0.48, -w * 0.45, len * 0.54, 0);
      g.bezierCurveTo(len * 0.48, w * 0.45, len * 0.32, w * 0.95, len * 0.12, w);
      g.bezierCurveTo(-len * 0.05, w * 0.55, -len * 0.25, w * 0.95, -len * 0.5, 0);
    } else if (shape === 'birch') {
      const w = len * 0.38;
      g.moveTo(-len * 0.48, 0);
      g.quadraticCurveTo(-len * 0.15, -w, len * 0.52, 0);
      g.quadraticCurveTo(-len * 0.15, w, -len * 0.48, 0);
    } else if (shape === 'maple') {
      const w = len * 0.58;
      g.moveTo(-len * 0.42, 0);
      g.quadraticCurveTo(-len * 0.12, -w * 0.45, -len * 0.02, -w);
      g.quadraticCurveTo(len * 0.14, -w * 0.42, len * 0.54, -w * 0.22);
      g.quadraticCurveTo(len * 0.32, 0, len * 0.54, w * 0.22);
      g.quadraticCurveTo(len * 0.14, w * 0.42, -len * 0.02, w);
      g.quadraticCurveTo(-len * 0.12, w * 0.45, -len * 0.42, 0);
    } else {
      const wid = len * 0.45;
      g.moveTo(-len / 2, 0);
      g.quadraticCurveTo(0, -wid, len / 2, 0);
      g.quadraticCurveTo(0, wid, -len / 2, 0);
    }
    g.fillStyle = `rgb(${v},${v},${v})`;
    g.fill();
    g.restore();
  }
}

let atlas;
function spriteTexture() {
  if (atlas) return atlas;
  const s = 256, cv = document.createElement('canvas');
  cv.width = s * SPRITES.length;
  cv.height = s;
  const g = cv.getContext('2d', { willReadFrequently: true }); // CPU-backed: a GPU reset would blank an accelerated canvas
  const cell = (name, draw) => { g.save(); g.translate(s * (SPRITES.indexOf(name) + 0.5), s / 2); draw(); g.restore(); };
  const ellipse = (x, y, rx, ry, a, fill) => { g.fillStyle = fill; g.beginPath(); g.ellipse(x, y, rx, ry, a, 0, Math.PI * 2); g.fill(); };
  const flower = (x, y, n, len, wid, fill, light, eye) => { // two tones per petal ring = the toon look
    for (let i = 0; i < n; i++) { const a = (i / n) * Math.PI * 2; ellipse(x + Math.cos(a) * len / 2, y + Math.sin(a) * len / 2, len / 2, wid / 2, a, fill); }
    for (let i = 0; i < n; i++) { const a = (i / n) * Math.PI * 2; ellipse(x + Math.cos(a) * len / 3, y + Math.sin(a) * len / 3, len / 4, wid / 4, a, light); }
    ellipse(x, y, len / 5, len / 5, 0, eye);
  };
  cell('leaf', () => sprig(g, 3, 20, 18, 66, 40, 26, 'oval'));
  cell('leaves', () => [[-1, -1], [1, -1], [-1, 1], [1, 1]].forEach(([x, y], i) => { g.save(); g.translate(x * 40, y * 40); sprig(g, 4 + i, 20, 4, 40, 24, 16, i % 2 ? 'oak' : 'oval'); g.restore(); }));
  cell('oak', () => sprig(g, 11, 16, 16, 66, 48, 28, 'oak'));
  cell('birch', () => sprig(g, 17, 22, 16, 68, 42, 24, 'birch'));
  cell('maple', () => sprig(g, 23, 15, 16, 64, 52, 28, 'maple'));
  cell('stem', () => ellipse(0, 0, 100, 100, 0, '#3a3a3a'));
  cell('lilac', () => { // a cone of small florets (bellflower)
    const rand = mulberry32(5);
    for (let i = 0; i < 34; i++) {
      const t = rand(), y = 100 - t * 200, w = 70 * (1 - t) ** 0.7 + 12;
      flower((rand() * 2 - 1) * w, y, 4, 24, 18, '#a48fd8', '#d4c6f4', '#f6efff');
    }
  });
  cell('blue', () => [[-40, 30, 1], [38, 42, 0.85], [0, -40, 1.1]].forEach(([x, y, k]) => flower(x, y, 5, 56 * k, 42 * k, '#4f82dc', '#8db4f4', '#fff1a8'))); // shrub
  cell('pod', () => { // a round, papery seed pod on a stalk (stars)
    ellipse(0, 6, 78, 104, 0, '#c2a7bb');
    ellipse(-14, -10, 56, 76, -0.2, '#e2d1dc');
    g.strokeStyle = '#a58ea4';
    g.lineWidth = 5;
    g.beginPath(); g.moveTo(0, 110); g.quadraticCurveTo(-8, 0, 4, -92); g.stroke();
  });
  cell('blossom', () => { // soft sakura/peach pink spring blossom cluster
    for (const [x, y, k] of [[-46, 26, 0.92], [44, 34, 0.85], [0, -34, 1.05], [-16, 48, 0.72]]) {
      flower(x, y, 5, 56 * k, 40 * k, '#f29cb8', '#ffd4e3', '#ffe588');
    }
  });
  cell('daisy', () => { // crisp white spring meadow daisies with warm golden centres
    for (const [x, y, k] of [[-44, 24, 0.92], [42, 30, 0.88], [2, -38, 1.0]]) {
      flower(x, y, 7, 58 * k, 24 * k, '#e8ecf2', '#ffffff', '#f5c036');
    }
  });
  cell('buttercup', () => { // bright sunlit yellow spring buttercup spray
    const rand = mulberry32(19);
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2 + 0.3, r = i === 0 ? 0 : 42 + rand() * 24, k = i === 0 ? 1.0 : 0.72 + rand() * 0.25;
      flower(Math.cos(a) * r, Math.sin(a) * r, 5, 48 * k, 36 * k, '#efb822', '#ffe96b', '#d97a16');
    }
  });
  cell('lavender', () => { // tall violet spring flower spike
    const rand = mulberry32(29);
    g.strokeStyle = '#5c7c48';
    g.lineWidth = 6;
    g.beginPath(); g.moveTo(0, 114); g.lineTo(0, -76); g.stroke();
    for (let i = 0; i < 36; i++) {
      const t = rand(), y = 84 - t * 184, w = 48 * (1 - t * 0.72) + 10;
      flower((rand() * 2 - 1) * w, y, 4, 22, 16, '#7e5cc7', '#b79cf2', '#efe7ff');
    }
  });
  return (atlas = new THREE.CanvasTexture(cv));
}

// A tapered cylinder from a to b in world space; makeTrees merges all limbs into one mesh.
function limb(limbs, a, b, r0, r1, segs) {
  const dir = b.clone().sub(a), len = dir.length();
  if (len < 0.02) return;
  const radial = r0 < 0.07 ? 6 : 10;
  const geo = new THREE.CylinderGeometry(r1, r0, len, radial, 1, true).translate(0, len / 2, 0)
    .applyQuaternion(new THREE.Quaternion().setFromUnitVectors(UP, dir.normalize())).translate(a.x, a.y, a.z);
  limbs.push(geo);
  if (segs) segs.push(a.x, a.y, a.z, b.x, b.y, b.z);
}

function randomUnit(rand) {
  const z = rand() * 2 - 1, a = rand() * Math.PI * 2, s = Math.sqrt(1 - z * z);
  return new THREE.Vector3(s * Math.cos(a), z, s * Math.sin(a));
}

// Closest point on a list of segments [ax,ay,az,bx,by,bz,...] and/or points [px,py,pz,...] to p.
// Returns [dx, dy, dz, dist] from p to the nearest point on the branch skeleton.
function nearestBranch(p, segs, pts) {
  let bx = 0, by = 0, bz = 0, bestD2 = Infinity;
  const px = p.x, py = p.y, pz = p.z;
  if (segs) {
    for (let i = 0; i < segs.length; i += 6) {
      const ax = segs[i], ay = segs[i + 1], az = segs[i + 2];
      const vx = segs[i + 3] - ax, vy = segs[i + 4] - ay, vz = segs[i + 5] - az;
      const vv = vx * vx + vy * vy + vz * vz;
      let t = vv > 1e-6 ? ((px - ax) * vx + (py - ay) * vy + (pz - az) * vz) / vv : 0;
      if (t < 0) t = 0; else if (t > 1) t = 1;
      const dx = ax + vx * t - px, dy = ay + vy * t - py, dz = az + vz * t - pz;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < bestD2) { bestD2 = d2; bx = dx; by = dy; bz = dz; }
    }
  }
  if (pts) {
    for (let i = 0; i < pts.length; i += 3) {
      const dx = pts[i] - px, dy = pts[i + 1] - py, dz = pts[i + 2] - pz;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < bestD2) { bestD2 = d2; bx = dx; by = dy; bz = dz; }
    }
  }
  return bestD2 < Infinity ? [bx, by, bz, Math.sqrt(bestD2)] : [0, 0, 0, 0];
}

// Crown proportions relative to tree height H: where the leaves start, how tall and how wide. `model` = a converted model
// (shapes/*.js): its leaf cards join the canopy here, models.js draws its bark (the numbers then only place its ground
// shadow and the bark's crown shade; tools/models/convert.py prints them).
export const SHAPES = {
  round: { start: 0.22, height: 0.78, radius: 0.32 }, // egg crown on a short trunk (the step-1 tree)
  tall: { start: 0.5, height: 0.5, radius: 0.2 }, // long bare trunk, small high crown
  forked: { start: 0.3, height: 0.7, radius: 0.42 }, // trunk splits into big limbs, each with its own leaf mass
  bush: { start: 0, height: 1, radius: 0.6 }, // low dome from the ground up, no trunk
  giant: { start: 0.23, height: 0.57, radius: 0.87, model: windrise, sprite: 'leaves', dense: 1.44 }, // the one big tree: Windrise's 'Symbol of Mondstadt's Hero'
  knotwood: { start: 0.31, height: 0.6, radius: 0.36, model: knotwood, dense: 1.48, fill: 2 }, // Green Knotwood Tree
};

// Far crowns get fewer, bigger cards: at least 1/50 of their distance from the clock camera (~1.1°).
const CLOCK_CAMERA = new THREE.Vector3(EYE.x, EYE_HEIGHT, EYE.z), LOD = 0.02;

// Converted models (shapes/*.js): base64 arrays; positions and UVs are Uint16 inside a box [min..., max...] of n components.
export function unpack(b64, Type) {
  const s = atob(b64), u = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
  return new Type(u.buffer);
}
export const unbox = (q, box, n = 3) => Float32Array.from(q, (v, i) => box[i % n] + (v / 65535) * (box[(i % n) + n] - box[i % n]));
const decodedCards = new WeakMap();
function decodeShapeCards(d) {
  let c = decodedCards.get(d);
  if (!c) decodedCards.set(d, (c = { centre: unbox(unpack(d.center, Uint16Array), d.box), nrm: unpack(d.normal, Int8Array), rec: unpack(d.card, Uint8Array) }));
  return c;
}
const decodedBark = new WeakMap();
function decodeShapeBark(b) {
  let pos = decodedBark.get(b);
  if (!pos) decodedBark.set(b, (pos = unbox(unpack(b.position, Uint16Array), b.box)));
  return pos;
}

// Grow delicate smaller brown twigs off the upper outer boughs of a model tree (Windrise / Knotwood)
// and return { segs, pts } in world space so leaf cards attach tightly to actual branches & twigs.
function growModelTwigs(shape, matrix, H, rand, twigs, isGiant) {
  const pos = decodeShapeBark(shape.bark), b = shape.bark.box;
  const segs = [], pts = [];
  const yMin = b[1] + (b[4] - b[1]) * (isGiant ? 0.36 : 0.42);
  const ySpan = Math.max(1, b[4] - b[1]);
  const stride = Math.max(1, Math.floor(shape.bark.count / (isGiant ? 480 : 180)));
  const p = new THREE.Vector3();
  const candidates = [];
  for (let i = 0; i < shape.bark.count; i += stride) {
    const mx = pos[i * 3], my = pos[i * 3 + 1], mz = pos[i * 3 + 2];
    if (my < yMin) continue;
    p.set(mx, my, mz).applyMatrix4(matrix);
    pts.push(p.x, p.y, p.z);
    const rad = Math.hypot(mx, mz) / ySpan;
    const score = (my - yMin) / ySpan + rad * 0.9;
    if (score > (isGiant ? 0.58 : 0.45)) candidates.push({ x: p.x, y: p.y, z: p.z, score });
  }
  candidates.sort((a, b2) => b2.score - a.score);
  const crownCenter = new THREE.Vector3(0, b[1] + ySpan * 0.42, 0).applyMatrix4(matrix);
  const minSpace = H * (isGiant ? 0.115 : 0.14), maxTips = isGiant ? 52 : 16;
  const chosen = [];
  for (const c of candidates) {
    if (chosen.length >= maxTips) break;
    let ok = true;
    for (const o of chosen) {
      if (Math.hypot(c.x - o.x, c.y - o.y, c.z - o.z) < minSpace) { ok = false; break; }
    }
    if (!ok) continue;
    chosen.push(c);
    const a = new THREE.Vector3(c.x, c.y, c.z);
    const out = a.clone().sub(crownCenter);
    out.y = Math.max(0.08, out.y * 0.55) + H * 0.04;
    out.normalize();
    // Short, delicate forked twigs continuing naturally off the outer bark tips (never poking out past the crown)
    const len1 = H * (isGiant ? 0.030 + 0.022 * rand() : 0.042 + 0.028 * rand());
    const dir1 = out.clone().addScaledVector(randomUnit(rand), 0.42).normalize();
    const b1 = a.clone().addScaledVector(dir1, len1);
    const r0 = H * (isGiant ? 0.0042 : 0.0052), r1 = H * 0.0016;
    limb(twigs, a, b1, r0, r1, segs);
    for (let k = 0; k < 2; k++) {
      const start = a.clone().lerp(b1, 0.45 + 0.45 * k);
      const dir2 = dir1.clone().addScaledVector(randomUnit(rand), 0.78);
      dir2.y = Math.max(-0.2, dir2.y + 0.14);
      dir2.normalize();
      const end2 = start.clone().addScaledVector(dir2, len1 * (0.48 + 0.28 * rand()));
      limb(twigs, start, end2, r1 * 1.05, H * 0.0009, segs);
    }
  }
  return { segs, pts };
}

// Where a model stands, for its bark (models.js) and its cards alike: sunk a little (roots and stems go into the ground;
// slopes), turned by the second value of its seed (the first is the bark's tone, models.js), scaled to the layout height,
// `width` on top of that across.
export function modelMatrix(t, H) {
  const rand = mulberry32(t.seed), s = t.height / H, w = s * (t.width ?? 1);
  rand();
  return new THREE.Matrix4().compose(new THREE.Vector3(t.x, heightAt(t.x, t.z) - 0.1 - 0.02 * t.height, t.z),
    new THREE.Quaternion().setFromAxisAngle(UP, rand() * 2 * Math.PI), new THREE.Vector3(w, s, w));
}

// A converted model's cards (one record per card of its leaf mesh: centre, size, transferred normal, occlusion, random, kind
// 0 leaf / 1 stem / 2 flower) placed by `matrix`, into `cards`. sprites = the SPRITES cell per kind. crown()'s LOD: far from
// the clock a model keeps (size / LOD size)² of its leaf cards, grown to the LOD size (at most maxSize), so its leaf cover
// stays the same; stems and flowers keep their size and stand upright. dense grows the leaf cards (a fuller crown); fill adds
// that many copies of each leaf card, scattered around it and pulled towards the crown's middle, darker as they go in (a
// sparse model's crown then reads as one mass with a shaded inside instead of sky between its cards).
export function shapeCards(cards, shape, matrix, rand, sprites, maxSize, dense = 1, fill = 0, branchData = null) {
  const d = shape.cards, { centre, nrm, rec } = decodeShapeCards(d);
  const scale = Math.cbrt(matrix.determinant()), toWorld = new THREE.Matrix3().getNormalMatrix(matrix), p = new THREE.Vector3(), n = new THREE.Vector3();
  const middle = new THREE.Vector3().fromArray(d.box).add(new THREE.Vector3().fromArray(d.box, 3)).multiplyScalar(0.5).applyMatrix4(matrix);
  const push = (q, size, angle, ao, sprite) => {
    let bx = 0, by = 0, bz = 0, bdist = 0;
    if (branchData) {
      [bx, by, bz, bdist] = nearestBranch(q, branchData.segs, branchData.pts);
      // Pull cards slightly closer to their nearest limb/twig so foliage anchors cleanly
      const pull = bdist > size * 0.35 ? 0.16 : 0;
      if (pull > 0) {
        q = q.clone();
        q.x += bx * pull; q.y += by * pull; q.z += bz * pull;
        bx *= 1 - pull; by *= 1 - pull; bz *= 1 - pull; bdist *= 1 - pull;
      }
    }
    cards.center.push(q.x, q.y, q.z);
    cards.normal.push(n.x, n.y, n.z);
    cards.card.push(size, angle, ao, rand());
    cards.sprite.push(sprite);
    if (cards.branch) cards.branch.push(bx, by, bz, bdist);
  };
  for (let i = 0; i < d.count; i++) {
    const [size8, ao8, rnd8, kind] = rec.subarray(i * 4, i * 4 + 4), own = (size8 / 255) * d.size * scale * (kind ? 1 : dense);
    p.fromArray(centre, i * 3).applyMatrix4(matrix);
    const size = kind ? own : Math.max(own, Math.min(p.distanceTo(CLOCK_CAMERA) * LOD, maxSize));
    if (rnd8 / 255 > (own / size) ** 2) continue;
    n.fromArray(nrm, i * 3).applyMatrix3(toWorld).normalize();
    push(p, size, kind ? (rand() - 0.5) * 0.6 : rand() * Math.PI * 2, ao8 / 255, sprites[kind]);
    for (let k = 0; k < (kind ? 0 : fill); k++) {
      const inward = 0.1 + 0.3 * rand();
      const q = p.clone().lerp(middle, inward).addScaledVector(randomUnit(rand), 0.45 * size);
      push(q, size * (0.76 + 0.28 * rand()), rand() * Math.PI * 2, (ao8 / 255) * (1 - 0.9 * inward), sprites[kind]);
    }
  }
}

// Crown radius at height fraction t: dome (flat bottom) or teardrop with a conical top.
function profileFn(radius, dome) {
  const [pa, pb] = dome ? [0.3, 0.5] : [0.4, 1];
  const shape = (t) => Math.pow(t, pa) * Math.pow(1 - t, pb), peak = shape(pa / (pa + pb));
  return (t) => radius * shape(t) / peak;
}

// One leaf mass: clumps hugging the profile, cards scattered over the clumps (appended to `cards`).
function crown(cards, rand, { x, z, bottom, height, radius, clumps, bush = false, dome = bush, sprite = 0, sizeMul = 1, segs = null }) {
  const centre = new THREE.Vector3(x, bottom + height * 0.42, z);
  const axes = new THREE.Vector3(radius, height * 0.5, radius);
  const profile = profileFn(radius, dome);

  // Leaf clumps: spheres hugging the profile, some bulging out so the silhouette stays lumpy.
  const blobs = [];
  for (let i = 0; i < clumps; i++) {
    const t = 0.06 + 0.86 * (i + rand()) / clumps, r = profile(t);
    const br = r * (0.38 + 0.32 * rand()) + 0.3;
    const off = Math.max(0, r - br) * (0.85 + 0.5 * rand()), a = rand() * Math.PI * 2;
    blobs.push({ c: new THREE.Vector3(x + Math.cos(a) * off, bottom + t * height, z + Math.sin(a) * off), r: br });
  }

  // Larger, bolder leaf cards with per-tree size variation
  const cardSize = Math.min(Math.max(bush ? 0.38 : radius * 0.285 * sizeMul, centre.distanceTo(CLOCK_CAMERA) * LOD * 1.15), radius * 0.68);
  const area = blobs.reduce((s, b) => s + b.r * b.r, 0), total = Math.round(145 * radius * height / cardSize ** 2); // same leaf density at any size
  for (const b of blobs) {
    const n = Math.round(total * b.r * b.r / area);
    for (let k = 0; k < n; k++) {
      const dir = randomUnit(rand);
      // most on the clump's skin, some fill the inside, a few stick out as sprigs
      const depth = rand() < 0.2 ? rand() : 0.78 + 0.30 * rand();
      const p = b.c.clone().addScaledVector(dir, b.r * depth);
      if (p.y < bottom - 0.3) continue;
      let bx = 0, by = 0, bz = 0, bdist = 0;
      if (segs && segs.length) {
        [bx, by, bz, bdist] = nearestBranch(p, segs, null);
        // Pull cards closer toward the tree's branches & twigs so leaves hug real wood
        const pull = bdist > cardSize * 0.4 ? 0.22 : 0.08;
        p.x += bx * pull; p.y += by * pull; p.z += bz * pull;
        bx *= 1 - pull; by *= 1 - pull; bz *= 1 - pull; bdist *= 1 - pull;
      }
      const local = p.clone().sub(centre).divide(axes);
      const normal = local.clone().divide(axes).normalize().lerp(dir, 0.65);
      if (bush) normal.y *= 0.5; // a low dome points mostly up and would turn all lime
      normal.normalize();
      // occlusion: dark deep inside the crown and towards its underside
      const ao = THREE.MathUtils.smoothstep(local.length(), 0.3, 1.0) * (0.6 + 0.4 * depth) * (0.75 + 0.25 * THREE.MathUtils.clamp((p.y - bottom) / height, 0, 1)) * (bush ? 0.7 : 1);
      cards.center.push(p.x, p.y, p.z);
      cards.normal.push(normal.x, normal.y, normal.z);
      cards.card.push(cardSize * (0.78 + 0.48 * rand()) * (depth > 1 ? 0.78 : 1), rand() * Math.PI * 2, ao, rand());
      cards.sprite.push(sprite);
      if (cards.branch) cards.branch.push(bx, by, bz, bdist);
    }
  }
}

// Per-tree leaf sprite variation so neighbouring trees show distinct foliage shapes (oak, maple, birch, oval leaf)
function pickTreeSprite(type, seed) {
  const pool = type === 'forked' ? ['oak', 'maple', 'leaf']
    : type === 'tall' ? ['birch', 'leaf', 'oak']
    : type === 'bush' ? ['leaf', 'birch']
    : type === 'knotwood' ? ['maple', 'oak']
    : ['oak', 'maple', 'birch', 'leaf'];
  return SPRITES.indexOf(pool[Math.abs(seed) % pool.length]);
}

// One tree (see SHAPES): limbs into `limbs`, brown model twigs into `modelTwigs`, leaf cards into `cards`. Returns its shadow sphere.
function growTree(base, H, rand, cards, limbs, modelTwigs, type = 'round', matrix, seed = 1) {
  const s = SHAPES[type], bush = type === 'bush';
  const bottom = base.y + s.start * H, height = s.height * H, radius = s.radius * H;
  const sprite = s.sprite ? SPRITES.indexOf(s.sprite) : pickTreeSprite(type, seed);
  const sizeMul = 0.94 + 0.30 * rand(); // varied leaf card sizes per tree
  const segs = [];
  if (type === 'forked') {
    // Trunk splits low into primary boughs, each branching into secondary & tertiary twigs inside its sub-crown
    const fork = new THREE.Vector3(base.x, bottom, base.z);
    limb(limbs, base, fork, 0.032 * H, 0.024 * H, segs);
    const n = 3 + Math.floor(rand() * 2);
    const subs = [];
    for (let i = 0; i <= n; i++) {
      const a = (i / n) * Math.PI * 2 + rand() * 0.8, r = i === n ? 0 : radius * (0.5 + 0.2 * rand());
      const end = fork.clone().add(new THREE.Vector3(Math.cos(a) * r, height * (0.42 + 0.2 * rand()), Math.sin(a) * r));
      limb(limbs, fork, end, 0.018 * H, 0.007 * H, segs);
      const sub = radius * (0.5 + 0.1 * rand());
      // Secondary branches and finer tertiary twigs staying tucked inside each sub-crown
      const boughs = 3 + Math.floor(rand() * 2);
      for (let j = 0; j < boughs; j++) {
        const start = fork.clone().lerp(end, 0.45 + 0.50 * (j / boughs));
        const ba = a + (j - (boughs - 1) / 2) * 1.15 + (rand() - 0.5) * 0.45;
        const br = sub * (0.38 + 0.24 * rand());
        const mid = start.clone().add(new THREE.Vector3(Math.cos(ba) * br * 0.55, sub * (0.24 + 0.22 * rand()), Math.sin(ba) * br * 0.55));
        const bend = mid.clone().add(new THREE.Vector3(Math.cos(ba + (rand() - 0.5) * 0.5) * br * 0.45, sub * (0.16 + 0.20 * rand()), Math.sin(ba + (rand() - 0.5) * 0.5) * br * 0.45));
        limb(limbs, start, mid, 0.0085 * H, 0.0048 * H, segs);
        limb(limbs, mid, bend, 0.0048 * H, 0.0022 * H, segs);
        for (let k = 0; k < 2; k++) {
          const ts = k === 0 ? mid : mid.clone().lerp(bend, 0.65);
          const ta = ba + (k ? 0.72 : -0.72) + (rand() - 0.5) * 0.35;
          const tr = sub * (0.22 + 0.16 * rand());
          const te = ts.clone().add(new THREE.Vector3(Math.cos(ta) * tr, sub * (0.14 + 0.18 * rand()), Math.sin(ta) * tr));
          limb(limbs, ts, te, 0.0032 * H, 0.0012 * H, segs);
        }
      }
      subs.push({ x: end.x, z: end.z, bottom: end.y - sub * 0.6, height: sub * 1.9, radius: sub });
    }
    for (const sc of subs) crown(cards, rand, { ...sc, clumps: 7, sprite, sizeMul, segs });
  } else if (s.model) {
    const leaf = s.sprite ? SPRITES.indexOf(s.sprite) : sprite;
    const branchData = growModelTwigs(s.model, matrix, H, rand, modelTwigs, type === 'giant');
    shapeCards(cards, s.model, matrix, rand, [leaf, leaf, leaf], radius * 0.66, (s.dense ?? 1) * (type === 'giant' ? 1 : sizeMul), s.fill, branchData);
  } else {
    if (!bush) {
      const profile = profileFn(radius, false);
      const top = new THREE.Vector3(base.x, bottom + height * 0.68, base.z);
      limb(limbs, base, top, 0.028 * H, 0.006 * H, segs);
      // Gently crooked primary boughs + tucked secondary twigs staying strictly inside the crown envelope
      const boughs = 9;
      for (let i = 0; i < boughs; i++) {
        const t = 0.08 + 0.68 * (i + 0.3 + 0.4 * rand()) / boughs;
        const a = i * 2.39996 + rand() * 0.5; // golden angle around the trunk
        const r = profile(t) * (0.44 + 0.16 * rand());
        const from = new THREE.Vector3(base.x, bottom + t * height * 0.68, base.z);
        const mid = from.clone().add(new THREE.Vector3(Math.cos(a) * r * 0.55, r * (0.34 + 0.22 * rand()), Math.sin(a) * r * 0.55));
        const end = mid.clone().add(new THREE.Vector3(Math.cos(a + (rand() - 0.5) * 0.45) * r * 0.45, r * (0.28 + 0.20 * rand()), Math.sin(a + (rand() - 0.5) * 0.45) * r * 0.45));
        limb(limbs, from, mid, 0.010 * H * (1 - 0.4 * t), 0.0052 * H, segs);
        limb(limbs, mid, end, 0.0052 * H, 0.0024 * H, segs);
        // Secondary twigs splitting off each bough, tucked well inside profile
        for (let k = 0; k < 2; k++) {
          const ts = k === 0 ? mid : mid.clone().lerp(end, 0.6);
          const ta = a + (k ? 0.68 : -0.68) + (rand() - 0.5) * 0.35;
          const tr = r * (0.28 + 0.16 * rand());
          const te = ts.clone().add(new THREE.Vector3(Math.cos(ta) * tr, tr * (0.36 + 0.28 * rand()), Math.sin(ta) * tr));
          limb(limbs, ts, te, 0.0034 * H, 0.0012 * H, segs);
        }
      }
      // Crown-apex twigs tucked neatly below top of canopy
      for (let k = 0; k < 3; k++) {
        const ta = (k / 3) * Math.PI * 2 + rand() * 0.7, tr = radius * (0.18 + 0.10 * rand());
        const te = top.clone().add(new THREE.Vector3(Math.cos(ta) * tr, height * (0.10 + 0.06 * rand()), Math.sin(ta) * tr));
        limb(limbs, top, te, 0.0045 * H, 0.0014 * H, segs);
      }
    }
    crown(cards, rand, { x: base.x, z: base.z, bottom, height, radius, clumps: Math.round(10 + H), bush, sprite, sizeMul, segs: bush ? null : segs });
  }
  return new THREE.Vector4(base.x, bottom + height * 0.42, base.z, radius * 0.95);
}

// All leaf cards in one draw: `cards` = arrays per card (center xyz, normal xyz, card = size, angle, occlusion, random,
// tree = base xyz + height, leaf = LEAVES palette, sprite = SPRITES cell, optional spring = 1, optional branch = dx,dy,dz,dist).
// models.js draws its plants with it too (`hasPainted = true`).
export function makeCanopy({ center, normal, card, tree, leaf, sprite, spring, branch }, hasPainted = false) {
  // Split view cards by tree azimuth into left wing / main view / right wing so off-screen side forests are
  // frustum-culled (without slicing any tree across chunks or breaking near-to-far Early-Z); keep the shadow copy as
  // one globally top-down sorted mesh so its 2048² depth test stays maximally effective.
  const quad = new THREE.PlaneGeometry(1, 1), count = card.length / 4;
  const springVals = spring ?? new Float32Array(count);
  const branchVals = branch ?? new Float32Array(count * 4);
  const buildChunk = (list, key, withBounds) => {
    const m = list.length;
    const keys = new Float32Array(m);
    for (let j = 0; j < m; j++) keys[j] = key(list[j]);
    const idx = new Uint32Array(m);
    for (let j = 0; j < m; j++) idx[j] = j;
    idx.sort((a, b) => keys[a] - keys[b]);
    const geo = new THREE.InstancedBufferGeometry();
    geo.setIndex(quad.index);
    geo.setAttribute('position', quad.getAttribute('position'));
    for (const [name, values, size] of [['aCenter', center, 3], ['aNormal', normal, 3], ['aCard', card, 4], ['aTree', tree, 4], ['aLeaf', leaf, 1], ['aSprite', sprite, 1], ['aSpring', springVals, 1], ['aBranch', branchVals, 4]]) {
      const out = new Float32Array(m * size);
      for (let j = 0; j < m; j++) {
        const src = list[idx[j]] * size, dst = j * size;
        for (let k = 0; k < size; k++) out[dst + k] = values[src + k];
      }
      geo.setAttribute(name, new THREE.InstancedBufferAttribute(out, size));
    }
    if (withBounds) {
      let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity, maxS = 0;
      for (let j = 0; j < m; j++) {
        const i = list[j], x = center[i * 3], y = center[i * 3 + 1], z = center[i * 3 + 2], s = card[i * 4];
        if (x < x0) x0 = x; if (x > x1) x1 = x;
        if (y < y0) y0 = y; if (y > y1) y1 = y;
        if (z < z0) z0 = z; if (z > z1) z1 = z;
        if (s > maxS) maxS = s;
      }
      const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, cz = (z0 + z1) / 2;
      geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(cx, cy, cz), Math.hypot(x1 - cx, y1 - cy, z1 - cz) + maxS + 1.5);
    }
    geo.instanceCount = m;
    return geo;
  };

  const leafCount = Object.keys(LEAVES).length;
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      ...uniforms,
      uLeafTex: { value: spriteTexture() },
      uLeaf: { value: Object.values(LEAVES).map((p) => new THREE.Color(p[0])) },
      uLeafTop: { value: Object.values(LEAVES).map((p) => new THREE.Color(p[1])) },
      uLeafDeep: { value: Object.values(LEAVES).map((p) => new THREE.Color(p[2])) },
    },
    defines: hasPainted ? { HAS_PAINTED: '' } : {},
    vertexShader: glslCommon + glslWind + glslSway + /* glsl */ `
      #define LEAVES ${leafCount}
      uniform vec3 uLeaf[LEAVES];
      uniform vec3 uLeafTop[LEAVES];
      uniform vec3 uLeafDeep[LEAVES];
      attribute vec3 aCenter;
      attribute vec3 aNormal;
      attribute vec4 aCard; // size, angle, occlusion, random
      attribute vec4 aTree; // base xyz, height
      attribute float aLeaf; // palette
      attribute float aSprite; // SPRITES cell
      attribute float aSpring; // 1 = extra spring-bloom flower cluster
      attribute vec4 aBranch; // xyz = offset to nearest branch/twig, w = distance (m)
      varying vec2 vUv;
      #ifndef SHADOW
      varying vec3 vFog0, vFog1;
      #ifdef HAS_PAINTED
      varying vec3 vNormal;
      varying float vAO;
      varying float vRand;
      varying float vLeaf;
      varying float vSprite;
      varying float vShadow; // cloud and tree shadows
      varying vec2 vLocal; // the card's corner offset in view space (-0.5..0.5), turned with it
      #else
      varying vec3 vLeaf0, vLeaf1; // pre-blended base & top albedos (AO + random baked in per card)
      varying vec3 vInfo; // ndl, topBase, shadow
      #endif
      #endif
      void main() {
        // Seasonal visibility & canopy thinning (shared with SHADOW pass so sparse branches cast sparse shadows):
        float treeId = hash12(aTree.xz * 0.37 + 1.3);
        float cardScale = 1.0;
        vec3 c = aCenter;
        #ifdef HAS_PAINTED
        if (aSpring > 0.5) {
          // Spring-only flower clusters bloom richly in Spring, linger lightly in Summer, sleep in Fall/Winter
          float bloom = smoothstep(0.05, 0.7, uSpringBloom + 0.22 * uSeason.y);
          if (bloom <= 0.01 || aCard.w > bloom) { gl_Position = vec4(2.0); return; }
          cardScale = 0.55 + 0.45 * bloom;
        } else if (uSnowCover > 0.20) {
          // Year-round meadow flowers recede under snow; as snow melts they re-emerge
          bool isFlower = aSprite > ${PAINTED - 0.5};
          if (isFlower && aCard.w < smoothstep(0.20, 0.75, uSnowCover)) { gl_Position = vec4(2.0); return; }
          cardScale = mix(1.0, 0.75, uSnowCover);
        }
        #else
        bool isGiant = aTree.w > 18.0;
        bool isBush = aTree.w < 4.0;
        // Winter thaw: as snow melts (uSnowCover drops toward 0 in Winter), young buds & leaves begin growing back on twigs
        float thaw = uSeason.w * (1.0 - smoothstep(0.05, 0.78, uSnowCover));
        float fallThin = isGiant ? 0.74 : isBush ? 0.24 : mix(0.62, 0.80, treeId);
        float winterFull = isGiant ? 0.945 : isBush ? 0.58 : mix(0.90, 0.96, treeId);
        float winterThin = mix(winterFull, isGiant ? 0.68 : isBush ? 0.30 : mix(0.58, 0.74, treeId), thaw);
        float shed = fallThin * uAutumn + winterThin * uSeason.w;
        // Distance from nearest actual branch/twig: shed distant/hanging outer leaves FIRST so surviving leaves sit on real wood
        float branchDist = isBush ? 0.0 : clamp(aBranch.w / max(aCard.x * 0.95, 0.65), 0.0, 2.5);
        float rim = isBush ? 0.0 : smoothstep(0.42, 0.72, aCard.z);
        float aboveBark = isGiant ? smoothstep(0.66, 0.75, (aCenter.y - aTree.y) / aTree.w) : 0.0;
        float distBias = branchDist * (0.20 * uAutumn + 0.48 * uSeason.w)
                       + (rim * 0.26 + aboveBark * 0.45) * uSeason.w * (1.0 - 0.5 * thaw)
                       + aboveBark * 0.10 * uAutumn;
        if (shed > 0.001 && (aCard.w - distBias) < shed) { gl_Position = vec4(2.0); return; }
        // Pull sparse Fall/Winter leaves snug right onto their nearest branch/twig so nothing hangs in empty air
        if (!isBush && shed > 0.01) c += aBranch.xyz * clamp(shed * 0.62, 0.0, 0.68);
        // Keep leaves bold & varied (slightly smaller buds only during early winter thaw, never tiny dots)
        cardScale = mix(1.0, 0.92, smoothstep(0.4, 0.96, shed)) * mix(1.0, 0.82, thaw * 0.5);
        #endif

        float g0 = windGust(c.xz);
        c.xz += treeSwayG(c, aTree, g0);
        // flutter: outer cards tremble a little in the lulls and twist hard where a gust is passing (so the front
        // shows rolling through the crown), none in still air
        float g = (0.15 + g0) * min(uWindStrength * 0.1, 1.5) * aCard.z;
        float f = sin(uWindPhase * 3.0 + aCard.w * 40.0);
        c += vec3(uWindDir.x, 0.6, uWindDir.y) * f * g * 0.08 * aCard.x;
        vec4 mv = viewMatrix * vec4(c, 1.0);
        float a = aCard.y + f * g * 0.3, ca = cos(a), sa = sin(a);
        vec2 loc = vec2(ca * position.x - sa * position.y, sa * position.x + ca * position.y);
        mv.xy += loc * (aCard.x * cardScale); // billboard in view space
        gl_Position = projectionMatrix * mv;
        vUv = vec2((position.x + 0.5 + aSprite) / ${SPRITES.length}.0, position.y + 0.5);
        #ifndef SHADOW
        // per card, not per fragment (the canopy has heavy overdraw): cloud shadows are tens of metres wide, and haze and
        // mist hardly change across a card; applyFog is affine in the colour but for its wet saturation (done per fragment).
        // Tree shadows too, from the shadow map only (a blob would hold the whole crown): a card in a crown's shade, or
        // under another tree's, is shaded whole; looked up half a card toward the light, out of its own clump's shadow,
        // and only in part (the sunlit side of a crown keeps its lime highlights; at golden hour the long shadows of the
        // trees behind would dull the big tree's lit rim)
        vec2 m = mapShadow(c + uSunDir * (0.15 + 0.5 * aCard.x));
        float sh = cloudShadow(c) * mix(1.0, m.y, mix(0.35, 0.8, smoothstep(0.15, 0.45, uSunDir.y)) * m.x * uShadowStrength);
        fogTerms(c, vFog0, vFog1);
        #ifdef HAS_PAINTED
        vLocal = loc;
        vSprite = aSprite;
        vNormal = aNormal;
        vAO = aCard.z;
        vRand = aCard.w;
        vLeaf = aLeaf;
        vShadow = sh;
        #else
        int li = int(aLeaf + 0.5);
        float sc = 0.94 + 0.12 * aCard.w;
        vec3 baseCol = uLeaf[li], topCol = uLeafTop[li], deepCol = uLeafDeep[li];
        // Spring: fresher brighter greens
        if (uSpringBloom > 0.01) {
          baseCol = mix(baseCol, baseCol * vec3(1.04, 1.12, 0.96), uSpringBloom * 0.65);
          topCol = mix(topCol, topCol * vec3(1.06, 1.10, 0.98), uSpringBloom * 0.65);
        }
        // Fall: varied per-tree autumn tapestry (gold, amber, crimson-rust, warm olive)
        if (uAutumn > 0.01) {
          vec3 fBase, fTop, fDeep;
          if (isGiant) {
            // Iconic hero tree turns warm golden-amber with sunlit honey crowns
            fBase = vec3(0.76, 0.46, 0.08); fTop = vec3(0.98, 0.76, 0.22); fDeep = vec3(0.36, 0.16, 0.04);
          } else if (treeId < 0.34) {
            // Bright autumn gold
            fBase = vec3(0.84, 0.58, 0.07); fTop = vec3(1.00, 0.84, 0.24); fDeep = vec3(0.42, 0.24, 0.03);
          } else if (treeId < 0.68) {
            // Fiery amber-orange
            fBase = vec3(0.78, 0.30, 0.05); fTop = vec3(0.98, 0.56, 0.14); fDeep = vec3(0.36, 0.10, 0.02);
          } else if (treeId < 0.88) {
            // Deep crimson / russet
            fBase = vec3(0.62, 0.15, 0.07); fTop = vec3(0.88, 0.32, 0.14); fDeep = vec3(0.28, 0.06, 0.04);
          } else {
            // Warm bronze-olive accent for natural contrast
            fBase = vec3(0.46, 0.42, 0.12); fTop = vec3(0.74, 0.64, 0.22); fDeep = vec3(0.20, 0.18, 0.06);
          }
          float shift = uAutumn * (isBush ? 0.65 : 0.92);
          baseCol = mix(baseCol, fBase, shift);
          topCol = mix(topCol, fTop, shift);
          deepCol = mix(deepCol, fDeep, shift);
        }
        // Winter: bushes get frosted/snow-dusted; bare trees hold dry russet leaves in deep snow, or bud tender green as snow melts
        if (uSnowCover > 0.01 || thaw > 0.01) {
          if (isBush) {
            float snowTop = smoothstep(-0.05, 0.65, aNormal.y) * (0.55 + 0.45 * aCard.z);
            vec3 frostBase = mix(baseCol * vec3(0.62, 0.72, 0.78), vec3(0.56, 0.66, 0.72), 0.55);
            vec3 frostDeep = mix(deepCol * vec3(0.55, 0.65, 0.76), vec3(0.32, 0.40, 0.50), 0.55);
            vec3 snowCol = vec3(0.92, 0.96, 1.0);
            baseCol = mix(baseCol, mix(frostBase, snowCol, snowTop * 0.75), uSnowCover);
            topCol = mix(topCol, mix(vec3(0.76, 0.85, 0.92), snowCol, 0.5 + 0.45 * snowTop), uSnowCover);
            deepCol = mix(deepCol, frostDeep, uSnowCover);
          } else {
            vec3 dryBase = vec3(0.42, 0.32, 0.22);
            vec3 dryTop = vec3(0.62, 0.54, 0.44);
            vec3 dryDeep = vec3(0.22, 0.17, 0.13);
            baseCol = mix(baseCol, dryBase, uSnowCover * 0.88);
            topCol = mix(topCol, dryTop, uSnowCover * 0.85);
            deepCol = mix(deepCol, dryDeep, uSnowCover * 0.88);
            if (thaw > 0.01) {
              // Fresh young buds sprouting as winter snow melts away
              baseCol = mix(baseCol, vec3(0.52, 0.70, 0.26), thaw * 0.78);
              topCol = mix(topCol, vec3(0.76, 0.88, 0.40), thaw * 0.80);
              deepCol = mix(deepCol, vec3(0.26, 0.38, 0.14), thaw * 0.75);
            }
          }
        }
        float ao = mix(aCard.z, 0.52 + 0.48 * aCard.z, shed * 0.75);
        vLeaf0 = mix(deepCol, baseCol, ao) * sc;
        vLeaf1 = mix(deepCol, topCol, ao) * sc;
        vInfo = vec3(dot(aNormal, uSunDir), smoothstep(0.1, 0.8, aNormal.y) * 0.55, sh);
        #endif
        #endif
      }`,
    fragmentShader: glslCommon + /* glsl */ `
      #define LEAVES ${leafCount}
      uniform sampler2D uLeafTex;
      #ifdef HAS_PAINTED
      uniform vec3 uLeaf[LEAVES];
      uniform vec3 uLeafTop[LEAVES];
      uniform vec3 uLeafDeep[LEAVES];
      varying vec3 vNormal;
      varying float vAO;
      varying float vRand;
      varying float vLeaf;
      varying float vSprite;
      varying float vShadow; // cloud and tree shadows
      varying vec2 vLocal;
      #else
      varying vec3 vLeaf0, vLeaf1;
      varying vec3 vInfo;
      #endif
      varying vec2 vUv;
      varying vec3 vFog0, vFog1;
      void main() {
        vec4 tex = texture2D(uLeafTex, vUv);
        if (tex.a < 0.5) discard; // hard cutout: crisp toon edges, no sorting (alpha-to-coverage left light seams)
        #ifdef HAS_PAINTED
        int i = int(vLeaf + 0.5);
        vec3 n = vNormal; // normalised per card
        bool painted = vSprite > ${PAINTED - 0.5};
        if (painted) { // flower heads are round: a sphere normal across the card gives each a lit and a shaded side
          vec2 q = vLocal * 2.0;
          n = normalize(mix(n, (vec4(q, sqrt(max(0.0, 1.0 - dot(q, q))), 0.0) * viewMatrix).xyz, 0.55)); // (0.75 lost the warm lit florets when backlit)
        }
        float grey = painted ? 0.75 : tex.r;
        // the leaf brightness nudges the terminator so the light/shade edge follows leaf shapes
        float lit = smoothstep(0.0, 0.12, dot(n, uSunDir) + (grey - 0.75) * 0.5) * vShadow;
        vec3 albedo = mix(uLeaf[i], uLeafTop[i], clamp(smoothstep(0.1, 0.8, n.y) * 0.55 + lit * 0.3, 0.0, 1.0)); // sunlit side and top turn yellow
        if (uAutumn > 0.01) albedo = mix(albedo, vec3(0.56, 0.34, 0.08), uAutumn * 0.55);
        if (uSnowCover > 0.01) albedo = mix(albedo, mix(vec3(0.55, 0.65, 0.72), vec3(0.92, 0.96, 1.0), smoothstep(0.0, 0.7, n.y)), uSnowCover * 0.85);
        albedo = mix(uLeafDeep[i], albedo, vAO) * (0.8 + 0.25 * grey) * (0.94 + 0.12 * vRand);
        if (painted) albedo = pow(max(tex.rgb, vec3(1e-4)), vec3(2.2)) * mix(0.7, 1.05, vAO) * (0.94 + 0.12 * vRand); // flowers keep their colours (sRGB canvas)
        #else
        float grey = tex.r;
        float lit = smoothstep(0.0, 0.12, vInfo.x + (grey - 0.75) * 0.5) * vInfo.z;
        vec3 albedo = mix(vLeaf0, vLeaf1, clamp(vInfo.y + lit * 0.3, 0.0, 1.0)) * (0.8 + 0.25 * grey);
        #endif
        vec3 shade = mix(uShadeColor, uSunColor, 0.2); // less blue than the ground's shade, keeps the leaves olive
        vec3 col = albedo * mix(shade, uSunColor, lit);
        if (uWet > 0.001) col = max(mix(vec3(dot(col, vec3(0.3, 0.59, 0.11))), col, 1.0 + 0.15 * uWet), 0.0); // applyFog's wet saturation
        gl_FragColor = vec4(col * vFog1 + vFog0, 1.0);
        #include <colorspace_fragment>
      }`,
  });
  const group = new THREE.Group();
  const viewKey = (i) => Math.hypot(center[i * 3] - EYE.x, center[i * 3 + 1] - EYE_Y, center[i * 3 + 2] - EYE.z);
  const shadeKey = (i) => -center[i * 3 + 1];
  const shadowFrag = `uniform sampler2D uLeafTex; varying vec2 vUv; void main() { if (texture2D(uLeafTex, vUv).a < 0.5) discard; }`;
  // group by tree azimuth into center, left wing, and right wing (never splitting a single tree)
  const buckets = [[], [], []];
  const all = new Array(count);
  for (let i = 0; i < count; i++) {
    all[i] = i;
    const tx = tree[i * 4] - EYE.x, tz = EYE.z - tree[i * 4 + 2], az = Math.atan2(tx, tz);
    buckets[az < -0.68 ? 1 : az > 0.9 ? 2 : 0].push(i);
  }
  for (const list of buckets) {
    if (!list.length) continue;
    group.add(new THREE.Mesh(buildChunk(list, viewKey, true), mat));
  }
  const shade = new THREE.Mesh(buildChunk(all, shadeKey, false), mat);
  shade.frustumCulled = false;
  castShadow(shade, shadowFrag);
  shade.layers.set(1);
  group.add(shade);
  return group;
}

// layout: [{ x, z, height, seed, type?, leaf?, width? }], type = a key of SHAPES (default 'round'), leaf = a key of
// LEAVES (default 'green'), width = horizontal scale of a model tree. The first MAX_TREES canopies are registered as ground-shadow casters.
export function makeTrees(layout) {
  const group = new THREE.Group();
  const cards = { center: [], normal: [], card: [], tree: [], leaf: [], sprite: [], branch: [] }, limbs = [], modelTwigs = [];
  layout.forEach((t, i) => {
    const model = SHAPES[t.type ?? 'round'].model, matrix = model && modelMatrix(t, model.height);
    const base = matrix ? new THREE.Vector3().setFromMatrixPosition(matrix) : new THREE.Vector3(t.x, heightAt(t.x, t.z) - 0.1, t.z);
    const n0 = cards.card.length / 4, l0 = limbs.length, m0 = modelTwigs.length;
    const shadow = growTree(base, t.height, mulberry32(t.seed), cards, limbs, modelTwigs, t.type, matrix, t.seed);
    if (i < MAX_TREES) uniforms.uTrees.value[i].copy(shadow).setW(shadow.w * (t.width ?? 1));
    // tag its leaf cards and limbs with the tree (wind sway) and the palette
    const tag = [base.x, base.y, base.z, t.height], leaf = Object.keys(LEAVES).indexOf(t.leaf ?? 'green');
    for (let k = n0; k < cards.card.length / 4; k++) cards.tree.push(...tag), cards.leaf.push(leaf);
    for (const geo of limbs.slice(l0)) {
      geo.setAttribute('aTree', new THREE.BufferAttribute(new Float32Array(geo.attributes.position.count * 4).map((_, j) => tag[j % 4]), 4));
    }
    for (const geo of modelTwigs.slice(m0)) {
      geo.setAttribute('aTree', new THREE.BufferAttribute(new Float32Array(geo.attributes.position.count * 4).map((_, j) => tag[j % 4]), 4));
    }
  });
  const bark = new THREE.Mesh(mergeGeometries(limbs), barkMat);
  castShadow(bark);
  group.add(bark);
  if (modelTwigs.length) {
    const twigs = new THREE.Mesh(mergeGeometries(modelTwigs), brownTwigMat);
    castShadow(twigs);
    group.add(twigs);
  }
  uniforms.uTreeCount.value = Math.min(layout.length, MAX_TREES);
  group.add(makeCanopy(cards));
  return group;
}
