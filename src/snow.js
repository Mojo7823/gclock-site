import * as THREE from 'three';
import { mulberry32, uniforms } from './common.js';
import { weather } from './weather.js';

// Snowfall: 14,000 instanced soft snowflakes in camera-centred wrap boxes (same zero-CPU wrap pattern as rain.js,
// < 0.12 ms GPU). Active whenever weather.snow > 0.002 (Winter precipitation or live Open-Meteo snow / freezing precip).
export const snowLayer = new THREE.Group();

const FLAKES = 14000;
const rand = mulberry32(193);

const quad = new THREE.PlaneGeometry(1, 1);
const geo = new THREE.InstancedBufferGeometry();
geo.setIndex(quad.index);
geo.setAttribute('position', quad.getAttribute('position'));

const seeds = new Float32Array(FLAKES * 4);
const boxes = new Float32Array(FLAKES * 2);
{
  const rawS = new Float32Array(FLAKES * 4), rawB = new Float32Array(FLAKES * 2), order = new Uint32Array(FLAKES);
  for (let i = 0; i < FLAKES; i++) {
    const i4 = i * 4, i2 = i * 2;
    rawS[i4] = rand(); rawS[i4 + 1] = rand(); rawS[i4 + 2] = rand(); rawS[i4 + 3] = rand();
    rawB[i2] = 10 + 52 * rand() ** 1.4; // box size 10..62 m: dense near camera, airy across the meadow
    rawB[i2 + 1] = rand(); // intensity rank
    order[i] = i;
  }
  order.sort((a, b) => rawB[a * 2 + 1] - rawB[b * 2 + 1]);
  for (let i = 0; i < FLAKES; i++) {
    const src = order[i], s4 = src * 4, s2 = src * 2, d4 = i * 4, d2 = i * 2;
    seeds[d4] = rawS[s4]; seeds[d4 + 1] = rawS[s4 + 1]; seeds[d4 + 2] = rawS[s4 + 2]; seeds[d4 + 3] = rawS[s4 + 3];
    boxes[d2] = rawB[s2]; boxes[d2 + 1] = rawB[s2 + 1];
  }
}
geo.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seeds, 4));
geo.setAttribute('aBox', new THREE.InstancedBufferAttribute(boxes, 2));
geo.instanceCount = 0;

const mat = new THREE.ShaderMaterial({
  uniforms: {
    ...uniforms,
    uSnow: { value: 0 },
    uSnowOffset: { value: new THREE.Vector3() }, // integrated downward + wind drift (m)
    uCamFwd: { value: new THREE.Vector3(0, 0, -1) },
    uPixel: { value: 0.001 },
  },
  transparent: true,
  depthWrite: false,
  vertexShader: /* glsl */ `
    uniform float uTime;
    uniform float uSnow;
    uniform vec3 uSnowOffset;
    uniform vec3 uCamFwd;
    uniform float uPixel;
    attribute vec4 aSeed; // xyz position in unit box, w flake variation
    attribute vec2 aBox;  // box size (m), rank
    varying vec2 vUv;
    varying float vAlpha;
    void main() {
      float show = clamp((uSnow - aBox.y) * 16.0, 0.0, 1.0);
      if (show <= 0.0) { gl_Position = vec4(0.0); return; }
      vec3 size = vec3(aBox.x, aBox.x * 0.55 + 6.0, aBox.x);
      vec3 centre = cameraPosition + (uCamFwd * 0.35 + vec3(0.0, 0.12, 0.0)) * size;
      float spd = 0.72 + 0.56 * aSeed.w;
      // Gentle swirling flutter unique to each flake
      float ph = uTime * (1.2 + 1.4 * aSeed.w) + aSeed.x * 40.0 + aSeed.z * 27.0;
      vec3 swirl = vec3(sin(ph), 0.15 * cos(ph * 1.3), cos(ph * 0.85)) * (0.28 + 0.25 * aSeed.w);
      vec3 rel = mod(aSeed.xyz * size + uSnowOffset * spd + swirl - centre, size) - size * 0.5;
      vec3 pos = centre + rel;
      vec3 e = abs(rel) / (size * 0.5);
      float edge = 1.0 - smoothstep(0.68, 1.0, max(e.x, max(e.y, e.z)));

      vec4 mv = viewMatrix * vec4(pos, 1.0);
      float dist = length(mv.xyz);
      // 2.2-4.6 cm fluffy snowflakes, never under ~2.2 px so distant flakes stay soft and flicker-free
      float r = 0.022 + 0.024 * fract(aSeed.w * 7.3);
      float rr = max(r, dist * uPixel * 2.2);
      mv.xy += position.xy * (rr * 2.0);
      gl_Position = projectionMatrix * mv;
      vUv = position.xy * 2.0; // -1..1
      float lens = smoothstep(0.9, 2.6, dist);
      vAlpha = show * edge * lens * min(1.0, (r / rr) * 1.25) * (0.65 + 0.28 * uSnow);
    }`,
  fragmentShader: /* glsl */ `
    uniform vec3 uFogColor;
    uniform vec3 uSunColor;
    varying vec2 vUv;
    varying float vAlpha;
    void main() {
      float r = length(vUv);
      if (r > 1.0) discard;
      // Soft glowing snow puff: crisp fluffy core with gentle halo
      float a = vAlpha * smoothstep(1.0, 0.2, r);
      vec3 col = mix(uFogColor, uSunColor, 0.55) * vec3(0.96, 0.99, 1.06) * 1.15;
      gl_FragColor = vec4(col, a);
      #include <colorspace_fragment>
    }`,
});

const flakes = new THREE.Mesh(geo, mat);
flakes.frustumCulled = false;
flakes.renderOrder = 5;
snowLayer.add(flakes);

const fwd = new THREE.Vector3();

// Called once per frame from main.js alongside updateRain.
export function updateSnow(camera, dt) {
  const s = weather.snow ?? 0;
  snowLayer.visible = s > 0.002;
  if (!snowLayer.visible) return;
  const fall = 1.2 + 1.1 * s; // gentle snowfall (1.2..2.3 m/s), much slower than rain
  const w = uniforms.uWindDir.value, ws = uniforms.uWindStrength.value;
  const off = mat.uniforms.uSnowOffset.value;
  off.x += w.x * ws * 0.45 * dt;
  off.y -= fall * dt;
  off.z += w.y * ws * 0.45 * dt;
  mat.uniforms.uSnow.value = s;
  geo.instanceCount = Math.min(FLAKES, Math.ceil(Math.min(1, s + 0.05) * FLAKES));
  camera.getWorldDirection(fwd);
  mat.uniforms.uCamFwd.value.copy(fwd);
  mat.uniforms.uPixel.value = (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2))) / innerHeight;
}
