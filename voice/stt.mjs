import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { VoiceClient } from './client.mjs';

// ---------------------------------------------------------------------------
// Configuration (env vars or --args)
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);
const getArg = (name, def) => {
    const i = args.indexOf(name);
    return i !== -1 && args[i + 1] !== undefined ? args[i + 1] : def;
};
const getBool = (name, def) => {
    const v = getArg(name, null);
    if (v === null) return def;
    return v === 'true' || v === '1' || v === 'yes';
};

const CFG = {
    server:      getArg('--server', process.env.MIND_SERVER || 'http://localhost:8080'),
    bot:         getArg('--bot', process.env.VOICE_BOT || 'oscar'),
    player:      getArg('--from', process.env.VOICE_PLAYER || 'Zagbor'),
    engine:      getArg('--engine', process.env.STT_ENGINE || 'local'),   // openai | local | cli
    cliBin:      process.env.WHISPER_BIN || 'whisper',
    pythonBin:   process.env.STT_PYTHON || 'python',
    model:       process.env.STT_WHISPER_MODEL || 'base',                  // faster-whisper model size
    device:      process.env.STT_DEVICE || 'cpu',                          // cpu | cuda | auto
    language:    process.env.STT_LANGUAGE || 'en',
    micDevice:   process.env.MIC_DEVICE || null,
    ffmpegBin:   process.env.FFMPEG_BIN || 'ffmpeg',
    micCmd:      process.env.MIC_CMD || null,                              // full capture cmd override
    speechRms:   parseFloat(process.env.STT_SPEECH_RMS || '0.02'),         // RMS threshold to start speech
    silenceMs:   parseInt(process.env.STT_SILENCE_MS || '700', 10),        // silence to end an utterance
    maxRecordMs: parseInt(process.env.STT_MAX_RECORD_MS || '15000', 10),   // hard cap per utterance
    chunkMs:     parseInt(process.env.STT_CHUNK_MS || '100', 10),
    pcmFile:     getArg('--pcm-file', null),                               // debug: feed raw s16le 16k PCM from file instead of mic
    debug:       getBool('--debug', !!process.env.DEBUG),
};

// Wake word: always listen, but only forward to the bot when the wake word is spoken.
// Configure with WAKE_WORD (comma-separated aliases), disable with --wake false.
const WAKE_WORDS = (process.env.WAKE_WORD || 'оскар,oscar,оскара,оскару,оска,аскар,аска,оскарь,оскари,оська,оскарик,оскарчик,oskar')
    .split(',').map(w => w.trim().toLowerCase()).filter(Boolean);
const WAKE_ENABLED = getBool('--wake', true);
const REPEAT_MARKER = '__ANDY_PLEASE_REPEAT__'; // sent to the bot when the wake word had no command behind it

// True when the wake word frames the phrase (start and/or end) as a whole word.
// This mirrors stripWakeWords() so we never forward a phrase that wouldn't be stripped.
function hasWakeWord(text) {
    const lower = text.toLowerCase();
    for (const w of WAKE_WORDS) {
        const p = w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').split('').join('[- ]?');
        const leadRe = new RegExp(`^[\\s,;:!?.\\-–]*${p}(?![а-яёa-z])`, 'i');
        const trailRe = new RegExp(`(?<![а-яёa-z])${p}[\\s,;:!?.\\-–]*$`, 'i');
        if (leadRe.test(lower) || trailRe.test(lower)) return true;
    }
    return false;
}

// Remove the wake word only when it FRAMES the phrase (start and/or end), so the
// meaning of what the player said is preserved. Middle occurrences are kept.
function stripWakeWords(text) {
    let t = text;
    for (;;) {
        const before = t;
        for (const w of WAKE_WORDS) {
            const p = w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').split('').join('[- ]?');
            t = t.replace(new RegExp(`(?<![A-Za-zА-Яа-яЁё])${p}[\\s,;:!?.\\-–]*$`, 'i'), ' ').trim();
            t = t.replace(new RegExp(`^[\\s,;:!?.\\-–]*${p}(?![A-Za-zА-Яа-яЁё])`, 'i'), ' ').trim();
        }
        if (t === before) break;
    }
    // clean any punctuation residue left at the edges
    t = t.replace(/^[\s,;:!?.\-–]+/, '').replace(/[\s,;:!?.\-–]+$/, '').trim();
    return t;
}

const SAMPLE_RATE = 16000;
const CHUNK_SIZE = Math.floor(SAMPLE_RATE * (CFG.chunkMs / 1000)) * 2; // bytes per frame

// ---------------------------------------------------------------------------
// Mic capture: raw s16le mono 16k stream on stdout
// ---------------------------------------------------------------------------

function deviceCandidates() {
    if (CFG.micDevice) return [CFG.micDevice];
    if (process.platform === 'win32') {
        try {
            // ffmpeg writes the device list to stderr, and exits non-zero with the dummy input
            const res = spawnSync(CFG.ffmpegBin, ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'], { encoding: 'utf8', timeout: 15000, windowsHide: true });
            const stderr = res.stderr || '';
            const names = [...stderr.matchAll(/"([^"]+)"\s*\(audio\)/g)].map(m => m[1]);
            if (names.length > 0) return names;
            if (CFG.debug) console.error('[voice] no audio devices found in ffmpeg list');
        } catch (e) {
            if (CFG.debug) console.error('[voice] dshow device detection failed:', e.message);
        }
        return ['Microphone', 'Default'];
    }
    if (process.platform === 'darwin') return [':default', 'default'];
    return ['default'];
}

function captureCommand(device) {
    if (CFG.micCmd) return CFG.micCmd;
    if (process.platform === 'win32') {
        return `${CFG.ffmpegBin} -loglevel error -f dshow -i audio="${device}" -ac 1 -ar ${SAMPLE_RATE} -f s16le pipe:1`;
    }
    if (process.platform === 'darwin') {
        return `${CFG.ffmpegBin} -loglevel error -f avfoundation -i "${device}" -ac 1 -ar ${SAMPLE_RATE} -f s16le pipe:1`;
    }
    return `arecord -q -f S16_LE -r ${SAMPLE_RATE} -c 1 -t raw`;
}

async function startCapture() {
    if (CFG.pcmFile) {
        const { Readable } = await import('stream');
        const data = fs.readFileSync(CFG.pcmFile);
        const stream = new Readable({ read() {} });
        let offset = 0;
        const timer = setInterval(() => {
            if (offset >= data.length) { clearInterval(timer); stream.push(null); return; }
            stream.push(data.subarray(offset, offset + CHUNK_SIZE));
            offset += CHUNK_SIZE;
        }, CFG.chunkMs);
        console.log(`[voice] feeding PCM file (paced, real-time): ${CFG.pcmFile}`);
        return { stdout: stream, kill: () => { clearInterval(timer); stream.destroy(); } };
    }
    const devices = deviceCandidates();
    for (const device of devices) {
        const cmd = captureCommand(device);
        if (CFG.debug) console.log(`[voice] trying capture: ${cmd}`);
        try {
            const child = spawn(cmd, { shell: process.platform === 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
            let errBuf = '';
            child.stderr.on('data', d => { errBuf += String(d); });

            const ok = await new Promise(resolve => setTimeout(() => resolve(child.exitCode === null), 1500));
            if (ok) {
                console.log(`[voice] capture started: ${cmd}`);
                return child;
            }
            if (CFG.debug) console.error(`[voice] capture failed for device "${device}":`, errBuf.split('\n')[0]);
            child.kill();
        } catch (e) {
            if (CFG.debug) console.error(`[voice] spawn error for "${device}":`, e.message);
        }
    }
    console.error('[voice] could not start any capture device. Check MIC_CMD / MIC_DEVICE / ffmpeg install.');
    process.exit(1);
}

// ---------------------------------------------------------------------------
// VAD (voice activity detection) on raw PCM
// ---------------------------------------------------------------------------

function rms(buf) {
    let sum = 0;
    const n = buf.length >> 1;
    if (n === 0) return 0;
    for (let i = 0; i < buf.length; i += 2) {
        const s = buf.readInt16LE(i) / 32768;
        sum += s * s;
    }
    return Math.sqrt(sum / n);
}

function encodeWav(samples) {
    const buf = Buffer.alloc(44 + samples.length * 2);
    buf.write('RIFF', 0);
    buf.writeUInt32LE(36 + samples.length * 2, 4);
    buf.write('WAVE', 8);
    buf.write('fmt ', 12);
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(1, 20);
    buf.writeUInt16LE(1, 22);
    buf.writeUInt32LE(SAMPLE_RATE, 24);
    buf.writeUInt32LE(SAMPLE_RATE * 2, 28);
    buf.writeUInt16LE(2, 32);
    buf.writeUInt16LE(16, 34);
    buf.write('data', 36);
    buf.writeUInt32LE(samples.length * 2, 40);
    for (let i = 0; i < samples.length; i++) buf.writeInt16LE(samples[i], 44 + i * 2);
    return buf;
}

// ---------------------------------------------------------------------------
// Transcription engines
// ---------------------------------------------------------------------------

async function transcribe(wavBuffer) {
    if (CFG.engine === 'openai') {
        const OpenAIApi = (await import('openai')).default;
        const key = process.env.OPENAI_API_KEY;
        if (!key) throw new Error('OPENAI_API_KEY is not set (needed for engine=openai)');
        const openai = new OpenAIApi({ apiKey: key });

        const tmpPath = path.join(os.tmpdir(), `mindcraft_stt_${Date.now()}.wav`);
        fs.writeFileSync(tmpPath, wavBuffer);
        try {
            const resp = await openai.audio.transcriptions.create({
                model: 'whisper-1',
                file: fs.createReadStream(tmpPath),
                language: CFG.language,
            });
            return (resp.text || '').trim();
        } finally {
            fs.unlinkSync(tmpPath);
        }
    }

    // engine=local: faster-whisper via voice/stt_local.py
    if (CFG.engine === 'local') {
        const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'stt_local.py');
        const tmpPath = path.join(os.tmpdir(), `mindcraft_stt_${Date.now()}.wav`);
        fs.writeFileSync(tmpPath, wavBuffer);
        const pyArgs = [script, '--file', tmpPath];
        if (CFG.model) pyArgs.push('--model', CFG.model);
        if (CFG.device) pyArgs.push('--device', CFG.device);
        if (CFG.language) pyArgs.push('--language', CFG.language);
        try {
            const out = await new Promise((resolve, reject) => {
                const p = spawn(CFG.pythonBin, pyArgs, { shell: process.platform === 'win32' });
                let outBuf = '';
                p.stdout.on('data', d => outBuf += String(d));
                p.stderr.on('data', d => { if (CFG.debug) process.stderr.write(String(d)); });
                p.on('close', code => code === 0 ? resolve(outBuf) : reject(new Error(`stt_local.py exited with code ${code}`)));
            });
            return out.trim();
        } finally {
            fs.unlinkSync(tmpPath);
        }
    }

    // engine=cli: whisper.cpp / openai/whisper / faster-whisper CLI
    const tmpPath = path.join(os.tmpdir(), `mindcraft_stt_${Date.now()}.wav`);
    fs.writeFileSync(tmpPath, wavBuffer);
    try {
        const out = await new Promise((resolve, reject) => {
            const p = spawn(CFG.cliBin, ['-f', tmpPath, '--output_format', 'txt', '--output_dir', os.tmpdir()], { shell: process.platform === 'win32' });
            let outBuf = '';
            p.stdout.on('data', d => outBuf += String(d));
            p.stderr.on('data', d => { if (CFG.debug) process.stderr.write(String(d)); });
            p.on('close', code => code === 0 ? resolve(outBuf) : reject(new Error(`whisper exited with code ${code}`)));
        });
        const txtPath = tmpPath.replace(/\.\w+$/, '.txt');
        try {
            return fs.readFileSync(txtPath, 'utf8').trim();
        } catch {
            return out.trim();
        }
    } finally {
        fs.unlinkSync(tmpPath);
    }
}

// ---------------------------------------------------------------------------
// Main loop
// ---------------------------------------------------------------------------

const client = new VoiceClient(CFG.server, CFG.bot, CFG.player);
await client.connect().catch(err => {
    console.error('[voice] cannot reach mindserver. Is `node main.js` running?', err.message);
    process.exit(1);
});

const capture = await startCapture();

let collecting = false;
let samples = [];
let lastSpeechAt = 0;
let windowStart = 0;
let chunkBuf = Buffer.alloc(0);
let frameCount = 0;

capture.stdout.on('data', async (chunk) => {
    chunkBuf = chunkBuf.length ? Buffer.concat([chunkBuf, chunk]) : chunk;

    while (chunkBuf.length >= CHUNK_SIZE) {
        const frame = chunkBuf.subarray(0, CHUNK_SIZE);
        chunkBuf = chunkBuf.subarray(CHUNK_SIZE);
        handleFrame(frame);
    }
});

if (CFG.pcmFile) {
    capture.stdout.on('end', () => {
        if (CFG.debug) console.log('[voice] pcm file ended');
        setTimeout(() => process.exit(0), 4000);
    });
}

function handleFrame(frame) {
    const energy = rms(frame);
    const now = Date.now();

    frameCount++;
    if (CFG.debug && frameCount % 50 === 0) {
        console.log(`[voice] energy=${energy.toFixed(4)} collecting=${collecting}`);
    }

    if (!collecting && energy > CFG.speechRms) {
        collecting = true;
        samples = [];
        windowStart = now;
        lastSpeechAt = now;
        client.sendStatus('listening');
        if (CFG.debug) console.log('[voice] speech start');
    }

    if (collecting) {
        for (let i = 0; i < frame.length; i += 2) samples.push(frame.readInt16LE(i));
        if (energy > CFG.speechRms) lastSpeechAt = now;

        const silentFor = now - lastSpeechAt;
        const tooLong = now - windowStart > CFG.maxRecordMs;
        if (silentFor > CFG.silenceMs || tooLong) {
            finalizeUtterance(tooLong);
        }
    }
}

async function finalizeUtterance(forced) {
    collecting = false;
    const utterance = samples;
    samples = [];

    if (utterance.length < SAMPLE_RATE * 0.3) {
        if (CFG.debug) console.log('[voice] utterance too short, skipping');
        return;
    }

    const wav = encodeWav(utterance);
    if (CFG.debug) console.log(`[voice] utterance ${(utterance.length / SAMPLE_RATE).toFixed(1)}s${forced ? ' (max length)' : ''}, transcribing...`);
    client.sendStatus('transcribing');

    try {
        const text = await transcribe(wav);
        if (!text || text.length === 0) {
            if (CFG.debug) console.log('[voice] empty transcript');
            client.sendStatus('idle');
            return;
        }

        let finalText = text;
        if (WAKE_ENABLED) {
            const hit = hasWakeWord(text);
            if (!hit) {
                if (CFG.debug) console.log(`[voice] no wake word ("${WAKE_WORDS.join('", "')}") in: ${text}`);
                client.sendStatus('not_addressed');
                setTimeout(() => client.sendStatus('idle'), 2500);
                return;
            }
            console.log(`[voice] wake word detected: ${text}`);
            finalText = stripWakeWords(text);
            if (!finalText || finalText.length === 0) {
                // the wake word was spoken with no command behind it - ask the bot to repeat
                console.log('[voice] wake word only, no command -> asking bot to repeat');
                client.sendStatus('heard');
                await new Promise(r => setTimeout(r, 700));
                client.sendText(REPEAT_MARKER);
                setTimeout(() => client.sendStatus('idle'), 60000);
                return;
            }
            console.log(`[voice] forwarding: ${finalText}`);
        }

        client.sendStatus('heard');
        await new Promise(r => setTimeout(r, 900));
        client.sendText(finalText);
        // leave the actionbar to the agent: it shows 'thinking' then 'idle'.
        // safety timeout in case the message never reaches the agent.
        setTimeout(() => client.sendStatus('idle'), 60000);
    } catch (err) {
        console.error('[voice] transcription failed:', err.message);
        client.sendStatus('idle');
    }
}

const shutdown = () => { capture.kill(); client.disconnect(); process.exit(0); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

console.log(`[voice] listening on mic -> bot "${CFG.bot}" (as ${CFG.player}) | engine=${CFG.engine} | server=${CFG.server}`);
if (WAKE_ENABLED) {
    console.log(`[voice] wake mode ON: always listening, forwarding only when you say "${WAKE_WORDS.join('", "')}" then your command.`);
} else {
    console.log('[voice] speak to the microphone. Press Ctrl+C to stop.');
}