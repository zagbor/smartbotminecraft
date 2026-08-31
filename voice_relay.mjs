import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { io } from 'socket.io-client';
import { WebSocketServer } from 'ws';

const PORT = parseInt(process.env.RELAY_PORT || '55917', 10);
const WS_PORT = parseInt(process.env.WS_PORT || '55918', 10);
const MIND_SERVER = process.env.MIND_SERVER || 'http://localhost:8080';
const STT_LANG = process.env.STT_LANGUAGE || 'ru';
const STT_MODEL = process.env.STT_WHISPER_MODEL || 'base';
const STT_DEVICE = process.env.STT_DEVICE || 'cuda';
const VOICE_BOT = process.env.VOICE_BOT || 'oscar';
const VOICE_PLAYER = process.env.VOICE_PLAYER || 'Zagbor';
const STT_PYTHON = process.env.STT_PYTHON || 'python';

let mindSocket = null;
const wsClients = new Set();
let sttQueue = Promise.resolve();

function connectMind() {
    mindSocket = io(MIND_SERVER);
    mindSocket.on('connect', () => console.log('[relay] connected'));
    mindSocket.on('disconnect', () => setTimeout(connectMind, 3000));
    mindSocket.on('connect_error', e => console.error('[relay] err:', e.message));
}
connectMind();

const sttScript = path.join(process.cwd(), 'voice', 'stt_local.py');

function transcribeAndSend(wavPath) {
    if (!fs.existsSync(sttScript)) {
        console.error('[relay] stt_local.py not found');
        fs.unlink(wavPath, () => {});
        return;
    }
    sttQueue = sttQueue.then(() => new Promise(resolve => {
        const proc = spawn(STT_PYTHON, ['-X', 'utf8', sttScript,
            '--file', wavPath, '--model', STT_MODEL, '--device', STT_DEVICE, '--language', STT_LANG
        ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        let output = '';
        proc.stdout.on('data', d => output += d);
        proc.on('close', code => {
            fs.unlink(wavPath, () => {});
            if (code !== 0) { console.error('[relay] stt failed', code); resolve(); return; }
            const text = output.trim();
            if (!text || text.length < 2) { resolve(); return; }
            console.log('[relay] transcript:', text);
            if (mindSocket && mindSocket.connected) {
                mindSocket.emit('send-message', VOICE_BOT, {
                    from: VOICE_PLAYER, message: text, voice: true
                });
            }
            resolve();
        });
        proc.on('error', () => { resolve(); });
    }));
}

http.createServer((req, res) => {
    if (req.url === '/tts_output' && req.method === 'POST') {
        const chunks = [];
        req.on('data', c => { if (chunks.length < 100) chunks.push(c); });
        req.on('end', () => {
            const buf = Buffer.concat(chunks);
            res.writeHead(200);
            res.end('ok');
            if (wsClients.size > 0 && buf.length > 100) {
                const msg = JSON.stringify({ type: 'voice', data: buf.toString('base64') });
                for (const ws of wsClients) {
                    if (ws.readyState === ws.OPEN) {
                        try { ws.send(msg, { binary: false }); } catch {}
                    }
                }
                console.log('[relay] tts broadcast', msg.length, 'chars to', wsClients.size, 'clients');
            }
        });
        return;
    }

    if (req.method !== 'POST') {
        res.writeHead(405);
        res.end();
        return;
    }

    const chunks = [];
    req.on('data', c => { if (chunks.length < 100) chunks.push(c); });
    req.on('end', () => {
        const buf = Buffer.concat(chunks);
        if (buf.length < 100) {
            res.writeHead(400);
            res.end('too short');
            return;
        }
        res.writeHead(200);
        res.end('ok');

        const tmp = path.join(os.tmpdir(), `relay_${Date.now()}_${Math.random().toString(36).slice(2,6)}.wav`);
        fs.writeFile(tmp, buf, err => {
            if (err) { console.error('[relay] write error', err); return; }
            transcribeAndSend(tmp);
        });
    });
}).listen(PORT, '0.0.0.0', () => {
    console.log(`[relay] HTTP :${PORT} -> ${MIND_SERVER}`);
});

const wss = new WebSocketServer({ port: WS_PORT });
wss.on('connection', (ws, req) => {
    console.log('[relay] ws client connected from', req.socket.remoteAddress);
    wsClients.add(ws);
    ws.on('close', () => wsClients.delete(ws));
    ws.on('error', () => wsClients.delete(ws));
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
});
console.log(`[relay] WS :${WS_PORT}`);

const pingInterval = setInterval(() => {
    for (const ws of wsClients) {
        if (!ws.isAlive) {
            try { ws.terminate(); } catch {}
            wsClients.delete(ws);
            continue;
        }
        ws.isAlive = false;
        try { ws.ping(); } catch {}
    }
}, 25000);