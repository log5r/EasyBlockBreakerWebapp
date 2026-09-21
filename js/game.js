// Game state, rules, controls, and animation loop.
(() => {
'use strict';

const { W, H, HUD_H, WALL, L, Rgt, T, B, R, BASE_SPEED, MAX_SPEED, MIN_SPEED, WAVE_TIME_BONUS, WAVE_TIME_STEPS, WAVE_TIME_STEP_BONUS, ZONE_W, ZONE_MAX_ANGLE, TIME_LIMIT, MAX_BALLS, SCORE_MAX, SCORE_LIMIT_RETURN, REGROW_PER_HP, EXTRA_HP_MAX, DAMAGE_PER_MULT,
        STEEL_FROM_WAVE, STEEL_STEP, STEEL_MAX, STEEL_COLOR, ITEM_DROP_CHANCE, ITEM_DROUGHT_GRACE, ITEM_DROUGHT_RAMP, ITEM_DROP_COOLDOWN, MAX_FALLING_ITEMS, ITEM_W, ITEM_H, ITEM_GRAVITY, ITEM_MAX_FALL, MAX_MULTI_BALLS, ITEMS, clamp, rand, lerp, PALETTE } = window.EasyBlockBreaker;
const { t, labelButton } = window.EasyBlockBreaker.i18n;
const canvas = document.getElementById('c');
const sound = window.EasyBlockBreaker.createAudio();
const { initAudio, sfx } = sound;

// ---------------------------------------------------------------- game state
// best scores are kept per mode: an endless run would otherwise bury every timed score
const bestKey = infinite => infinite ? 'rbb_best_inf' : 'rbb_best';
const loadBest = infinite => +(localStorage.getItem(bestKey(infinite)) || 0);
const state = {
  mode: 'ready',           // ready | playing | over
  paused: false,           // only meaningful while playing; the loop keeps rendering but stops updating
  infinite: localStorage.getItem('rbb_mode') === 'infinite',   // timed (90 s) or endless; picked on the title screen
  endReason: null,         // time | quit | limit — why the last run ended
  score: 0, best: 0,
  time: TIME_LIMIT, wave: 1, combo: 0, maxCombo: 0, blocksBroken: 0,
  waveBroken: 0, waveQuota: 0,   // cubes broken this wave / breaks needed to clear it
  waveTimeSteps: 0,              // timed mode: quota fractions already paid out this wave
  zone: { x: W / 2, target: W / 2, vx: 0, flash: 0 },
  balls: [], blocks: [], steelCells: [], particles: [], popups: [], items: [],
  effects: { speed: 0, blast: 0, multi: 0, pierce: 0 },   // seconds left on each power-up
  banner: null, keys: {},
  impact: 0, glow: 0, hitColor: null,   // impact = pulse added per break; glow eases after it (LED flare + soft flash)
  timeAlive: 0,
  itemDrought: 0, nextItemDropAt: 0,   // drought = seconds with no power-up running and nothing falling
  returnAt: 0,             // SCORE LIMIT screen: time (performance.now) at which it returns to the title
  flashFx: localStorage.getItem('rbb_flash') !== '0',   // screen flash + rail flare on block breaks; off = calmer visuals
};
state.best = loadBest(state.infinite);

function newBall(x, y, angle, speed, temp = false) {
  return { x, y, vx: Math.sin(angle) * speed, vy: -Math.cos(angle) * speed, r: R, stuckT: 0, trail: [], temp, passing: [] };   // passing = cubes currently being pierced
}
function ballSpeed(b) { return Math.hypot(b.vx, b.vy); }
function setSpeed(b, s) { const cur = ballSpeed(b) || 1; b.vx *= s / cur; b.vy *= s / cur; }
function multiplier() { return 1 + Math.min(7, Math.floor(state.combo / 4)); }
function ballDamage() { return 1 + Math.floor(multiplier() / DAMAGE_PER_MULT); }   // x4 → 2 per hit, x8 → 3
// power-ups scale the speed band while their timer runs
function baseSpeed() { return Math.min(MAX_SPEED * 0.8, BASE_SPEED + (state.wave - 1) * 25) * (state.effects.speed > 0 ? ITEMS.speed.speedMul : 1); }
function maxSpeed() { return MAX_SPEED * (state.effects.speed > 0 ? ITEMS.speed.maxMul : 1); }
function permanentBalls() { return state.balls.filter(b => !b.temp).length; }

// ---------------------------------------------------------------- block layouts
// Layouts are designed on an 8-column grid; each design cell is split into SUB x SUB cubes
// that tile edge to edge and sit flush against the rails.
const COLS = 8, SUB = 2, CUBE = (Rgt - L) / (COLS * SUB);
const GRID_X0 = L, GRID_Y0 = T;
function mkCubes(col, row, hp, color, steel) {
  const cubes = [];
  for (let j = 0; j < SUB; j++) for (let i = 0; i < SUB; i++) {
    cubes.push({ col, row, x: GRID_X0 + (col * SUB + i) * CUBE, y: GRID_Y0 + (row * SUB + j) * CUBE, w: CUBE, h: CUBE,
                 hp, maxHp: hp, color, steel, spawn: 0, active: false, wobble: 0, flash: 0,
                 dead: false, regrow: 0, regrowT: 0 });   // dead cubes stay in the list as sockets until they regrow
  }
  return cubes;
}
function mkBlock(col, row, hp, colorIdx) { return mkCubes(col, row, hp, PALETTE[colorIdx % PALETTE.length], false); }
function mkSteel(col, row) { return mkCubes(col, row, Infinity, STEEL_COLOR, true); }   // never breaks, never regrows, never counts
const LAYOUTS = [
  // 0: classic grid
  (lv) => { const a = []; for (let r = 0; r < 4; r++) for (let c = 0; c < COLS; c++) a.push(mkBlock(c, r, r < 1 ? 2 : 1, r)); return a; },
  // 1: checker
  (lv) => { const a = []; for (let r = 0; r < 8; r++) for (let c = 0; c < COLS; c++) if ((r + c) % 2 === 0) a.push(mkBlock(c, r, 1 + (r < 2 ? 1 : 0), c)); return a; },
  // 2: diamond
  (lv) => { const a = []; for (let r = 0; r < 9; r++) for (let c = 0; c < COLS; c++) { const d = Math.abs(r - 4) + Math.abs(c - 3.5); if (d <= 4.5) a.push(mkBlock(c, r, d < 2 ? 3 : d < 3.5 ? 2 : 1, Math.floor(d))); } return a; },
  // 3: inverted pyramid
  (lv) => { const a = []; for (let r = 0; r < 6; r++) for (let c = 0; c < COLS; c++) if (c >= r * 0.6 && c < COLS - r * 0.6) a.push(mkBlock(c, r, 1 + (r === 0 ? 1 : 0), r + 1)); return a; },
  // 4: fortress columns
  (lv) => { const a = []; for (let r = 0; r < 9; r++) for (let c = 0; c < COLS; c++) { if (c === 0 || c === 7) a.push(mkBlock(c, r, 2, 4)); else if (r < 3 && c >= 2 && c <= 5) a.push(mkBlock(c, r, 3, 0)); else if (r === 6 && c % 2 === 1) a.push(mkBlock(c, r, 1, 2)); } return a; },
  // 5: random holes
  (lv) => { const a = []; for (let r = 0; r < 8; r++) for (let c = 0; c < COLS; c++) if (Math.random() < 0.7) a.push(mkBlock(c, r, 1 + (Math.random() < 0.3 ? 1 : 0), (r * 3 + c) % 6)); return a; },
  // 6: zigzag rows
  (lv) => { const a = []; for (let r = 0; r < 8; r++) for (let c = 0; c < COLS; c++) if ((c + (r % 2)) % 3 !== 0) a.push(mkBlock(c, r, r % 3 === 0 ? 2 : 1, r % 6)); return a; },
];
// ---------------------------------------------------------------- steel cells
function steelCount(wave) { return wave < STEEL_FROM_WAVE ? 0 : Math.min(STEEL_MAX, 1 + Math.floor((wave - STEEL_FROM_WAVE) / STEEL_STEP)); }
// true when every non-steel design cell in rows 0..rows-1 is reachable from the open floor row below the layout
// (4-connected: a diagonal gap between two steel cells is not a passage). Breakable cubes count as passable
// because they can always be broken; only steel is a wall.
function floorReachesAll(steel, rows) {
  const key = (c, r) => c + ',' + r;
  const seen = new Set([key(0, rows)]), stack = [[0, rows]];
  while (stack.length) {
    const [c, r] = stack.pop();
    for (const [dc, dr] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nc = c + dc, nr = r + dr, k = key(nc, nr);
      if (nc < 0 || nc >= COLS || nr < 0 || nr > rows || steel.has(k) || seen.has(k)) continue;
      seen.add(k); stack.push([nc, nr]);
    }
  }
  return seen.size === (rows + 1) * COLS - steel.size;
}
// every steel cell must touch at least one non-steel cell (or the open floor row). A cell only comes solid once no ball
// is over it, so a ball can end up sitting where a steel cell is waiting to appear; this guarantees it always has a way out.
function steelHasExit(steel, rows) {
  for (const k of steel) {
    const [c, r] = k.split(',').map(Number);
    const exit = [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dc, dr]) => {
      const nc = c + dc, nr = r + dr;
      return nc >= 0 && nc < COLS && nr >= 0 && nr <= rows && !steel.has(nc + ',' + nr);
    });
    if (!exit) return false;
  }
  return true;
}
// pick steel cells one at a time in random order; a cell is kept only if the board stays one connected region,
// so steel can never wall off a pocket of cubes (or empty space) the ball couldn't get into
function placeSteel(blocks, wave) {
  const n = steelCount(wave);
  if (n === 0) return blocks;
  const rows = blocks.reduce((m, b) => Math.max(m, b.row), 0) + 1;   // steel lives inside the layout's rows; the row below is always open floor
  const cells = [];
  for (let r = 0; r < rows; r++) for (let c = 0; c < COLS; c++) cells.push([c, r]);
  for (let i = cells.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [cells[i], cells[j]] = [cells[j], cells[i]]; }
  const steel = new Set(), chosen = [];
  for (const [c, r] of cells) {
    if (chosen.length >= n) break;
    const k = c + ',' + r;
    steel.add(k);
    if (floorReachesAll(steel, rows) && steelHasExit(steel, rows)) chosen.push([c, r]); else steel.delete(k);
  }
  // a steel cell replaces whatever breakable cubes the layout had there
  const out = blocks.filter(b => !steel.has(b.col + ',' + b.row));
  for (const [c, r] of chosen) out.push(...mkSteel(c, r));
  return out;
}
function spawnWave(wave) {
  const idx = (wave - 1) % LAYOUTS.length;
  const blocks = placeSteel(LAYOUTS[idx](wave).flat(), wave);
  const extraHp = Math.min(EXTRA_HP_MAX, Math.floor((wave - 1) / LAYOUTS.length));   // gets tougher each full cycle, up to a cap
  blocks.forEach((b, i) => { if (!b.steel) { b.hp += extraHp; b.maxHp = b.hp; } b.spawn = -i * 0.012; });
  state.blocks = blocks;
  // steel cubes are grouped back into their 2x2 cells: a cell rises and comes solid as one unit (see update)
  const cells = new Map();
  for (const b of blocks) if (b.steel) {
    const k = b.col + ',' + b.row;
    if (!cells.has(k)) cells.set(k, { cubes: [], x: GRID_X0 + b.col * SUB * CUBE, y: GRID_Y0 + b.row * SUB * CUBE, w: SUB * CUBE, h: SUB * CUBE });
    cells.get(k).cubes.push(b);
  }
  state.steelCells = [...cells.values()];
  state.waveBroken = 0; state.waveQuota = blocks.filter(b => !b.steel).length; state.waveTimeSteps = 0;
}

// ---------------------------------------------------------------- start / reset
function startGame() {
  initAudio();
  Object.assign(state, { mode: 'playing', endReason: null, best: loadBest(state.infinite), score: 0, time: TIME_LIMIT, wave: 1, combo: 0, maxCombo: 0, blocksBroken: 0,
                         particles: [], popups: [], items: [], effects: { speed: 0, blast: 0, multi: 0, pierce: 0 },
                         banner: null, impact: 0, glow: 0, timeAlive: 0, itemDrought: 0, nextItemDropAt: 0, paused: false });
  state.zone.x = state.zone.target = W / 2; state.zone.vx = 0;
  state.balls = [newBall(W / 2, B - R - 40, rand(-0.5, 0.5), BASE_SPEED)];
  spawnWave(1);
  document.getElementById('start').classList.add('hidden');
  document.getElementById('over').classList.add('hidden');
  setHidden('pause', true); setHidden('pauseBtn', false);
  showBanner('WAVE 1', state.infinite ? 'INFINITE' : '', 1.2);
}
// reason: 'time' (timer ran out), 'finish' (pause screen), 'limit' (score hit SCORE_MAX)
function endGame(reason) {
  state.mode = 'over'; state.endReason = reason; state.paused = false;
  setHidden('pause', true); setHidden('pauseBtn', true);
  if (state.score > state.best) { state.best = state.score; localStorage.setItem(bestKey(state.infinite), state.best); }
  document.getElementById('overTitle').textContent = reason === 'time' ? 'TIME UP' : reason === 'limit' ? 'SCORE LIMIT' : 'FINISHED';
  const finalScore = document.getElementById('finalScore');
  finalScore.textContent = state.score.toLocaleString();
  finalScore.classList[state.score >= 1e12 ? 'add' : 'remove']('long');   // 13+ digits would overflow the overlay at full size
  document.getElementById('finalBest').textContent = 'BEST ' + state.best.toLocaleString();
  const stats = document.getElementById('finalStats');
  const played = state.infinite ? t('played', { time: fmtTime(state.timeAlive) }) : '';
  stats.textContent = played + t('stats', { wave: state.wave, blocks: state.blocksBroken, combo: state.maxCombo });
  if (reason === 'limit') {
    stats.textContent = t('limitNote', { max: SCORE_MAX.toLocaleString(), seconds: SCORE_LIMIT_RETURN });
    state.returnAt = performance.now() + SCORE_LIMIT_RETURN * 1000;
  }
  stats.className = reason === 'limit' ? 'limit' : '';
  setHidden('retryBtn', reason === 'limit');   // the capped run is over for good; only the title is offered
  document.getElementById('over').classList.remove('hidden');
}
// back to the title screen (the finished board stays on show behind it)
function showTitle() {
  state.mode = 'ready'; state.endReason = null;
  document.getElementById('over').classList.add('hidden');
  document.getElementById('start').classList.remove('hidden');
}
function setHidden(id, hidden) { document.getElementById(id).classList[hidden ? 'add' : 'remove']('hidden'); }
// ---------------------------------------------------------------- pause
function setPaused(on) {
  if (state.mode !== 'playing' || state.paused === on) return;
  state.paused = on;
  state.keys = {};   // a key held across the pause must not keep the deflector moving afterwards
  setHidden('pause', !on);
  document.getElementById('pauseBtn').textContent = on ? '▶' : '❚❚';
  labelButton('pauseBtn', on ? 'resumeAction' : 'pauseAction');
}
function togglePause() { setPaused(!state.paused); }
// finish from the pause screen: the run ends now with its current score, exactly as if the clock had hit zero
function finishGame() {
  if (state.mode !== 'playing') return;
  setPaused(false);
  endGame('finish');
}
// quit from the pause screen: back to the title, the run is discarded (no best-score update)
function quitGame() {
  if (state.mode !== 'playing') return;
  setPaused(false);
  state.banner = null; state.items = []; state.popups = []; state.particles = [];
  state.effects = { speed: 0, blast: 0, multi: 0, pierce: 0 };
  setHidden('pauseBtn', true);
  showTitle();
}
function selectMode(infinite, persist = true) {
  state.infinite = infinite; state.best = loadBest(infinite);
  if (persist) localStorage.setItem('rbb_mode', infinite ? 'infinite' : 'timed');
  for (const [id, on] of [['modeTimed', !infinite], ['modeInfinite', infinite]]) {
    const el = document.getElementById(id);
    el.classList.toggle('selected', on); el.setAttribute('aria-pressed', String(on));
  }
}
function fmtTime(sec) {
  const s = Math.floor(sec), m = Math.floor(s / 60) % 60, h = Math.floor(s / 3600), pad = n => String(n).padStart(2, '0');
  return (h ? h + ':' + pad(m) : m) + ':' + pad(s % 60);
}
// every point goes through here: the total is clamped at SCORE_MAX and reaching it ends the run
function addScore(pts) {
  if (state.mode !== 'playing') return;
  state.score = Math.min(SCORE_MAX, state.score + pts);
  if (state.score >= SCORE_MAX) endGame('limit');
}
function showBanner(text, sub, dur) { state.banner = { text, sub, t: 0, dur }; }
function popup(x, y, text, color = '#fff', size = 18) { state.popups.push({ x, y, text, color, size, t: 0 }); }

// ---------------------------------------------------------------- input
const zoneMin = L + ZONE_W / 2, zoneMax = Rgt - ZONE_W / 2;
function pointerToX(clientX) {
  const rect = canvas.getBoundingClientRect();
  return (clientX - rect.left) * (W / rect.width);
}
canvas.addEventListener('mousemove', e => { state.zone.target = clamp(pointerToX(e.clientX), zoneMin, zoneMax); });
canvas.addEventListener('touchstart', e => { e.preventDefault(); state.zone.target = clamp(pointerToX(e.touches[0].clientX), zoneMin, zoneMax); }, { passive: false });
canvas.addEventListener('touchmove', e => { e.preventDefault(); state.zone.target = clamp(pointerToX(e.touches[0].clientX), zoneMin, zoneMax); }, { passive: false });
window.addEventListener('keydown', e => {
  if (e.target.tagName === 'INPUT') return;   // Space on a focused checkbox toggles it, it must not also start / resume the game
  state.keys[e.key] = true;
  if (e.key === 'm' || e.key === 'M') toggleMute();
  if (e.key === 'p' || e.key === 'P' || e.key === 'Escape') togglePause();
  if (e.key === ' ' || e.key === 'Enter') {
    if (state.mode === 'over' && state.endReason === 'limit') showTitle();
    else if (state.paused) setPaused(false);
    else if (state.mode !== 'playing') startGame();
  }
});
window.addEventListener('keyup', e => { state.keys[e.key] = false; });
document.getElementById('startBtn').addEventListener('click', startGame);
document.getElementById('retryBtn').addEventListener('click', startGame);
document.getElementById('titleBtn').addEventListener('click', showTitle);
document.getElementById('resumeBtn').addEventListener('click', () => setPaused(false));
document.getElementById('finishBtn').addEventListener('click', finishGame);
document.getElementById('quitBtn').addEventListener('click', quitGame);
document.getElementById('pauseBtn').addEventListener('click', e => { togglePause(); e.target.blur(); });
// switching tabs mid-run: coming back should not drop the player straight onto a ball already in flight
document.addEventListener('visibilitychange', () => { if (document.hidden) setPaused(true); });
document.getElementById('modeTimed').addEventListener('click', () => selectMode(false));
document.getElementById('modeInfinite').addEventListener('click', () => selectMode(true));
selectMode(state.infinite, false);   // reflect the remembered mode in the picker without rewriting it
function toggleMute() {
  const muted = sound.toggleMute();
  document.getElementById('mute').textContent = muted ? '🔇' : '🔊';
  labelButton('mute', muted ? 'unmuteAction' : 'muteAction');
}
document.getElementById('mute').addEventListener('click', e => { initAudio(); toggleMute(); e.target.blur(); });
// flash effect toggle: one checkbox on the title screen and one on the pause screen, kept in sync and remembered across sessions
const flashToggles = [...document.querySelectorAll('.flashToggle')];
function setFlashFx(on) {
  state.flashFx = on;
  localStorage.setItem('rbb_flash', on ? '1' : '0');
  for (const el of flashToggles) el.checked = on;
}
for (const el of flashToggles) el.addEventListener('change', e => { setFlashFx(e.target.checked); e.target.blur(); });
setFlashFx(state.flashFx);
// volume slider: same arrangement as the flash toggle (title + pause screen, synced, remembered). Releasing the slider plays a
// deflector ping so the new level can be judged without leaving the menu
const volumeSliders = [...document.querySelectorAll('.volumeSlider')], volumeValues = [...document.querySelectorAll('.volumeValue')];
function setVolume(pct) {
  pct = clamp(Math.round(pct), 0, 100);
  sound.setVolume(pct / 100);
  localStorage.setItem('rbb_volume', pct);
  for (const el of volumeSliders) el.value = pct;
  for (const el of volumeValues) el.textContent = pct + '%';
}
for (const el of volumeSliders) {
  el.addEventListener('input', e => setVolume(+e.target.value));
  el.addEventListener('change', () => { initAudio(); sfx('metal', 0.9); });
  el.addEventListener('pointerup', e => e.target.blur());   // not on change: arrow keys fire change per step and must keep focus
}
setVolume(localStorage.getItem('rbb_volume') === null ? 100 : +localStorage.getItem('rbb_volume'));

// ---------------------------------------------------------------- physics
// splash = hit dealt by a BLAST shockwave rather than the ball itself: no speed kick, and it never blasts again
function hitBlock(bl, b, nx, ny, splash = false) {
  const px = splash ? bl.x + bl.w / 2 : clamp(b.x, bl.x, bl.x + bl.w), py = splash ? bl.y + bl.h / 2 : clamp(b.y, bl.y, bl.y + bl.h);
  if (bl.steel) {
    // solid steel: a heavy clang and a shower of sparks, nothing else changes (the combo survives)
    bl.flash = 1;
    spawnSparks(px, py, 8);
    sfx('steel', 0.9);
    setSpeed(b, clamp(ballSpeed(b) + 6, MIN_SPEED, maxSpeed()));
    return;
  }
  // a splash always chips one point; the ball hits harder the higher the combo multiplier
  bl.hp -= splash ? 1 : ballDamage(); bl.wobble = 1;
  const dmgBefore = ballDamage();
  state.combo++; state.maxCombo = Math.max(state.maxCombo, state.combo);
  if (ballDamage() > dmgBefore) popup(px, py - 24, `POWER x${ballDamage()}`, '#ffd27a', 18);
  if (bl.hp <= 0) {
    // the socket stays behind; tougher cubes take longer to regrow
    bl.dead = true; bl.active = false; bl.regrow = 0; bl.regrowT = REGROW_PER_HP * bl.maxHp;
    state.blocksBroken++; state.waveBroken++;
    payWaveTimeStep(px, py);
    const pts = 10 * bl.maxHp * multiplier();
    addScore(pts);
    popup(bl.x + bl.w / 2, bl.y + bl.h / 2, '+' + pts, bl.color.light, multiplier() > 1 ? 20 : 16);
    spawnSplinters(bl, px, py, 14);
    sfx('tile', 1);
    state.impact = Math.min(1, state.impact + 0.35); state.hitColor = bl.color;
    tryDropItem(bl.x + bl.w / 2, bl.y + bl.h / 2);
    if (!splash && state.effects.blast > 0) blast(bl, b);
  } else {
    spawnSplinters(bl, px, py, 5);
    sfx('tile', 0.6);
  }
  // tiny speed kick on impact keeps things lively
  if (!splash) setSpeed(b, clamp(ballSpeed(b) + 6, MIN_SPEED, maxSpeed()));
}
// timed mode: each further 1/WAVE_TIME_STEPS of the quota pays a small time bonus; the last step is the clear bonus itself
function payWaveTimeStep(px, py) {
  if (state.infinite) return;
  const due = Math.min(WAVE_TIME_STEPS - 1, Math.floor(state.waveBroken * WAVE_TIME_STEPS / Math.max(1, state.waveQuota)));
  if (state.waveTimeSteps >= due) return;
  state.time += WAVE_TIME_STEP_BONUS * (due - state.waveTimeSteps);
  popup(px, py - 24, `+${WAVE_TIME_STEP_BONUS * (due - state.waveTimeSteps)}s`, '#8fd8ff', 16);
  state.waveTimeSteps = due;
}
// BLAST: the shockwave of a breaking cube deals one hit to every cube sharing an edge with it.
// Splash hits can break cubes but never blast in turn, so a single break clears at most a plus shape.
function blast(bl, b) {
  const cx = bl.x + bl.w / 2, cy = bl.y + bl.h / 2;
  state.particles.push({ x: cx, y: cy, shock: true, t: 0, life: 0.4 });
  spawnSparks(cx, cy, 10);
  sfx('blast');
  state.impact = Math.min(1, state.impact + 0.3);
  for (const o of state.blocks) {
    if (o === bl || !o.active || o.dead || o.steel) continue;
    const sameRow = Math.abs(o.y - bl.y) < 0.5 && Math.abs(o.x - bl.x) <= bl.w + 0.5;
    const sameCol = Math.abs(o.x - bl.x) < 0.5 && Math.abs(o.y - bl.y) <= bl.h + 0.5;
    if (sameRow || sameCol) hitBlock(o, b, 0, 0, true);
  }
}
function spawnSparks(px, py, n) {
  for (let i = 0; i < n; i++) {
    const a = rand(0, Math.PI * 2), s = rand(120, 360);
    state.particles.push({ x: px, y: py, vx: Math.cos(a) * s, vy: Math.sin(a) * s, rot: a, vr: 0,
      w: rand(4, 10), h: 1.2, life: rand(0.15, 0.35), t: 0, color: Math.random() < 0.6 ? '#fff3c4' : '#ffb347' });
  }
}
function spawnSplinters(bl, px, py, n) {
  for (let i = 0; i < n; i++) {
    const a = rand(0, Math.PI * 2), s = rand(60, 260);
    state.particles.push({ x: px, y: py, vx: Math.cos(a) * s, vy: Math.sin(a) * s, rot: rand(0, 6.28), vr: rand(-10, 10),
      w: rand(3, 8), h: rand(1.5, 3), life: rand(0.4, 0.9), t: 0, color: Math.random() < 0.5 ? bl.color.base : '#b8bfc6' });
  }
}

function ballOverlaps(b, bl) {
  const cx = clamp(b.x, bl.x, bl.x + bl.w), cy = clamp(b.y, bl.y, bl.y + bl.h), dx = b.x - cx, dy = b.y - cy;
  return dx * dx + dy * dy < b.r * b.r;
}
function stepBall(b, dt) {
  b.x += b.vx * dt; b.y += b.vy * dt;
  const R = b.r;
  let hitWall = false;

  // side & top walls
  if (b.x - R < L) { b.x = L + R; if (b.vx < 0) b.vx = -b.vx; hitWall = true; }
  if (b.x + R > Rgt) { b.x = Rgt - R; if (b.vx > 0) b.vx = -b.vx; hitWall = true; }
  if (b.y - R < T) { b.y = T + R; if (b.vy < 0) b.vy = -b.vy; hitWall = true; }
  // bottom wall (never falls out)
  if (b.y + R > B) {
    b.y = B - R;
    if (b.vy > 0) {
      const z = state.zone;
      if (Math.abs(b.x - z.x) <= ZONE_W / 2) {
        // --- deflector: angle set by where the ball lands, not by incoming direction
        const t = clamp((b.x - z.x) / (ZONE_W / 2), -1, 1);
        const ang = t * ZONE_MAX_ANGLE;
        const sp = clamp(ballSpeed(b) * 1.10 + 30, MIN_SPEED, maxSpeed());
        b.vx = Math.sin(ang) * sp + z.vx * 0.22;     // slice from moving deflector
        b.vy = -Math.cos(ang) * sp;
        setSpeed(b, clamp(ballSpeed(b), MIN_SPEED, maxSpeed()));
        z.flash = 1; sfx('metal', 0.9);
        state.particles.push({ x: b.x, y: B, ring: true, t: 0, life: 0.35 });
      } else {
        b.vy = -b.vy * 0.92;                          // plain steel rail, loses a bit of energy
        if (state.combo > 0) popup(b.x, B - 40, 'COMBO LOST', '#ffb08a', 13);
        state.combo = 0;
        hitWall = true;
      }
    }
  }
  if (hitWall) {
    sfx('wall', 0.5);
    // tiny realistic imperfection + avoid dead-flat loops
    const sp = ballSpeed(b), a = Math.atan2(b.vy, b.vx) + rand(-0.012, 0.012);
    b.vx = Math.cos(a) * sp; b.vy = Math.sin(a) * sp;
  }

  // anti-stall: if the ball is nearly horizontal / vertical for too long, nudge it
  const sp = ballSpeed(b);
  if (Math.abs(b.vy) < sp * 0.08 || Math.abs(b.vx) < sp * 0.05) b.stuckT += dt; else b.stuckT = 0;
  if (b.stuckT > 1.5) {
    const a = Math.atan2(b.vy, b.vx) + (Math.random() < 0.5 ? 0.25 : -0.25);
    b.vx = Math.cos(a) * sp; b.vy = Math.sin(a) * sp; b.stuckT = 0;
  }

  const pierce = state.effects.pierce > 0;
  if (pierce) {
    // PIERCE: no deflection — every cube the ball overlaps takes one hit per pass and the ball keeps going until a wall
    // (steel is the exception: it still deflects, handled by the solid pass below)
    for (const bl of state.blocks) {
      if (bl.steel || !bl.active || bl.dead || !ballOverlaps(b, bl) || b.passing.includes(bl)) continue;
      b.passing.push(bl);
      hitBlock(bl, b, 0, 0);
    }
    b.passing = b.passing.filter(bl => bl.active && !bl.dead && ballOverlaps(b, bl));
  }

  // blocks: cubes touch each other, so resolve against the deepest overlap only —
  // otherwise a neighbour's corner could deflect a ball that hit a flat shared face
  let hit = null, hcx = 0, hcy = 0, hd2 = R * R;
  for (const bl of state.blocks) {
    if (!bl.active || bl.dead || (pierce && !bl.steel)) continue;
    const cx = clamp(b.x, bl.x, bl.x + bl.w), cy = clamp(b.y, bl.y, bl.y + bl.h);
    const dx = b.x - cx, dy = b.y - cy, d2 = dx * dx + dy * dy;
    if (d2 < hd2) { hit = bl; hcx = cx; hcy = cy; hd2 = d2; }
  }
  if (hit) {
    const bl = hit, cx = hcx, cy = hcy, d2 = hd2, dx = b.x - cx, dy = b.y - cy;
    let nx, ny;
    if (d2 > 1e-6) { const d = Math.sqrt(d2); nx = dx / d; ny = dy / d; b.x = cx + nx * R; b.y = cy + ny * R; }
    else {
      const pl = b.x - bl.x, pr = bl.x + bl.w - b.x, pt = b.y - bl.y, pb = bl.y + bl.h - b.y, m = Math.min(pl, pr, pt, pb);
      if (m === pl) { nx = -1; ny = 0; b.x = bl.x - R; } else if (m === pr) { nx = 1; ny = 0; b.x = bl.x + bl.w + R; }
      else if (m === pt) { nx = 0; ny = -1; b.y = bl.y - R; } else { nx = 0; ny = 1; b.y = bl.y + bl.h + R; }
    }
    const vn = b.vx * nx + b.vy * ny;
    if (vn < 0) { b.vx -= 2 * vn * nx; b.vy -= 2 * vn * ny; }
    hitBlock(bl, b, nx, ny);
  }

}
function ballBallCollisions() {
  const bs = state.balls;
  for (let i = 0; i < bs.length; i++) for (let j = i + 1; j < bs.length; j++) {
    const a = bs[i], b = bs[j];
    const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy), rr = a.r + b.r;
    if (d >= rr || d === 0) continue;
    const nx = dx / d, ny = dy / d, overlap = rr - d;
    a.x -= nx * overlap / 2; a.y -= ny * overlap / 2; b.x += nx * overlap / 2; b.y += ny * overlap / 2;
    const rvx = b.vx - a.vx, rvy = b.vy - a.vy, vn = rvx * nx + rvy * ny;
    if (vn < 0) { a.vx += vn * nx; a.vy += vn * ny; b.vx -= vn * nx; b.vy -= vn * ny; sfx('clink', 0.7); }
  }
}

// ---------------------------------------------------------------- items & power-ups
// the base chance climbs to a sure thing the longer the player has been without any item (see ITEM_DROUGHT_*)
function itemDropChance() { return lerp(ITEM_DROP_CHANCE, 1, clamp((state.itemDrought - ITEM_DROUGHT_GRACE) / ITEM_DROUGHT_RAMP, 0, 1)); }
function tryDropItem(x, y) {
  // Suppressed breaks do not consume rolls.
  if (state.mode !== 'playing' || state.timeAlive < state.nextItemDropAt || state.items.length >= MAX_FALLING_ITEMS) return;
  if (Math.random() >= itemDropChance()) return;
  spawnItem(x, y);
  state.nextItemDropAt = state.timeAlive + ITEM_DROP_COOLDOWN;
}
function spawnItem(x, y) {
  const keys = Object.keys(ITEMS), type = keys[Math.floor(Math.random() * keys.length)];
  state.items.push({ type, x: clamp(x, L + ITEM_W / 2, Rgt - ITEM_W / 2), y, vy: rand(-60, 20), t: 0 });
}
function applyItem(type) {
  const def = ITEMS[type], fx = state.effects;
  fx[type] = def.dur;   // timer first so baseSpeed() already reads the boost below
  if (type === 'multi') {
    // double the current set (temp balls included, so it stacks) up to a hard cap
    const src = state.balls.slice();
    for (const b of src) {
      if (state.balls.length >= MAX_MULTI_BALLS) break;
      const a = Math.atan2(b.vy, b.vx) + (Math.random() < 0.5 ? 0.6 : -0.6), sp = ballSpeed(b);
      const nb = newBall(b.x, b.y, 0, sp, true);
      nb.vx = Math.cos(a) * sp; nb.vy = Math.sin(a) * sp;
      state.balls.push(nb);
    }
  } else if (type === 'speed') {
    for (const b of state.balls) setSpeed(b, clamp(Math.max(ballSpeed(b), baseSpeed()), MIN_SPEED, maxSpeed()));
  }
  popup(state.zone.x, B - 70, def.label + '!', def.color, 20);
  sfx('item');
}
function endEffect(type) {
  if (type === 'multi') state.balls = state.balls.filter(b => !b.temp);
  if (type === 'pierce') for (const b of state.balls) b.passing = [];   // a ball still inside a cube gets pushed out by the normal collision
}
function updateItems(dt) {
  const z = state.zone;
  for (const it of state.items) {
    it.t += dt;
    it.vy = Math.min(it.vy + ITEM_GRAVITY * dt, ITEM_MAX_FALL);
    it.y += it.vy * dt;
    if (it.y + ITEM_H / 2 < B) continue;
    // reached the bottom rail: caught on the deflector or lost
    it.dead = true;
    if (Math.abs(it.x - z.x) <= ZONE_W / 2 + ITEM_W / 2) {
      z.flash = 1;
      applyItem(it.type);
      state.particles.push({ x: it.x, y: B, ring: true, t: 0, life: 0.35 });
    } else {
      spawnSplinters({ color: { base: ITEMS[it.type].color } }, it.x, B - 4, 6);
    }
  }
  state.items = state.items.filter(it => !it.dead);
  const fx = state.effects;
  for (const k in fx) {
    if (fx[k] <= 0) continue;
    fx[k] -= dt;
    if (fx[k] <= 0) { fx[k] = 0; endEffect(k); }
  }
  // a power-up running or an item still in the air both count as "has something"; the drought clock only runs without either
  state.itemDrought = state.items.length || Object.values(fx).some(v => v > 0) ? 0 : state.itemDrought + dt;
}

function update(dt) {
  if (state.paused) return;
  // deflector movement (keys or pointer)
  const z = state.zone;
  const kdir = (state.keys['ArrowRight'] || state.keys['d'] || state.keys['D'] ? 1 : 0) - (state.keys['ArrowLeft'] || state.keys['a'] || state.keys['A'] ? 1 : 0);
  if (kdir) z.target = clamp(z.target + kdir * 620 * dt, zoneMin, zoneMax);
  const prev = z.x;
  z.x = lerp(z.x, z.target, 1 - Math.pow(0.0005, dt));
  z.vx = lerp(z.vx, (z.x - prev) / dt, 0.4);
  z.flash = Math.max(0, z.flash - dt * 3);

  if (state.mode !== 'playing') return;
  state.timeAlive += dt;
  if (!state.infinite) {
    state.time -= dt;
    if (state.time <= 0) { state.time = 0; endGame('time'); return; }
  }

  // block regrowth / spawn animation / activation
  const ballOver = (x, y, w, h) => state.balls.some(b => b.x + b.r > x - 2 && b.x - b.r < x + w + 2 && b.y + b.r > y - 2 && b.y - b.r < y + h + 2);
  for (const bl of state.blocks) {
    if (bl.dead) {
      bl.regrow += dt;
      if (bl.regrow >= bl.regrowT) { bl.dead = false; bl.hp = bl.maxHp; bl.spawn = 0; bl.wobble = 0; }
      continue;
    }
    if (!bl.steel) bl.spawn = Math.min(1, bl.spawn + dt * 2.2);   // steel rises per cell, below
    if (bl.wobble > 0) bl.wobble = Math.max(0, bl.wobble - dt * 5);
    if (bl.flash > 0) bl.flash = Math.max(0, bl.flash - dt * 6);
    // don't activate on top of a ball (a breakable cube sealed around a ball can always be broken out of)
    if (!bl.steel && !bl.active && bl.spawn >= 1 && !ballOver(bl.x, bl.y, bl.w, bl.h)) bl.active = true;
  }
  // steel cells rise and come solid as one unit, and only while no ball is over the cell. Activating cube by cube could
  // seal a ball into a pocket of the cell's own cubes, and steel never breaks to let it out again. While a ball is over
  // the cell the rise pauses, so the cell never looks solid while it isn't; placeSteel guarantees the ball has a way out.
  for (const cell of state.steelCells) {
    if (cell.cubes[0].active || ballOver(cell.x, cell.y, cell.w, cell.h)) continue;
    for (const c of cell.cubes) c.spawn = Math.min(1, c.spawn + dt * 2.2);
    if (cell.cubes.every(c => c.spawn >= 1)) for (const c of cell.cubes) c.active = true;
  }

  updateItems(dt);

  // balls: substep so fast balls never tunnel
  for (const b of state.balls) {
    const s = ballSpeed(b);
    // roll friction toward base speed
    setSpeed(b, lerp(s, baseSpeed(), 1 - Math.pow(0.75, dt)));
    const n = Math.max(1, Math.ceil(ballSpeed(b) * dt / (b.r * 0.5)));
    for (let i = 0; i < n; i++) stepBall(b, dt / n);
    b.trail.unshift({ x: b.x, y: b.y }); if (b.trail.length > 6) b.trail.pop();
  }
  ballBallCollisions();
  if (state.mode !== 'playing') return;   // a hit may have capped the score and ended the run

  // wave clear: the break quota is met, so whatever is still standing shatters and the next layout drops in
  if (state.waveBroken >= state.waveQuota) {
    for (const bl of state.blocks) if (!bl.dead && bl.active && !bl.steel) spawnSplinters(bl, bl.x + bl.w / 2, bl.y + bl.h / 2, 2);
    const bonus = 1000 + 500 * (state.wave - 1);
    addScore(bonus);
    if (!state.infinite) state.time += WAVE_TIME_BONUS;
    state.wave++;
    showBanner('ALL CLEAR!', `+${bonus}  ${state.infinite ? '' : `+${WAVE_TIME_BONUS}s  `}→  WAVE ${state.wave}`, 2.0);
    sfx('clear');
    spawnWave(state.wave);
    if (permanentBalls() < MAX_BALLS) {
      state.balls.push(newBall(state.zone.x, B - R - 30, rand(-0.6, 0.6), baseSpeed()));
      popup(state.zone.x, B - 70, '+1 BALL', '#ffe9a8', 16);
    }
  }

  // particles / popups / banner
  for (const p of state.particles) {
    p.t += dt;
    if (!p.ring && !p.shock) { p.x += p.vx * dt; p.y += p.vy * dt; p.vx *= Math.pow(0.02, dt); p.vy *= Math.pow(0.02, dt); p.rot += p.vr * dt; }
  }
  state.particles = state.particles.filter(p => p.t < p.life);
  for (const p of state.popups) p.t += dt;
  state.popups = state.popups.filter(p => p.t < 1.0);
  if (state.banner) { state.banner.t += dt; if (state.banner.t > state.banner.dur) state.banner = null; }
  // glow chases impact with a lag so the light swells and fades instead of snapping on
  state.impact = Math.max(0, state.impact - dt * 2.5);
  state.glow += (state.impact - state.glow) * (1 - Math.exp(-dt * 9));
}

const { render } = window.EasyBlockBreaker.createRenderer(canvas, state, multiplier, fmtTime, ballDamage);

// ---------------------------------------------------------------- loop & layout
let last = performance.now();
function frame(now) {
  let dt = (now - last) / 1000; last = now;
  dt = Math.min(dt, 1 / 30);
  update(dt);
  if (state.mode === 'over' && state.endReason === 'limit' && now >= state.returnAt) showTitle();
  render();
  requestAnimationFrame(frame);
}
function fit() {
  const vw = window.innerWidth, vh = window.innerHeight, s = Math.min(vw / W, vh / H) * 0.98;
  canvas.style.width = (W * s) + 'px'; canvas.style.height = (H * s) + 'px';
}
window.addEventListener('resize', fit); fit();

// idle demo before start: a ball rolling around so the board isn't empty
state.balls = [newBall(W / 2, B - R - 40, 0.4, BASE_SPEED)];
spawnWave(1);
state.blocks.forEach(b => { b.spawn = 1; b.active = true; });
requestAnimationFrame(frame);
window.__rbb = state; // デバッグ用（DevTools から状態を確認できる）
})();
