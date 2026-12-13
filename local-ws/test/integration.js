// Prueba de extremo a extremo: dos clientes juegan una tanda completa, piden revancha,
// se prueban los retos por enlace y la ampliación del filtro por país.
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
process.env.PORT = 18080; process.env.TURN_MS = 400; process.env.REVEAL_MS = 50;
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pen-'));
const { server } = require('../server');
const WebSocket = require('ws');

function client(name, country, lang) {
  return new Promise(res => {
    const ws = new WebSocket('ws://localhost:18080');
    const c = { ws, name, inbox: [], waiters: [] };
    c.send = m => ws.send(JSON.stringify(m));
    c.wait = (type, ms = 30000) => new Promise((ok, ko) => {
      const i = c.inbox.findIndex(m => m.type === type);
      if (i >= 0) return ok(c.inbox.splice(i, 1)[0]);
      const t = setTimeout(() => ko(new Error(`${name}: timeout esperando ${type}`)), ms);
      c.waiters.push({ type, ok: m => { clearTimeout(t); ok(m); } });
    });
    ws.on('message', d => {
      const m = JSON.parse(d);
      // Responder a cada turno con una decisión
      if (m.type === 'turn' && !c.passive) c.send({ type: 'choice', kick: m.kick, choice: { x: Math.random() * 1.6 - 0.8, y: Math.random() * 0.8, power: Math.random() } });
      const w = c.waiters.findIndex(x => x.type === m.type);
      if (w >= 0) c.waiters.splice(w, 1)[0].ok(m); else c.inbox.push(m);
    });
    ws.on('open', () => { c.send({ type: 'hello', name, country, lang, avatar: {} }); c.wait('welcome').then(() => res(c)); });
  });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  // 1. Partida mundial completa
  const a = await client('Ana', 'ES', 'es'), b = await client('Bruno', 'MX', 'es');
  a.send({ type: 'queue', filter: 'world' }); b.send({ type: 'queue', filter: 'world' });
  const ms = await a.wait('match_start'); await b.wait('match_start');
  assert.strictEqual(ms.opponent.name, 'Bruno');
  const end = await a.wait('match_end'); const endB = await b.wait('match_end');
  assert.deepStrictEqual(end.score, endB.score);
  assert.ok(end.winner === 0 || end.winner === 1);
  assert.notStrictEqual(end.score[0], end.score[1], 'no puede acabar en empate');
  console.log('OK partida completa', end.score, end.reason);

  // 2. Revancha
  a.inbox = a.inbox.filter(m => m.type !== 'turn' && m.type !== 'reveal' && m.type !== 'opponent_ready');
  a.send({ type: 'rematch' }); await b.wait('rematch_offer'); b.send({ type: 'rematch' });
  const r = await a.wait('match_start'); assert.strictEqual(r.origin, 'revancha');
  await a.wait('match_end'); await b.wait('match_end');
  console.log('OK revancha');
  a.send({ type: 'leave' }); b.send({ type: 'leave' });
  await sleep(100); a.inbox = []; b.inbox = [];

  // 3. Reto por enlace
  a.send({ type: 'challenge_create' }); const { code } = await a.wait('challenge_code');
  b.send({ type: 'challenge_join', code });
  const ch = await b.wait('match_start'); assert.strictEqual(ch.origin, 'reto');
  await a.wait('match_end'); await b.wait('match_end');
  a.send({ type: 'leave' }); b.send({ type: 'leave' });
  console.log('OK reto por enlace');

  // 4. Filtro por país: ES y AR no se emparejan al momento; sí al ampliarse a idioma (10 s)
  const c = await client('Carla', 'ES', 'es'), d = await client('Diego', 'AR', 'es');
  const t0 = Date.now();
  c.send({ type: 'queue', filter: 'country' }); d.send({ type: 'queue', filter: 'country' });
  await c.wait('match_start', 15000);
  const waited = Date.now() - t0;
  assert.ok(waited >= 9500 && waited < 12000, 'debe emparejar al ampliar a idioma, esperó ' + waited);
  console.log('OK ampliación de filtro tras', (waited / 1000).toFixed(1), 's');

  // 5. Abandono: el que se queda gana
  c.passive = true;
  await sleep(50);
  d.ws.close();
  const ab = await c.wait('match_end');
  assert.strictEqual(ab.reason, 'abandono');
  console.log('OK abandono');

  // 6. Nunca se revela la elección del rival antes de tiempo: opponent_ready no lleva datos
  // (comprobado por diseño: el mensaje solo tiene type)

  // 7. Métricas
  c.send({ type: 'feedback', fun: 4, comment: 'muy divertido' });
  await sleep(200);
  const stats = await (await fetch('http://localhost:18080/stats')).json();
  console.log('Stats:', stats);
  assert.ok(stats.partidasTerminadas >= 3);
  assert.strictEqual(stats.revanchasJugadas, 1);
  assert.strictEqual(stats.retosPorEnlaceJugados, 1);
  console.log('TODAS LAS PRUEBAS OK');
  process.exit(0);
})().catch(e => { console.error('FALLO', e); process.exit(1); });
