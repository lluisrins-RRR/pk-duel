// Comprueba el equilibrio: % de gol según estrategia del tirador contra un portero que adivina al azar o acierta el lado.
const { resolveKick } = require('../game');
const N = 20000;
const rnd = () => ({ x: Math.random() * 1.8 - 0.9, y: Math.random() * 0.9 });
const strategies = {
  'centro flojo': () => ({ x: 0, y: 0.3, power: 0.3 }),
  'esquina media potencia': () => ({ x: (Math.random() < .5 ? -1 : 1) * 0.75, y: 0.3, power: 0.6 }),
  'escuadra a tope': () => ({ x: (Math.random() < .5 ? -1 : 1) * 0.85, y: 0.85, power: 1 }),
  'aleatorio': () => ({ ...rnd(), power: Math.random() }),
};
for (const [name, f] of Object.entries(strategies)) {
  const c = { gol: 0, parada: 0, fuera: 0, palo: 0 }, cg = { gol: 0, parada: 0, fuera: 0, palo: 0 };
  for (let i = 0; i < N; i++) {
    const s = f();
    c[resolveKick(s, rnd()).result]++;
    cg[resolveKick(s, { x: s.x + (Math.random() - .5) * .3, y: s.y }).result]++; // portero que adivina
  }
  const p = o => Object.entries(o).map(([k, v]) => `${k} ${(100 * v / N).toFixed(0)}%`).join(', ');
  console.log(`${name.padEnd(24)} | portero al azar: ${p(c)} | portero adivina: ${p(cg)}`);
}
