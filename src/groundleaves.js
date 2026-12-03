import * as THREE from 'three';
import { mulberry32, heightAt, riverEdge, uniforms, glslCommon, EYE } from './common.js';
import { trees } from './layout.js';

// Fallen autumn leaves resting across the grass and under the trees (1 instanced draw call, < 0.08 ms GPU).
// Visible in Fall (uAutumn), fading out cleanly when Winter snow covers the ground (uSnowCover).
const COUNT = 5500;

function makeGroundLeaves() {
  const rand = mulberry32(404);
  const pos = new Float32Array(COUNT * 3);
  const info = new Float32Array(COUNT * 4); // yaw, scale, colour rank, appear threshold

  // Nearby/visible trees to concentrate leaf carpets under
  const nearTrees = trees.filter((t) => Math.hypot(t.x - EYE.x, t.z - EYE.z) < 95);
  let n = 0;
  for (let tries = 0; n < COUNT && tries < COUNT * 4; tries++) {
    let x, z;
    if (rand() < 0.52 && nearTrees.length) {
      // Cluster under and downwind of tree canopies
      const t = nearTrees[Math.floor(rand() * nearTrees.length)];
      const a = rand() * Math.PI * 2;
      const r = Math.sqrt(rand()) * (t.height * (t.type === 'giant' ? 0.95 : 0.72) + 2.5);
      x = t.x + Math.cos(a) * r + 1.2 * (rand() - 0.3);
      z = t.z + Math.sin(a) * r;
    } else {
      // Scattered across the visible near meadow grass & riverbanks
      const d = 1.6 + Math.sqrt(rand()) * 58;
      const a = (rand() * 2 - 1) * Math.atan(2.2);
      x = EYE.x + Math.sin(a) * d;
      z = EYE.z - Math.cos(a) * d;
    }
    if (riverEdge(x, z) < 0.25) continue; // keep out of the water
    const dCam = Math.hypot(x - EYE.x, z - EYE.z);
    if (dCam < 1.2 || dCam > 95) continue;

    // Near meadow grass is ~0.7-1.1 m tall: rest a generous share of fallen leaves nestled in the upper grass tips
    // so the autumn leaf carpet reads clearly across the foreground meadow as well as on the far bank
    const inNearGrass = dCam < 38 && riverEdge(x, z) > 2.2;
    const lift = inNearGrass
      ? (rand() < 0.65 ? 0.42 + 0.48 * rand() : 0.08 + 0.25 * rand())
      : 0.08 + 0.22 * rand();
    const y = heightAt(x, z) + lift;
    const i3 = n * 3, i4 = n * 4;
    pos[i3] = x; pos[i3 + 1] = y; pos[i3 + 2] = z;
    info[i4] = rand() * Math.PI * 2; // yaw
    info[i4 + 1] = (0.16 + 0.12 * rand()) * (1 + dCam * 0.014); // readable across near grass & far hillside
    info[i4 + 2] = rand(); // colour blend (gold -> amber -> crimson -> russet)
    info[i4 + 3] = rand(); // appearance threshold as uAutumn rises
    n++;
  }

  const quad = new THREE.PlaneGeometry(1, 1);
  const geo = new THREE.InstancedBufferGeometry();
  geo.setIndex(quad.index);
  geo.setAttribute('position', quad.getAttribute('position'));
  geo.setAttribute('aPos', new THREE.InstancedBufferAttribute(pos, 3));
  geo.setAttribute('aInfo', new THREE.InstancedBufferAttribute(info, 4));
  geo.instanceCount = n;

  const mat = new THREE.ShaderMaterial({
    uniforms,
    side: THREE.DoubleSide,
    vertexShader: glslCommon + /* glsl */ `
      attribute vec3 aPos;
      attribute vec4 aInfo; // yaw, scale, colour rank, threshold
      varying vec2 vUv;
      varying float vTone;
      varying float vLit;
      varying vec3 vFog0, vFog1;
      void main() {
        float cover = uAutumn * (1.0 - smoothstep(0.15, 0.75, uSnowCover));
        if (cover <= 0.01 || aInfo.w > cover) { gl_Position = vec4(2.0); return; }
        float yaw = aInfo.x, tilt = (aInfo.z - 0.5) * 0.65;
        float cy = cos(yaw), sy = sin(yaw), ct = cos(tilt), st = sin(tilt);
        vec3 u = vec3(cy * ct, st, sy * ct);
        vec3 v = vec3(-sy, 0.15 * (aInfo.w - 0.5), cy);
        float s = aInfo.y * smoothstep(aInfo.w, min(1.0, aInfo.w + 0.15), cover);
        vec3 p = aPos + (u * position.y + v * position.x * 0.62) * s;
        gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
        vUv = position.xy;
        vTone = aInfo.z;
        vLit = toon(uSunDir.y, 0.1) * shadowAt(aPos);
        fogTerms(aPos, vFog0, vFog1);
      }`,
    fragmentShader: glslCommon + /* glsl */ `
      varying vec2 vUv;
      varying float vTone;
      varying float vLit;
      varying vec3 vFog0, vFog1;
      void main() {
        float t = vUv.y + 0.5;
        float s = max(sin(3.1416 * pow(max((t - 0.08) / 0.92, 1e-4), 0.8)), 0.0);
        float w = s > 0.0 ? 0.5 * pow(s, 0.9) : 0.0;
        float stem = step(t, 0.1) * step(abs(vUv.x), 0.04);
        if (abs(vUv.x) > w && stem < 0.5) discard;
        // Palette: sunlit gold -> rich amber -> crimson -> warm russet brown
        vec3 c0 = vec3(0.86, 0.62, 0.09);
        vec3 c1 = vec3(0.82, 0.34, 0.06);
        vec3 c2 = vec3(0.66, 0.17, 0.08);
        vec3 c3 = vec3(0.45, 0.24, 0.08);
        vec3 albedo = vTone < 0.38 ? mix(c0, c1, vTone / 0.38)
          : vTone < 0.72 ? mix(c1, c2, (vTone - 0.38) / 0.34)
          : mix(c2, c3, (vTone - 0.72) / 0.28);
        albedo *= mix(1.0, 0.78, max(stem, step(abs(vUv.x), 0.03)));
        vec3 col = albedo * mix(uShadeColor, uSunColor, vLit);
        if (uWet > 0.001) col = max(mix(vec3(dot(col, vec3(0.3, 0.59, 0.11))), col, 1.0 + 0.15 * uWet), 0.0);
        gl_FragColor = vec4(col * vFog1 + vFog0, 1.0);
        #include <colorspace_fragment>
      }`,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = 0.55; // after far grass, with meadow ground
  return mesh;
}

export const groundLeavesLayer = new THREE.Group().add(makeGroundLeaves());

export function updateGroundLeaves() {
  groundLeavesLayer.visible = uniforms.uAutumn.value > 0.01 && uniforms.uSnowCover.value < 0.8;
}
