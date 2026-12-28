// IS THIS THE SAME STORE?
// Compares the name on a store's sign with the name USDA lists. Used by the phone and, separately, by the GitHub job.
const COMMON = new Set('super market markets supermarket supermarkets supermercado supermercados marketplace store stores food foods foodstore grocery groceries grocer grocers mart shop deli inc llc corp corporation co ltd lp company enterprises enterprise the of and at on in no dba'.split(' '));
export const words = (t) => String(t ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/['’`]/g, '').replace(/&/g, ' and ').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const telling = (list) => list.filter((w) => !COMMON.has(w) && !/^\d+$/.test(w));
// One letter different, missing or extra. Only trusted in longer words.
const close = (a, b) => {
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 5 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0; while (i < a.length && a[i] === b[i]) i++;
  return a.slice(i + (a.length >= b.length)) === b.slice(i + (b.length >= a.length));
};
// True only if every telling word on the sign is in USDA's name, so nobody can slip in a word of their own.
export function fits(sign, listed) {
  const whole = String(listed ?? ''), parts = [whole, ...whole.split(/\/|\bd\.?\s?b\.?\s?a\b\.?:?/i)], s = words(sign), mine = telling(s), run = mine.join('');
  return parts.some((part) => {
    const l = words(part), theirs = telling(l), all = theirs.join('');
    if (!mine.length) return s.length > 1 && s.join(' ') === l.filter((w) => !/^\d+$/.test(w) && !/^(?:inc|llc|corp|co|ltd)$/.test(w)).join(' ');
    if (run.length < 3 || !all) return false;
    return (mine.every((w) => theirs.some((x) => close(w, x))) || all === run) && run.length >= all.length * 0.5;
  });
}
// What may appear on a sign. Anything else (links, symbols, essays) is refused.
export const cleanSign = (t) => { const s = String(t ?? '').normalize('NFC').replace(/[’`]/g, "'").replace(/\s+/g, ' ').trim(); return s.length >= 2 && s.length <= 40 && /^[\p{L}\p{M}\p{N} &'.,!+-]+$/u.test(s) && /\p{L}/u.test(s) ? s : ''; };
