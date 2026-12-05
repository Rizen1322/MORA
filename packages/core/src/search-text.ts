export function normalizeTrackText(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/ё/g, 'е')
    .replace(/\p{Script=Latin}/gu, letter => letter.normalize('NFD').replace(/\p{M}+/gu, ''))
    .replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\b(?:featuring|feat|ft)\b/g, 'feat').replace(/\s+/g, ' ').trim();
}

export const trackWords = (text: string) => normalizeTrackText(text).split(' ').filter(word => word && word !== 'feat');

const cyrillic = 'абвгдежзийклмнопрстуфхцчшщъыьэюя';
const latin = ['a', 'b', 'v', 'g', 'd', 'e', 'zh', 'z', 'i', 'y', 'k', 'l', 'm', 'n', 'o', 'p', 'r', 's', 't', 'u', 'f', 'kh', 'ts', 'ch', 'sh', 'shch', '', 'y', '', 'e', 'yu', 'ya'];
const roman = (word: string) => word.replace(/[а-я]/g, letter => latin[cyrillic.indexOf(letter)] ?? letter);

export function trackTerms(text: string) {
  const exact = new Set(trackWords(text));
  const romanized = new Set<string>(), ascii = new Set<string>();
  for (const word of exact) {
    if (/^[а-я]+$/.test(word)) romanized.add(roman(word));
    else if (/^[a-z]+$/.test(word)) ascii.add(word);
  }
  return { exact, romanized, ascii };
}

export function trackTermScore(word: string, terms: ReturnType<typeof trackTerms>): number {
  if (terms.exact.has(word)) return 1;
  if (word.length >= 3 && (/^[а-я]+$/.test(word) ? terms.ascii.has(roman(word)) : terms.romanized.has(word))) return 0.9;
  return 0;
}
