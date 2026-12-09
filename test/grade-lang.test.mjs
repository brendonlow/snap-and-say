// Focused grading tests for the local-mode grader (public/js/score.js gradeSpeech): Vietnamese, Nepali, and regressions for
// the languages that were already there. Pure Node, no browser, no server:  node --test test/grade-lang.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gradeSpeech, scoreSpeech, setReadings } from '../public/js/score.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
for (const l of ['zh', 'yue']) setReadings(l, JSON.parse(readFileSync(path.join(HERE, '..', 'public', 'data', `readings-${l}.json`), 'utf8')));

const stars = (heard, t, lang) => gradeSpeech({ final: Array.isArray(heard) ? heard : [heard] }, t, lang).stars;

// ---- Vietnamese ----
const DOG = { w: 'chó', a: 'con chó', alt: ['con cún'] };
const MOTHER = { w: 'mẹ', alt: ['má'] };
const FLOWER = { w: 'hoa' };
const BOOK = { w: 'sách', a: 'quyển sách', alt: ['cuốn sách'] };

test('vi: exact word is 3 stars (any case, any punctuation)', () => {
  assert.equal(stars('chó', DOG, 'vi'), 3);
  assert.equal(stars('Chó!', DOG, 'vi'), 3);
  assert.equal(stars('xe đạp', { w: 'xe đạp' }, 'vi'), 3);
});

test('vi: right letters, wrong tone is 2', () => {
  assert.equal(stars('chò', DOG, 'vi'), 2);
  assert.equal(stars('cho', DOG, 'vi'), 2); // no tone at all is a tone mismatch too
  assert.equal(stars('xe đáp', { w: 'xe đạp' }, 'vi'), 2);
  assert.equal(stars('xe đập', { w: 'xe đạp' }, 'vi'), 1); // â is not a: vowel quality, not tone
});

test('vi: old-style and new-style tone placement are the same', () => {
  assert.equal(stars('hoà', { w: 'hòa' }, 'vi'), 3);
  assert.equal(stars('hòa', { w: 'hoà' }, 'vi'), 3);
  assert.equal(stars('thuý', { w: 'thúy' }, 'vi'), 3);
  assert.equal(stars('hoà'.normalize('NFD'), { w: 'hòa' }, 'vi'), 3); // decomposed input
});

test('vi: wrong vowel quality is at most 1', () => {
  assert.ok(stars('chơ', DOG, 'vi') <= 1);
  assert.ok(stars('mê', { w: 'me' }, 'vi') <= 1);
  assert.ok(stars('bà', { w: 'bạ' }, 'vi') >= 0 && stars('cam', { w: 'căm' }, 'vi') <= 1);
  assert.equal(stars('cam', { w: 'căm' }, 'vi'), 1);
});

test('vi: đ versus d is at most 1', () => {
  assert.ok(stars('dép', { w: 'đép' }, 'vi') <= 1);
  assert.equal(stars('đi', { w: 'di' }, 'vi'), 1);
  assert.equal(stars('đồng hồ', { w: 'dồng hồ' }, 'vi'), 1);
});

test('vi: classifier phrases count as the word', () => {
  assert.equal(stars('con chó', DOG, 'vi'), 3);
  assert.equal(stars('đây là con chó', DOG, 'vi'), 3);
  assert.equal(stars('một con chó', DOG, 'vi'), 3);
  assert.equal(stars('con chó', { w: 'chó' }, 'vi'), 3); // no `a`: the carrier is stripped
  assert.equal(stars('đó là hoa', FLOWER, 'vi'), 3);
  assert.equal(stars('bông hoa', FLOWER, 'vi'), 3);
  assert.equal(stars('một quyển sách', BOOK, 'vi'), 3);
  assert.equal(stars('đây là con chò', DOG, 'vi'), 2); // carrier plus a wrong tone
});

test('vi: alt (including southern words) is 3', () => {
  assert.equal(stars('má', MOTHER, 'vi'), 3);
  assert.equal(stars('con cún', DOG, 'vi'), 3);
  assert.equal(stars('cuốn sách', BOOK, 'vi'), 3);
});

test('vi: i / y spelling variants are the same word, but ay is not ai', () => {
  assert.equal(stars('sỹ', { w: 'sĩ' }, 'vi'), 3);
  assert.equal(stars('kĩ', { w: 'kỹ' }, 'vi'), 3);
  assert.ok(stars('hai', { w: 'hay' }, 'vi') <= 1);
  assert.ok(stars('tui', { w: 'tuy' }, 'vi') <= 1);
});

test('vi: an unrelated word is 0, and a different word never gets 2 or more', () => {
  assert.equal(stars('con mèo', DOG, 'vi'), 0);
  assert.equal(stars('xe đạp', DOG, 'vi'), 0);
  assert.equal(stars('', DOG, 'vi'), 0);
  assert.ok(stars('chim', DOG, 'vi') < 2);
});

test('vi: stripping a carrier can never make a different word match', () => {
  // the target itself starts with the carrier syllable: "cây cây" is not "cây", "con con" is not "con", "một một" is not "một"
  assert.equal(stars('cây cây', { w: 'cây' }, 'vi'), 0);
  assert.equal(stars('con con', { w: 'con' }, 'vi'), 0);
  assert.equal(stars('một một', { w: 'một' }, 'vi'), 0);
  // a carrier alone is never "the word left over"
  assert.equal(stars('con', { w: 'chó' }, 'vi'), 0);
  assert.equal(stars('đây là', { w: 'chó' }, 'vi'), 0);
  // the target is a classifier compound: the bare noun is not the target and the carrier stays on the target side
  assert.equal(stars('cây bút', { w: 'cây bút' }, 'vi'), 3);
  assert.ok(stars('bút', { w: 'cây bút' }, 'vi') <= 1);
  // the carrier is taken off the heard words only when what is left IS the target
  assert.equal(stars('con mèo', { w: 'mèo con' }, 'vi'), 0);
});

test('vi: the best of several alternatives decides; interim results are not graded when a final exists', () => {
  assert.equal(gradeSpeech({ final: ['chợ', 'chó'], last: ['chợ'] }, DOG, 'vi').stars, 3);
  assert.equal(gradeSpeech({ final: null, last: ['chò', 'chó'] }, DOG, 'vi').stars, 3);
  assert.equal(gradeSpeech({ final: ['chợ'], last: ['chó'] }, DOG, 'vi').stars, 1);
  assert.equal(gradeSpeech(['chó'], DOG, 'vi').stars, 3); // a plain array is a final result
});

test('vi: scoreSpeech (server, lenient) is tone aware and never 0', () => {
  assert.equal(scoreSpeech(['chó'], DOG, 'vi'), 3);
  assert.equal(scoreSpeech(['con chó.'], DOG, 'vi'), 3);
  assert.equal(scoreSpeech(['cho'], DOG, 'vi'), 2);
  assert.equal(scoreSpeech(['xe đạp'], DOG, 'vi'), 1);
});

// ---- Nepali ----
const DOGNE = { w: 'कुकुर', r: 'kukur', alt: ['कुत्ता'] };
const APPLE = { w: 'स्याउ', r: 'syau' };
const WATER = { w: 'पानी', r: 'paani' };
const HOUSE = { w: 'घर', r: 'ghar' };

test('ne: exact word is 3', () => {
  assert.equal(stars('कुकुर', DOGNE, 'ne'), 3);
  assert.equal(stars('कुकुर।', DOGNE, 'ne'), 3); // danda
  assert.equal(stars('घर', HOUSE, 'ne'), 3);
});

test('ne: short and long i / u are the same', () => {
  assert.equal(stars('पानि', WATER, 'ne'), 3); // ी -> ि
  assert.equal(stars('कूकुर', DOGNE, 'ne'), 3); // ु -> ू
  assert.equal(stars('कुकूर', DOGNE, 'ne'), 3);
  assert.equal(stars('ईनार', { w: 'इनार', r: 'inar' }, 'ne'), 3); // independent vowels
  assert.equal(stars('उन', { w: 'ऊन', r: 'un' }, 'ne'), 3);
});

test('ne: anusvara and chandrabindu are the same', () => {
  assert.equal(stars('हाँस', { w: 'हांस', r: 'haans' }, 'ne'), 3);
  assert.equal(stars('हांस', { w: 'हाँस', r: 'haans' }, 'ne'), 3);
});

test('ne: ZWNJ / ZWJ and nukta do not matter', () => {
  assert.equal(stars('कु‌कुर', DOGNE, 'ne'), 3);
  assert.equal(stars('क‍्ष', { w: 'क्ष', r: 'ksha' }, 'ne'), 3);
  assert.equal(stars('फ़ल', { w: 'फल', r: 'phal' }, 'ne'), 3);
  assert.equal(stars('क़ा', { w: 'का', r: 'kaa' }, 'ne'), 3); // precomposed क़ + ा against का
});

test('ne: ब and व stay different', () => {
  assert.equal(stars('बन', { w: 'वन', r: 'van' }, 'ne'), 0);
  assert.equal(stars('बाघ', { w: 'वाघ', r: 'vagh' }, 'ne'), 1); // one code point off on a longer word: an attempt, never a match
});

test('ne: carrier phrases', () => {
  assert.equal(stars('यो कुकुर हो', DOGNE, 'ne'), 3);
  assert.equal(stars('यो कुकुर', DOGNE, 'ne'), 3);
  assert.equal(stars('कुकुर हो', DOGNE, 'ne'), 3);
  assert.equal(stars('एउटा कुकुर', DOGNE, 'ne'), 3);
  assert.equal(stars('यो एउटा कुकुर हो।', DOGNE, 'ne'), 3);
  assert.equal(stars('यो', DOGNE, 'ne'), 0);
  assert.equal(stars('हो', DOGNE, 'ne'), 0);
  assert.equal(stars('यो बिरालो हो', DOGNE, 'ne'), 0);
});

test('ne: a carrier is not stripped from a target that starts with it', () => {
  assert.equal(stars('यो यो', { w: 'यो', r: 'yo' }, 'ne'), 0);
  assert.equal(stars('यो', { w: 'यो', r: 'yo' }, 'ne'), 3);
});

test('ne: alt is 3', () => {
  assert.equal(stars('कुत्ता', DOGNE, 'ne'), 3);
  assert.equal(stars('यो कुत्ता हो', DOGNE, 'ne'), 3);
});

test('ne: unrelated word is 0', () => {
  assert.equal(stars('बिरालो', DOGNE, 'ne'), 0);
  assert.equal(stars('स्याउ', DOGNE, 'ne'), 0);
  assert.equal(stars('', DOGNE, 'ne'), 0);
});

test('ne: romanised input matches r', () => {
  assert.equal(stars('kukur', DOGNE, 'ne'), 3);
  assert.equal(stars('Kukur.', DOGNE, 'ne'), 3);
  assert.equal(stars('yo kukur ho', DOGNE, 'ne'), 3);
  assert.equal(stars('syau', APPLE, 'ne'), 3);
  assert.equal(stars('biralo', DOGNE, 'ne'), 0);
  assert.equal(stars('kukur', { w: 'कुकुर' }, 'ne'), 0); // no r, nothing to compare Latin letters to
});

test('ne: scoreSpeech (server) folds the same way and never gives 0', () => {
  assert.equal(scoreSpeech(['पानि'], WATER, 'ne'), 3);
  assert.equal(scoreSpeech(['यो कुकुर हो'], DOGNE, 'ne'), 3);
  assert.equal(scoreSpeech(['बिरालो'], DOGNE, 'ne'), 1);
});

// ---- the languages that were already there ----
test('regression: Spanish ignores accents and articles', () => {
  assert.equal(stars('el perro', { w: 'el perro' }, 'es'), 3);
  assert.equal(stars('perro', { w: 'el perro' }, 'es'), 3);
  assert.equal(stars('arbol', { w: 'el árbol' }, 'es'), 3);
  assert.equal(stars('es un árbol', { w: 'el árbol' }, 'es'), 3);
});

test('regression: English, French, Italian, Korean, Japanese', () => {
  assert.equal(stars("it's a spoon", { w: 'spoon', a: 'a spoon' }, 'en'), 3);
  assert.equal(stars('cat', { w: 'caterpillar' }, 'en'), 0);
  assert.equal(stars('le chien', { w: 'le chien' }, 'fr'), 3);
  assert.equal(stars('il gatto', { w: 'il gatto' }, 'it'), 3);
  assert.equal(stars('강아지', { w: '강아지', r: 'gangaji' }, 'ko'), 3);
  assert.equal(stars('これは犬です', { w: '犬', r: 'inu', alt: ['いぬ'] }, 'ja'), 3);
});

test('regression: Mandarin and Cantonese are still graded by sound and tone', () => {
  assert.equal(stars('牛', { w: '牛', r: 'niú' }, 'zh'), 3);
  assert.equal(stars('这是牛', { w: '牛', r: 'niú' }, 'zh'), 3);
  assert.equal(stars('妈', { w: '马', r: 'mǎ' }, 'zh'), 2); // right syllable, wrong tone
  assert.equal(stars('雨伞', { w: '鱼', r: 'yú' }, 'zh'), 0);
  assert.equal(stars('牛', { w: '牛', r: 'ngau4' }, 'yue'), 3);
});
