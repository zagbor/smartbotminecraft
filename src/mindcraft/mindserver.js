import { Server } from 'socket.io';
import express from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import * as mindcraft from './mindcraft.js';
import fs, { readFileSync } from 'fs';
import { spawn, spawnSync } from 'child_process';
import os from 'os';
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// Voice input (browser mic -> faster-whisper -> send-message to agent)
// ---------------------------------------------------------------------------

let ffmpegBin = process.env.FFMPEG_BIN || 'ffmpeg';
if (process.platform === 'win32') {
    try {
        const probe = spawnSync(ffmpegBin, ['-version'], { windowsHide: true });
        if (probe.error || probe.status !== 0) {
            const wg = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Packages');
            if (fs.existsSync(wg)) {
                for (const entry of fs.readdirSync(wg, { withFileTypes: true })) {
                    if (!/^Gyan\.FFmpeg/.test(entry.name)) continue;
                    const pkg = path.join(wg, entry.name);
                    for (const sub of fs.readdirSync(pkg, { withFileTypes: true })) {
                        if (!sub.isDirectory()) continue;
                        const bin = path.join(pkg, sub.name, 'bin', 'ffmpeg.exe');
                        if (fs.existsSync(bin)) { ffmpegBin = bin; break; }
                    }
                    if (ffmpegBin !== 'ffmpeg') break;
                }
            }
        }
    } catch { /* keep default */ }
}

const pythonBin = process.env.STT_PYTHON || 'python';
const voiceScript = path.join(__dirname, '..', '..', 'voice', 'stt_local.py');
const voiceModel = process.env.STT_WHISPER_MODEL || 'base';
const voiceLang = process.env.STT_LANGUAGE || 'en';
const voiceDevice = process.env.STT_DEVICE || 'cpu';

function runCommand(cmd, args) {
    return new Promise((resolve, reject) => {
        const p = spawn(cmd, args, { windowsHide: true });
        let out = '';
        p.stdout.on('data', d => out += String(d));
        p.stderr.on('data', () => {});
        p.on('close', code => code === 0 ? resolve(out.trim()) : reject(new Error(`${cmd} exited with code ${code}`)));
        p.on('error', err => reject(err));
    });
}

async function transcribeAudio(audioBuffer, format) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mindvoice-'));
    const inFile = path.join(tmpDir, `input.${format}`);
    const wavFile = path.join(tmpDir, 'out.wav');
    fs.writeFileSync(inFile, audioBuffer);
    try {
        if (format !== 'wav') {
            await runCommand(ffmpegBin, ['-y', '-i', inFile, '-ac', '1', '-ar', '16000', wavFile]);
        } else {
            fs.copyFileSync(inFile, wavFile);
        }
        const args = [voiceScript, '--file', wavFile, '--model', voiceModel, '--device', voiceDevice];
        if (voiceLang) args.push('--language', voiceLang);
        return await runCommand(pythonBin, args);
    } finally {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
}

// Mindserver is:
// - central hub for communication between all agent processes
// - api to control from other languages and remote users 
// - host for webapp

let io;
let server;
const agent_connections = {};
const agent_listeners = [];

const settings_spec = JSON.parse(readFileSync(path.join(__dirname, 'public/settings_spec.json'), 'utf8'));

class AgentConnection {
    constructor(settings, viewer_port) {
        this.socket = null;
        this.settings = settings;
        this.in_game = false;
        this.full_state = null;
        this.viewer_port = viewer_port;
    }
    setSettings(settings) {
        this.settings = settings;
    }
}

export function registerAgent(settings, viewer_port) {
    let agentConnection = new AgentConnection(settings, viewer_port);
    agent_connections[settings.profile.name] = agentConnection;
}

export function logoutAgent(agentName) {
    if (agent_connections[agentName]) {
        agent_connections[agentName].in_game = false;
        agentsStatusUpdate();
    }
}

// Initialize the server
export function createMindServer(host_public = false, port = 8080) {
    const app = express();
    server = http.createServer(app);
    io = new Server(server);

    // Serve static files
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    app.use(express.static(path.join(__dirname, 'public')));

    // JSON body parsing for the settings API
    app.use(express.json());

    // -----------------------------------------------------------------------
    // Server-side storage for the /settings page.
    // Keeps bot/player/nickname + cloud/local toggles + chat model in a JSON
    // file so they survive a browser reload (not only localStorage).
    // -----------------------------------------------------------------------
    const AGENT_SETTINGS_FILE = path.join(__dirname, 'agent_settings.json');
    const DEFAULT_AGENT_SETTINGS = {
        botName: 'Оскар',
        playerName: 'MarkZag',
        nickname: 'Mark',
        cloudOff: false,
        localOff: true,
        chatModel: 'aitunnel/deepseek-v4-flash'
    };

    function loadAgentSettings() {
        try {
            if (fs.existsSync(AGENT_SETTINGS_FILE)) {
                const data = JSON.parse(fs.readFileSync(AGENT_SETTINGS_FILE, 'utf8'));
                return Object.assign({}, DEFAULT_AGENT_SETTINGS, data);
            }
        } catch (e) {
            console.error('Failed to load agent settings:', e.message);
        }
        return Object.assign({}, DEFAULT_AGENT_SETTINGS);
    }

    function saveAgentSettings(settings) {
        const merged = Object.assign({}, loadAgentSettings(), settings || {});
        try {
            fs.writeFileSync(AGENT_SETTINGS_FILE, JSON.stringify(merged, null, 2), 'utf8');
        } catch (e) {
            console.error('Failed to save agent settings:', e.message);
        }
        return merged;
    }

    app.get('/api/agent-settings', (req, res) => {
        res.json(loadAgentSettings());
    });

    app.post('/api/agent-settings', (req, res) => {
        const merged = saveAgentSettings(req.body || {});
        res.json({ success: true, settings: merged });
    });

    // Settings page — bot name, player name, nickname, cloud toggle
    app.get('/settings', (req, res) => {
        res.send(`<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Настройки бота</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{background:#0d1117;color:#c9d1d9;font-family:'Consolas','Courier New',monospace;font-size:14px;display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100vh;padding:20px}
.card{background:#161b22;border:1px solid #30363d;border-radius:12px;padding:32px;max-width:420px;width:100%}
h1{font-size:18px;margin-bottom:24px;color:#f0f6fc}
label{display:block;font-size:13px;color:#8b949e;margin-bottom:4px;margin-top:16px}
input{width:100%;background:#0d1117;border:1px solid #30363d;color:#c9d1d9;padding:10px 12px;font:inherit;border-radius:8px;outline:none;font-size:14px}
input:focus{border-color:#58a6ff}
select{width:100%;background:#0d1117;border:1px solid #30363d;color:#c9d1d9;padding:10px 12px;font:inherit;border-radius:8px;outline:none;font-size:14px}
select:focus{border-color:#58a6ff}
.toggle-wrap{display:flex;align-items:center;gap:12px;margin-top:16px;padding:12px;background:#0d1117;border:1px solid #30363d;border-radius:8px;cursor:pointer}
.toggle-wrap input{display:none}
.toggle-track{width:44px;height:24px;background:#30363d;border-radius:12px;position:relative;transition:background .2s;flex-shrink:0}
.toggle-track::after{content:'';position:absolute;top:2px;left:2px;width:20px;height:20px;background:#fff;border-radius:50%;transition:transform .2s}
.toggle-wrap input:checked+.toggle-track{background:#238636}
.toggle-wrap input:checked+.toggle-track::after{transform:translateX(20px)}
.toggle-label{font-size:13px;color:#c9d1d9;flex:1}
.toggle-hint{font-size:11px;color:#8b949e;margin-top:2px}
button{width:100%;margin-top:24px;background:#238636;border:none;color:#fff;padding:10px;font:inherit;border-radius:8px;cursor:pointer;font-size:14px;font-weight:600}
button:hover{background:#2ea043}
.hint{color:#8b949e;font-size:12px;margin-top:8px;text-align:center}
.success{color:#7ee787;font-size:13px;margin-top:12px;text-align:center;display:none}
</style>
</head>
<body>
<div class="card">
<h1>⚙️ Настройки бота</h1>
<label>Имя бота</label>
<input id="botName" placeholder="Оскар">
<label>Твоё имя в Minecraft</label>
<input id="playerName" placeholder="MarkZag">
<label>Как бот будет тебя называть</label>
<input id="nickname" placeholder="Mark">
<label>Модель</label>
<select id="chatModel"></select>
<div class="hint" style="text-align:left;margin-top:4px">Смена модели применяется сразу (hot-swap), рестарт бота не нужен</div>
<label class="toggle-wrap">
  <input type="checkbox" id="cloudOff" onchange="toggleChange();autoSave()">
  <span class="toggle-track" onclick="document.getElementById('cloudOff').click()"></span>
  <span><span class="toggle-label">☁️ Облачная модель</span><br><span class="toggle-hint">Выключи для работы только с локальной моделью (медленнее, но бесплатно)</span></span>
</label>
<label class="toggle-wrap">
  <input type="checkbox" id="localOff" onchange="toggleChange();autoSave()">
  <span class="toggle-track" onclick="document.getElementById('localOff').click()"></span>
  <span><span class="toggle-label">🤖 Локальная модель</span><br><span class="toggle-hint">Выключи чтобы всё шло только через облачную нейронку</span></span>
</label>
<button onclick="save()">Сохранить</button>
<div id="success" class="success">✅ Настройки сохранены</div>
<div class="hint">Страница логов: <a href="/logs" style="color:#58a6ff">/logs</a></div>
</div>
<script src="/socket.io/socket.io.js"></script>
<script>
// Curated list of chat models (api-prefixed, same format as in profiles).
// Full list of free/small models lives in proxy.mjs (FREE_MODELS etc.).
var MODEL_OPTIONS = [
    'aitunnel/deepseek-v4-flash',
    'aitunnel/deepseek-v4-flash-free',
    'aitunnel/big-pickle',
    'aitunnel/mimo-v2.5-free',
    'aitunnel/hy3-free',
    'aitunnel/nemotron-3-ultra-free',
    'aitunnel/muse-spark-1.2-contributor-free',
    'groq/llama-3.3-70b-versatile',
    'groq/llama-3.1-8b-instant',
    'groq/mixtral-8x7b-32768',
    'groq/gemma2-9b-it',
    'ollama/andy-3.5-small',
    'ollama/qwen2.5:7b-instruct-q4_K_M'
];
function populateModels(selected) {
    var sel = document.getElementById('chatModel');
    sel.innerHTML = '';
    MODEL_OPTIONS.forEach(function (m) {
        var o = document.createElement('option');
        o.value = m;
        o.textContent = m;
        sel.appendChild(o);
    });
    if (selected) sel.value = selected;
    if (!sel.value && MODEL_OPTIONS.length) sel.value = MODEL_OPTIONS[0];
}
function load() {
    populateModels();
    fetch('/api/agent-settings').then(function (r) { return r.json(); }).then(function (s) {
        document.getElementById('botName').value = s.botName || 'Оскар';
        document.getElementById('playerName').value = s.playerName || 'MarkZag';
        document.getElementById('nickname').value = s.nickname || 'Mark';
        document.getElementById('cloudOff').checked = !!s.cloudOff;
        document.getElementById('localOff').checked = !!s.localOff;
        if (s.chatModel) document.getElementById('chatModel').value = s.chatModel;
        toggleChange();
    }).catch(function () {
        document.getElementById('botName').value = localStorage.getItem('botName') || 'Оскар';
        document.getElementById('playerName').value = localStorage.getItem('playerName') || 'MarkZag';
        document.getElementById('nickname').value = localStorage.getItem('nickname') || 'Mark';
        document.getElementById('cloudOff').checked = localStorage.getItem('cloudOff') === 'true';
        document.getElementById('localOff').checked = localStorage.getItem('localOff') !== 'false';
        toggleChange();
    });
}
function toggleChange() {
    var cb = document.getElementById('cloudOff');
    var label = cb.nextElementSibling.nextElementSibling.querySelector('.toggle-label');
    label.textContent = cb.checked ? '🚫 Облачная модель выключена' : '☁️ Облачная модель включена';
    var cb2 = document.getElementById('localOff');
    var label2 = cb2.nextElementSibling.nextElementSibling.querySelector('.toggle-label');
    label2.textContent = cb2.checked ? '🚫 Локальная модель выключена' : '🤖 Локальная модель включена';
}
function collect() {
    return {
        botName: document.getElementById('botName').value.trim() || 'Оскар',
        playerName: document.getElementById('playerName').value.trim() || 'MarkZag',
        nickname: document.getElementById('nickname').value.trim() || 'Mark',
        cloudOff: document.getElementById('cloudOff').checked,
        localOff: document.getElementById('localOff').checked,
        chatModel: document.getElementById('chatModel').value || 'aitunnel/deepseek-v4-flash'
    };
}
function persist(settings) {
    localStorage.setItem('botName', settings.botName);
    localStorage.setItem('playerName', settings.playerName);
    localStorage.setItem('nickname', settings.nickname);
    localStorage.setItem('cloudOff', settings.cloudOff ? 'true' : 'false');
    localStorage.setItem('localOff', settings.localOff ? 'true' : 'false');
    localStorage.setItem('chatModel', settings.chatModel);
    try { fetch('/api/agent-settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(settings) }); } catch (e) {}
}
function showSaved() {
    var el = document.getElementById('success');
    el.style.display = 'block';
    setTimeout(function () { el.style.display = 'none'; }, 2000);
}
// Sends name/cloud/local config to the agent process (applied without restart).
function sendConfig(s) {
    var socket = io();
    socket.emit('send-message', s.botName, {
        cloudOff: s.cloudOff,
        localOff: s.localOff,
        playerName: s.playerName,
        nickname: s.nickname,
        botName: s.botName
    });
    setTimeout(function () { socket.disconnect(); }, 1000);
}
// Hot-swaps the chat model on the agent (no restart). Only on Save to avoid
// re-initialising embeddings on every toggle.
function sendModel(s) {
    var socket = io();
    socket.emit('set-agent-model', s.botName, s.chatModel);
    setTimeout(function () { socket.disconnect(); }, 1000);
}
function autoSave() {
    var s = collect();
    persist(s);
    sendConfig(s);
    showSaved();
}
function save() {
    var s = collect();
    persist(s);
    sendConfig(s);
    sendModel(s);
    showSaved();
}
load();
</script>
</body>
</html>`);
    });

    // Logs page — bot output viewer. Served from the mindserver so it connects
    // to the same socket.io instance (same origin, no CORS issues).
    app.get('/logs', (req, res) => {
        res.send(`<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Логи бота</title>
<script src="/socket.io/socket.io.js"></script>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{background:#0d1117;color:#c9d1d9;font-family:'Consolas','Courier New',monospace;font-size:13px;display:flex;flex-direction:column;height:100vh}
#log{flex:1;overflow-y:auto;padding:4px 10px;user-select:text}
#controls{display:flex;gap:8px;padding:8px 10px;background:#161b22;border-top:1px solid #30363d;flex-wrap:wrap}
#controls input{flex:1;background:#0d1117;border:1px solid #30363d;color:#c9d1d9;padding:6px 10px;font:inherit;border-radius:6px;outline:none;min-width:100px}
#controls input:focus{border-color:#58a6ff}
#controls button{background:#238636;border:none;color:#fff;padding:6px 14px;font:inherit;border-radius:6px;cursor:pointer}
#controls button:hover{background:#2ea043}
#controls .hint{color:#8b949e;font-size:12px;align-self:center}
#copyBtn{background:#1f6feb;margin-left:auto}
#copyBtn:hover{background:#388bfd}
.line{padding:2px 0;white-space:pre-wrap;word-break:break-all;line-height:1.4;user-select:text}
.lvl-info{color:#79c0ff}
.lvl-transcript{color:#7ee787}
.lvl-llm{color:#d29922}
.lvl-tts{color:#f778ba}
.lvl-chat-recv{color:#58a6ff}
.lvl-chat-sent{color:#a5d6ff}
.lvl-err{color:#f85149}
.lvl-status{color:#8b949e;font-style:italic}
.lvl-state{color:#56d4dd;font-size:12px}
.lvl-sys{color:#c9d1d9}
.lvl-model{color:#d29922}
.lvl-cloud{color:#ffa657}
.lvl-local{color:#7ee787}
.lvl-cmd{color:#58a6ff}
.lvl-warn{color:#f85149}
.lvl-mode{color:#f778ba}
.ts{color:#484f58;margin-right:8px;user-select:text}
.badge{display:inline-block;min-width:36px;font-size:11px;margin-right:6px;padding:1px 5px;border-radius:4px;text-align:center;font-weight:600;user-select:none}
.bi{background:#1f3a5f;color:#79c0ff}
.bs{background:#1f4a22;color:#7ee787}
.bl{background:#4a3a1f;color:#d29922}
.bt{background:#4a1f35;color:#f778ba}
.bc{background:#1f3a5f;color:#58a6ff}
.be{background:#5f1f1f;color:#f85149}
</style>
</head>
<body>
<div id="log">
  <div class="line lvl-info">
    <span class="badge bi">INFO</span>
    <span class="ts">--:--:--.---</span>
    Загрузка страницы...
  </div>
</div>
<div id="controls">
  <input id="msg" placeholder="Отправить сообщение боту..." onkeydown="if(event.key==='Enter')send()">
  <button onclick="send()">Отправить</button>
  <button id="copyBtn" onclick="copyLog()" title="Копировать всё с таймстемпами">📋 Копировать лог</button>
  <a href="/settings" target="_blank" style="color:#8b949e;font-size:12px;text-decoration:none;align-self:center">⚙️</a>
  <span class="hint" id="status">отключено</span>
</div>
<script>
const logEl = document.getElementById('log');
const statusEl = document.getElementById('status');
const msgInput = document.getElementById('msg');

function ts() {
  const d = new Date();
  return d.toTimeString().slice(0,8) + '.' + String(d.getMilliseconds()).padStart(3,'0');
}

function add(level, badge, parts) {
  const div = document.createElement('div');
  div.className = 'line lvl-' + level;
  const b = document.createElement('span');
  b.className = 'badge ' + badge;
  b.textContent = badge.toUpperCase();
  div.appendChild(b);
  const t = document.createElement('span');
  t.className = 'ts';
  t.textContent = ts();
  div.appendChild(t);
  parts.forEach(p => {
    if (typeof p === 'string') div.appendChild(document.createTextNode(p));
    else if (p && p.bold) {
      const s = document.createElement('b');
      s.textContent = p.text;
      s.style.color = p.color || '#fff';
      div.appendChild(s);
    }
  });
  logEl.appendChild(div);
  logEl.scrollTop = logEl.scrollHeight;
}

function copyLog() {
  const lines = logEl.querySelectorAll('.line');
  let text = '';
  lines.forEach(function(line) {
    const tsEl = line.querySelector('.ts');
    const timestamp = tsEl ? tsEl.textContent : '';
    const content = line.textContent.replace(timestamp, '').trim();
    text += '[' + timestamp + '] ' + content + String.fromCharCode(10);
  });
  navigator.clipboard.writeText(text).then(function() {
    const btn = document.getElementById('copyBtn');
    const orig = btn.textContent;
    btn.textContent = '✅ Скопировано';
    setTimeout(function() { btn.textContent = orig; }, 2000);
  });
}

function getSettings() {
  var botName = localStorage.getItem('botName') || 'oscar';
  var playerName = localStorage.getItem('playerName') || 'Zagbor';
  var nickname = localStorage.getItem('nickname') || 'Mark';
  var cloudOff = localStorage.getItem('cloudOff') === 'true';
  var localOff = localStorage.getItem('localOff') !== 'false';
  return { botName: botName, playerName: playerName, nickname: nickname, cloudOff: cloudOff, localOff: localOff };
}

function send() {
  var msg = msgInput.value.trim();
  if (!msg) return;
  var s = getSettings();
  socket.emit('send-message', s.botName, { from: s.playerName, message: msg, voice: false, cloudOff: s.cloudOff, localOff: s.localOff });
  add('chat-sent', 'bc', ['→ бот: ', {text: msg, bold: true, color: '#58a6ff'}]);
  msgInput.value = '';
}

var socket = null;
var lastErrorTime = 0;
var errorCount = 0;

function connect() {
  if (typeof io === 'undefined') {
    add('err', 'be', ['Ошибка: Socket.IO не загружен']);
    return;
  }
  socket = io({ transports: ['websocket', 'polling'], reconnectionDelay: 3000, reconnectionAttempts: Infinity });

  socket.on('connect', function() {
    statusEl.textContent = 'подключено';
    statusEl.style.color = '#7ee787';
    errorCount = 0;
    add('status', 'bs', ['Подключено к mindserver']);
    socket.emit('listen-to-agents');
  });

  socket.on('disconnect', function() {
    statusEl.textContent = 'отключено';
    statusEl.style.color = '#f85149';
    add('err', 'be', ['Отключено от mindserver']);
  });

  socket.on('connect_error', function() {
    errorCount++;
    statusEl.textContent = 'ошибка (' + errorCount + ')';
    statusEl.style.color = '#f85149';
    var now = Date.now();
    if (now - lastErrorTime > 10000) {
      add('err', 'be', ['Ошибка: websocket — переподключение (' + errorCount + ')']);
      lastErrorTime = now;
    }
  });

  socket.on('agents-status', function(agents) {
    var names = agents.filter(function(a) { return a.in_game; }).map(function(a) { return a.name; }).join(', ') || '—';
    add('status', 'bs', ['Агенты в игре: ', {text: names, bold: true}]);
  });

  socket.on('state-update', function() {});

  socket.on('bot-output', function(name, msg) {
    if (!msg) return;
    if (msg.startsWith('[MODEL_CLOUD]')) {
      add('cloud', 'bl', [{text: '☁️ [облачная модель] ', bold: true}, msg.slice(13)]);
    } else if (msg.startsWith('[MODEL_LOCAL]')) {
      add('local', 'bl', [{text: '💻 [локальная модель] ', bold: true}, msg.slice(13)]);
    } else if (msg.startsWith('[SYS]')) {
      add('sys', 'be', [{text: '⚙️ [система] ', bold: true}, msg.slice(5)]);
    } else if (msg.startsWith('[CMD]')) {
      add('cmd', 'bc', [{text: '🔧 [команда] ', bold: true}, msg.slice(5)]);
    } else if (msg.startsWith('[WARN]')) {
      add('warn', 'be', [{text: '⚠️ [ошибка] ', bold: true}, msg.slice(6)]);
    } else if (msg.startsWith('[MODE]')) {
      add('mode', 'bt', [{text: '🤖 [режим] ', bold: true}, msg.slice(6)]);
    } else if (msg.startsWith('[LOG]')) {
      add('status', 'bs', [{text: '📝 [лог] ', bold: true}, msg.slice(5)]);
    } else if (msg.startsWith('[TASK]')) {
      add('status', 'bt', [{text: '🗂️ ', bold: true}, msg.slice(6)]);
    } else {
      add('info', 'bi', [{text: name + ': ', bold: true}, msg]);
    }
  });

  socket.on('voice-transcript', function(data) {
    if (data.text && data.text.toLowerCase().includes('оскар')) {
      add('transcript', 'bs', [data.from + ' → ' + data.bot + ': ', {text: data.text, bold: true, color: '#7ee787'}]);
    }
  });
}

add('info', 'bi', ['Подключаюсь к mindserver...']);
add('info', 'bi', ['Введи сообщение в поле внизу и нажми Enter — отправится боту']);
add('info', 'bi', ['Голосовые сообщения от relay и STT тоже будут видны здесь']);

if (typeof io !== 'undefined') {
  connect();
  var s = getSettings();
  add('info', 'bi', ['Бот: "' + s.botName + '", игрок: "' + s.playerName + '", обращение: "' + s.nickname + '"']);
} else {
  add('err', 'be', ['Socket.IO не загрузился. Проверь интернет.']);
}
</script>
</body>
</html>`);
    });

    // Redirect / to /settings
    app.get('/', (req, res) => {
        res.redirect('/settings');
    });

    // Restart the entire stack (bot + logs UI + proxy) via the external
    // supervisor (start_all.mjs). The mindserver lives inside main.js, so it
    // cannot restart its own process — it asks the supervisor running on the
    // SUPERVISOR_PORT (default 8090) to kill and respawn everything.
    app.get('/restart', (req, res) => {
        const supervisorPort = Number(process.env.SUPERVISOR_PORT || 8090);
        const url = `http://127.0.0.1:${supervisorPort}/restart`;
        const timer = setTimeout(() => { req.destroy(); }, 3000);
        http.get(url, (inner) => {
            inner.resume();
            clearTimeout(timer);
            res.json({ ok: true, message: 'Restart accepted. Server will restart momentarily.' });
        }).on('error', (err) => {
            clearTimeout(timer);
            res.status(503).json({
                ok: false,
                error: `Supervisor not running on port ${supervisorPort} (${err.message}). Start it with: node start_all.mjs`,
            });
        });
    });

    // Texture proxy: resolve item/block textures using minecraft-assets with version fallback
    app.get('/assets/item/:agent/:name.png', async (req, res) => {
        try {
            const agentName = req.params.agent;
            const rawName = req.params.name;
            const itemName = String(rawName).toLowerCase();
            const conn = agent_connections[agentName];
            const preferred = conn?.settings?.minecraft_version;
            const candidates = [];
            if (preferred && preferred !== 'auto') candidates.push(preferred);
            candidates.push('1.21.8');

            // Lazy import to avoid ESM/CJS conflicts
            const mod = await import('minecraft-assets');
            const mcAssetsFactory = mod.default || mod;

            for (const ver of candidates) {
                try {
                    const assets = mcAssetsFactory(ver);
                    // Prefer items path first, then blocks
                    const item = assets.items[itemName];
                    const block = assets.blocks[itemName];
                    const tex = assets.textureContent?.[itemName]?.texture
                        || (item ? assets.textureContent?.[itemName]?.texture : null)
                        || (block ? assets.textureContent?.[itemName]?.texture : null);
                    if (tex) {
                        // textureContent already provides a data URL in many versions
                        if (tex.startsWith('data:image')) {
                            const base64 = tex.split(',')[1];
                            const img = globalThis.Buffer.from(base64, 'base64');
                            res.setHeader('Content-Type', 'image/png');
                            return res.end(img);
                        }
                    }
                    // If textureContent missing, try static path resolution inside package
                    // Helps with some strange blocks like Leaf Litter
                    const guessPaths = [];
                    const base = assets.directory;
                    guessPaths.push(path.join(base, 'items', `${itemName}.png`));
                    guessPaths.push(path.join(base, 'blocks', `${itemName}.png`));
                    for (const p of guessPaths) {
                        try {
                            const fsMod = await import('fs');
                            const buf = fsMod.readFileSync(p);
                            res.setHeader('Content-Type', 'image/png');
                            return res.end(buf);
                        } catch { /* ignore */ }
                    }
                } catch { /* ignore */ }
            }
            // Not found, fallback svg
            res.setHeader('Content-Type', 'image/svg+xml');
            res.status(404).send('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="100%" height="100%" fill="#444"/><text x="50%" y="55%" font-size="12" fill="#bbb" text-anchor="middle">?</text></svg>');
        } catch (e) {
            res.setHeader('Content-Type', 'image/svg+xml');
            res.status(500).send('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="100%" height="100%" fill="#444"/><text x="50%" y="55%" font-size="12" fill="#bbb" text-anchor="middle">!</text></svg>');
        }
    });

    // Socket.io connection handling
    io.on('connection', (socket) => {
        let curAgentName = null;
        console.log('Client connected');

        agentsStatusUpdate(socket);

        socket.on('create-agent', async (settings, callback) => {
            console.log('API create agent...');
            for (let key in settings_spec) {
                if (!(key in settings)) {
                    if (settings_spec[key].required) {
                        callback({ success: false, error: `Setting ${key} is required` });
                        return;
                    }
                    else {
                        settings[key] = settings_spec[key].default;
                    }
                }
            }
            for (let key in settings) {
                if (!(key in settings_spec)) {
                    delete settings[key];
                }
            }
            if (settings.profile?.name) {
                if (settings.profile.name in agent_connections) {
                    callback({ success: false, error: 'Agent already exists' });
                    return;
                }
                let returned = await mindcraft.createAgent(settings);
                callback({ success: returned.success, error: returned.error });
                let name = settings.profile.name;
                if (!returned.success && agent_connections[name]) {
                    mindcraft.destroyAgent(name);
                    delete agent_connections[name];
                }
                agentsStatusUpdate();
            }
            else {
                console.error('Agent name is required in profile');
                callback({ success: false, error: 'Agent name is required in profile' });
            }
        });

        socket.on('get-settings', (agentName, callback) => {
            if (agent_connections[agentName]) {
                callback({ settings: agent_connections[agentName].settings });
            } else {
                callback({ error: `Agent '${agentName}' not found.` });
            }
        });

        socket.on('connect-agent-process', (agentName) => {
            if (agent_connections[agentName]) {
                agent_connections[agentName].socket = socket;
                agentsStatusUpdate();
            }
        });

        socket.on('login-agent', (agentName) => {
            if (agent_connections[agentName]) {
                agent_connections[agentName].socket = socket;
                agent_connections[agentName].in_game = true;
                curAgentName = agentName;
                agentsStatusUpdate();
            }
            else {
                console.warn(`Unregistered agent ${agentName} tried to login`);
            }
        });

        socket.on('disconnect', () => {
            if (agent_connections[curAgentName]) {
                console.log(`Agent ${curAgentName} disconnected`);
                agent_connections[curAgentName].in_game = false;
                agent_connections[curAgentName].socket = null;
                agentsStatusUpdate();
            }
            if (agent_listeners.includes(socket)) {
                removeListener(socket);
            }
        });

        socket.on('chat-message', (agentName, json) => {
            if (!agent_connections[agentName]) {
                console.warn(`Agent ${agentName} tried to send a message but is not logged in`);
                return;
            }
            console.log(`${curAgentName} sending message to ${agentName}: ${json.message}`);
            agent_connections[agentName].socket.emit('chat-message', curAgentName, json);
        });

        socket.on('set-agent-settings', (agentName, settings) => {
            const agent = agent_connections[agentName];
            if (agent) {
                agent.setSettings(settings);
                agent.socket.emit('restart-agent');
            }
        });

        socket.on('set-agent-model', (agentName, model) => {
            const agent = agent_connections[agentName];
            if (agent && agent.socket) {
                console.log(`Switching model for agent: ${agentName} -> ${model}`);
                agent.socket.emit('set-model', model);
            } else {
                console.warn(`Agent ${agentName} not connected, model switch skipped`);
            }
        });

        socket.on('restart-agent', (agentName) => {
            console.log(`Restarting agent: ${agentName}`);
            agent_connections[agentName].socket.emit('restart-agent');
        });

        socket.on('stop-agent', (agentName) => {
            mindcraft.stopAgent(agentName);
        });

        socket.on('start-agent', (agentName) => {
            mindcraft.startAgent(agentName);
        });

        socket.on('destroy-agent', (agentName) => {
            if (agent_connections[agentName]) {
                mindcraft.destroyAgent(agentName);
                delete agent_connections[agentName];
            }
            agentsStatusUpdate();
        });

        socket.on('stop-all-agents', () => {
            console.log('Killing all agents');
            for (let agentName in agent_connections) {
                mindcraft.stopAgent(agentName);
            }
        });

        socket.on('shutdown', () => {
            console.log('Shutting down');
            for (let agentName in agent_connections) {
                mindcraft.stopAgent(agentName);
            }
            // wait 2 seconds
            setTimeout(() => {
                console.log('Exiting MindServer');
                globalThis.process.exit(0);
            }, 2000);
            
        });

		socket.on('send-message', (agentName, data) => {
			if (!agent_connections[agentName]) {
				console.warn(`Agent ${agentName} not in game, cannot send message via MindServer.`);
                return;
			}
			if (!agent_connections[agentName].socket) {
				console.warn(`Agent ${agentName} is registered but has no active socket (reconnecting?), dropping message.`);
				return;
			}
			try {
                agent_connections[agentName].socket.emit('send-message', data);
			} catch (error) {
				console.error('Error: ', error);
			}
		});

        socket.on('voice-status', ({ bot, state } = {}) => {
            if (agent_connections[bot] && agent_connections[bot].socket) {
                agent_connections[bot].socket.emit('voice-status', state);
            }
        });

        socket.on('voice-audio', async ({ bot, from, audio, format } = {}, callback) => {
            try {
                if (!audio) throw new Error('No audio received');
                const text = await transcribeAudio(audio, format || 'webm');
                if (text) {
                    socket.emit('voice-transcript', { bot, from, text });
                    console.log(`[voice] ${from} -> ${bot}: ${text}`);
                    if (agent_connections[bot]) {
                        agent_connections[bot].socket.emit('send-message', { from, message: text });
                    } else {
                        console.warn(`[voice] Agent ${bot} not in game, message not forwarded.`);
                    }
                } else {
                    throw new Error('No speech recognized');
                }
                if (typeof callback === 'function') callback({ success: true, text });
            } catch (error) {
                console.error('[voice] transcription error:', error.message);
                if (typeof callback === 'function') callback({ success: false, error: error.message });
            }
        });

        socket.on('bot-output', (agentName, message) => {
            io.emit('bot-output', agentName, message);
        });

        socket.on('listen-to-agents', () => {
            addListener(socket);
        });
    });

    if (host_public) {
        console.log('Public hosting not supported yet. Using localhost.');
    }
    const host = 'localhost';
    server.listen(port, host, () => {
        console.log(`MindServer running on port ${port} on host ${host}`);
    });

    return server;
}

function agentsStatusUpdate(socket) {
    if (!socket) {
        socket = io;
    }
    let agents = [];
    for (let agentName in agent_connections) {
        const conn = agent_connections[agentName];
        agents.push({
            name: agentName, 
            in_game: conn.in_game,
            viewerPort: conn.viewer_port,
            socket_connected: !!conn.socket
        });
    };
    socket.emit('agents-status', agents);
}


let listenerInterval = null;
function addListener(listener_socket) {
    agent_listeners.push(listener_socket);
    if (agent_listeners.length === 1) {
        listenerInterval = setInterval(async () => {
            const states = {};
            for (let agentName in agent_connections) {
                let agent = agent_connections[agentName];
                if (agent.in_game) {
                    try {
                        const state = await new Promise((resolve) => {
                            agent.socket.emit('get-full-state', (s) => resolve(s));
                        });
                        states[agentName] = state;
                    } catch (e) {
                        states[agentName] = { error: String(e) };
                    }
                }
            }
            for (let listener of agent_listeners) {
                listener.emit('state-update', states);
            }
        }, 1000);
    }
}

function removeListener(listener_socket) {
    agent_listeners.splice(agent_listeners.indexOf(listener_socket), 1);
    if (agent_listeners.length === 0) {
        clearInterval(listenerInterval);
        listenerInterval = null;
    }
}

// Optional: export these if you need access to them from other files
export const getIO = () => io;
export const getServer = () => server;
export const numStateListeners = () => agent_listeners.length;