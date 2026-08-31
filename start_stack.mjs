// start_stack.mjs — ensure the full live-test stack is up:
//   1. Ollama server on :11434                      (skipped if already listening)
//   2. Minecraft 1.20.1 dedicated server on :55916  (skipped if port already open)
//   3. Supervisor start_all.mjs on :8090            (skipped if port already open)
//
// Does NOT replace an already-running LAN world — if :55916 is listening,
// that world is used as-is (client Open to LAN or a previous dedicated run).
//
// Usage:
//   node start_stack.mjs
//   node start_stack.mjs --no-wait
//
// MC files live in ./mc-server/ (gitignored). JAR is downloaded on first run.

import { spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import https from 'https';
import http from 'http';
import net from 'net';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OLLAMA_PORT = Number(process.env.OLLAMA_PORT || 11434);
const MC_PORT = Number(process.env.MC_PORT || 55916);
const SUPERVISOR_PORT = Number(process.env.SUPERVISOR_PORT || 8090);
const MC_DIR = path.join(__dirname, 'mc-server');
const JAR = path.join(MC_DIR, 'server.jar');
const NO_WAIT = process.argv.includes('--no-wait');

const MC_VERSION = '1.20.1';
const JAR_URL = 'https://piston-data.mojang.com/v1/objects/84194a2f286ef7c14ed7ce0090dba59902951553/server.jar';
const JAR_SHA1 = '84194a2f286ef7c14ed7ce0090dba59902951553';
const JAR_SIZE = 47791053;

const SERVER_PROPERTIES = [
    `server-port=${MC_PORT}`,
    'online-mode=false',
    'enforce-secure-profile=false',
    'difficulty=peaceful',
    'spawn-protection=0',
    'max-players=8',
    'motd=mindcraft-test',
    'white-list=false',
    'spawn-monsters=false',
    'allow-flight=true',
    'view-distance=8',
    'simulation-distance=6',
    'enable-command-block=true',
    'sync-chunk-writes=false',
].join('\n') + '\n';

function log(msg) {
    console.log(`[stack] ${new Date().toISOString()} ${msg}`);
}

function portOpen(port, host = '127.0.0.1', timeoutMs = 800) {
    return new Promise((resolve) => {
        const s = net.connect({ port, host });
        const done = (ok) => { try { s.destroy(); } catch { /* ignore */ } resolve(ok); };
        s.setTimeout(timeoutMs, () => done(false));
        s.on('connect', () => done(true));
        s.on('error', () => done(false));
    });
}

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

async function waitPort(port, label, timeoutMs) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
        if (await portOpen(port)) {
            log(`${label} listening on :${port}`);
            return true;
        }
        await sleep(2000);
    }
    return false;
}

function sha1File(file) {
    return new Promise((resolve, reject) => {
        const h = crypto.createHash('sha1');
        const s = fs.createReadStream(file);
        s.on('data', (d) => h.update(d));
        s.on('end', () => resolve(h.digest('hex')));
        s.on('error', reject);
    });
}

function download(url, dest) {
    return new Promise((resolve, reject) => {
        const tmp = dest + '.part';
        const file = fs.createWriteStream(tmp);
        const get = (u) => {
            const mod = u.startsWith('http://') ? http : https;
            mod.get(u, { headers: { 'User-Agent': 'mindcraft-start-stack' } }, (res) => {
                if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                    res.resume();
                    get(res.headers.location);
                    return;
                }
                if (res.statusCode !== 200) {
                    file.close();
                    fs.unlink(tmp, () => {});
                    reject(new Error(`download HTTP ${res.statusCode} for ${u}`));
                    return;
                }
                res.pipe(file);
                file.on('finish', () => file.close(() => {
                    fs.renameSync(tmp, dest);
                    resolve();
                }));
            }).on('error', (err) => {
                file.close();
                fs.unlink(tmp, () => {});
                reject(err);
            });
        };
        get(url);
    });
}

async function ensureJar() {
    if (!fs.existsSync(MC_DIR)) fs.mkdirSync(MC_DIR, { recursive: true });
    const ok = fs.existsSync(JAR) && fs.statSync(JAR).size >= JAR_SIZE * 0.95;
    if (ok) {
        const sha = await sha1File(JAR);
        if (sha === JAR_SHA1) {
            log(`server.jar ok (${MC_VERSION})`);
            return;
        }
        log(`server.jar sha1 mismatch (${sha}), re-downloading`);
        fs.unlinkSync(JAR);
    }
    log(`downloading vanilla ${MC_VERSION} server.jar ...`);
    await download(JAR_URL, JAR);
    const sha = await sha1File(JAR);
    if (sha !== JAR_SHA1) throw new Error(`downloaded jar sha1 ${sha} != ${JAR_SHA1}`);
    log('server.jar downloaded');
}

function writeMcConfig() {
    fs.writeFileSync(path.join(MC_DIR, 'eula.txt'), 'eula=true\n');
    const props = path.join(MC_DIR, 'server.properties');
    if (!fs.existsSync(props)) {
        fs.writeFileSync(props, SERVER_PROPERTIES);
    } else {
        let text = fs.readFileSync(props, 'utf8');
        text = text.replace(/^server-port=.*$/m, `server-port=${MC_PORT}`);
        text = text.replace(/^online-mode=.*$/m, 'online-mode=false');
        if (!/^enforce-secure-profile=/m.test(text)) {
            text += 'enforce-secure-profile=false\n';
        } else {
            text = text.replace(/^enforce-secure-profile=.*$/m, 'enforce-secure-profile=false');
        }
        fs.writeFileSync(props, text);
    }
}

function spawnDetached(cmd, args, cwd, logFile) {
    if (!fs.existsSync(path.dirname(logFile))) {
        fs.mkdirSync(path.dirname(logFile), { recursive: true });
    }
    const out = fs.openSync(logFile, 'a');
    fs.writeSync(out, `\n===== ${new Date().toISOString()} spawn: ${cmd} ${args.join(' ')} =====\n`);
    const child = spawn(cmd, args, {
        cwd,
        detached: true,
        windowsHide: true,
        stdio: ['ignore', out, out],
    });
    child.unref();
    return child.pid;
}

async function ensureMc() {
    if (await portOpen(MC_PORT)) {
        log(`MC already up on :${MC_PORT} (LAN or previous dedicated) — leaving it`);
        return 'existing';
    }
    await ensureJar();
    writeMcConfig();
    const java = process.env.JAVA_HOME
        ? path.join(process.env.JAVA_HOME, 'bin', process.platform === 'win32' ? 'java.exe' : 'java')
        : 'java';
    const logFile = path.join(MC_DIR, 'server.log');
    const pid = spawnDetached(java, ['-Xms1G', '-Xmx2G', '-jar', 'server.jar', 'nogui'], MC_DIR, logFile);
    log(`started dedicated MC ${MC_VERSION} pid=${pid} log=${logFile}`);
    const ok = await waitPort(MC_PORT, 'MC', 180000);
    if (!ok) throw new Error(`MC did not open :${MC_PORT} within 180s — see ${logFile}`);
    return 'started';
}

function findOllamaExe() {
    const candidates = [
        process.env.OLLAMA_BIN,
        path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Ollama', 'ollama.exe'),
        path.join(process.env.PROGRAMFILES || '', 'Ollama', 'ollama.exe'),
        'ollama',
    ].filter(Boolean);
    for (const c of candidates) {
        if (path.isAbsolute(c) && fs.existsSync(c)) return c;
        if (!path.isAbsolute(c)) return c; // fall back to PATH lookup
    }
    return null;
}

async function ensureOllama() {
    if (await portOpen(OLLAMA_PORT)) {
        log(`ollama already up on :${OLLAMA_PORT} — leaving it`);
        return 'existing';
    }
    const bin = findOllamaExe();
    if (!bin) {
        log(`ollama binary not found (OLLAMA_BIN, %LOCALAPPDATA%\\Programs\\Ollama, PATH) — local model will be unavailable`);
        return 'missing';
    }
    const logFile = path.join(__dirname, 'logs', 'ollama.log');
    const pid = spawnDetached(bin, ['serve'], __dirname, logFile);
    log(`started ollama serve pid=${pid} log=${logFile}`);
    const ok = await waitPort(OLLAMA_PORT, 'ollama', 30000);
    if (!ok) throw new Error(`ollama did not open :${OLLAMA_PORT} within 30s — see ${logFile}`);
    return 'started';
}

async function ensureSupervisor() {
    if (await portOpen(SUPERVISOR_PORT)) {
        log(`supervisor already up on :${SUPERVISOR_PORT} — leaving it`);
        return 'existing';
    }
    const logsDir = path.join(__dirname, 'logs');
    if (!fs.existsSync(logsDir)) fs.mkdirSync(logsDir, { recursive: true });
    const pid = spawnDetached(process.execPath, ['start_all.mjs'], __dirname, path.join(logsDir, 'supervisor.log'));
    log(`started start_all.mjs pid=${pid}`);
    const ok = await waitPort(SUPERVISOR_PORT, 'supervisor', 30000);
    if (!ok) throw new Error(`supervisor did not open :${SUPERVISOR_PORT} within 30s`);
    return 'started';
}

function lastMatchLine(file, needle) {
    if (!fs.existsSync(file)) return 0;
    const text = fs.readFileSync(file, 'utf8');
    let line = 0;
    let last = 0;
    for (const row of text.split(/\r?\n/)) {
        line++;
        if (row.includes(needle)) last = line;
    }
    return last;
}

async function waitSpawn(timeoutMs) {
    const logFile = path.join(__dirname, 'logs', 'main.log');
    const before = lastMatchLine(logFile, 'oscar spawned.');
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
        const now = lastMatchLine(logFile, 'oscar spawned.');
        if (now > before) {
            log(`oscar spawned. (log line ${now})`);
            return now;
        }
        if (await portOpen(MC_PORT) === false) {
            log('MC port dropped while waiting for spawn');
            return 0;
        }
        await sleep(3000);
    }
    log(`timeout waiting for oscar spawned. (last known line ${before})`);
    return 0;
}

async function status() {
    let supervisor = null;
    try {
        supervisor = await new Promise((resolve, reject) => {
            http.get(`http://127.0.0.1:${SUPERVISOR_PORT}/status`, (res) => {
                let b = '';
                res.on('data', (d) => { b += d; });
                res.on('end', () => {
                    try { resolve(JSON.parse(b)); } catch (e) { reject(e); }
                });
            }).on('error', reject);
        });
    } catch (e) {
        supervisor = { error: e.message };
    }
    log(`status ollama:${await portOpen(OLLAMA_PORT) ? 'up' : 'down'} MC:${await portOpen(MC_PORT) ? 'up' : 'down'} supervisor:${await portOpen(SUPERVISOR_PORT) ? 'up' : 'down'}`);
    console.log(JSON.stringify({ ollamaPort: OLLAMA_PORT, mcPort: MC_PORT, supervisorPort: SUPERVISOR_PORT, supervisor }, null, 2));
}

try {
    const oll = await ensureOllama();
    const mc = await ensureMc();
    const sup = await ensureSupervisor();
    if (!NO_WAIT && (mc === 'started' || sup === 'started' || oll === 'started')) {
        log('waiting for oscar spawned. (up to 90s)');
        await waitSpawn(90000);
    }
    await status();
} catch (err) {
    log(`FAILED: ${err.message}`);
    process.exit(1);
}
