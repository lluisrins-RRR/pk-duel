// Servidor del prototipo: HTTP estático + WebSocket con emparejamiento,
// retos por enlace, partidas autoritativas y métricas de la fase 0.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const game = require('./game');

const PORT = Number(process.env.PORT) || 8080;
const TURN_MS = Number(process.env.TURN_MS) || 8000;
const REVEAL_MS = Number(process.env.REVEAL_MS) || 3200;
const WIDEN_LANG_MS = 10000; // tras 10 s, país -> idioma
const WIDEN_WORLD_MS = 20000; // tras 20 s, -> mundial
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
const METRICS_FILE = path.join(DATA_DIR, 'metrics.jsonl');

function logMetric(type, data) {
  fs.appendFile(METRICS_FILE, JSON.stringify({ t: Date.now(), type, ...data }) + '\n', () => {});
}

// ---------- HTTP ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/stats') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify(computeStats(), null, 2));
  }
  if (url.pathname === '/health') { res.writeHead(200); return res.end('ok'); }
  let file = url.pathname === '/' ? '/index.html' : url.pathname;
  file = path.normalize(file).replace(/^(\.\.[/\\])+/, '');
  const full = path.join(__dirname, 'public', file);
  if (!full.startsWith(path.join(__dirname, 'public'))) { res.writeHead(403); return res.end(); }
  fs.readFile(full, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('No encontrado'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
    res.end(buf);
  });
});

// ---------- Estado ----------
const players = new Map(); // id -> player
const queue = []; // ids buscando
const challenges = new Map(); // código -> id del creador
const matches = new Map();

function send(p, msg) { if (p && p.ws.readyState === 1) p.ws.send(JSON.stringify(msg)); }
function publicProfile(p) { return { name: p.name, country: p.country, lang: p.lang, avatar: p.avatar }; }
function online() { return players.size; }

function broadcastCounts() {
  for (const p of players.values()) send(p, { type: 'counts', online: online(), searching: queue.length });
}

// ---------- Emparejamiento ----------
function scopeOf(p, now) {
  const waited = now - p.queuedAt;
  if (p.filter === 'world') return 'world';
  if (p.filter === 'country') {
    if (waited < WIDEN_LANG_MS) return 'country';
    if (waited < WIDEN_WORLD_MS) return 'lang';
    return 'world';
  }
  // filtro idioma
  return waited < WIDEN_WORLD_MS - WIDEN_LANG_MS ? 'lang' : 'world';
}

function accepts(p, scope, other) {
  if (scope === 'country') return p.country === other.country;
  if (scope === 'lang') return p.lang === other.lang;
  return true;
}

function tickMatchmaking() {
  const now = Date.now();
  for (let i = 0; i < queue.length; i++) {
    const a = players.get(queue[i]);
    if (!a) continue;
    const sa = scopeOf(a, now);
    for (let j = i + 1; j < queue.length; j++) {
      const b = players.get(queue[j]);
      if (!b) continue;
      const sb = scopeOf(b, now);
      if (accepts(a, sa, b) && accepts(b, sb, a)) {
        removeFromQueue(a.id); removeFromQueue(b.id);
        logMetric('queue_wait', { ms: now - a.queuedAt, filter: a.filter, scope: sa });
        logMetric('queue_wait', { ms: now - b.queuedAt, filter: b.filter, scope: sb });
        startMatch(a, b, 'cola');
        broadcastCounts();
        return tickMatchmaking();
      }
    }
  }
  for (const id of queue) {
    const p = players.get(id);
    if (p) send(p, { type: 'queue_status', waited: now - p.queuedAt, scope: scopeOf(p, now), searching: queue.length, online: online() });
  }
}
setInterval(tickMatchmaking, 500);

function removeFromQueue(id) {
  const i = queue.indexOf(id);
  if (i >= 0) queue.splice(i, 1);
}

// ---------- Partidas ----------
function startMatch(a, b, origin) {
  const id = crypto.randomUUID();
  const first = Math.random() < 0.5 ? 0 : 1;
  const m = {
    id, origin, players: [a.id, b.id], state: game.createShootout(first),
    choices: {}, timer: null, deadline: 0, rematch: new Set(), over: false, startedAt: Date.now(),
  };
  matches.set(id, m);
  a.matchId = id; b.matchId = id;
  [a, b].forEach((p, i) => send(p, {
    type: 'match_start', matchId: id, you: i, opponent: publicProfile(i === 0 ? b : a), firstShooter: first, origin,
  }));
  logMetric('match_start', { matchId: id, origin, countries: [a.country, b.country] });
  setTimeout(() => nextTurn(m), 2500);
}

function nextTurn(m) {
  if (m.over) return;
  const k = m.state.kicks.length;
  const shooter = game.shooterOf(m.state, k);
  m.choices = {};
  m.deadline = Date.now() + TURN_MS;
  m.players.forEach((pid, i) => send(players.get(pid), {
    type: 'turn', kick: k, role: i === shooter ? 'shooter' : 'keeper', deadline: m.deadline, ms: TURN_MS,
    sudden: k >= game.KICKS_REGULAR * 2,
  }));
  clearTimeout(m.timer);
  m.timer = setTimeout(() => resolveTurn(m, true), TURN_MS + 300);
}

function onChoice(p, msg) {
  const m = matches.get(p.matchId);
  if (!m || m.over || msg.kick !== m.state.kicks.length) return;
  const idx = m.players.indexOf(p.id);
  if (m.choices[idx]) return; // la decisión no se puede cambiar
  m.choices[idx] = msg.choice || {};
  // Solo se informa de que el rival ya ha elegido, nunca de qué eligió
  send(players.get(m.players[1 - idx]), { type: 'opponent_ready' });
  if (m.choices[0] && m.choices[1]) resolveTurn(m, false);
}

function randomChoice() { return { x: Math.random() * 1.6 - 0.8, y: Math.random() * 0.8, power: 0.5, auto: true }; }

function resolveTurn(m, timedOut) {
  if (m.over) return;
  clearTimeout(m.timer);
  const k = m.state.kicks.length;
  const shooter = game.shooterOf(m.state, k);
  const shot = m.choices[shooter] || randomChoice();
  const save = m.choices[1 - shooter] || randomChoice();
  const r = game.applyKick(m.state, shot, save);
  const score = game.scoreOf(m.state);
  m.players.forEach(pid => send(players.get(pid), {
    type: 'reveal', kick: k, shooter, ball: r.ball, shot: r.shot, save: r.save, result: r.result, score,
    autoShot: !!shot.auto, autoSave: !!save.auto,
  }));
  if (m.state.finished) {
    setTimeout(() => endMatch(m, 'normal'), REVEAL_MS);
  } else {
    setTimeout(() => nextTurn(m), REVEAL_MS);
  }
}

function endMatch(m, reason, leaverIdx = null) {
  if (m.over) return;
  m.over = true;
  clearTimeout(m.timer);
  const winner = leaverIdx !== null ? 1 - leaverIdx : m.state.winner;
  const score = game.scoreOf(m.state);
  m.players.forEach(pid => send(players.get(pid), { type: 'match_end', winner, score, reason }));
  logMetric('match_end', {
    matchId: m.id, origin: m.origin, reason, kicks: m.state.kicks.length, score,
    durationMs: Date.now() - m.startedAt,
  });
}

function onRematch(p) {
  const m = matches.get(p.matchId);
  if (!m || !m.over) return;
  const idx = m.players.indexOf(p.id);
  if (m.rematch.has(idx)) return;
  m.rematch.add(idx);
  logMetric('rematch_request', { matchId: m.id });
  const other = players.get(m.players[1 - idx]);
  if (!other || other.matchId !== m.id) return send(p, { type: 'rematch_unavailable' });
  if (m.rematch.size === 2) {
    logMetric('rematch_accepted', { matchId: m.id });
    matches.delete(m.id);
    startMatch(players.get(m.players[0]), players.get(m.players[1]), 'revancha');
  } else {
    send(other, { type: 'rematch_offer' });
  }
}

function leaveMatch(p) {
  const m = matches.get(p.matchId);
  p.matchId = null;
  if (!m) return;
  const idx = m.players.indexOf(p.id);
  const other = players.get(m.players[1 - idx]);
  if (!m.over) endMatch(m, 'abandono', idx);
  if (other && other.matchId === m.id) send(other, { type: 'opponent_left' });
  if (!other || other.matchId !== m.id) matches.delete(m.id);
}

// ---------- Conexiones ----------
const wss = new WebSocketServer({ server });
wss.on('connection', ws => {
  const p = { id: crypto.randomUUID(), ws, name: 'Jugador', country: 'ES', lang: 'es', avatar: {}, matchId: null };
  players.set(p.id, p);
  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    switch (msg.type) {
      case 'hello':
        p.name = String(msg.name || 'Jugador').slice(0, 16);
        p.country = String(msg.country || 'ES').slice(0, 2).toUpperCase();
        p.lang = String(msg.lang || 'es').slice(0, 2).toLowerCase();
        p.avatar = typeof msg.avatar === 'object' && msg.avatar ? msg.avatar : {};
        p.accountId = String(msg.accountId || '').slice(0, 40);
        send(p, { type: 'welcome', id: p.id, online: online(), searching: queue.length });
        broadcastCounts();
        break;
      case 'queue':
        if (p.matchId) leaveMatch(p);
        if (!queue.includes(p.id)) {
          p.filter = ['world', 'country', 'lang'].includes(msg.filter) ? msg.filter : 'world';
          p.queuedAt = Date.now();
          queue.push(p.id);
          broadcastCounts();
          tickMatchmaking();
        }
        break;
      case 'cancel':
        removeFromQueue(p.id);
        logMetric('queue_cancel', { ms: Date.now() - (p.queuedAt || Date.now()) });
        broadcastCounts();
        break;
      case 'challenge_create': {
        const code = crypto.randomBytes(3).toString('hex').toUpperCase();
        challenges.set(code, p.id);
        p.challengeCode = code;
        send(p, { type: 'challenge_code', code });
        logMetric('challenge_create', {});
        break;
      }
      case 'challenge_join': {
        const code = String(msg.code || '').toUpperCase();
        const hostId = challenges.get(code);
        const host = players.get(hostId);
        if (!host || host.id === p.id || host.matchId) return send(p, { type: 'challenge_invalid' });
        challenges.delete(code);
        removeFromQueue(host.id); removeFromQueue(p.id);
        logMetric('challenge_join', {});
        startMatch(host, p, 'reto');
        break;
      }
      case 'choice': onChoice(p, msg); break;
      case 'rematch': onRematch(p); break;
      case 'leave': leaveMatch(p); break;
      case 'feedback':
        logMetric('feedback', { fun: Math.max(1, Math.min(5, Number(msg.fun) || 0)), comment: String(msg.comment || '').slice(0, 500) });
        break;
    }
  });
  ws.on('close', () => {
    removeFromQueue(p.id);
    if (p.challengeCode) challenges.delete(p.challengeCode);
    leaveMatch(p);
    players.delete(p.id);
    broadcastCounts();
  });
});

// ---------- Métricas ----------
function computeStats() {
  let lines = [];
  try { lines = fs.readFileSync(METRICS_FILE, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch {}
  const waits = lines.filter(l => l.type === 'queue_wait').map(l => l.ms).sort((a, b) => a - b);
  const ends = lines.filter(l => l.type === 'match_end');
  const normalEnds = ends.filter(e => e.reason === 'normal');
  const requests = lines.filter(l => l.type === 'rematch_request').length;
  const accepted = lines.filter(l => l.type === 'rematch_accepted').length;
  const fun = lines.filter(l => l.type === 'feedback').map(l => l.fun);
  const pct = q => (waits.length ? waits[Math.min(waits.length - 1, Math.floor(q * waits.length))] : null);
  return {
    jugadoresConectados: online(),
    buscandoAhora: queue.length,
    partidasTerminadas: normalEnds.length,
    partidasAbandonadas: ends.length - normalEnds.length,
    duracionMediaSeg: normalEnds.length ? +(normalEnds.reduce((s, e) => s + e.durationMs, 0) / normalEnds.length / 1000).toFixed(1) : null,
    esperaMedianaSeg: waits.length ? +(pct(0.5) / 1000).toFixed(1) : null,
    esperaP90Seg: waits.length ? +(pct(0.9) / 1000).toFixed(1) : null,
    tasaPideRevancha: normalEnds.length ? +(requests / (normalEnds.length * 2)).toFixed(2) : null,
    revanchasJugadas: accepted,
    retosPorEnlaceCreados: lines.filter(l => l.type === 'challenge_create').length,
    retosPorEnlaceJugados: lines.filter(l => l.type === 'challenge_join').length,
    diversionMedia1a5: fun.length ? +(fun.reduce((a, b) => a + b, 0) / fun.length).toFixed(2) : null,
    valoraciones: fun.length,
    comentarios: lines.filter(l => l.type === 'feedback' && l.comment).slice(-20).map(l => l.comment),
  };
}

server.listen(PORT, () => console.log(`Penaltis prototipo en http://localhost:${PORT}`));
module.exports = { server };
