// Pure quest logic: building a run and judging a snap.
import { shuffle } from './ui.js';

export const RUN_LENGTH = 5;

export function buildRun(vocab, finds, place) {
  let pool = vocab.words.filter((w) => (w.where || []).includes(place));
  if (pool.length < RUN_LENGTH) pool = vocab.words;
  const unfound = shuffle(pool.filter((w) => !finds[w.id]));
  const found = shuffle(pool.filter((w) => finds[w.id]));
  const words = [...unfound, ...found];
  const colours = shuffle(vocab.colours || []);
  const kinds = shuffle(['word', 'word', 'word', 'colour', 'colour']);
  if (kinds[0] === 'colour') [kinds[0], kinds[2]] = [kinds[2], kinds[0]];
  if (!colours.length) kinds.fill('word');
  const list = [];
  let wi = 0;
  let ci = 0;
  for (const kind of kinds.slice(0, RUN_LENGTH)) {
    if (kind === 'colour') list.push({ type: 'colour', target: colours[ci++ % colours.length].id });
    else list.push({ type: 'word', target: words[wi++ % words.length].id });
  }
  return list;
}

export function evaluate(quest, recog) {
  if (quest.type === 'word') return (recog.guesses || []).slice(0, 3).some((g) => g.id === quest.target);
  return (recog.colours || []).slice(0, 2).some((c) => c.id === quest.target);
}
