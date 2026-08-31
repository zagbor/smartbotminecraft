import { createBot } from 'mineflayer';
import pf from 'mineflayer-pathfinder';
const { pathfinder, Movements, goals } = pf;

const HOST = '127.0.0.1';
const PORT = 55916;
const USERNAME = 'MarkZag';
const DURATION_MS = 25000;

const bot = createBot({
  username: USERNAME,
  host: HOST,
  port: PORT,
  auth: 'offline',
  checkTimeoutInterval: 60000,
});
bot.loadPlugin(pathfinder);

let finished = false;
function done(tag) {
  if (finished) return;
  finished = true;
  console.log(`[DONE] ${tag}`);
  try { bot.end(); } catch {}
  setTimeout(() => process.exit(0), 300);
}

const t0 = Date.now();
console.log(`connecting ...`);

bot.on('spawn', () => {
  console.log(`[event] spawn (${(Date.now()-t0)}ms)`);
  const mc = bot.mcData;
  const defaultMove = new Movements(bot, mc);
  defaultMove.canDig = false;
  bot.pathfinder.setMovements(defaultMove);
  diagMove();
});

let way = new Date() % 2;
async function diagMove() {
  if (finished) return;
  const p = bot.entity.position;
  const dx = (way % 2 === 0 ? 1 : -1) * 6;
  const dz = Math.floor(way / 2) % 2 === 0 ? 6 : -6;
  way++;
  const target = new goals.GoalNear(p.x + dx, p.y, p.z + dz, 2);
  console.log(`[move] target ${target.x.toFixed(1)},${target.z.toFixed(1)}`);
  try {
    await bot.pathfinder.goto(target);
    console.log(`[move] reached`);
  } catch (e) {
    console.log(`[move] fail ${e?.name} ${e?.message}`);
  }
  setTimeout(diagMove, 500);
}

bot.on('kicked', (reason) => { console.log(`[event] KICKED reason=${JSON.stringify(reason)}`); done('kicked'); });
bot.on('error', (err) => { console.log(`[event] ERROR name=${err?.name} msg=${err?.message}`); });
bot.on('end', (reason) => { console.log(`[event] END reason=${JSON.stringify(reason)} elapsed=${(Date.now()-t0)}ms`); done('end'); });
bot.on('disconnect', (reason) => { console.log(`[event] DISCONNECT reason=${JSON.stringify(reason)}`); });

setTimeout(() => { if (!finished) { console.log('[timer] done, still connected'); } done('timer'); }, DURATION_MS);