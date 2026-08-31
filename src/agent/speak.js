import { exec, execFile, spawn } from 'child_process';
import { promises as fs, readdirSync, existsSync } from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { createInterface } from 'readline';
import { fileURLToPath } from 'url';
import { TTSConfig as gptTTSConfig } from '../models/gpt.js';
import { TTSConfig as geminiTTSConfig } from '../models/gemini.js';

let speakingQueue = []; // each item: {text, model, audioData, ready}
let isSpeaking = false;
let currentPlayer = null; // reference to the active playback process
let sileroProc = null;
let sileroChain = Promise.resolve();
let sileroSeq = 0;

export function stopSpeaking() {
    speakingQueue.length = 0;
    if (currentPlayer && typeof currentPlayer.kill === 'function') {
        try { currentPlayer.kill(); } catch { /* ignore */ }
        currentPlayer = null;
    }
    isSpeaking = false;
}

export function speak(text, speak_model) {
    const model = speak_model || 'system';

    const item = { text, model, audioData: null, audioPath: null, ready: null };

    if (model === 'system') {
        // no preprocessing needed
        item.ready = Promise.resolve();
    } else if (isEdgeModel(model)) {
        const voice = edgeVoiceFor(model);
        item.ready = generateEdgeAudio(text, voice)
            .then(p => { item.audioPath = p; })
            .catch(err => { item.error = err; });
    } else if (isSileroModel(model)) {
        const speaker = sileroSpeakerFor(model);
        item.ready = sileroSynthesize(text, speaker)
            .then(p => { item.audioPath = p; })
            .catch(err => { item.error = err; });
    } else {
    item.ready = fetchRemoteAudio(text, model)
        .then(data => { item.audioData = data; })
        .catch(err => { item.error = err; });
    }

    speakingQueue.push(item);
    if (!isSpeaking) processQueue();
}

function isEdgeModel(model) {
    return typeof model === 'string' && model === 'edge' || (typeof model === 'string' && model.startsWith('edge/'));
}

function edgeVoiceFor(model) {
    return typeof model === 'string' && model.includes('/') ? model.split('/')[1] : 'ru-RU-DmitryNeural';
}

function isSileroModel(model) {
    return typeof model === 'string' && (model === 'silero' || model.startsWith('silero/'));
}

function sileroSpeakerFor(model) {
    return typeof model === 'string' && model.includes('/') ? model.split('/')[1] : 'aidar';
}

function ensureSileroProc() {
    if (!sileroProc || sileroProc.exitCode !== null || !sileroProc.stdin.writable) {
        const scriptPath = fileURLToPath(new URL('../../voice/tts_silero.py', import.meta.url));
        sileroProc = spawn(process.env.SILERO_PYTHON || 'python', ['-X', 'utf8', scriptPath], {
            stdio: ['pipe', 'pipe', 'ignore'],
            windowsHide: true
        });
        sileroProc.on('exit', () => { sileroProc = null; });
    }
    return sileroProc;
}

// Silero TTS via persistent python worker (voice/tts_silero.py): JSON lines in, wav files out
export function sileroSynthesize(text, speaker) {
    const run = () => new Promise((resolve, reject) => {
        let settled = false;
        const done = (fn, arg) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            rl.close();
            fn(arg);
        };
        const proc = ensureSileroProc();
        const out = path.join(os.tmpdir(), `silero_${Date.now()}_${sileroSeq++}.wav`);
        const rl = createInterface({ input: proc.stdout });
        const timer = setTimeout(() => done(reject, new Error('silero tts timeout')), 60000);
        proc.once('exit', code => done(reject, new Error('tts python exited ' + code)));
        rl.on('line', line => {
            line = line.trim();
            if (!line.startsWith('OK') && !line.startsWith('ERR')) return; // skip worker noise
            if (line.startsWith('OK')) done(resolve, out);
            else done(reject, new Error(line.slice(0, 1200)));
        });
        proc.stdin.write(JSON.stringify({ text, speaker, out }) + '\n');
    });
    // serialize requests: the worker answers strictly in FIFO order
    const p = sileroChain.then(run, run);
    sileroChain = p.catch(() => {});
    return p.then(wavPath => {
        sendTtsToRelay(wavPath);
        return wavPath;
    });
}

function sendTtsToRelay(wavPath) {
    const url = process.env.RELAY_URL || 'http://127.0.0.1:55917';
    fs.readFile(wavPath).then(buf => {
        const req = http.request(url + '/tts_output', {
            method: 'POST',
            headers: { 'Content-Type': 'audio/wav' }
        }, () => {});
        req.on('error', () => {});
        req.write(buf);
        req.end();
    }).catch(() => {});
}

function findFfplay() {
    if (process.env.FFPLAY_BIN) return process.env.FFPLAY_BIN;
    if (process.platform !== 'win32') return 'ffplay';
    const wg = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Packages');
    try {
        for (const entry of readdirSync(wg, { withFileTypes: true })) {
            if (!/^Gyan\.FFmpeg/.test(entry.name)) continue;
            const pkg = path.join(wg, entry.name);
            for (const sub of readdirSync(pkg, { withFileTypes: true })) {
                if (!sub.isDirectory()) continue;
                const bin = path.join(pkg, sub.name, 'bin', 'ffplay.exe');
                if (existsSync(bin)) return bin;
            }
        }
    } catch { /* fall through to 'ffplay' */ }
    return 'ffplay';
}

function generateEdgeAudio(text, voice) {
    return new Promise((resolve, reject) => {
        const tmpPath = path.join(os.tmpdir(), `edge_tts_${Date.now()}.mp3`);
        execFile(process.env.EDGE_TTS_PYTHON || 'python', ['-m', 'edge_tts', '--voice', voice, '--text', text, '--write-media', tmpPath], { timeout: 30000 }, err => {
            if (err) { reject(err); return; }
            resolve(tmpPath);
        });
    });
}

async function fetchRemoteAudio(txt, model) {
    function getModelUrl(prov) {
        if (prov === 'openai') return gptTTSConfig.baseUrl;
        if (prov === 'google') return geminiTTSConfig.baseUrl;
        return 'https://api.openai.com/v1';
    }

    let prov, mdl, voice, url;
    if (typeof model === 'string') {
        [prov, mdl, voice] = model.split('/');
        url = getModelUrl(prov);
    } else {
        prov = model.api;
        mdl = model.model;
        voice = model.voice;
        url = model.url || getModelUrl(prov);
    }

    if (prov === 'openai') {
        return gptTTSConfig.sendAudioRequest(txt, mdl, voice, url);
    } else if (prov === 'google') {
        return geminiTTSConfig.sendAudioRequest(txt, mdl, voice, url);
    }
    else {
        throw new Error(`TTS Provider ${prov} is not supported.`);
    }
}

async function processQueue() {
    isSpeaking = true;
    if (speakingQueue.length === 0) {
        isSpeaking = false;
        return;
    }
    const item = speakingQueue.shift();
    const { text: txt, model, audioData } = item;
    if (txt.trim() === '') {
        isSpeaking = false;
        processQueue();
        return;
    }

    const isWin = process.platform === 'win32';
    const isMac = process.platform === 'darwin';

    // wait for preprocessing if needed
    try {
        await item.ready;
        if (item.error) throw item.error;
    } catch (err) {
        console.error('[TTS] preprocess error', err);
        isSpeaking = false;
        processQueue();
        return;
    }

    if (model === 'system') {
        // system TTS
        const cmd = isWin
            ? `powershell -NoProfile -Command "Add-Type -AssemblyName System.Speech; \
            $s=New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.Rate=2; \
            $s.Speak('${txt.replace(/'/g,"''")}'); $s.Dispose()"`
            : isMac
            ? `say "${txt.replace(/"/g,'\\"')}"`
            : `espeak "${txt.replace(/"/g,'\\"')}"`;

        currentPlayer = exec(cmd, err => {
            if (err) console.error('TTS error', err);
            currentPlayer = null;
            isSpeaking = false;
            processQueue();
        });

    } 
    else if (isEdgeModel(model) || isSileroModel(model)) {
        // edge-tts / silero audio was generated in speak()
        const audioPath = item.audioPath;
        if (!audioPath) {
            console.error('[TTS] No audio ready');
            isSpeaking = false;
            processQueue();
            return;
        }
        const dbg = process.env.TTS_DEBUG === '1';
        const player = spawn(findFfplay(), ['-nodisp', '-autoexit', '-loglevel', dbg ? 'verbose' : 'quiet', audioPath], {
            stdio: ['ignore', 'ignore', dbg ? 'pipe' : 'ignore'], windowsHide: true
        });
        let errbuf = '';
        if (dbg) {
            player.stderr.on('data', d => { errbuf += d; if (errbuf.length > 8000) errbuf = errbuf.slice(-4000); });
        }
        currentPlayer = player;
        player.on('error', async (err) => {
            console.error('[TTS] ffplay error', err);
            try { await fs.unlink(audioPath); } catch {}
            currentPlayer = null;
            isSpeaking = false;
            processQueue();
        });
        player.on('exit', async (code) => {
            if (dbg) console.error('[TTS] ffplay exit code=' + code + '\n' + errbuf.slice(-3000));
            try { await fs.unlink(audioPath); } catch {}
            currentPlayer = null;
            isSpeaking = false;
            processQueue();
        });
    }
    else {
        // audioData was already fetched in speak()
        const audioData = item.audioData;

        if (!audioData) {
            console.error('[TTS] No audio data ready');
            isSpeaking = false;
            processQueue();
            return;
        }

        try {
            if (isWin) {
                const tmpPath = path.join(os.tmpdir(), `tts_${Date.now()}.mp3`);
                await fs.writeFile(tmpPath, Buffer.from(audioData, 'base64'));

                const player = spawn('ffplay', ['-nodisp', '-autoexit', '-loglevel', 'quiet', tmpPath], {
                    stdio: 'ignore', windowsHide: true
                });
                player.on('error', async (err) => {
                    console.error('[TTS] ffplay error', err);
                    try { await fs.unlink(tmpPath); } catch {}
                    isSpeaking = false;
                    processQueue();
                });
                player.on('exit', async () => {
                    try { await fs.unlink(tmpPath); } catch {}
                    isSpeaking = false;
                    processQueue();
                });

            } else {
                const player = spawn('ffplay', ['-nodisp','-autoexit','pipe:0'], {
                    stdio: ['pipe','ignore','ignore']
                });
                currentPlayer = player;
                player.stdin.write(Buffer.from(audioData, 'base64'));
                player.stdin.end();
                player.on('exit', () => {
                    currentPlayer = null;
                    isSpeaking = false;
                    processQueue();
                });
            }
        } catch (e) {
            console.error('[TTS] Audio error', e);
            isSpeaking = false;
            processQueue();
        }
    }
}
