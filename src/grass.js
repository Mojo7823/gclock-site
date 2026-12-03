import * as THREE from 'three';
import { mulberry32, heightAt, valueNoise, clearance, riverEdge, uniforms, glslCommon } from './common.js';
import { glslWind } from './wind.js';
import { onSetting } from './settings.js';

// Blades from one root, [sideways lean, height] each (fractions of the blade height), `seg` segments
// each, the last one a single tip triangle. Near: one blade. Far: a tuft of three thin ones (single
// wide blades looked like little pine trees from across the river).
function bladeGeometry(seg, blades) {
  const pos = [], idx = [];
  for (const [lean, top] of blades) {
    const b = pos.length / 3;
    for (let i = 0; i < seg; i++) { const t = i / seg, w = 0.5 * (1 - t); pos.push(-w, t * top, lean * t, w, t * top, lean * t); }
    pos.push(0, top, lean);
    for (let i = 0; i < seg - 1; i++) { const a = b + i * 2; idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); }
    idx.push(b + (seg - 1) * 2, b + (seg - 1) * 2 + 1, b + seg * 2);
  }
  const geo = new THREE.InstancedBufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setIndex(idx);
  return geo;
}

const bank = (x, z) => 0.2 + 0.8 * THREE.MathUtils.smoothstep(riverEdge(x, z), 4, 20); // shorter down the river bank, so the water shows over it

// Blades fill a wedge in front of the camera at `origin` (x, z): dense close up, sparse far away,
// where the ground colour underneath takes over. `avoid`: [x, z, radius] circles left bare (rocks).
// A second, sparser patch of bigger three-blade tufts (`farCount`) carries on from 40 m to `far`, across
// the river and up the valley side, so the far bank isn't bare painted ground. Returns a group of both.
export function makeGrass({ count = 100000, farCount = 20000, seed = 7, origin = [0, 11], radius = 48, far = 120, avoid = [] } = {}) {
  const rand = mulberry32(seed);
  const offsets = new Float32Array(count * 3), params = new Float32Array(count * 4);
  for (let i = 0; i < count;) {
    const x = origin[0] + (rand() * 2 - 1) * radius, z = origin[1] - rand() * radius;
    const dx = x - origin[0], dz = origin[1] - z, d = Math.hypot(dx, dz);
    if (d < 1 || d > radius || Math.abs(dx) > dz * 2.6) continue;
    const clear = clearance(x, z, avoid);
    if (clear === 0 || rand() > Math.min(1, Math.max(0.1, 1.3 - d / 25))) continue;
    const fade = Math.min(1, (radius - d) / 8); // shrink blades at the rim so the edge doesn't show
    const tall = 0.7 + 0.6 * valueNoise(x * 0.15, z * 0.15);
    const i3 = i * 3, i4 = i * 4;
    offsets[i3] = x; offsets[i3 + 1] = heightAt(x, z) - 0.03; offsets[i3 + 2] = z;
    params[i4] = rand() * Math.PI * 2; // rotation
    params[i4 + 1] = 0.09 * (1 + d / 20) * (0.8 + 0.4 * rand()); // width, wider far away to keep coverage
    params[i4 + 2] = 1.05 * tall * fade * (0.3 + 0.7 * clear) * (0.7 + 0.6 * rand()) * bank(x, z); // height, short next to rocks and down the bank
    params[i4 + 3] = rand();
    i++;
  }

  // Far patch: an even spread over distance (uniform d and angle = density ~1/d per m², roughly constant
  // on screen as the blades widen), growing in where the near rim shrinks and fading out before `far`.
  const farOffsets = new Float32Array(farCount * 3), farParams = new Float32Array(farCount * 4), farUp = new Float32Array(farCount * 3);
  for (let i = 0; i < farCount;) {
    const d = radius - 8 + rand() * (far - radius + 8), a = (rand() * 2 - 1) * Math.atan(2.6); // same wedge as above
    const x = origin[0] + Math.sin(a) * d, z = origin[1] - Math.cos(a) * d;
    const clear = clearance(x, z, avoid);
    if (clear === 0) continue;
    const fade = Math.min(1, (d - radius + 8) / 8, (far - d) / 15);
    const tall = 0.7 + 0.6 * valueNoise(x * 0.15, z * 0.15);
    const i3 = i * 3, i4 = i * 4;
    farOffsets[i3] = x; farOffsets[i3 + 1] = heightAt(x, z) - 0.1; farOffsets[i3 + 2] = z;
    const nx = heightAt(x - 1, z) - heightAt(x + 1, z), nz = heightAt(x, z - 1) - heightAt(x, z + 1), n = Math.hypot(nx, 2, nz);
    farUp[i3] = nx / n; farUp[i3 + 1] = 2 / n; farUp[i3 + 2] = nz / n; // lit like the slope under it: at golden hour the far bank faces away from the sun
    farParams[i4] = Math.atan2(origin[0] - x, origin[1] - z) + (rand() - 0.5) * 1.2; // roughly facing the camera: most coverage per blade
    farParams[i4 + 1] = 0.04 * (1 + d / 20) * (0.8 + 0.4 * rand());
    farParams[i4 + 2] = 0.9 * tall * fade * (0.3 + 0.7 * clear) * (0.7 + 0.6 * rand()) * bank(x, z);
    farParams[i4 + 3] = rand();
    i++;
  }

  const mat = new THREE.ShaderMaterial({
    uniforms,
    side: THREE.DoubleSide,
    vertexShader: glslCommon + glslWind + /* glsl */ `
      attribute vec3 aOffset;
      attribute vec4 aParams; // rotation, width, height, random
      attribute vec3 aUp; // ground normal the blade is lit with
      varying float vT;
      varying float vRand;
      varying float vSheen;
      varying float vLit;
      varying float vLocalSnow;
      varying vec3 vWorldPos;
      void main() {
        // Shared random patchy snow mask: under snow drifts most blades are buried while a few short frost-tipped tufts poke out;
        // in uncovered/melting random patches across the grassland, shorter grass remains clearly visible.
        float localSnow = snowPatchAt(aOffset.xz, uSnowCover);
        if (localSnow > 0.22 && aParams.w < 0.72 * smoothstep(0.22, 0.95, localSnow)) { gl_Position = vec4(2.0); return; }
        float winterShort = mix(1.0, 0.44, clamp(uSeason.w * 0.85 + uSnowCover * 0.55, 0.0, 1.0));
        float snowBury = mix(1.0, 0.56, localSnow);
        float t = position.y, h = aParams.z * winterShort * snowBury;
        vec3 p = vec3(position.x * aParams.y + position.z * h, t * h, t * t * h * (0.2 + 0.35 * aParams.w)); // tuft lean, natural curve
        float s = sin(aParams.x), c = cos(aParams.x);
        vec3 wp = aOffset + vec3(c * p.x + s * p.z, p.y, c * p.z - s * p.x);
        float g = windGust(aOffset.xz);
        vec2 bend = windBendG(aOffset.xz, t, h, aParams.w, g);
        wp.xz += bend;
        wp.y -= length(bend) * 0.3 * t;
        vT = t;
        vRand = aParams.w;
        vLit = toon(dot(aUp, uSunDir), 0.1);
        vLocalSnow = localSnow;
        vSheen = smoothstep(0.35, 1.0, g) * min(uWindStrength / 8.0, 1.0); // gusts press the blades over: a lighter wave rolls across
        vWorldPos = wp;
        gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
      }`,
    fragmentShader: glslCommon + /* glsl */ `
      varying float vT;
      varying float vRand;
      varying float vSheen;
      varying float vLit;
      varying float vLocalSnow;
      varying vec3 vWorldPos;
      void main() {
        // root matches the ground (slightly darker = occlusion), tip fades to a bright yellow-green
        vec3 tip = uGrassTip * mix(vec3(0.82, 0.95, 0.8), vec3(1.05, 1.0, 0.85), vRand) // some blades greener, some yellower
                 * (0.85 + 0.3 * vnoise(vWorldPos.xz * 0.25)); // and clumps of lighter / darker grass
        vec3 root = groundColor(vWorldPos.xz) * 0.5;
        root = mix(root, mix(root, uGrassTip, 0.62), smoothstep(25.0, 60.0, distance(vWorldPos, cameraPosition))); // far away the roots take the painted ground's colour (terrain.js): no dark gaps
        if (uSpringBloom > 0.01) {
          tip = mix(tip, tip * vec3(0.96, 1.12, 0.94), uSpringBloom * 0.5);
          root = mix(root, root * vec3(0.96, 1.10, 0.94), uSpringBloom * 0.45);
        }
        if (uAutumn > 0.01) {
          tip = mix(tip, tip * vec3(1.18, 0.92, 0.56), uAutumn * 0.82);
          root = mix(root, root * vec3(1.10, 0.88, 0.58), uAutumn * 0.72);
        }
        vec3 col = mix(root, tip, smoothstep(0.0, 1.15, vT));
        if (uSeason.w > 0.01) {
          // Cool early-thaw / dormant winter grass tone in melted patches
          col = mix(col, col * vec3(0.86, 0.94, 0.78), uSeason.w * 0.42 * (1.0 - vLocalSnow));
        }
        if (vLocalSnow > 0.01) {
          // Inside snow patches: snowy white base blending up into short frosted tips
          vec3 snowBase = vec3(0.90, 0.94, 0.99);
          vec3 frostTip = mix(vec3(0.68, 0.75, 0.70), vec3(0.95, 0.98, 1.0), 0.44 + 0.40 * vRand);
          col = mix(col, mix(snowBase, frostTip, smoothstep(0.12, 0.95, vT)), vLocalSnow * 0.92);
        }
        col *= 1.0 + 0.3 * vSheen * vT * (1.0 - 0.6 * vLocalSnow); // bent blades turn their lit faces up: sheen on the tips
        // lit like the ground it grows from (near: up normal) so the field reads as one smooth surface
        float lit = vLit * shadowAt(vWorldPos);
        col *= mix(uShadeColor, uSunColor, lit);
        gl_FragColor = vec4(applyFog(col, vWorldPos), 1.0);
        #include <colorspace_fragment>
      }`,
  });
  // A patch is split into angular sectors around the wedge, each sorted near to far from `origin` (early-Z drops
  // hidden blades before shading). An exact 8-corner wedge-prism frustum check (cullGrass, cached on the camera matrix)
  // skips off-screen sectors (a sphere around a long thin wedge bulges sideways into the frustum).
  const SECTORS = 8, MAX_A = Math.atan(2.6), sectorStep = (2 * MAX_A) / SECTORS;
  const patch = (offsets, params, up, baseGeo, renderOrder = 0) => {
    const n = params.length / 4;
    const d = new Float32Array(n);
    const buckets = Array.from({ length: SECTORS }, () => []);
    for (let i = 0; i < n; i++) {
      const dx = offsets[i * 3] - origin[0], dz = origin[1] - offsets[i * 3 + 2];
      d[i] = Math.hypot(dx, dz);
      const s = Math.min(SECTORS - 1, Math.max(0, Math.floor(((Math.atan2(dx, dz) + MAX_A) / (2 * MAX_A)) * SECTORS)));
      buckets[s].push(i);
    }
    const meshes = [];
    for (let s = 0; s < SECTORS; s++) {
      const list = buckets[s];
      if (!list.length) continue;
      const m = list.length, order = new Uint32Array(list).sort((a, b) => d[a] - d[b]);
      const geo = new THREE.InstancedBufferGeometry();
      geo.setIndex(baseGeo.index);
      geo.setAttribute('position', baseGeo.getAttribute('position'));
      const attrs = [['aOffset', offsets, 3], ['aUp', up, 3], ['aParams', params, 4]].map(([name, from, size]) => {
        const to = new THREE.InstancedBufferAttribute(new Float32Array(m * size), size);
        geo.setAttribute(name, to);
        return [from, to, size];
      });
      // exact enclosing wedge prism (8 corners): outer radius / cos(half-angle) strictly encloses the circular arc
      let r0 = Infinity, r1 = 0, y0 = Infinity, y1 = -Infinity;
      for (let j = 0; j < m; j++) {
        const idx = order[j], r = d[idx], y = offsets[idx * 3 + 1];
        if (r < r0) r0 = r; if (r > r1) r1 = r;
        if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
      const pad = 2.0, rIn = Math.max(0, r0 - pad), rOut = (r1 + pad) / Math.cos(sectorStep / 2);
      const a0 = -MAX_A + s * sectorStep - 0.04, a1 = -MAX_A + (s + 1) * sectorStep + 0.04;
      const corners = [];
      for (const a of [a0, a1]) for (const r of [rIn, rOut]) for (const y of [y0 - 0.5, y1 + 3.0]) {
        corners.push(new THREE.Vector3(origin[0] + Math.sin(a) * r, y, origin[1] - Math.cos(a) * r));
      }
      const mesh = new THREE.Mesh(geo, mat);
      mesh.frustumCulled = false; // culled tightly by the 8-corner prism below
      mesh.renderOrder = renderOrder;
      mesh.userData.corners = corners;
      mesh.userData.hasBlades = true;
      mesh.userData.thin = (f) => {
        const keep = Math.round(n * THREE.MathUtils.clamp(f, 0, 1));
        let k = 0;
        for (let j = 0; j < m; j++) {
          const i = order[j];
          if (i >= keep) continue;
          for (let a = 0; a < attrs.length; a++) {
            const [from, to, size] = attrs[a];
            for (let c = 0; c < size; c++) to.array[k * size + c] = from[i * size + c];
          }
          k++;
        }
        for (const [, to] of attrs) to.needsUpdate = true;
        geo.instanceCount = k;
        mesh.userData.hasBlades = k > 0;
        if (!k) mesh.visible = false;
      };
      meshes.push(mesh);
    }
    return meshes;
  };
  const nearUp = new Float32Array(count * 3);
  for (let i = 1; i < nearUp.length; i += 3) nearUp[i] = 1;
  const group = new THREE.Group().add(
    ...patch(offsets, params, nearUp, bladeGeometry(4, [[0, 1]]), 0),
    ...patch(farOffsets, farParams, farUp, bladeGeometry(2, [[-0.45, 0.75], [0.05, 1], [0.5, 0.8]]), 0.5),
  );
  const frustum = new THREE.Frustum(), projView = new THREE.Matrix4(), lastProjView = new THREE.Matrix4();
  let culledOnce = false;
  group.userData.cull = (camera) => {
    projView.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    if (culledOnce && projView.equals(lastProjView)) return;
    lastProjView.copy(projView);
    culledOnce = true;
    frustum.setFromProjectionMatrix(projView);
    const planes = frustum.planes;
    for (const m of group.children) {
      if (!m.userData.hasBlades) { m.visible = false; continue; }
      const corners = m.userData.corners;
      let visible = true;
      for (let p = 0; p < 6; p++) {
        const pl = planes[p];
        let anyIn = false;
        for (let c = 0; c < corners.length; c++) { if (pl.distanceToPoint(corners[c]) >= 0) { anyIn = true; break; } }
        if (!anyIn) { visible = false; break; }
      }
      m.visible = visible;
    }
  };
  onSetting('quality.grass', (f) => { for (const m of group.children) m.userData.thin(f); culledOnce = false; });
  return group;
}
