import { createBot } from 'mineflayer';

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

let finished = false;
function done(tag) {
  if (finished) return;
  finished = true;
  console.log(`[DONE] ${tag}`);
  try { bot.end(); } catch {}
  setTimeout(() => process.exit(0), 300);
}

const t0 = Date.now();
console.log(`connecting to ${HOST}:${PORT} as ${USERNAME} ...`);

bot.on('login', () => console.log(`[event] login (${(Date.now()-t0)}ms)`));
bot.on('spawn', () => console.log(`[event] spawn at ${bot.entity ? JSON.stringify(bot.entity.position) : '?'} (${(Date.now()-t0)}ms)`));
bot.on('kicked', (reason) => { console.log(`[event] KICKED reason=${JSON.stringify(reason)}`); done('kicked'); });
bot.on('error', (err) => {
  console.log(`[event] ERROR name=${err?.name} msg=${err?.message}`);
});
bot.on('end', (reason) => {
  console.log(`[event] END reason=${JSON.stringify(reason)} elapsed=${(Date.now()-t0)}ms`);
  done('end: ' + (reason ? JSON.stringify(reason) : 'unknown'));
});
bot.on('disconnect', (reason) => {
  console.log(`[event] DISCONNECT reason=${JSON.stringify(reason)} elapsed=${(Date.now()-t0)}ms`);
});

setTimeout(() => {
  if (!finished) {
    console.log(`[timer] ${DURATION_MS}ms elapsed, still connected (healthy). Ending.`);
    done('timer');
  }
}, DURATION_MS);