import sys
import os
import json
import wave
import numpy as np
import torch

MODEL = os.environ.get('SILERO_MODEL', os.path.join(os.path.dirname(os.path.abspath(__file__)), 'models', 'v4_ru.pt'))
SAMPLE_RATE = int(os.environ.get('SILERO_SAMPLE_RATE', '24000'))

# v4_ru speaks Russian only: map latin letters/digraphs to cyrillic as a fallback
_LATIN = [('ph', 'ф'), ('ch', 'ч'), ('sh', 'ш'), ('th', 'т'), ('ck', 'к'), ('oo', 'у'),
          ('ee', 'и'), ('ck', 'к'), ('qu', 'кв'), ('gh', 'г'), ('wh', 'в'),
          ('a', 'а'), ('b', 'б'), ('c', 'к'), ('d', 'д'), ('e', 'е'), ('f', 'ф'),
          ('g', 'г'), ('h', 'х'), ('i', 'и'), ('j', 'дж'), ('k', 'к'), ('l', 'л'),
          ('m', 'м'), ('n', 'н'), ('o', 'о'), ('p', 'п'), ('q', 'к'), ('r', 'р'),
          ('s', 'с'), ('t', 'т'), ('u', 'у'), ('v', 'в'), ('w', 'в'), ('x', 'кс'),
          ('y', 'й'), ('z', 'з')]
_ALLOWED = set('абвгдеёжзийклмнопрстуфхцчшщъыьэюя0123456789- ,.!?;:+=%')

def make_speakable(text):
    t = text.lower()
    out = []
    i = 0
    while i < len(t):
        for src, dst in _LATIN:
            if t.startswith(src, i):
                out.append(dst)
                i += len(src)
                break
        else:
            out.append(t[i])
            i += 1
    cleaned = ''.join(out)
    cleaned = ''.join(ch if ch in _ALLOWED else (' ' if ch.isspace() or not ch.isalnum() else '') for ch in cleaned)
    return ' '.join(cleaned.split())

def synthesize(model, text, speaker):
    try:
        return model.apply_tts(text=text, speaker=speaker, sample_rate=SAMPLE_RATE), None
    except Exception:
        fallback = make_speakable(text)
        if not fallback.strip():
            raise
        return model.apply_tts(text=fallback, speaker=speaker, sample_rate=SAMPLE_RATE), fallback

def main():
    torch.set_num_threads(int(os.environ.get('SILERO_THREADS', '4')))
    model = torch.package.PackageImporter(MODEL).load_pickle('tts_models', 'model')
    try:
        model.to(torch.device('cpu'))
    except AttributeError:
        pass

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            text = (req.get('text') or '').strip()
            speaker = req.get('speaker', 'aidar')
            out = req.get('out')
            if not out:
                raise ValueError('no out path')
            if not text:
                raise ValueError('empty text')
            audio, used_fallback = synthesize(model, text, speaker)
            pcm = (audio.numpy() * 32767).clip(-32768, 32767).astype(np.int16)
            with wave.open(out, 'wb') as w:
                w.setnchannels(1)
                w.setsampwidth(2)
                w.setframerate(SAMPLE_RATE)
                w.writeframes(pcm.tobytes())
            print('OK' + (' FALLBACK' if used_fallback else ''), flush=True)
        except Exception:
            import traceback
            tb = traceback.format_exc().replace('\r', ' ').replace('\n', ' | ')
            print('ERR ' + tb[:900], flush=True)

if __name__ == '__main__':
    main()