import { uniforms } from './common.js';

// Four-season state (Spring, Summer, Fall, Winter) driven either automatically by the scene date + hemisphere
// latitude + live snow weather, or manually from the (i) panel (settings 'season.mode') or ?season= dev param.
// Updates shared uniforms in common.js (uSeason, uSnowCover, uAutumn, uSpringBloom) so every material follows smoothly.
export const SEASONS = ['spring', 'summer', 'fall', 'winter'];

const smoothstep = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

// Day of year 0..365.25 from a Date (local calendar).
function dayOfYear(date) {
  const start = new Date(date.getFullYear(), 0, 1);
  return (date - start) / 864e5;
}

// Smooth seasonal weights { name, spring, summer, fall, winter } for a given Date and latitude (deg).
// Meteorological boundaries (Northern): Spring Mar 1 (59), Summer Jun 1 (151), Fall Sep 1 (243), Winter Dec 1 (334),
// blended softly across +/-7 days around each boundary so the valley transitions gradually.
// Southern Hemisphere (lat < 0) shifts by half a year. Pure function for tests.
export function seasonForDate(date, lat = 40) {
  let d = dayOfYear(date);
  if (lat != null && lat < 0) d = (d + 182.625) % 365.25;
  const W = 7; // half-width of transition window (days)
  // Smooth indicator for cyclic interval [a, b) on [0, 365.25)
  const ramp = (x, edge) => {
    let dx = x - edge;
    if (dx > 182.625) dx -= 365.25;
    if (dx < -182.625) dx += 365.25;
    return smoothstep(-W, W, dx);
  };
  const s1 = ramp(d, 59);   // Mar 1: winter -> spring
  const s2 = ramp(d, 151);  // Jun 1: spring -> summer
  const s3 = ramp(d, 243);  // Sep 1: summer -> fall
  const s4 = ramp(d, 334);  // Dec 1: fall -> winter
  // Partition of unity across the four seasons
  let spring = s1 * (1 - s2);
  let summer = s2 * (1 - s3);
  let fall = s3 * (1 - s4);
  let winter = 1 - spring - summer - fall;
  // Clean numerical clamp + normalize
  spring = Math.max(0, spring);
  summer = Math.max(0, summer);
  fall = Math.max(0, fall);
  winter = Math.max(0, winter);
  const sum = spring + summer + fall + winter || 1;
  spring /= sum; summer /= sum; fall /= sum; winter /= sum;
  const name = winter >= fall && winter >= summer && winter >= spring ? 'winter'
    : fall >= summer && fall >= spring ? 'fall'
    : summer >= spring ? 'summer' : 'spring';
  return { name, spring, summer, fall, winter };
}

export function weightsForMode(mode, date, lat, cond = null) {
  if (mode === 'spring') return { name: 'spring', spring: 1, summer: 0, fall: 0, winter: 0 };
  if (mode === 'summer') return { name: 'summer', spring: 0, summer: 1, fall: 0, winter: 0 };
  if (mode === 'fall') return { name: 'fall', spring: 0, summer: 0, fall: 1, winter: 0 };
  if (mode === 'winter') return { name: 'winter', spring: 0, summer: 0, fall: 0, winter: 1 };
  const w = seasonForDate(date, lat);
  // Auto mode respects climate zone (latitude) and live Open-Meteo temperature so tropical/subtropical places
  // (e.g. Taoyuan ~25°N at 19°C) stay lush & green in December instead of turning into bare freezing winter.
  const absLat = lat != null && Number.isFinite(lat) ? Math.abs(lat) : 40;
  const temp = cond?.temp != null && Number.isFinite(cond.temp) ? cond.temp : null;
  const latCold = smoothstep(18, 32, absLat);
  const fallFactor = smoothstep(15, 28, absLat);
  let winterFactor = smoothstep(22, 34, absLat);
  if (temp !== null) {
    const tempCold = 1 - smoothstep(4, 15, temp); // 1 <= 4°C, 0 >= 15°C
    winterFactor = absLat < 30 ? latCold * tempCold : Math.max(0.55, tempCold);
  }
  const wDrop = w.winter * (1 - winterFactor);
  const fDrop = w.fall * (1 - fallFactor);
  const winter = w.winter - wDrop;
  const fall = w.fall - fDrop;
  const summer = w.summer + wDrop * 0.72 + fDrop * 0.75;
  const spring = w.spring + wDrop * 0.28 + fDrop * 0.25;
  const name = winter >= fall && winter >= summer && winter >= spring ? 'winter'
    : fall >= summer && fall >= spring ? 'fall'
    : summer >= spring ? 'summer' : 'spring';
  return { name, spring, summer, fall, winter };
}

// Live seasonal state read by JS modules (audio.js, leaves.js, snow.js, butterflies.js, fireflies.js, dragonflies.js, main.js).
export const season = {
  name: 'summer',
  spring: 0,
  summer: 1,
  fall: 0,
  winter: 0,
  snowCover: 0,
  autumn: 0,
  bloom: 0,
  warmth: 1,
  cicadaSeason: 1, // true summer heat (calendar summer or manual Summer preview; 0 in mild subtropical December)
};

let initialized = false;

// Update seasonal weights & uniforms.
// - `snowIntensity` (0..1) from live weather (WMO snow codes / freezing precip).
// - `mode`: 'auto' follows location latitude + date + live API temp/snow_depth; manual modes preview full seasons.
// - `snowOverride`: 0..1 from the Snow cover slider (or < 0 for Auto).
// - `cond`: optional live Open-Meteo conditions { temp, snowDepth }.
export function updateSeason(date, lat, snowIntensity = 0, dt = 0.016, mode = 'auto', instant = false, snowOverride = -1, cond = null) {
  const tgt = weightsForMode(mode, date, lat, cond);
  const manualSnow = typeof snowOverride === 'number' && snowOverride >= 0;
  const snowDepth = cond?.snowDepth != null && Number.isFinite(cond.snowDepth) ? Math.max(0, cond.snowDepth) : 0;
  const fromDepth = snowDepth > 0 ? Math.min(1, (snowDepth / 0.12) ** 0.7) : 0; // 1–12+ cm real snow depth -> patchy to full
  const fromFall = snowIntensity > 0.05 ? 0.35 + 0.65 * snowIntensity : 0;
  // Auto mode NEVER puts snow on the ground unless live API snow_depth > 0 or it is actively snowing!
  // Manual 'winter' preview still shows a full snowy landscape by default (adjustable via Snow cover slider).
  const autoSnow = mode === 'winter'
    ? Math.min(1, Math.max(0.92 + 0.08 * snowIntensity, fromDepth))
    : Math.min(1, Math.max(fromDepth, fromFall));
  const tgtSnow = manualSnow ? Math.min(1, Math.max(0, snowOverride)) : autoSnow;
  const tgtAutumn = tgt.fall;
  const tgtBloom = tgt.spring;
  const tgtWarmth = tgt.summer + 0.55 * tgt.spring + 0.25 * tgt.fall;
  const tgtCicada = mode === 'summer' ? 1 : mode === 'auto' ? seasonForDate(date, lat).summer : 0;

  const snap = instant || !initialized;
  const k = snap ? 1 : 1 - Math.exp(-Math.max(0, dt) / 2.2); // smooth ~5s morph when switching seasons
  const kSnow = snap ? 1 : manualSnow ? 1 - Math.exp(-Math.max(0, dt) / 0.25) : k; // responsive scrub on slider
  initialized = true;

  season.spring += (tgt.spring - season.spring) * k;
  season.summer += (tgt.summer - season.summer) * k;
  season.fall += (tgt.fall - season.fall) * k;
  season.winter += (tgt.winter - season.winter) * k;
  season.snowCover += (tgtSnow - season.snowCover) * kSnow;
  season.autumn += (tgtAutumn - season.autumn) * k;
  season.bloom += (tgtBloom - season.bloom) * k;
  season.warmth += (tgtWarmth - season.warmth) * k;
  season.cicadaSeason += (tgtCicada - season.cicadaSeason) * k;
  season.name = tgt.name;

  uniforms.uSeason.value.set(season.spring, season.summer, season.fall, season.winter);
  uniforms.uSnowCover.value = season.snowCover;
  uniforms.uAutumn.value = season.autumn;
  uniforms.uSpringBloom.value = season.bloom;
}
