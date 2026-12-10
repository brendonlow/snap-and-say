# Snap & Say

A kids' language game. A child photographs something, the game names it, plays the word in the language they are
learning, asks them to say it back, and adds a sticker to their album. It is an original project and runs entirely in a
phone or tablet browser, with no account and no server.

**Play:** https://brendonlow.github.io/snap-and-say/

What a parent needs to know:

- It works in the browser on a phone or iPad. Use "Add to Home Screen" to install it like an app.
- The first visit downloads about 75 MB (the picture-recognition model and its runtime), once. After that the game works offline.
- On iPhone and iPad, stars for saying a word need Dictation switched on (Settings, General, Keyboard, Enable Dictation) and
  Microphone and Speech Recognition allowed for the site. Without it the child can still play, listen and record themselves.
- Photos, stickers and progress stay on the device. See [Privacy](#privacy).

## Languages

Ten languages, 316 words in 15 categories, and 11 colours. Every word is shown in the language's own script with a
romanisation where one helps, and is spoken aloud.

| Language | Code | Notes |
|---|---|---|
| Cantonese | `yue` | Kept separate from Mandarin: its own words, `zh-HK` speech recognition, graded by Jyutping sound. |
| Mandarin | `zh` | Its own words, `zh-CN` speech recognition, graded by pinyin sound. |
| English | `en` | Australian English voice and recognition. |
| Spanish | `es` | |
| French | `fr` | |
| Japanese | `ja` | |
| Korean | `ko` | |
| Italian | `it` | |
| Vietnamese | `vi` | Graded syllable by syllable and tone-aware: the right letters in the wrong tone earn 2 stars. Forms such as "con chó" count. |
| Nepali | `ne` | Spoken from bundled voice clips, so it does not depend on the device having a Nepali voice. Apple has no Nepali speech recognition, so on iPhone and iPad the child listens, records and hears themselves back, with no stars. Chrome on Android grades Nepali normally. |

A device that says it cannot recognise one language is remembered for that language only; the other languages keep their stars.

## How it works

- **Recognition runs on the device.** The photo is resized and passed to OpenAI's CLIP ViT-B/32 image encoder (4-bit
  quantised ONNX, 60.7 MB) running in a Web Worker through onnxruntime-web (WebAssembly, single-threaded). The game's word and
  colour names were turned into CLIP text vectors ahead of time (`public/model/embeddings.bin`), so the phone only runs the image
  half. The photo is compared with each of the 316 words and the 11 colours.
- **Confident or pick-list.** When one word is clearly ahead, the game names it straight away. Otherwise it shows a short list of
  the closest words and the child picks. The recogniser is only ever a suggestion the child can correct ("Not right?").
- **Speech.** The word is played with the browser's own text-to-speech (Nepali uses the bundled clips). Say-back uses the
  browser's own speech recognition, and the result is graded on the device: by sound for Cantonese and Mandarin (using Unicode
  Unihan readings), with tones for Vietnamese, and by text for the rest.
- **Data.** Profiles, photos and stickers are stored in IndexedDB in the browser. The service worker caches the game, model and runtime
  so it works offline after the first visit.
- **Model and embeddings stay paired.** `embeddings.json` records the sha256 of the model file. The browser checks it before using
  the download, and `tools/build-static.mjs` refuses to build if the two disagree.

## Accuracy

Measured on 121 hand-labelled photos from Wikimedia Commons (108 photos of 80 words, 13 colour photos), plus 174 photos of things
that are not in the game, using the same path a child's photo takes (resize to 640 px JPEG, then the recogniser) in headless
Chrome 159 on a desktop Mac:

- The first guess is right for 89.8% of the word photos, and the right word is in the top three for 99.1%. Colours: 100%.
- The game is "confident" (names the thing straight away) on 65.7% of the word photos, and is right 98.6% of the time when it is.
  On the rest it shows the pick-list, which usually has the right word near the top.
- On the 174 photos of things not in the game, it is confident 20.7% of the time. It can name the wrong thing with confidence.
- Recognition takes about a quarter of a second per photo on that desktop. Phones have not been timed.

Weak spots are insects, clothes and look-alikes such as toothbrush and toothpaste. The confidence thresholds (scale 100, minimum
score 0.5, minimum margin 0.7) were tuned on this same photo set, so expect lower numbers on real, cluttered snaps. The photos
are not in the repository (`test/photos/` is git-ignored; `test/fetch-photos.mjs` downloads candidates and the labels are
reviewed by eye).

## Known limitations

- The word lists in the ten languages were written by machine and reviewed by a model. Native speakers have not checked them.
- Nobody has checked the Nepali voice clips by ear. They are synthetic speech.
- The game has not been tested on every phone or browser. Download size, memory use and speed on real phones are unmeasured; about
  500 MB of renderer memory was seen on desktop Chrome.
- Speech grading depends on the device's own recognition, which is weaker on short single words and on young children's voices.
- Stars on iPhone and iPad need Dictation switched on, and Nepali has no stars on Apple devices.

## Privacy

- No accounts, no tracking and no ads.
- In the phone-only version, photos and progress stay in the browser on the device. The page is hosted on GitHub, which can see
  ordinary web-visit details such as an IP address, like any website host.
- Saying a word: the phone's own speech recognition (Apple's or Google's) handles the audio.
- Laptop server mode (below): photos and recordings go from the phone to the server on your laptop over your home network, and are
  stored and recognised there. They are not sent to any other service.

## Two ways to run it

### Phone-only static build (what the Play link serves)

`node tools/build-static.mjs` writes `dist/`, a static site you can host anywhere (it is published from the `gh-pages` branch
on GitHub Pages). It uses the on-device recogniser and IndexedDB, and it refuses to build if the embeddings do not match
`data/vocab.json`, if any file is 95 MB or more, or if anything that looks like personal data ends up in `dist/`.

### Optional laptop server

A Node server serves the same game from `public/` and does the recognition and grading on a computer. It uses SigLIP
(`Xenova/siglip-base-patch16-224`, q8, about 210 MB) for photos and Whisper (`onnx-community/whisper-medium-ONNX`, about 1.5 GB)
for speech, both through `@huggingface/transformers` on onnxruntime-node. Profiles and photos are stored under `data/store/`.

    npm install && npm start          # or ./start-snap-and-say.command

It binds `127.0.0.1:8211`; `PORT` changes the port. To use it from a phone, put it behind something that serves it on your home
network over HTTPS (phones only allow the camera and microphone on secure pages). `STORE_DIR`, `VOCAB_PATH`, `MODEL`, `DTYPE`,
`GRADER_MODEL`, `GRADER_DTYPE` (encoder/decoder, for example `fp32/q4f16`) and `SPEECH=off` are also read. The models download on
first run into `.models/` and load in the background: `/api/health` reports `ready:false` and `/api/recognise` answers 503 until
the image model is up. Speech grading (`POST /api/grade`) takes about 2 seconds a clip with Whisper medium and was measured on
synthetic voices only; Mandarin and Cantonese grading in this mode is weak on isolated single words.

## Development

    npm install                                  # server mode and tools only; the browser build has no npm dependencies
    npm start                                    # the laptop server
    node tools/build-static.mjs                  # build dist/
    npm test                                     # API tests (temporary store, one real recognise call)
    node --test test/grade-lang.test.mjs         # speech-grading tests per language
    npm run bench                                # compare image models on test/photos/ (server side)

- **Embeddings** (the text side of the on-device model; needs the text model in `.models/`, downloaded on first use):
  `node tools/build-embeddings.mjs --word-templates imagenet80 --scale 100 --min-score 0.5 --min-margin 0.7`
  writes `public/model/embeddings.bin` and `embeddings.json` and copies the vision file. Thresholds and templates are kept from
  the existing `embeddings.json` when not given. Run it again whenever `data/vocab.json` changes the word list.
- **Nepali voice clips:** `node tools/build-audio.mjs` (needs a Python venv with `piper-tts`, the Piper voice files and macOS
  `afconvert`; the flags are listed at the top of the script). Only new or changed clips are made.
- **Vocabulary:** `node tools/merge-lang.mjs <lang.json>` adds or replaces a language from a standalone file, and
  `node tools/check-vocab.mjs` validates `data/vocab.json`.
- **Chinese readings:** `node tools/build-readings.mjs <Unihan_Readings.txt>` rebuilds `public/data/readings-*.json`.
- **Icons:** `node tools/make-icons.mjs` (needs Chrome).
- **Vendored runtime:** see [public/vendor/README.md](public/vendor/README.md).

## Repository layout

    public/               the game (served as-is in server mode; the base of the static build)
      js/                 app screens, speech, scoring, local backend
      js/ondevice/        the recogniser: module, worker, engine, preprocessing, cache
      model/              CLIP vision model, embeddings, licence and notice
      vendor/ort/         onnxruntime-web runtime, copied unmodified
      data/               Mandarin and Cantonese reading tables (Unihan)
      audio/ne/           Nepali voice clips and their index
      dev/                a test page for the recogniser
      sw.js, manifest.webmanifest, icons/
    server/               optional laptop server (recognise, grade, store)
    data/vocab.json       all words, colours and phrases in the ten languages
    tools/                build and vocabulary tools (above)
    test/                 API and grading tests, photo and speech benchmarks
    dist/                 static build output (git-ignored)

## Credits and licences

The project's own code has no licence file, so all rights are reserved. The third-party pieces below ship with the game under
their own licences.

| Piece | Licence | Notice |
|---|---|---|
| OpenAI CLIP ViT-B/32 (4-bit ONNX export by Xenova) | MIT | `public/model/LICENSE-CLIP.txt`, `public/model/NOTICE.txt` |
| onnxruntime-web (WebAssembly build includes Eigen, MPL-2.0) | MIT | `public/vendor/ort/LICENSE`, `public/vendor/ort/ThirdPartyNotices.txt` |
| Unicode Unihan readings (Mandarin, Cantonese) | Unicode License v3 | `public/data/NOTICE.txt` |
| Nepali voice clips (Piper `ne_NP-google-medium`, trained on OpenSLR SLR43, Google LLC) | CC BY-SA 4.0 | `public/audio/ne/NOTICE.txt` |

Tools download these but do not ship them:

| Piece | Used for | Licence as stated in this repo |
|---|---|---|
| SigLIP (`Xenova/siglip-base-patch16-224`) | server-mode photo recognition | not stated here; check the model card |
| Whisper (`onnx-community/whisper-medium-ONNX`) | server-mode speech grading | not stated here; check the model card |
| Piper (offline text-to-speech) | generating the Nepali clips | GPL-3.0; only the generated audio is shipped |
| `@huggingface/transformers` 4.3.2 | text embeddings and server mode | Apache-2.0 |

Anyone reusing the Nepali clips must give the credit in `public/audio/ne/NOTICE.txt` and share adaptations under CC BY-SA 4.0.
That licence covers the clips only, not the rest of the game.
