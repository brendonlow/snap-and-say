# Snap & Say

A kids' language game: photograph something, hear its word in Cantonese, Mandarin, English, Vietnamese, Nepali and five other languages, say it back, and collect stickers.

**Play:** https://brendonlow.github.io/snap-and-say/ (runs in the phone's browser; photos and progress stay on the phone. Say it uses the phone's built-in speech recognition, so speech may go to Apple or Google to be recognised).

The published site is the static build (`node tools/build-static.mjs` writes `dist/`, which is pushed to the `gh-pages` branch). The rest of this README covers the optional Node server mode.

---
# Snap & Say server

Node server for the Snap & Say kids' language game. It serves the phone client from `public/`, stores per-child
profiles and album photos under `data/store/`, and recognises what a phone photo shows with a locally run
zero-shot image model (SigLIP via `@huggingface/transformers`, onnxruntime-node). In this server mode no photo leaves the Mac; see Privacy below.

## Start

    ./start-snap-and-say.command      # or: npm install && npm start

Binds `127.0.0.1:8211` (`PORT` overrides; `STORE_DIR`, `VOCAB_PATH`, `MODEL`, `DTYPE`, `GRADER_MODEL`, `GRADER_DTYPE` ("enc/dec", e.g. `fp32/q4f16`), `SPEECH=off` also honoured). The model loads in
the background: `/api/health` reports `ready:false` and `/api/recognise` answers 503 until it is up. First run downloads
the model into `.models/` (about 210 MB); text embeddings for the vocab are cached there too.

## Languages

Ten: Cantonese (`yue`), Mandarin (`zh`), English (`en`), Spanish (`es`), French (`fr`), Japanese (`ja`), Korean (`ko`), Italian (`it`),
Vietnamese (`vi`, vi-VN) and Nepali (`ne`, ne-NP). Translations live in `data/vocab.json`; `node tools/merge-lang.mjs <lang.json>` adds a
language from a standalone file and `node tools/check-vocab.mjs` validates the result. Vietnamese is graded by syllable with its tones
(right letters in the wrong tone earn 2 stars; classifier forms such as "con chó" count). Nepali is compared in Devanagari with the usual
spelling variants folded (ि/ी, ु/ू, ँ/ं), and shows its romanisation under the word.

On Apple devices (iPhone, iPad) there is no Nepali speech recognition, so in phone-only mode a Nepali child gets the listen, record and
hear-yourself turn with no stars and no error screen (Chrome on Android grades Nepali normally). A device that reports
`language-not-supported` for a language is remembered for that language only (`snapsay.noRecog.<bcp47>`); other languages keep their stars.

## API

Exact endpoints and the vocab schema: `../.context/snap-and-say-contract.md`. Notes where the contract was silent:
posting stars for a word with no find yet creates the find (count 1); `POST .../finds/:wordId` increments `count` and
replaces the saved photo when a body is sent; profile create returns 201; a bad/non-JPEG body is 400, oversized is 413.

## Tests and benchmark

    npm test                                  # node:test, temp store dir, one real recognise call
    node test/fetch-photos.mjs --words 90     # download candidate photos (Wikimedia Commons) into test/photos/
    node test/bench.mjs                       # benchmark all candidate image models
    node test/speech-bench.mjs                # print the speech-grading table (add --run to run missing candidates)

`test/photos/` is gitignored. `manifest.json` there maps each kept photo to its word/colour id and source URL;
`candidates*.json` list everything downloaded. Photos not in the manifest were reviewed by eye and rejected (off-vocab,
art, portraits, landscapes). The bench uses them as a "junk" set: a confident answer on junk counts as a false alarm.

## Benchmark (316-word vocab, 108 word photos over 80 words and all 15 categories, 13 colour photos, Apple silicon)

| model | dtype | top-1 | top-3 | colour top-1/top-2 | median ms | p95 ms | size MB | best confident: scale/score/margin | coverage | precision | junk confident |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Xenova/clip-vit-base-patch32 | fp32 | 89.8% | 99.1% | 100.0% / 100.0% | 24 | 38 | 606 | 75/0.45/0.35 | 75.9% | 96.3% | 24.1% |
| Xenova/clip-vit-base-patch32 | q8 | 88.9% | 96.3% | 100.0% / 100.0% | 22 | 35 | 154 | 75/0.45/0.35 | 68.5% | 97.3% | 24.1% |
| Xenova/clip-vit-base-patch16 | fp32 | 91.7% | 99.1% | 100.0% / 100.0% | 40 | 75 | 599 | 75/0.55/0.45 | 68.5% | 100.0% | 23.6% |
| Xenova/clip-vit-base-patch16 | q8 | 90.7% | 98.1% | 100.0% / 100.0% | 45 | 66 | 152 | 50/0.2/0 | 69.4% | 97.3% | 20.7% |
| Xenova/siglip-base-patch16-224 | fp32 | 94.4% | 100.0% | 84.6% / 100.0% | 46 | 65 | 813 | 50/0.25/0.05 | 77.8% | 97.6% | 24.7% |
| Xenova/siglip-base-patch16-224 | q8 | 95.4% | 100.0% | 84.6% / 100.0% | 47 | 64 | 211 | 75/0.6/0.3 | 75.0% | 98.8% | 24.7% |
| Xenova/mobileclip_s2 | fp32 | 95.4% | 99.1% | 100.0% / 100.0% | 51 | 79 | 397 | 50/0.65/0.4 | 82.4% | 97.8% | 23.6% |
| Xenova/mobileclip_s2 | q8 | 0.9% | 1.9% | 0.0% / 0.0% | 134 | 185 | 101 | none | - | - | - |

Median/p95 are warm per-image milliseconds (decode + embed + score). Size is text + vision ONNX on disk.
"best confident" is the sweep of softmax scale x min score x min margin giving the most coverage of clean photos with
precision >= 90% and <= 25% junk false alarms. The clean photos were chosen for clear subjects, so expect lower
accuracy on real cluttered phone snaps; treat these as upper bounds. Confidence precision is on 80 to 90 photos, so
differences of one or two photos are noise. `mobileclip_s2` q8 is broken (quantisation), unusable.

## Chosen model

`Xenova/siglip-base-patch16-224`, dtype `q8`: top-1 95.4%, top-3 100%, colour top-1/top-2 84.6% / 100%, 47 ms warm
median, 211 MB. It tied with SigLIP fp32 on top-3; the smaller model wins ties. Confident rule (in `server/recogniser.mjs`,
`MODELS`): softmax scale 75, `minScore` 0.6, `minMargin` 0.3, giving 75.0% of clean photos marked confident at 98.8%
precision (24.7% of junk photos marked confident). Word prompts use the templates `a photo of a {x}` and
`a close-up photo of a {x}` averaged per word (adding `a toy {x}` was no better). SigLIP has no learned softmax
temperature in the split ONNX export, so the scale is the benchmarked constant above.

## On-device recogniser (no server, for GitHub Pages)

`public/js/ondevice/recogniser.js` runs a small vision model in the browser (ONNX Runtime Web, single-threaded WASM, in
a Web Worker) and returns exactly the `/api/recognise` shape. The text side is precomputed on the Mac, so the phone
downloads and runs only the VISION encoder.

    import { init, recognise, status } from './js/ondevice/recogniser.js';
    await init({ onProgress: ({ loaded, total, stage }) => {} });   // safe to call twice
    const { guesses, confident, colours, ms } = await recognise(jpegBlob);
    status();                                                        // { ready, backend: 'wasm', model, inWorker, ... }

Everything loads by URL relative to the module (`new URL(..., import.meta.url)`), so any sub-path works; no CDN, no
Hugging Face at runtime, no cross-origin isolation. The model and wasm bytes are also kept in the Cache API
(`fetchcache.js`), so a second visit works offline; `assetUrls()` lists the JS/wasm/model URLs a service worker should
precache (the JS modules themselves come from the HTTP/service-worker cache). Photos are decoded and resized in the
worker (`createImageBitmap` + `OffscreenCanvas`) with a main-thread canvas fallback; the worker falls back to the main
thread if module workers are missing.

Layout: `public/js/ondevice/` (module, worker, engine, preprocess, fetchcache), `public/model/` (`embeddings.bin`,
`embeddings.json`, `vision_mobileclip_s0_fp16.onnx`, `preprocessor_config.json`), `public/vendor/` (see its README),
`public/dev/ondevice-test.html` (pick a photo, see guesses/timings; `window.ondeviceTest` is the bench hook).

Rebuild the model folder (needs the text model in `.models/`, downloaded on first run):

    node tools/build-embeddings.mjs      # embeddings.bin/json (L2-normalised word rows then colour rows) + copies the vision .onnx as vision_<model>_<dtype>.onnx
    node ../.context/ondevice-bench.mjs [--junk] [--offline] [--cand "Xenova/mobileclip_s1:fp16,..."]   # headless Chrome benchmark

### Chosen model: `Xenova/mobileclip_s0`, vision fp16 (22.9 MB), ORT `graphOptimizationLevel: 'basic'`

Chosen for memory (see "Memory" below). Through `recogniser.js` in headless Chrome 159 (Apple silicon, static server under
`/pages/snap-and-say/`, single-threaded WASM, 121 photos): top-1 91.7%, top-3 99.1% (108 word photos), colour top-1/top-2
100% / 100%, median 144 ms per photo (decode + inference + scoring), p95 ~175 ms, cold start 0.4 s from a local server,
peak renderer RSS about 430 MB in that isolated bench. Total added to `public/`: model 22.9 MB + vendor 14.3 MB (was 43.9 + 14.3).
The previous choice was MobileCLIP-S1 fp16 (43.2 MB, top-1 96.3%, same top-3, 280 ms, 635 MB): S1 cannot get under about
500 MB however it is tuned, S0 loses 4.6 points of top-1 and keeps top-3 (the "Not right?" picker shows the top guesses).

Confident rule (calibrated for S0 on the APP path with `--junk`; softmax scale 50, `minScore` 0.5, `minMargin` 0.35): the bench
now reports the path a child's snap takes by default (the same photos through the app's own `fileToImage` + `capture()`, 640 px
longest side, JPEG 0.8, then the recogniser; `public/dev/ondevice-test.html` hook `runAppUrl`) next to raw files:

| path (121 photos, 108 words) | top-1 | top-3 | confident coverage | precision | junk confident |
|---|---|---|---|---|---|
| S0, app path (shipped thresholds) | 92.6% | 99.1% | 81.5% (88) | 97.7% | 24.7% |
| S0, raw files | 91.7% | 99.1% | 82.4% (89) | 97.8% | 25.3% |
| S1 fp16, app path (old 0.6 / 0.5 thresholds) | 95.4% | 99.1% | 85.2% (92) | 98.9% | 27.0% |
| S1 fp16, app path, best under the 25% junk budget (0.65 / 0.4) | 95.4% | 99.1% | 80.6% (87) | 98.9% | 21.8% |

Downscaling to 640 px does not hurt S0 (it is marginally better). Thresholds were swept on the test set itself, so expect
lower coverage and precision on real snaps.

**Incident (build c027c1e86d62): every snap came back "unsure".** Cause: the published `embeddings.bin` was still the S1 text
embeddings. S0 and S1 both have 512 dims and 327 rows, so the file is the same 669,696 bytes, and whatever copied the
build to GitHub Pages skipped it (size/mtime comparison). S0 image vectors against S1 word vectors give near-random guesses
(cow -> broom, banana -> worm), so nothing was ever confident while the benchmark, which uses the local file, looked fine.
Reproduced by putting the S1 bin into `dist/`. Now `embeddings.json` carries `bin.sha256`; `tools/build-static.mjs` refuses to
build when the bin or the model file does not match it, and the browser re-checks the downloaded bin (cache dropped, one retry
past the caches, then the retry card) instead of silently scoring garbage. Publish with a checksum-based copy (git add, or
`rsync -c`), never size/mtime. The smoke and e2e tests now assert the top guess is right and most snaps are confident.

### Candidates (measured with ORT `graphOptimizationLevel: 'all'`, before the memory work; 121 photos, WASM, single thread, desktop Chrome; machine shared with other jobs, +-10% timing noise)

| model | vision dtype | MB | top-1 | top-3 | colour 1 / 2 | median ms | p95 ms | cold s | peak RSS MB |
|---|---|---|---|---|---|---|---|---|---|
| mobileclip_s0 | fp32 | 45.5 | 91.7% | 99.1% | 100% / 100% | 146 | 158 | 0.6 | 461 |
| **mobileclip_s0 (shipped)** | **fp16** | **22.9** | **91.7%** | **99.1%** | 100% / 100% | 155 | 166 | 0.5 | 492 |
| mobileclip_s0 | q8 | 11.8 | 0.9% | 0.9% | 7.7% / 23.1% | 171 | 177 | 0.5 | 408 |
| mobileclip_s1 (previous choice) | fp16 | 43.2 | 96.3% | 99.1% | 100% / 100% | 280 | 305 | 0.8 | 634 |
| mobileclip_s1 | fp32 | 86.0 | 96.3% | 99.1% | 100% / 100% | 259 | 276 | 0.9 | 627 |
| mobileclip_s1 | q8 | 22.4 | 0.0% | 0.0% | 23.1% / 30.8% | 304 | 308 | 0.6 | 452 |
| mobileclip_s2 | fp32 | 143.0 | 96.3% | 99.1% | 100% / 100% | 438 | 453 | 1.3 | 869 |
| mobileclip_s2 | fp16 | 71.7 | 96.3% | 99.1% | 100% / 100% | 430 | 454 | 1.2 | 801 |
| mobileclip_s2 | q8 / uint8 | 36.7 | 0.0% | 0.9% | 0.0% / 0.0% | 466 | 474 | 0.8 | 494 |
| clip-vit-base-patch32 | q8 | 89.1 | 88.9% | 95.4% | 100% / 100% | 180 | 187 | 0.6 | 707 |
| clip-vit-base-patch32 | q4 | 63.6 | 88.9% | 97.2% | 100% / 100% | 262 | 271 | 0.5 | 529 |
| clip-vit-base-patch16 | q8 | 87.5 | 91.7% | 96.3% | 100% / 100% | 684 | 696 | 1.1 | 699 |
| siglip-base-patch16-224 (Mac model) | q8 | 99.5 (over limit) | 97.2% | 100.0% | 100% / 100% | 690 | 703 | 1.1 | 746 |
| siglip-base-patch16-224 | q4 | 63.3 | 96.3% | 100.0% | 100% / 100% | 778 | 804 | 1.1 | 529 |
| siglip-base-patch16-224 | bnb4 | 57.5 | 97.2% | 99.1% | 100% / 100% | 721 | 740 | 1.0 | 505 |
| siglip-base-patch16-224 | q4f16 | 54.6 | 96.3% | 100.0% | 100% / 100% | 778 | 798 | 1.2 | 596 |
| siglip2-base-patch16-224 (onnx-community) | q4f16 | 54.6 | 96.3% | 99.1% | 100% / 100% | 774 | 788 | 1.2 | 595 |

### Memory (why S0, and what each fix did)

`node ../.context/memory-bench.mjs` (repo `.context/`): one continuous session of 15 different snaps in a fresh headless Chrome 159
profile, photos shrunk to 640 px like `camera.js` does, renderer RSS from `ps`, WASM memory = size of every
`WebAssembly.Memory` in the worker. `?memtrace=1` on the app URL makes the worker log WASM memory per stage (test-only; also
`?memtrace={"tune":{...}}` for session-option experiments). Same machine, same run:

| config | WASM MB | RSS ready | after 1 / 5 / 10 / 15 snaps | peak RSS | median ms |
|---|---|---|---|---|---|
| before (S1 fp16, ORT `all`, as live) | 216 | 646 | 655 / 670 / 678 / 683 | 684 | 268 |
| S1 + release bytes, 1-copy fetch, reused canvases (still `all`) | 216 | 547 | 445* / 438* / 420* / 424* | 553 | 320 |
| S1 tuned: + `basic` | 150 | 501 | 512 / 522 / 526 / 530 | 530 | 269 |
| S1 tuned + CPU arena + mem pattern on | 150 -> 180 | 507 | 560 / 572 / 575 / 578 | 578 | 268 |
| S1 tuned + prepacking off | 150 | 507 | 518 / 528 / 532 / 535 | 535 | 267 |
| S1 tuned + batch pinned to 1 (`freeDimensionOverrides`) | 180 | 519 | 530 / 541 / 545 / 549 | 549 | 265 |
| S1 fp32 file + `basic` (86 MB download) | 189 | 483 | 495 / 506 / 510 / 514 | 526 | 258 |
| S0 fp16 + `all` | 111 | 478 | 487 / 498 / 502 / 505 | 505 | 138 |
| **S0 fp16 + `basic` (shipped)** | **92** | **450** | **461 / 472 / 477 / 479** | **479** | **140** |

*macOS compressed the idle renderer mid-run (RSS fell); use the peak column for that row.
Target (peak <= ~400 MB) was NOT reached in this harness: S1 bottoms out near 500-530 MB, shipped S0 at 480 MB, so the rule
"lowest memory with top-3 >= 97%" picked S0. Growth is flat after the first few snaps (+4 MB from snap 5 to 15).

Where the ~650 MB went (S1, desktop Chrome): the bare page is ~115 MB. The worker thread plus embeddings add ~45 MB. The
fetched model and runtime bytes were still referenced from JS (~57 MB; first visit also held every chunk plus a joined copy).
Starting the 14 MB WASM runtime costs ~75 MB (compiled code plus its 16 MB heap). Building the session with ORT's default
`all` level grew the WASM heap to 216 MB for a 43 MB model (the optimiser keeps extra copies of the weights while rewriting
the graph; `basic` needs 104 MB at creation and 150 MB after the first inference, whose activations are ~46 MB). The first
inference adds tens of MB of code and buffers; per snap, the main thread's image decode and canvas work is most of the growth
(~26 MB over 15 snaps with no recogniser call at all), the worker ~10 MB before the canvas/buffer reuse. The model is held once
in WASM and the main thread only ever loads the 0.7 MB embeddings, so nothing is loaded twice.

What mattered: ORT `basic` instead of `all` (-66 MB WASM, -60 MB RSS), releasing the JS model/runtime copies the moment the
session exists (`ArrayBuffer.transfer`, -50 to -100 MB), then the model itself (S1 -> S0: -58 MB WASM, -50 MB RSS, halves the
download and the inference time), reusing the output canvas and float buffer and shrinking intermediate canvases (-18 MB by snap
15), and one buffer instead of chunks plus a joined copy while downloading (first visit only). What did nothing or hurt:
prepacking off, CPU arena / memory pattern on (worse: 180 MB WASM), pinning the batch (worse), an fp32 file (no better peak,
twice the download), `numThreads` and `executionMode` (left at single-threaded / sequential), disposing
tensors (already done). Not tried: an `.ort`-format model (needs onnxruntime tooling not installed here).

Release when hidden: WASM memory never shrinks, so `recogniser.suspend()` ends the worker; it runs automatically 30 s after the
page is hidden and the next snap wakes it (model from the Cache API: S0 ~0.5 s, S1 ~2 s on this Mac). Measured: renderer RSS
after suspend 376 MB for S0 (261 MB for S1) versus ~480 MB. It only helps where timers keep running while hidden (desktop,
Android); iOS freezes a hidden page before the timer fires, which is why it is not done immediately (the native camera hides
the page on every snap). Out-of-memory during load or recognition shows the retry card with "This phone ran out of memory -
close other tabs and try again", recycles the worker, and writes an `out-of-memory` entry (kind `memory`) to the diagnostics
ring buffer (`snapsay.diag.v1`).

Caches: `fetchcache.js` keeps the model and runtime in `snap-and-say-ondevice-m-<hash of model id/file/dtype/size/runtime>` and
embeddings in `snap-and-say-ondevice-meta-<build hash from version.json>`; on start every other `snap-and-say-ondevice-*` cache
(including the old `-v1` with the 43 MB S1) is deleted. static-e2e step 13 seeds old caches and checks they are gone.

Not benchmarked: TinyCLIP (onnx-community repos ship one combined text+vision graph, no vision-only file; extracting it
needs onnx tooling not installed here), MobileCLIP-B, SigLIP2 patch32 (1.1 GB text model download each). Cold start
is fetch from localhost + session create + first inference, so it hides real network time: at 10 Mbit/s the 58 MB
first-visit download is roughly 45 s.

MobileCLIP q8: the broken part is the VISION q8 file. With fp32 text embeddings, vision q8 (and uint8/int8) for S0, S1
and S2 all collapse to ~0-1% accuracy in the browser as well, while fp32 and fp16 vision are fine, so the earlier Node
result was not caused by the text side. Cause of the quantisation failure not investigated. fp16 halves the file at no
accuracy cost (the graph keeps fp32 inputs/outputs).

WebGPU: works in the test browser (Chrome 157, Apple Metal-3 adapter, shader-f16 available) and gave the same accuracy,
but no speedup for this model (279 vs 291 ms median, higher memory), so the 28 MB WebGPU runtime is not vendored and
the shipped path is WASM only. Unverified whether every op ran on the GPU. Threads: not measured; GitHub Pages cannot
send COOP/COEP, so single-threaded is assumed.

Expectation for an iPhone: first visit downloads about 37 MB (23 MB model + 14 MB runtime, cached afterwards); a photo
should take roughly 0.3 to 0.6 s (desktop 140 ms times 2-4). Not verified on any phone: Safari EXIF orientation
handling in `createImageBitmap`, module-worker support on old iOS, `ArrayBuffer.transfer` / structured-clone release of the
model bytes, Cache API eviction, whether iOS Safari's memory use tracks Chrome's RSS at all (about 480 MB peak renderer RSS
on desktop Chrome, down from 684 MB), and the hidden-page release (iOS freezes hidden pages, so it may never fire).

## Static build (no server, for GitHub Pages)

    node tools/build-static.mjs      # writes dist/ (wipes it first); fails loudly if embeddings do not match data/vocab.json
    node ../.context/static-e2e.mjs  # serves dist/ under /snap-and-say/ and drives it in headless Chrome

`public/config.js` picks the backend (`'server'` in public/, `'local'` in dist/; `?backend=local|server` overrides for testing).
Local mode (`js/local-api.js`) runs the on-device recogniser, stores profiles in IndexedDB (photos as ArrayBuffer) and has no
grading: Say it plays the child back and says "Great talking!". `sw.js` (network-first app shell, registered only in local mode)
and `manifest.webmanifest` + `icons/` (regenerate with `node tools/make-icons.mjs`) make it installable and offline-capable.

## Privacy

- No accounts, no tracking and no ads.
- On the GitHub Pages version (on-device mode), photos and progress stay on the phone, in the browser. The page itself is hosted on
  GitHub, which can see ordinary web-visit details such as IP address, like any website host.
- Say it: the phone's own speech recognition (Apple's or Google's) handles the audio when a child says a word.
- Laptop (server) mode: photos and recordings go from the phone to the server on the laptop over the home network, and are stored
  and recognised there. They are not sent to any other service.

## Nepali voice clips

Many phones have no Nepali text-to-speech voice, so every Nepali string the game can say is pre-generated and shipped as a short
clip in `public/audio/ne/` (`<first 16 hex of sha1(voice settings + text)>.m4a` + `index.json`, which maps the exact spoken text to its
file). The file name depends on the voice as well as the text because the service worker caches clips by URL: a clip from a different
voice must never reuse an old name. `speak()` in `public/js/speech.js` looks the text up and plays the clip through the one shared,
tap-primed `<audio>` element (the same one that plays back the child's recording); if the text is not in the index, or the clip fails to
load or play, that one utterance falls back to the device voice, and the "no voice on this device" notice is not shown for Nepali.
Other languages never fetch the index. The index is loaded only when a Nepali profile is active (`prepareSpeech()`, called from `state.js`).

What is spoken (1,289 clips, about 9.2 MB at 28 kbps mono AAC, 22.05 kHz): each word, each colour, `praise` x3 and `tryAgain`,
and the `itIs`, `yourTurn` and `find` sentences for every word plus `findColour` for every colour.

- **Voice:** [Piper](https://github.com/OHF-Voice/piper1-gpl) (offline, GPL-3.0; only the generated audio is shipped) with the
  `ne_NP-google-medium` voice from [rhasspy/piper-voices](https://huggingface.co/rhasspy/piper-voices/tree/main/ne/ne_NP/google/medium),
  speaker id 3 (of 18), `length_scale` 1.0. Chosen over `ne_NP-chitwan-medium` because a local Nepali speech recogniser
  (wav2vec2 XLS-R Nepali) understood it much better (19 vs 5 of 70 words at 3 stars, 16 vs 7 of 30 sentences); nobody has yet
  confirmed by ear. The previous chitwan set is kept outside the repo and `--model ne_NP-chitwan-medium` reproduces it.
- **Licence of the files in `public/audio/ne/`: CC BY-SA 4.0** (Creative Commons Attribution-ShareAlike 4.0 International,
  <https://creativecommons.org/licenses/by-sa/4.0/>). The voice model card says: dataset <http://www.openslr.org/43/>, licence
  CC-BY-SA-4.0. That dataset is OpenSLR SLR43, "High quality TTS data for Nepali", Copyright 2016, 2017, 2018 Google LLC. The voice
  was fine-tuned from the Piper `hifi_tts_92` English base voice (Hi-Fi TTS, reader 92). Anyone reusing the clips must give this credit
  and share adaptations under the same licence. `public/audio/ne/NOTICE.txt` and `index.json` (`voice`, `dataset`, `licence`,
  `attribution`) say the same. The rest of the app is not covered by this licence.
- **Service worker (static build):** `/audio/` is cache-first in its own cache, never precached; when a Nepali profile becomes active
  and the device is online the worker downloads all clips in the background (two at a time) and deletes cached clips that are no longer
  in the current index. Range requests (Safari sends them for media) are answered with a proper 206 from the cached full file. The Node
  server answers Range requests for static files too.

Regenerate after the Nepali text or the voice changes (re-runnable; only new or changed clips are synthesised, files not in the new
index are deleted):

    python3 -m venv .tts/venv && .tts/venv/bin/pip install piper-tts          # once; .tts/ is git-ignored
    # download ne_NP-google-medium.onnx and .onnx.json from the Hugging Face link above into .tts/models/
    node tools/build-audio.mjs                          # Nepali text from data/vocab.json, default voice = the shipped one
    node tools/build-audio.mjs --from path/to/ne.json   # or from a standalone ne.json
    node tools/build-audio.mjs --out /tmp/new-ne        # build somewhere else first, then swap the folder in
    node tools/build-audio.mjs --force                  # regenerate everything (also automatic when the voice settings change)
    node tools/build-static.mjs                         # dist/ gets audio/, and the build fails if index.json and the files disagree

`--model`, `--speaker`, `--length-scale`, `--bitrate`, `--venv`, `--models` (or `SNAPSAY_TTS_VENV` / `SNAPSAY_TTS_MODELS`), `--max-mb`
(size budget, default 10; the lowest-priority sentence kinds are dropped first: words, colours, fixed phrases, `itIs`, `yourTurn`,
`find`, `findColour`) and `--dry-run` are also available. Needs macOS (`afconvert` encodes the AAC). Test:
`node ../.context/audio-clips-e2e.mjs` (needs `dist/`).

## Speech grading

`POST /api/grade?lang=<id>&wordId=<id>` takes a 16 kHz mono 16-bit WAV (at most 1 MB) and returns 1-3 stars plus what was
heard (contract: `../.context/snap-and-say-contract.md`). Whisper runs locally through transformers.js; nothing leaves the Mac,
audio is not stored or logged, and transcripts are logged only with `GRADER_DEBUG=1`. `/api/health` has `grader: {ready, model}`;
the model loads in the background and a grader failure never affects the rest of the game.

Pipeline (`server/grader.mjs`): parse the WAV by hand, trim silence (silent or noise-only clips answer `stars: 0, silent: true`),
add 0.5 s of zeros each side, Whisper with the language forced from the profile language (task transcribe, no timestamps,
no prompt, greedy: transformers.js 4.3.2 has no real beam search and returns one hypothesis), then `public/js/score.js` grades it
(Mandarin and Cantonese by sound). Things that matter:

- **Chinese output is forced to characters.** Without this Whisper answers a quarter to a half of short isolated words with
  romanisation ("Wulay", "Sanyang") or digits. For zh and yue every text token with a letter or digit and no Han character is
  suppressed. This raised Mandarin 3-star from 57% to 78% (whisper-small, 60 words).
- **Cantonese uses the Chinese language token.** large-v3-turbo has a `<|yue|>` token (`GRADER_YUE_TOKEN=on` uses it) but it was
  worse on single words (33% vs 45% 3-star in a 60-word test, with `.` or garbage for many). medium has no yue token.
- **Hallucinations** ("thank you for watching", subtitle credits, "like and subscribe", Whisper's Chinese sign-offs, repetition loops,
  long sentences) are treated as nothing heard (`stars: 0`) rather than graded. A long sentence that only resembles the
  target earns 1 star, never 2. A clip under 0.25 s is a 400.
- 2 stars need the same syllable count as the target ("ping guo" against "gou" is 1 star, a fix in `score.js`).
- The encoder always processes a 30 s window, so latency is nearly independent of clip length: it is the encoder dtype and model
  size that matter, not the audio. Execution providers: CoreML (device `coreml`) gave no speed-up on turbo; `fp16` is slower than
  `fp32`/`q8` for medium on this CPU; thread count changes nothing measurable.

### Benchmark (macOS `say` voices, Apple silicon, shared and often busy Mac)

Voices: zh Tingting + Eddy (zh_CN), yue Sinji (zh_HK, installed), en Karen (en_AU) + Daniel (en_GB), es Monica + Paulina, fr Thomas +
Amelie, ja Kyoko, ko Yuna, it Alice. Full rows: zh/yue/en every second word (158) with the first voice, 40 words with each other
voice, plus 30-word fast (270 wpm) and lead-in-silence-plus-noise variants; es/fr/ja/ko/it 40 words. "screen" rows: 100 words
(every third) of zh/yue/en, first voice only, because a full run costs about an hour per candidate. False-accept = a clip's transcript
scored against three random targets from another category in the same language, share scoring 2 or more. Median/p95 are warm
milliseconds per clip while the Mac had a load average of 4 to 8 (other jobs), so they are pessimistic: see "Latency" below.

| model | enc/dec dtype | MB | clips | zh 3★ | yue 3★ | en 3★ | zh ≥2★ | yue ≥2★ | en ≥2★ | zh 1★ | yue 1★ | en 1★ | false-accept zh/yue/en | median ms | p95 ms | load s | RAM MB |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| whisper-base (screen n=100) | fp32/q8 | 130 | 300 | 29.0% | 10.0% | 59.0% | 31.0% | 17.0% | 68.0% | 69.0% | 83.0% | 32.0% | 0.3% / 6.3% / 0.0% | 268 | 299 | 0.7 | 1654 |
| whisper-large-v3-turbo (screen n=100) | fp16/q4f16 | 1400 | 300 | 63.0% | 24.0% | 77.0% | 64.0% | 30.0% | 82.0% | 36.0% | 70.0% | 16.0% | 0.3% / 6.7% / 0.3% | 3983 | 5501 | 2.2 | 4477 |
| whisper-medium-ONNX (screen n=100) | fp16/q4f16 | 907 | 300 | 54.0% | 39.0% | 76.0% | 55.0% | 44.0% | 85.0% | 45.0% | 55.0% | 14.0% | 0.3% / 6.0% / 0.0% | 2816 | 3074 | 2.4 | 3640 |
| whisper-medium-ONNX | fp32/q4f16 | 1493 | 1014 | 38.4% | 44.3% | 74.7% | 38.4% | 47.5% | 84.8% | 60.6% | 52.5% | 14.1% | 0.2% / 4.2% / 0.0% | 1978 | 2131 | 2.2 | 5050 |
| whisper-small (screen n=100) | fp32/q8 | 486 | 300 | 48.0% | 20.0% | 73.0% | 49.0% | 27.0% | 81.0% | 51.0% | 73.0% | 19.0% | 0.3% / 7.3% / 0.0% | 630 | 686 | 1.2 | 3006 |

Medium fp32/q4f16 other languages (3 stars / at least 2): es 86/93%, fr 78/85%, ja 68/78%, ko 70/78%, it 83/88%. Variants (3 stars):
noisy zh 70% / yue 53% / en 67%; fast speech zh 27% / yue 23% / en 30% (fast synthetic speech is very hard for isolated words).
Whisper-small q8 and base are cheaper but clearly worse; turbo is the best Mandarin (63% vs 54% on the screen set) but weakest on Cantonese.
Raw per-clip transcripts are in `test/speech/results/` (gitignored).

### Chosen model

`onnx-community/whisper-medium-ONNX`, encoder `fp32` + decoder `q4f16` (1.5 GB on disk, about 5 GB RAM when loaded, loads in a
few seconds once cached; first run downloads it). Chosen for Cantonese (44% 3-star, 47% at least 2; turbo 24%/30%) and for being the
fastest of the large models: about 1.9 s per clip warm (1.8 s in a direct measurement). Turbo is about 2.3 s with an fp16 or
fp32 encoder.

**It does not meet the targets set for it.** Mandarin 3-star is 38% on the full set (54% on the screen set), not 85%; Cantonese
false-accept is 4.2%, over the 3% limit (zh 0.2%, en 0%). Synthetic adult voices are easier than a 4-year-old, so real accuracy will be
lower still. Isolated one- and two-syllable words are what Whisper is worst at. Options if this is not good enough: closed-set decoding
restricted to the vocab's words (would lift accuracy a lot, but blurs "nothing heard"), whisper.cpp with CoreML/Metal via Homebrew
(not installed here), or a Cantonese-specific fine-tune. Failure patterns: one-syllable words (狗, 鱼, 碗, 帽, 水, 杯) and words
whose Mandarin and Cantonese readings differ are the worst; short clips get invented words (so, 好, 你) or subtitle boilerplate
(graded as nothing heard).

### Latency

Warm, one clip, via curl on a fresh server (load average about 6 from other jobs): 1.8-2.1 s for Mandarin, Cantonese and English,
which is the 2.5 s target met with some margin; the Mac was never fully idle, so an idle number was not obtainable.
