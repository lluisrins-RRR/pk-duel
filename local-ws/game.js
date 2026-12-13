// Lógica pura del duelo de penaltis (sin red). Coordenadas de la portería:
// x de -1 (palo izquierdo) a 1 (palo derecho), y de 0 (suelo) a 1 (larguero).

const KICKS_REGULAR = 5;

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

// Ruido gaussiano reproducible si se pasa un generador
function gauss(rng) {
  let u = 0, v = 0;
  while (u === 0) u = rng();
  while (v === 0) v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function sanitizeShot(s) {
  return {
    x: clamp(Number(s && s.x) || 0, -1.3, 1.3),
    y: clamp(Number(s && s.y) || 0.3, 0, 1.3),
    power: clamp(Number(s && s.power) || 0.5, 0, 1),
  };
}

function sanitizeSave(k) {
  return { x: clamp(Number(k && k.x) || 0, -1, 1), y: clamp(Number(k && k.y) || 0.3, 0, 1) };
}

// Resuelve un penalti. Más potencia = más difícil de parar, pero más imprecisión.
function resolveKick(shotIn, saveIn, rng = Math.random) {
  const shot = sanitizeShot(shotIn);
  const save = sanitizeSave(saveIn);
  const sigma = 0.03 + 0.10 * shot.power * shot.power;
  const ball = { x: shot.x + gauss(rng) * sigma, y: Math.max(0.02, shot.y + gauss(rng) * sigma) };
  let result;
  if (Math.abs(ball.x) > 1 || ball.y > 1) {
    result = Math.abs(Math.abs(ball.x) - 1) < 0.05 || Math.abs(ball.y - 1) < 0.05 ? 'palo' : 'fuera';
  } else {
    // Alcance del portero: menor contra tiros potentes; un poco mayor cerca del suelo
    const reach = 0.36 - 0.24 * shot.power + (ball.y < 0.35 ? 0.04 : 0);
    // El portero tampoco es perfecto: su estirada tiene algo de imprecisión
    const kx = save.x + gauss(rng) * 0.06, ky = save.y + gauss(rng) * 0.06;
    const dx = ball.x - kx, dy = (ball.y - ky) * 0.8;
    result = Math.hypot(dx, dy) <= reach ? 'parada' : 'gol';
  }
  return { ball, shot, save, result, goal: result === 'gol' };
}

// Estado de una tanda: alterna tiradores; 5 por cabeza y luego muerte súbita.
function createShootout(firstShooter = 0) {
  return { kicks: [], first: firstShooter, finished: false, winner: null };
}

function shooterOf(state, kickIndex) { return (state.first + kickIndex) % 2; }

function scoreOf(state) {
  const s = [0, 0];
  state.kicks.forEach((k, i) => { if (k.goal) s[shooterOf(state, i)]++; });
  return s;
}

function checkFinished(state) {
  const n = state.kicks.length;
  const s = scoreOf(state);
  const taken = [0, 0];
  state.kicks.forEach((_, i) => taken[shooterOf(state, i)]++);
  if (n <= KICKS_REGULAR * 2) {
    const left = [KICKS_REGULAR - taken[0], KICKS_REGULAR - taken[1]];
    if (s[0] > s[1] + left[1]) return 0;
    if (s[1] > s[0] + left[0]) return 1;
    if (n === KICKS_REGULAR * 2 && s[0] !== s[1]) return s[0] > s[1] ? 0 : 1;
    return null;
  }
  // Muerte súbita: se decide tras cada par de lanzamientos
  if (n % 2 === 0 && s[0] !== s[1]) return s[0] > s[1] ? 0 : 1;
  return null;
}

function applyKick(state, shot, save, rng) {
  if (state.finished) throw new Error('tanda terminada');
  const r = resolveKick(shot, save, rng);
  r.shooter = shooterOf(state, state.kicks.length);
  state.kicks.push(r);
  const w = checkFinished(state);
  if (w !== null) { state.finished = true; state.winner = w; }
  return r;
}

module.exports = { resolveKick, createShootout, applyKick, scoreOf, shooterOf, checkFinished, KICKS_REGULAR };
