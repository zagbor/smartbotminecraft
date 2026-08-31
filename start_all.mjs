// start_all.mjs — external supervisor for the whole mindcraft stack.
//
// Spawns and supervises:
//   - main.js --profiles <profiles>   (orchestrator + mindserver on :8080)
//   - proxy.mjs                       (HTTP proxy)
//
// NOTE: logs_ui.mjs (:55918) was removed from the stack. It was a duplicate
// of the "Logs" tab, which the mindserver now serves directly at :8080/logs.
//
// The mindserver lives INSIDE main.js, so restarting the bot kills the UI
// that would trigger the restart. This supervisor is the external watcher
// that the UI's "Restart Server" button (mindserver /restart) calls.
//
// HTTP endpoints (default port 8090, override with SUPERVISOR_PORT):
//   GET /status   -> JSON with running state + PID + restart count per child
//   GET /restart  -> kill all children trees, respawn them (responds first)
//   GET /stop     -> kill all children (supervisor stays up for /status)
//
// Usage:
//   node start_all.mjs
//   SUPERVISOR_PORT=8090 node start_all.mjs
//   SUPERVISOR_PROFILES="andy.json" node start_all.mjs

import { spawn, spawnSync } from 'child_process';
import http from 'http';
import net from 'net';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SUPERVISOR_PORT = Number(process.env.SUPERVISOR_PORT || 8090);
const PROFILES = String(process.env.SUPERVISOR_PROFILES || 'andy.json');
const OLLAMA_PORT = Number(process.env.OLLAMA_PORT || 11434);
const OLLAMA_WATCH_INTERVAL = Number(process.env.OLLAMA_WATCH_INTERVAL || 15000);

const logsDir = path.join(__dirname, 'logs');
if (!fs.existsSync(logsDir)) fs.mkdirSync(logsDir, { recursive: true });

let ollamaStarting = false;

const children = [
    { name: 'main',  args: ['main.js', '--profiles', PROFILES] },
    { name: 'proxy', args: ['proxy.mjs'] },
].map(c => ({ ...c, proc: null, stopping: false, restarts: 0, gen: 0 }));

function log(msg) {
    console.log(`[supervisor] ${new Date().toISOString()} ${msg}`);
}

function startChild(child, delayMs = 0) {
    setTimeout(() => {
        if (child.stopping) return;
        child.stopping = false;
        const gen = ++child.gen; // generation guards against stale handlers from replaced spawns
        log(`starting ${child.name}: node ${child.args.join(' ')}`);
        const logStream = fs.createWriteStream(path.join(logsDir, `${child.name}.log`), { flags: 'a' });
        logStream.write(`\n===== ${new Date().toISOString()} spawn: node ${child.args.join(' ')} =====\n`);
        const proc = spawn(process.execPath, child.args, {
            cwd: __dirname,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        child.proc = proc;
        child.restarts++;
        proc.stdout.on('data', d => { logStream.write(d); process.stdout.write(`[${child.name}] ${String(d)}`); });
        proc.stderr.on('data', d => { logStream.write(d); process.stdout.write(`[${child.name}:err] ${String(d)}`); });
        proc.on('error', err => {
            log(`[${child.name}] spawn error: ${err.message}`);
        });
        proc.on('exit', (code, signal) => {
            if (child.gen !== gen) return; // stale handler from a replaced/old child -> ignore
            child.proc = null;
            try { logStream.end(); } catch { /* ignore */ }
            log(`[${child.name}] exited code=${code} signal=${signal}`);
            if (!child.stopping) {
                // Unexpected exit -> respawn with a small backoff
                const delay = Math.min(5000, 1000 * child.restarts);
                log(`[${child.name}] auto-restarting in ${delay}ms`);
                startChild(child, delay);
            }
        });
    }, delayMs);
}

// Kill a process and its whole descendant tree (taskkill /T on Windows).
function findOllamaExe() {
    const candidates = [
        path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Ollama', 'ollama.exe'),
        path.join(process.env.PROGRAMFILES || '', 'Ollama', 'ollama.exe'),
        'ollama',
    ];
    for (const c of candidates) {
        if (path.isAbsolute(c) && fs.existsSync(c)) return c;
        if (!path.isAbsolute(c)) return c;
    }
    return null;
}

function portOpen(port) {
    return new Promise(resolve => {
        const s = net.connect({ port, host: '127.0.0.1' });
        s.setTimeout(1200, () => { s.destroy(); resolve(false); });
        s.on('connect', () => { s.destroy(); resolve(true); });
        s.on('error', () => resolve(false));
    });
}

function startOllama() {
    const bin = findOllamaExe();
    if (!bin) { log('ollama binary not found — local model unavailable'); return; }
    const logStream = fs.createWriteStream(path.join(logsDir, 'ollama.log'), { flags: 'a' });
    logStream.write(`\n===== ${new Date().toISOString()} spawn: ${bin} serve =====\n`);
    const proc = spawn(bin, ['serve'], {
        cwd: __dirname,
        windowsHide: true,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc.stdout.on('data', d => logStream.write(d));
    proc.stderr.on('data', d => logStream.write(d));
    proc.on('error', e => log(`ollama spawn error: ${e.message}`));
    proc.unref();
    return proc.pid;
}

async function ensureOllama() {
    if (await portOpen(OLLAMA_PORT)) return false;
    if (ollamaStarting) return false;
    ollamaStarting = true;
    log(`ollama down on :${OLLAMA_PORT} — restarting`);
    const pid = startOllama();
    setTimeout(async () => {
        ollamaStarting = false;
        const ok = await portOpen(OLLAMA_PORT);
        log(`ollama ${ok ? 'up' : 'STILL DOWN'} pid=${pid}`);
    }, 8000);
    return true;
}

function killTree(proc) {
    return new Promise((resolve) => {
        if (!proc || !proc.pid) { resolve(false); return; }
        if (process.platform === 'win32') {
            try {
                const r = spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true });
                resolve(r.status === 0);
            } catch { resolve(false); }
        } else {
            try { process.kill(-proc.pid, 'SIGTERM'); resolve(true); }
            catch { resolve(false); }
        }
    });
}

async function restartAll() {
    log('restart requested');
    for (const c of children) {
        if (c.proc) {
            c.stopping = true;
            await killTree(c.proc);
            c.gen++; // mark the old child's generation stale -> its pending exit is ignored
        }
    }
    for (const c of children) {
        c.stopping = false;
        startChild(c);
    }
}

function stopAll() {
    log('stop requested');
    for (const c of children) { c.stopping = true; }
    for (const c of children) { if (c.proc) killTree(c.proc); }
}

const server = http.createServer(async (req, res) => {
    const url = String(req.url || '').split('?')[0];
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    const send = (code, obj) => { res.statusCode = code; res.end(JSON.stringify(obj)); };

    if (url === '/status') {
        send(200, {
            supervisor: { port: SUPERVISOR_PORT },
            children: children.map(c => ({
                name: c.name,
                running: !!(c.proc && c.proc.pid),
                pid: c.proc ? c.proc.pid : null,
                restarts: c.restarts,
                args: c.args,
            })),
        });
    } else if (url === '/restart') {
        send(200, { ok: true, message: 'Restart accepted, all children being restarted.' });
        restartAll();
    } else if (url === '/stop') {
        send(200, { ok: true, message: 'All children stopped. Supervisor still running for /status / /restart.' });
        stopAll();
    } else {
        send(404, { ok: false, error: 'Unknown endpoint. Use /status, /restart, /stop' });
    }
});

for (const c of children) { startChild(c); }

ensureOllama();
setInterval(() => ensureOllama().catch(() => {}), OLLAMA_WATCH_INTERVAL);

server.listen(SUPERVISOR_PORT, () => {
    log(`supervisor listening on http://localhost:${SUPERVISOR_PORT}`);
    log(`(mindserver will call /restart here from its "Restart server" button)`);
});