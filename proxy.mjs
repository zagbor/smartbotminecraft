import express from 'express';
import { readFileSync, writeFileSync } from 'fs';
import https from 'https';
import crypto from 'crypto';

const httpsAgent = new https.Agent({ rejectUnauthorized: false });

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const app = express();
app.use(express.json());

let keys = {};
try { keys = JSON.parse(readFileSync('./keys.json', 'utf8')); } catch {}
let API_KEY = keys.OPENCODE_ZEN_API_KEY || process.env.OPENCODE_ZEN_API_KEY;
let GROQ_KEY = keys.GROQCLOUD_API_KEY || process.env.GROQCLOUD_API_KEY;
let GIGA_KEY = keys.GIGACHAT_API_KEY || process.env.GIGACHAT_API_KEY;
let GIGA_SCOPE = keys.GIGACHAT_SCOPE || process.env.GIGACHAT_SCOPE;
let YANDEX_API_KEY = keys.YANDEX_API_KEY || process.env.YANDEX_API_KEY;
let YANDEX_FOLDER_ID = keys.YANDEX_FOLDER_ID || process.env.YANDEX_FOLDER_ID || 'b1go0f23n3u8epefo142';

function reloadKeys() {
    try { keys = JSON.parse(readFileSync('./keys.json', 'utf8')); } catch {}
    API_KEY = keys.OPENCODE_ZEN_API_KEY || process.env.OPENCODE_ZEN_API_KEY;
    GROQ_KEY = keys.GROQCLOUD_API_KEY || process.env.GROQCLOUD_API_KEY;
    GIGA_KEY = keys.GIGACHAT_API_KEY || process.env.GIGACHAT_API_KEY;
    GIGA_SCOPE = keys.GIGACHAT_SCOPE || process.env.GIGACHAT_SCOPE;
    YANDEX_API_KEY = keys.YANDEX_API_KEY || process.env.YANDEX_API_KEY;
    YANDEX_FOLDER_ID = keys.YANDEX_FOLDER_ID || process.env.YANDEX_FOLDER_ID || 'b1go0f23n3u8epefo142';
}

if (!API_KEY) console.warn('OPENCODE_ZEN_API_KEY not found');
if (!GROQ_KEY) console.warn('GROQCLOUD_API_KEY not found');
if (!GIGA_KEY) console.warn('GIGACHAT_API_KEY not found — add it for GigaChat');
if (!YANDEX_API_KEY) console.warn('YANDEX_API_KEY not found — add it for YandexGPT');

const ZEN_BASE = 'https://opencode.ai/zen/v1';
const GROQ_BASE = 'https://api.groq.com/openai/v1';

let YANDEX_IAM_TOKEN = null;
let YANDEX_TOKEN_EXPIRES = 0;

// YandexGPT requires the full model URI "gpt://<folder>/<model>", not a short id.
function yandexModelUri(model) {
    let m = String(model || '').trim();
    if (!m) m = 'yandexgpt/latest';
    if (m.startsWith('gpt://') || m.startsWith('datasphere://')) return m;
    // strip any provider-style prefixes the client may prepend
    m = m.replace(/^(zenproxy|yandex|nds)\//, '');
    return `gpt://${YANDEX_FOLDER_ID}/${m}`;
}

const FREE_MODELS = [
    'big-pickle', 'deepseek-v4-flash-free', 'mimo-v2.5-free', 'hy3-free',
    'nemotron-3-ultra-free', 'nemotron-3.5-lightning-free', 'x-preview-f-free',
    'laguna-s-2.1-free', 'muse-spark-1.2-contributor-free',
];

const GROQ_MODELS = [
    { id: 'llama-3.3-70b-versatile', name: 'Llama 3.3 70B' },
    { id: 'llama-3.1-8b-instant', name: 'Llama 3.1 8B Instant' },
    { id: 'mixtral-8x7b-32768', name: 'Mixtral 8x7B' },
    { id: 'gemma2-9b-it', name: 'Gemma 2 9B' },
];

const GIGA_MODELS = [
    { id: 'GigaChat-Pro', name: 'GigaChat Pro' },
    { id: 'GigaChat-Plus', name: 'GigaChat Plus' },
    { id: 'GigaChat-Max', name: 'GigaChat Max' },
    { id: 'GigaChat-Standard', name: 'GigaChat Standard' },
];

const YANDEX_MODELS = [
    { id: 'yandexgpt/latest', name: 'YandexGPT Latest' },
    { id: 'yandexgpt/rc', name: 'YandexGPT RC' },
    { id: 'yandexgpt/4', name: 'YandexGPT 4' },
    { id: 'yandexgpt/3', name: 'YandexGPT 3' },
];

const modelEndpoints = {};
for (const m of FREE_MODELS) {
    modelEndpoints[m] = m === 'muse-spark-1.2-contributor-free' ? '/responses' : '/chat/completions';
}

let gigaToken = null;
let gigaTokenExpires = 0;

async function getGigaToken() {
    if (gigaToken && Date.now() < gigaTokenExpires - 60000) return gigaToken;
    const resp = await fetch('https://ngw.devices.sberbank.ru:9443/api/v2/oauth', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Accept': 'application/json',
            'Authorization': `Basic ${GIGA_KEY}`,
            'RqUID': crypto.randomUUID(),
        },
        agent: httpsAgent,
        body: new URLSearchParams({ scope: GIGA_SCOPE || 'GIGACHAT_API_PERS' })
    });
    if (!resp.ok) throw new Error('GigaChat auth failed: ' + resp.status);
    const data = await resp.json();
    gigaToken = data.access_token;
    gigaTokenExpires = computeGigaExpiry(data);
    return gigaToken;
}

// GigaChat /oauth response may carry the validity either as an absolute epoch
// timestamp (expires_at, usually in milliseconds, sometimes in seconds) or as a
// duration in seconds (expires_in). Normalize all of them to an absolute ms value.
function computeGigaExpiry(data) {
    const now = Date.now();
    const ms = data.expires_at;
    if (typeof ms === 'number' && isFinite(ms)) {
        if (ms > 1e12) return ms;            // epoch milliseconds
        if (ms > 1e9) return ms * 1000;      // epoch seconds
        // theoretically very small absolute value -> treat as remaining ms
        if (ms > 60000) return now + ms;
    }
    const sec = data.expires_in;
    if (typeof sec === 'number' && isFinite(sec)) {
        return now + Math.min(sec, 86400) * 1000;
    }
    return now + 1800000; // default 30 min
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function gigaChatCompletion(model, messages, maxTokens) {
    let token = await getGigaToken();
    let lastErr;
    const maxAttempts = 3;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        let resp;
        try {
            resp = await fetch('https://gigachat.devices.sberbank.ru/api/v1/chat/completions', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${token}`,
                },
                agent: httpsAgent,
                body: JSON.stringify({
                    model,
                    messages,
                    max_tokens: maxTokens || 4096,
                    stream: false,
                })
            });
        } catch (e) {
            // Transient network error (e.g. ECONNRESET/ECONNABORTED) - retry with backoff.
            lastErr = e;
            if (attempt === maxAttempts - 1) break;
            await sleep(1000 * (attempt + 1));
            continue;
        }
        // Stale cached token (e.g. process restarted between runs):
        // invalidate it and retry with a freshly issued token.
        if (resp.status === 401) {
            gigaToken = null;
            gigaTokenExpires = 0;
            token = await getGigaToken();
            continue;
        }
        // Rate limited (GIGACHAT_API_PERS is a low-RPM scope) - honor
        // Retry-After or back off before retrying.
        if (resp.status === 429) {
            lastErr = new Error('GigaChat HTTP 429: Too Many Requests');
            if (attempt === maxAttempts - 1) break;
            const retryAfter = Number(resp.headers.get('retry-after')) || 0;
            await sleep(Math.max(retryAfter * 1000, 2000 * (attempt + 1)));
            continue;
        }
        if (!resp.ok) {
            const text = await resp.text();
            throw new Error(`GigaChat HTTP ${resp.status}: ${text.slice(0, 200)}`);
        }
        return resp.json();
    }
    throw lastErr || new Error('GigaChat request failed');
}

app.get('/v1/models', async (req, res) => {
    try {
        const resp = await fetch(`${ZEN_BASE}/models`, {
            headers: { 'Authorization': `Bearer ${API_KEY}` }
        });
        const data = await resp.json();
        const freeModels = data.data.filter(m =>
            m.id.endsWith('-free') || m.id === 'big-pickle'
        );
        res.json({ object: 'list', data: freeModels });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/v1/chat/completions', async (req, res) => {
    const model = req.body.model;
    const endpoint = modelEndpoints[model] || '/chat/completions';

    try {
        const resp = await fetch(`${ZEN_BASE}${endpoint}`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${API_KEY}`
            },
            body: JSON.stringify(req.body)
        });

        if (resp.status === 429) {
            const text = await resp.text();
            let msg = 'Free model rate limit reached';
            try { msg = JSON.parse(text).error?.message || msg; } catch {}
            return res.status(429).json({ error: msg });
        }

        if (endpoint === '/responses') {
            const data = await resp.json();
            if (data.output?.[0]?.content?.[0]?.text) {
                res.json({ choices: [{ message: { content: data.output[0].content[0].text } }] });
            } else {
                res.json({ choices: [{ message: { content: '' } }] });
            }
        } else {
            const data = await resp.json();
            res.json(data);
        }
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/v1/giga/chat/completions', async (req, res) => {
    try {
        const data = await gigaChatCompletion(req.body.model, req.body.messages, req.body.max_tokens);
        res.json(data);
    } catch (e) {
        console.log(`[giga-proxy] ERROR ${req.body.model}: ${e.message} @ ${new Date().toLocaleTimeString()}`);
        res.status(500).json({ error: e.message });
    }
});

app.post('/v1/yandex/chat/completions', async (req, res) => {
    if (!YANDEX_API_KEY) return res.status(400).json({ error: 'YANDEX_API_KEY not found' });
    try {
        // Build a copy of the body with the full gpt://<folder>/<model> URI.
        const body = { ...req.body, model: yandexModelUri(req.body.model) };
        const resp = await fetch('https://llm.api.cloud.yandex.net/v1/chat/completions', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${YANDEX_API_KEY}`,
                'x-folder-id': YANDEX_FOLDER_ID,
            },
            body: JSON.stringify(body)
        });
        const data = await resp.json();
        if (!resp.ok) return res.status(resp.status).json(data);
        res.json(data);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/current-model', (req, res) => {
    try {
        const raw = readFileSync('./zenproxy.json', 'utf8');
        const profile = JSON.parse(raw);
        res.json({ model: profile.model, name: profile.name });
    } catch {
        res.json({ model: 'zenproxy/big-pickle', name: 'oscar' });
    }
});

app.post('/api/current-model', (req, res) => {
    try {
        const raw = readFileSync('./zenproxy.json', 'utf8');
        const profile = JSON.parse(raw);
        profile.model = req.body.model;
        writeFileSync('./zenproxy.json', JSON.stringify(profile, null, 4) + '\n');
        res.json({ ok: true });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/test-zen-model', async (req, res) => {
    const model = req.body.model || 'big-pickle';
    const endpoint = modelEndpoints[model] || '/chat/completions';
    if (!API_KEY || API_KEY.startsWith('<') || API_KEY.length < 10)
        return res.json({ ok: false, error: 'API ключ OpenCode Zen не установлен' });

    try {
        const resp = await fetch(`${ZEN_BASE}${endpoint}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${API_KEY}` },
            body: JSON.stringify(endpoint === '/responses'
                ? { model, input: 'Say hello in one word.', max_output_tokens: 20 }
                : { model, messages: [{ role: 'user', content: 'Say hello in one word.' }], max_tokens: 20 })
        });
        if (!resp.ok) {
            if (resp.status === 429) {
                let msg = 'Лимит запросов бесплатной модели исчерпан.';
                try { msg = JSON.parse(await resp.text()).error?.message || msg; } catch {}
                return res.json({ ok: false, error: msg });
            }
            return res.json({ ok: false, error: resp.status === 401 ? 'Неверный API ключ Zen' : `HTTP ${resp.status}` });
        }
        const data = await resp.json();
        const reply = data.choices?.[0]?.message?.content || data.output?.[0]?.content?.[0]?.text || '';
        res.json({ ok: true, reply: reply.trim() });
    } catch (e) {
        res.json({ ok: false, error: e.message });
    }
});

app.post('/api/test-groq-model', async (req, res) => {
    const model = req.body.model || 'llama-3.3-70b-versatile';
    if (!GROQ_KEY) return res.json({ ok: false, error: 'GROQCLOUD_API_KEY не найден' });
    try {
        const resp = await fetch(`${GROQ_BASE}/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${GROQ_KEY}` },
            body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Say hello in one word.' }], max_tokens: 20 })
        });
        if (!resp.ok) return res.json({ ok: false, error: resp.status === 403 ? 'GROQ заблокирован в вашем регионе' : `HTTP ${resp.status}` });
        const data = await resp.json();
        res.json({ ok: true, reply: (data.choices?.[0]?.message?.content || '').trim() });
    } catch (e) {
        res.json({ ok: false, error: e.message });
    }
});

app.post('/api/test-giga-model', async (req, res) => {
    const model = req.body.model || 'GigaChat-Pro';
    if (!GIGA_KEY) return res.json({ ok: false, error: 'GIGACHAT_API_KEY не найден в keys.json' });
    try {
        const data = await gigaChatCompletion(model, [{ role: 'user', content: 'Say hello in one word.' }], 20);
        res.json({ ok: true, reply: (data.choices?.[0]?.message?.content || '').trim() });
    } catch (e) {
        res.json({ ok: false, error: e.message });
    }
});

app.post('/api/test-yandex-model', async (req, res) => {
    const model = req.body.model || 'yandexgpt/latest';
    if (!YANDEX_API_KEY) return res.json({ ok: false, error: 'YANDEX_API_KEY не найден в keys.json' });
    try {
        const resp = await fetch('https://llm.api.cloud.yandex.net/v1/chat/completions', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${YANDEX_API_KEY}`,
                'x-folder-id': YANDEX_FOLDER_ID,
            },
            body: JSON.stringify({
                model: yandexModelUri(model),
                messages: [{ role: 'user', content: 'Say hello in one word.' }],
                max_tokens: 20,
                stream: false,
            })
        });
        if (!resp.ok) return res.json({ ok: false, error: `HTTP ${resp.status}` });
        const data = await resp.json();
        res.json({ ok: true, reply: (data.choices?.[0]?.message?.content || '').trim() });
    } catch (e) {
        res.json({ ok: false, error: e.message });
    }
});

app.post('/api/save-key', (req, res) => {
    const { key, value } = req.body;
    if (!key) return res.json({ ok: false, error: 'Key name required' });
    try {
        const raw = readFileSync('./keys.json', 'utf8');
        const k = JSON.parse(raw);
        k[key] = value;
        writeFileSync('./keys.json', JSON.stringify(k, null, 4) + '\n');
        reloadKeys();
        res.json({ ok: true });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

app.get('/api/test-giga-auth', async (req, res) => {
    if (!GIGA_KEY) return res.json({ ok: false, error: 'Ключ не указан' });
    try {
        const token = await getGigaToken();
        res.json({ ok: true, message: 'Токен получен' });
    } catch (e) {
        res.json({ ok: false, error: e.message });
    }
});

app.get('/api/mindcraft-settings', (req, res) => {
    try {
        const raw = readFileSync('./settings.js', 'utf8');
        const settingsMatch = raw.match(/const settings\s*=\s*({[\s\S]*?});/);
        let settings = {};
        if (settingsMatch) { try { settings = eval('(' + settingsMatch[1] + ')'); } catch {} }
        let profiles = [];
        if (settings.profiles) {
            for (const p of settings.profiles) {
                try {
                    const fullPath = p.startsWith('./') ? '.' + p.slice(1) : p;
                    profiles.push(JSON.parse(readFileSync(fullPath, 'utf8')));
                } catch {}
            }
        }
        res.json({ settings, profiles });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.get('/settings', (req, res) => {
    res.send(`<!DOCTYPE html>
<html lang="ru">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Настройки | Mindcraft</title>
<style>
  *{margin:0;padding:0;box-sizing:border-box}
  body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#1a1a2e;color:#e0e0e0;padding:20px;max-width:800px;margin:auto}
  h1{color:#a78bfa;margin-bottom:20px;font-size:24px}
  h2{color:#a78bfa;margin:20px 0 10px;font-size:18px;border-bottom:1px solid #2d2d4e;padding-bottom:5px}
  .card{background:#16213e;border-radius:12px;padding:20px;margin-bottom:16px}
  label{display:block;margin:10px 0 4px;color:#9ca3af;font-size:13px}
  input,select{width:100%;padding:10px;border:1px solid #374151;border-radius:8px;background:#0f172a;color:#e0e0e0;font-size:14px}
  input:focus,select:focus{outline:2px solid #a78bfa;border-color:transparent}
  .btn{padding:10px 24px;border:none;border-radius:8px;cursor:pointer;font-size:14px;margin-top:12px}
  .btn-primary{background:#7c3aed;color:#fff}.btn-primary:hover{background:#6d28d9}
  .btn-groq{background:#d97706;color:#fff}.btn-groq:hover{background:#b45309}
  .btn-giga{background:#047857;color:#fff}.btn-giga:hover{background:#065f46}
  .badge{display:inline-block;padding:3px 8px;border-radius:4px;font-size:12px}
  .badge-ok{background:#059669;color:#fff}.badge-warn{background:#d97706;color:#fff}.badge-err{background:#dc2626;color:#fff}
  .status{font-size:13px;margin-top:8px}
  .status a{color:#a78bfa}
  table{width:100%;border-collapse:collapse;margin-top:8px;font-size:13px}
  th,td{text-align:left;padding:8px;border-bottom:1px solid #2d2d4e}
  th{color:#9ca3af;font-weight:600}
  .free-badge{background:#065f46;color:#a7f3d0;padding:2px 6px;border-radius:4px;font-size:11px}
  .groq-badge{background:#92400e;color:#fde68a;padding:2px 6px;border-radius:4px;font-size:11px}
  .giga-badge{background:#064e3b;color:#6ee7b7;padding:2px 6px;border-radius:4px;font-size:11px}
  .yandex-badge{background:#1e3a8a;color:#93c5fd;padding:2px 6px;border-radius:4px;font-size:11px}
  .btn-yandex{background:#2563eb;color:#fff}.btn-yandex:hover{background:#1d4ed8}
  .footer{text-align:center;margin-top:30px;color:#6b7280;font-size:13px}
  .toast{position:fixed;bottom:20px;right:20px;color:#fff;padding:12px 20px;border-radius:8px;opacity:0;transition:opacity .3s;font-size:14px}
  .toast.show{opacity:1}
  .current{background:#1e3a5f;border:1px solid #a78bfa;border-radius:8px;padding:12px;margin-bottom:12px;font-size:14px}
  .current b{color:#a78bfa}
</style></head>
<body>
<h1>⚙️ Настройки Mindcraft</h1>
<div id="currentInfo" class="current">Загрузка...</div>

<div class="card">
  <h2>🔑 API ключи</h2>
  <label>OpenCode Zen API Key</label>
  <div style="display:flex;gap:8px"><input type="password" id="zenKeyInput" placeholder="sk-..." style="flex:1"><button class="btn btn-primary" style="margin-top:0;white-space:nowrap" onclick="saveKey('OPENCODE_ZEN_API_KEY', 'zenKeyInput', 'zenKeyStatus')">Сохранить</button></div>
  <div id="zenKeyStatus" class="status"></div>
  <label style="margin-top:12px">Groq API Key</label>
  <div style="display:flex;gap:8px"><input type="password" id="groqKeyInput" placeholder="gsk_..." style="flex:1"><button class="btn btn-groq" style="margin-top:0;white-space:nowrap" onclick="saveKey('GROQCLOUD_API_KEY', 'groqKeyInput', 'groqKeyStatus')">Сохранить</button></div>
  <div id="groqKeyStatus" class="status"></div>
  <label style="margin-top:12px">GigaChat API Key (авторизационный)</label>
  <div style="display:flex;gap:8px"><input type="password" id="gigaKeyInput" placeholder="..." style="flex:1"><button class="btn btn-giga" style="margin-top:0;white-space:nowrap" onclick="saveKey('GIGACHAT_API_KEY', 'gigaKeyInput', 'gigaKeyStatus')">Сохранить</button></div>
  <div id="gigaKeyStatus" class="status"></div>
  <label style="margin-top:12px">GigaChat Scope</label>
  <div style="display:flex;gap:8px"><input type="text" id="gigaScopeInput" placeholder="GIGACHAT_API_PERS" style="flex:1"><button class="btn btn-giga" style="margin-top:0;white-space:nowrap" onclick="saveKey('GIGACHAT_SCOPE', 'gigaScopeInput', 'gigaScopeStatus')">Сохранить</button></div>
  <div id="gigaScopeStatus" class="status"></div>
  <button class="btn btn-giga" onclick="testGigaAuth()">Проверить подключение к GigaChat</button>
  <label style="margin-top:12px">YandexGPT API Key</label>
  <div style="display:flex;gap:8px"><input type="password" id="yandexKeyInput" placeholder="AQVN..." style="flex:1"><button class="btn btn-yandex" style="margin-top:0;white-space:nowrap" onclick="saveKey('YANDEX_API_KEY', 'yandexKeyInput', 'yandexKeyStatus')">Сохранить</button></div>
  <div id="yandexKeyStatus" class="status"></div>
</div>

<div class="card">
    <h2>🌐 YandexGPT (Яндекс)</h2>
    <p style="color:#9ca3af;font-size:13px;margin-bottom:8px">Нужен API ключ из <a href="https://console.cloud.yandex.ru" target="_blank">кабинета Яндекс.Облако</a></p>
    <label>Модель YandexGPT</label>
    <select id="yandexModel"></select>
    <label>Статус</label>
    <div id="yandexStatus" class="status"></div>
    <button class="btn btn-yandex" onclick="saveYandex()">Активировать YandexGPT</button>
  </div>

  <div class="card">
    <h2>🌐 GigaChat (Сбер)</h2>
  <p style="color:#9ca3af;font-size:13px;margin-bottom:8px">Нужен API ключ из <a href="https://developers.sber.ru" target="_blank">кабинета разработчика Сбера</a></p>
  <label>Модель GigaChat</label>
  <select id="gigaModel"></select>
  <label>Статус</label>
  <div id="gigaStatus" class="status"></div>
  <button class="btn btn-giga" onclick="saveGiga()">Активировать GigaChat</button>
</div>

<div class="card">
  <h2>🟢 Groq (бесплатно)</h2>
  <label>Модель Groq</label>
  <select id="groqModel"></select>
  <label>Статус</label>
  <div id="groqStatus" class="status"></div>
  <button class="btn btn-groq" onclick="saveGroq()">Активировать Groq</button>
</div>

<div class="card">
  <h2>🔵 OpenCode Zen Free</h2>
  <label>Модель Zen</label>
  <select id="zenModel"></select>
  <label>Статус</label>
  <div id="zenStatus" class="status"></div>
  <button class="btn btn-primary" onclick="saveZen()">Активировать Zen</button>
</div>

<div class="card">
  <h2>📋 Все доступные модели</h2>
  <table><thead><tr><th>Провайдер</th><th>Модель</th><th>Цена</th></tr></thead>
  <tbody>
    ${GIGA_MODELS.map(m => '<tr><td>GigaChat</td><td>' + m.name + '</td><td><span class="giga-badge">По тарифу Сбера</span></td></tr>').join('\n    ')}
    ${YANDEX_MODELS.map(m => '<tr><td>YandexGPT</td><td>' + m.name + '</td><td><span class="yandex-badge">По тарифу Яндекс</span></td></tr>').join('\n    ')}
    ${GROQ_MODELS.map(m => '<tr><td>Groq</td><td>' + m.name + '</td><td><span class="groq-badge">Бесплатно</span></td></tr>').join('\n    ')}
    <tr><td>Zen</td><td>Big Pickle</td><td><span class="free-badge">Бесплатно</span></td></tr>
    <tr><td>Zen</td><td>DeepSeek V4 Flash Free</td><td><span class="free-badge">Бесплатно</span></td></tr>
    <tr><td>Zen</td><td>Muse Spark 1.2 Contributor Free</td><td><span class="free-badge">Бесплатно</span></td></tr>
  </tbody></table>
</div>

<div class="card">
  <h2>🔗 Быстрые ссылки</h2>
  <div class="status">
    <a href="http://localhost:8080/settings">Mindcraft настройки (8080)</a><br>
    <a href="http://localhost:8080/logs">Mindcraft логи</a><br>
    <a href="http://localhost:8081/settings">Прокси настройки (8081)</a>
  </div>
</div>

<div class="footer">Mindcraft — бесплатные LLM для Minecraft бота</div>
<div id="toast" class="toast"></div>

<script>
const FREE = ${JSON.stringify(FREE_MODELS)};
const GROQ = ${JSON.stringify(GROQ_MODELS)};
const GIGA = ${JSON.stringify(GIGA_MODELS)};
const YANDEX = ${JSON.stringify(YANDEX_MODELS)};

async function load() {
    document.getElementById('zenModel').innerHTML = FREE.map(m => '<option value="' + m + '">' + m + '</option>').join('');
    document.getElementById('groqModel').innerHTML = GROQ.map(m => '<option value="' + m.id + '">' + m.name + '</option>').join('');
    document.getElementById('gigaModel').innerHTML = GIGA.map(m => '<option value="' + m.id + '">' + m.name + '</option>').join('');
    document.getElementById('yandexModel').innerHTML = YANDEX.map(m => '<option value="' + m.id + '">' + m.name + '</option>').join('');

    try {
        const r = await fetch('/api/current-model');
        const d = await r.json();
        const cm = d.model || '';
        document.getElementById('currentInfo').innerHTML =
            '<b>Текущий профиль:</b> ' + d.name +
            '<br><b>Модель:</b> <code>' + cm + '</code>' +
            (cm.startsWith('groq/') ? ' <span class="groq-badge">Groq</span>' : '') +
            (cm.toLowerCase().includes('giga') ? ' <span class="giga-badge">GigaChat</span>' : '') +
            (cm.toLowerCase().includes('yandexgpt') ? ' <span class="yandex-badge">YandexGPT</span>' : '') +
            (cm.startsWith('zenproxy/') && !cm.toLowerCase().includes('giga') && !cm.toLowerCase().includes('yandexgpt') ? ' <span class="free-badge">Zen</span>' : '');
        if (cm.startsWith('groq/')) document.getElementById('groqModel').value = cm.replace('groq/', '');
        else if (cm.toLowerCase().includes('giga')) {
            const model = cm.replace('zenproxy/', '');
            try { document.getElementById('gigaModel').value = model; } catch {}
        }
        else if (cm.toLowerCase().includes('yandexgpt')) {
            const model = cm.replace('zenproxy/', '');
            try { document.getElementById('yandexModel').value = model; } catch {}
        }
        else if (cm.startsWith('zenproxy/')) document.getElementById('zenModel').value = cm.replace('zenproxy/', '');
    } catch {}

    const hasZen = ${JSON.stringify(!!API_KEY && !API_KEY.startsWith('<') && API_KEY.length >= 10)};
    document.getElementById('zenStatus').innerHTML = hasZen ? '<span class="badge badge-ok">Ключ Zen установлен</span>' : '<span class="badge badge-err">Ключ Zen не найден</span>';
    if (hasZen) document.getElementById('zenKeyInput').value = '${(API_KEY || '').replace(/['"\\]/g, '')}';

    const hasGroq = ${JSON.stringify(!!keys.GROQCLOUD_API_KEY)};
    document.getElementById('groqStatus').innerHTML = hasGroq ? '<span class="badge badge-ok">Ключ Groq установлен</span>' : '<span class="badge badge-err">Ключ Groq не найден</span>';
    if (hasGroq) document.getElementById('groqKeyInput').value = '${(keys.GROQCLOUD_API_KEY || '').replace(/['"\\]/g, '')}';

    const hasGiga = ${JSON.stringify(!!keys.GIGACHAT_API_KEY)};
    document.getElementById('gigaStatus').innerHTML = hasGiga ? '<span class="badge badge-ok">Ключ GigaChat установлен</span>' : '<span class="badge badge-warn">Не указан</span>';
    if (hasGiga) document.getElementById('gigaKeyInput').value = '${(keys.GIGACHAT_API_KEY || '').replace(/['"\\]/g, '')}';
    document.getElementById('gigaScopeInput').value = '${(keys.GIGACHAT_SCOPE || 'GIGACHAT_API_PERS').replace(/['"\\]/g, '')}';

    document.getElementById('zenKeyStatus').innerHTML = hasZen ? '<span class="badge badge-ok">Ключ сохранён</span>' : '<span class="badge badge-warn">Не указан</span>';
    document.getElementById('groqKeyStatus').innerHTML = hasGroq ? '<span class="badge badge-ok">Ключ сохранён</span>' : '<span class="badge badge-warn">Не указан</span>';
    document.getElementById('gigaKeyStatus').innerHTML = hasGiga ? '<span class="badge badge-ok">Ключ сохранён</span>' : '<span class="badge badge-warn">Не указан</span>';
    document.getElementById('gigaScopeStatus').innerHTML = '<span class="badge badge-ok">Сохранён</span>';

    const hasYandex = ${JSON.stringify(!!keys.YANDEX_API_KEY)};
    document.getElementById('yandexStatus').innerHTML = hasYandex ? '<span class="badge badge-ok">Ключ YandexGPT установлен</span>' : '<span class="badge badge-warn">Не указан</span>';
    if (hasYandex) document.getElementById('yandexKeyInput').value = '${(keys.YANDEX_API_KEY || '').replace(/['"\\]/g, '')}';
    document.getElementById('yandexKeyStatus').innerHTML = hasYandex ? '<span class="badge badge-ok">Ключ сохранён</span>' : '<span class="badge badge-warn">Не указан</span>';
}

async function saveZen() { await saveAndTest('zenproxy/' + document.getElementById('zenModel').value, '/api/test-zen-model', 'btn-primary', 'zenStatus', 'Zen'); }
async function saveGiga() { await saveAndTest('zenproxy/' + document.getElementById('gigaModel').value, '/api/test-giga-model', 'btn-giga', 'gigaStatus', 'GigaChat'); }

async function saveYandex() { await saveAndTest('zenproxy/' + document.getElementById('yandexModel').value, '/api/test-yandex-model', 'btn-yandex', 'yandexStatus', 'YandexGPT'); }

async function saveAndTest(model, testUrl, btnClass, statusId, provider) {
    const btn = document.querySelector('.' + btnClass);
    const statusEl = document.getElementById(statusId);
    btn.disabled = true; btn.textContent = 'Сохранение...';
    statusEl.innerHTML = '<span class="badge badge-warn">Проверяем...</span>';

    try {
        const r = await fetch('/api/current-model', { method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({ model }) });
        const d = await r.json();
        if (!d.ok) { showToast('Ошибка сохранения', true); return; }

        const modelId = model.replace(/^(zenproxy|groq)\\//, '');
        const t = await fetch(testUrl, { method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({ model: modelId }) });
        const td = await t.json();

        if (td.ok) {
            statusEl.innerHTML = '<span class="badge badge-ok">Работает</span> — ответ: «' + td.reply + '»';
            showToast('Модель работает');
            document.getElementById('currentInfo').innerHTML = '<b>Текущая модель:</b> <code>' + model + '</code>';
        } else {
            statusEl.innerHTML = '<span class="badge badge-err">' + td.error + '</span>';
            showToast(td.error, true);
        }
    } catch (e) {
        statusEl.innerHTML = '<span class="badge badge-err">Ошибка соединения</span>';
        showToast('Ошибка соединения', true);
    } finally {
        btn.disabled = false;
        btn.textContent = 'Активировать ' + provider;
    }
}

async function testGigaAuth() {
    const statusEl = document.getElementById('gigaStatus');
    statusEl.innerHTML = '<span class="badge badge-warn">Проверяем подключение...</span>';
    try {
        const r = await fetch('/api/test-giga-auth');
        const d = await r.json();
        statusEl.innerHTML = d.ok ? '<span class="badge badge-ok">Подключение работает</span>' : '<span class="badge badge-err">' + d.error + '</span>';
    } catch {
        statusEl.innerHTML = '<span class="badge badge-err">Ошибка соединения</span>';
    }
}

function showToast(msg, err) {
    const t = document.getElementById('toast');
    t.textContent = msg;
    t.style.background = err ? '#dc2626' : '#059669';
    t.classList.add('show');
    setTimeout(() => t.classList.remove('show'), 2500);
}

async function saveKey(keyName, inputId, statusId) {
    const value = document.getElementById(inputId).value.trim();
    if (!value) { showToast('Вставьте ключ', true); return; }
    const btn = event.target;
    btn.disabled = true; btn.textContent = 'Сохранение...';
    document.getElementById(statusId).innerHTML = '<span class="badge badge-warn">Сохраняем...</span>';
    try {
        const r = await fetch('/api/save-key', { method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({ key: keyName, value }) });
        const d = await r.json();
        if (d.ok) { document.getElementById(statusId).innerHTML = '<span class="badge badge-ok">Сохранён</span>'; showToast('Ключ сохранён'); location.reload(); }
        else { document.getElementById(statusId).innerHTML = '<span class="badge badge-err">' + d.error + '</span>'; showToast('Ошибка', true); }
    } catch { document.getElementById(statusId).innerHTML = '<span class="badge badge-err">Ошибка</span>'; }
    finally { btn.disabled = false; btn.textContent = 'Сохранить'; }
}

load();
</script>
</body></html>`);
});

app.listen(8081, () => console.log('Proxy running on http://localhost:8081'));
console.log('Settings page: http://localhost:8081/settings');