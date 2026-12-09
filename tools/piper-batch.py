#!/usr/bin/env python3
"""Synthesise many short texts with one Piper voice (the model is loaded once). Used by tools/build-audio.mjs.

  <venv>/bin/python tools/piper-batch.py --model voice.onnx [--speaker N] [--length-scale 1.15] --out DIR < jobs.json

jobs.json is a list of {"id": "name", "text": "..."}; writes DIR/<id>.wav (mono 16-bit PCM). Prints one JSON line per clip.
"""
import argparse
import json
import sys
import wave

try:
    from piper_tts import PiperVoice, SynthesisConfig
except ImportError:  # older piper-tts
    from piper import PiperVoice, SynthesisConfig

ap = argparse.ArgumentParser()
ap.add_argument('--model', required=True)
ap.add_argument('--speaker', type=int, default=None)
ap.add_argument('--length-scale', type=float, default=None)
ap.add_argument('--noise-scale', type=float, default=None)
ap.add_argument('--noise-w', type=float, default=None)
ap.add_argument('--out', required=True)
a = ap.parse_args()

voice = PiperVoice.load(a.model)
cfg = SynthesisConfig(speaker_id=a.speaker, length_scale=a.length_scale, noise_scale=a.noise_scale, noise_w_scale=a.noise_w)
for job in json.load(sys.stdin):
    path = f"{a.out}/{job['id']}.wav"
    with wave.open(path, 'wb') as wf:
        voice.synthesize_wav(job['text'], wf, syn_config=cfg)
    print(json.dumps({'id': job['id'], 'wav': path}), flush=True)
