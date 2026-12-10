# Vendored runtime

Everything the on-device recogniser needs to run (the phone-only build in the top-level README), copied unmodified from `node_modules`; nothing is loaded from a CDN.

| file | what | source |
|---|---|---|
| `ort/ort.wasm.min.mjs` | ONNX Runtime Web, WASM-only ES module build (JS API) | `onnxruntime-web/dist/ort.wasm.min.mjs` |
| `ort/ort-wasm-simd-threaded.mjs` | Emscripten loader for the WASM runtime | `onnxruntime-web/dist/ort-wasm-simd-threaded.mjs` |
| `ort/ort-wasm-simd-threaded.wasm` | The runtime itself (13.6 MiB, about 14.3 MB). Used single-threaded (`numThreads = 1`), so no SharedArrayBuffer / COOP+COEP is needed. | `onnxruntime-web/dist/ort-wasm-simd-threaded.wasm` |

- Version: `onnxruntime-web` 1.31.0-dev.20260914-8d85527a0 (the exact build `@huggingface/transformers` 4.3.2 depends on), commit 8d85527a010e294a26b274749f74294b2a32cec5.
- Licence: MIT, (c) Microsoft Corporation (see the header in `ort.wasm.min.mjs`; package.json `license: MIT`).

Licences: onnxruntime-web is MIT (see `ort/LICENSE` and `ort/ThirdPartyNotices.txt`, both copied verbatim from the onnxruntime commit above). The WebAssembly build includes Eigen (MPL-2.0); its source is at https://gitlab.com/libeigen/eigen.

- `@huggingface/transformers` (Apache-2.0, v4.3.2) is NOT shipped to the browser: it is only used in Node by `tools/build-embeddings.mjs` to compute the text embeddings. Preprocessing and scoring in the browser are small hand-written modules in `js/ondevice/`.
- The WebGPU build (`ort.webgpu.min.mjs` + `ort-wasm-simd-threaded.jsep.{mjs,wasm}`, 28 MB extra) is deliberately not vendored: the game runs on the WASM path only.
- Refresh: `cp node_modules/onnxruntime-web/dist/{ort.wasm.min.mjs,ort-wasm-simd-threaded.mjs,ort-wasm-simd-threaded.wasm} public/vendor/ort/`.

Model weights are in `../model/` (OpenAI CLIP ViT-B/32 vision encoder, MIT licence, ONNX export by Xenova on Hugging Face); see `../model/NOTICE.txt` and `../model/LICENSE-CLIP.txt`.
