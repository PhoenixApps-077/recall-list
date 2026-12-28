// THE STORE MAP
// Copies USDA's public list of food stores once a week, one file per state. Every day it also looks at the store names
// that shoppers sent in. A name that agrees with USDA's own listing is added by itself. So is any other name once three
// different phones have agreed on it, on three different days, with nobody disagreeing. The rest wait for the owner's OK.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cleanSign, fits, words } from './samestore.mjs';

const LIST = process.env.STORES_URL ?? 'https://services1.arcgis.com/RLQu0rK7h4kbsBq5/arcgis/rest/services/snap_retailer_location_data/FeatureServer/0';
const FINDER = process.env.FINDER_URL ?? 'https://geocoding.geo.census.gov/geocoder/locations/onelineaddress';
const API = process.env.GITHUB_API_URL ?? 'https://api.github.com', REPO = process.env.GITHUB_REPOSITORY ?? '', TOKEN = process.env.GITHUB_TOKEN ?? '';
const SENT = (process.env.SUGGESTIONS_URL ?? '').trim(), DAY = 86400000, now = Date.now(), slow = process.env.STORES_URL ? 5 : 3000;
const TITLE = 'Stores waiting for your OK';
const read = (f, otherwise) => (existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : otherwise);
const rows = (list) => `[\n${list.map((r) => JSON.stringify(r)).join(',\n')}\n]`; // one per line keeps the repository small
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
mkdirSync('stores', { recursive: true });
const index = read('stores/index.json', { version: 1, made: '', states: {} });
let trouble = 0;

// --- 1. USDA's list
async function ask(path, options) {
  let last;
  for (let i = 0; i < 4; i++) {
    if (i) await pause(i * slow);
    try { const res = await fetch(`${LIST}${path}?${new URLSearchParams({ f: 'json', ...options })}`, { signal: AbortSignal.timeout(90000) }), j = await res.json(); if (j.error) throw new Error(j.error.message || `code ${j.error.code}`); return j; } catch (e) { last = e; }
  }
  throw last;
}
const KIND = [[/restaurant|farmer/i, ''], [/convenience/i, 'C'], [/super ?store/i, 'U'], [/super/i, 'S'], [/grocery/i, 'G'], [/special/i, 'P'], [/./, 'O']];
const kind = (t) => KIND.find(([re]) => re.test(t ?? ''))?.[1] ?? '';
async function getUsda() {
  const about = await ask('', {}), field = (re) => about.fields?.find((f) => re.test(f.name))?.name;
  const F = { oid: about.objectIdField ?? field(/^objectid$/i), id: field(/^record_?id$/i), name: field(/^store_?name$/i), type: field(/^store_?type$/i), street: field(/^(?:store_?)?street(?:_?address)?$|^address$/i), extra: field(/^additional_?address$/i), city: field(/^city$/i), state: field(/^state$/i), zip: field(/^zip(?:_?code|5)?$/i), lat: field(/^lat/i), lon: field(/^lon/i) };
  const missing = ['oid', 'id', 'name', 'type', 'street', 'city', 'state', 'lat', 'lon'].filter((k) => !F[k]);
  if (missing.length) throw new Error(`USDA's list no longer has: ${missing.join(', ')}. Its columns are ${about.fields?.map((f) => f.name).join(', ')}`);
  const where = '1=1', total = (await ask('/query', { where, returnCountOnly: true })).count, all = new Map();
  if (!total) throw new Error("USDA's list came back empty");
  for (let got = 0; got < total;) {
    const page = (await ask('/query', { where, outFields: Object.values(F).filter(Boolean).join(','), returnGeometry: false, orderByFields: F.oid, resultOffset: got, resultRecordCount: Math.min(about.maxRecordCount ?? 1000, 2000) })).features;
    if (!page?.length) throw new Error(`USDA's list stopped early, after ${got} of ${total}`);
    got += page.length;
    for (const { attributes: a } of page) {
      const k = kind(a[F.type]), lat = Number(a[F.lat]), lon = Number(a[F.lon]), t = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
      if (!k || !/^[A-Z]{2}$/.test(t(a[F.state])) || !a[F.id] || !(lat > 13 && lat < 72)) continue;
      all.set(a[F.id], { state: t(a[F.state]), row: [a[F.id], t(a[F.name]), t(a[F.street]), t(a[F.city]), Number(lat.toFixed(5)), Number(lon.toFixed(5)), k, t(a[F.zip]).slice(0, 5)] });
    }
  }
  const states = {};
  for (const { state, row } of all.values()) (states[state] ??= []).push(row);
  const before = Object.values(index.states).reduce((n, s) => n + s.stores + (s.small ?? 0), 0);
  if (before && all.size < before * 0.8) throw new Error(`USDA's list shrank from ${before} stores to ${all.size}, which is unlikely to be right`);
  // Bodegas and mini-marts go in a file of their own. Phones only fetch it when someone adds a store.
  for (const [state, every] of Object.entries(states)) {
    every.sort((a, b) => a[0] - b[0]);
    const list = every.filter((r) => r[6] !== 'C'), small = every.filter((r) => r[6] === 'C');
    writeFileSync(`stores/${state}-small.json`, rows(small));
    const text = rows(list), mark = createHash('sha1').update(text).digest('hex').slice(0, 10);
    if (index.states[state]?.mark !== mark) writeFileSync(`stores/${state}.json`, text);
    index.states[state] = { stores: list.length, small: small.length, mark };
  }
  index.made = new Date(now).toISOString();
  console.log(`USDA lists ${all.size.toLocaleString()} food stores in ${Object.keys(states).length} states and territories.`);
}

// --- 2. chains registered under company names, found by street address
const SHORT = { avenue: 'ave', street: 'st', boulevard: 'blvd', road: 'rd', drive: 'dr', place: 'pl', turnpike: 'tpke', parkway: 'pkwy', highway: 'hwy', lane: 'ln', north: 'n', south: 's', east: 'e', west: 'w' };
const street = (t) => String(t).toLowerCase().replace(/^(\d+)-(\d+)/, '$1$2').replace(/[^a-z0-9 ]+/g, ' ').trim().split(/\s+/).map((w) => SHORT[w] ?? w).slice(0, 3).join(' ');
async function placeKnown(signs, extra) {
  for (const k of read('known-signs.json', [])) for (const address of k.addresses) {
    const list = read(`stores/${k.state}.json`, []), zip = address.slice(-5), at = street(address.split(',')[0]);
    const hit = list.find((r) => street(r[2]) === at && (!r[7] || r[7] === zip));
    if (hit) { signs[`${k.state}:${hit[0]}`] ??= k.name; continue; }
    const had = extra.find((x) => x.address === address); if (had) continue;
    try { const j = await (await fetch(`${FINDER}?${new URLSearchParams({ address: address.replace(/^(\d+)-(\d+)/, '$1$2'), benchmark: 'Public_AR_Current', format: 'json' })}`, { signal: AbortSignal.timeout(20000) })).json(), c = j.result?.addressMatches?.[0]?.coordinates; if (c) extra.push({ name: k.name, state: k.state, address, lat: Number(c.y.toFixed(5)), lon: Number(c.x.toFixed(5)) }); else console.log(`Couldn't place ${k.name}, ${address}`); } catch { console.log(`Couldn't place ${k.name}, ${address}`); }
  }
}

// --- 3. names shoppers sent in
function readCsv(text) {
  const out = [[]]; let cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) { if (c !== '"') cell += c; else if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false; } else if (c === '"') quoted = true;
    else if (c === ',') { out.at(-1).push(cell); cell = ''; } else if (c === '\n') { out.at(-1).push(cell.replace(/\r$/, '')); cell = ''; out.push([]); } else cell += c;
  }
  out.at(-1).push(cell.replace(/\r$/, '')); return out.filter((r) => r.some(Boolean));
}
async function getSent() {
  if (!SENT) { console.log('No suggestions link yet, so this part was skipped.'); return []; }
  const res = await fetch(SENT, { signal: AbortSignal.timeout(60000) }), text = await res.text();
  if (!res.ok || /^\s*</.test(text)) throw new Error("the suggestions sheet didn't open. Check that it's published as comma-separated values");
  const [head, ...list] = readCsv(text), col = (re) => head.findIndex((h) => re.test(h.trim())), a = col(/^listing$/i), b = col(/^sign$/i), c = col(/^timestamp$/i);
  if (a < 0 || b < 0) throw new Error(`the suggestions sheet needs columns called Listing and Sign. It has: ${head.join(', ')}`);
  return list.slice(-20000).map((r) => { const [, key = '', phone = ''] = /^([A-Z]{2}:\d{1,10})(?::([a-z0-9]{8,16}))?$/.exec((r[a] ?? '').trim()) ?? []; return { key, phone, sign: cleanSign(r[b]), day: (r[c] ?? '').trim().split(/[ T]/)[0] }; }).filter((x) => x.key && x.sign);
}

// --- 4. the owner's list, kept as one GitHub issue with boxes to tick
const git = async (path, options = {}) => { const res = await fetch(`${API}/repos/${REPO}${path}`, { ...options, headers: { authorization: `Bearer ${TOKEN}`, accept: 'application/vnd.github+json', 'user-agent': 'recall-list' }, signal: AbortSignal.timeout(30000) }); if (!res.ok) throw new Error(`GitHub answered with code ${res.status}`); return res.json(); };
const code = (key, sign) => Buffer.from(JSON.stringify([key, sign])).toString('base64url');
async function askOwner(waiting) {
  if (!TOKEN || !REPO) { if (waiting.length) console.log('Waiting:', waiting); return; }
  const body = waiting.length ? `These names don't match what USDA lists at the address, and shoppers haven't settled them yet. If a name is right, tick **Yes**. If it isn't, tick **No**. Nothing else is needed.\n\n${waiting.slice(0, 50).map((w) => `**${w.sign}** for USDA's "${w.listed.replace(/[^\p{L}\p{N} &'.,#/-]/gu, '')}", ${w.where.replace(/[^\p{L}\p{N} &'.,#/-]/gu, '')}${w.now ? `. The map says ${w.now}` : ''}\n- [ ] Yes <!--yes ${code(w.key, w.sign)}-->\n- [ ] No <!--no ${code(w.key, w.sign)}-->`).join('\n\n')}` : 'Nothing is waiting right now.';
  if (!issue) { if (waiting.length) { const post = (more) => git('/issues', { method: 'POST', body: JSON.stringify({ title: TITLE, body, ...more }) }); await post({ assignees: [REPO.split('/')[0]] }).catch(() => post({})); } return; }
  if (issue.body.replace(/\r/g, '') !== body || (issue.state === 'open') !== waiting.length > 0) await git(`/issues/${issue.number}`, { method: 'PATCH', body: JSON.stringify({ body, state: waiting.length ? 'open' : 'closed' }) });
}

// Is this address already a chain? Then a different name there is always the owner's call.
let chains = null;
const run = (name) => words(name).filter((w) => !/^\d+$/.test(w) && !/^(?:inc|llc|corp|co|ltd|store|stores|super|supermarket|market|mart|mini|minimart|food|foods|deli|grocery|gourmet|convenience|gas|corner|candy|news|smoke|shop|and|the|of)$/.test(w)).join(' ');
function isChain(listed) {
  if (!chains) { chains = new Map(); for (const st of Object.keys(index.states)) for (const kind_ of ['', '-small']) for (const r of read(`stores/${st}${kind_}.json`, [])) { const k = run(r[1]); if (k) chains.set(k, (chains.get(k) ?? 0) + 1); } }
  return (chains.get(run(listed)) ?? 0) >= 5;
}
// Three phones, three days, one name.
const alike = (a, b) => a.toLowerCase() === b.toLowerCase() || (fits(a, b) && fits(b, a));
function agreed(all, listed) {
  if (all.some((x) => !alike(x.sign, all[0].sign)) || isChain(listed)) return '';
  const ok = all.filter((x) => x.phone && x.day); if (new Set(ok.map((x) => x.phone)).size < 3 || new Set(ok.map((x) => x.day)).size < 3) return '';
  const ways = {}; for (const x of ok) ways[x.sign] = (ways[x.sign] ?? 0) + 1;
  return Object.entries(ways).sort((a, b) => b[1] - a[1])[0][0];
}

let issue = null;
try {
  if (!(now - Date.parse(index.made) < 6.5 * DAY) || !Object.values(index.states).some((s) => s.small !== undefined) || process.env.FRESH === 'true') { try { await getUsda(); } catch (e) { if (!index.made) throw e; trouble = 1; console.log(`::error::${e.message}. Last week's list was kept.`); } }
  else console.log("USDA's list is less than a week old, so it wasn't fetched again.");
  const saved = read('stores/signs.json', {}), signs = { ...saved.signs }, extra = saved.extra ?? [], no = new Set(saved.no ?? []), cache = {};
  const listing = (key) => { const [state, id] = key.split(':'); cache[state] ??= new Map([...read(`stores/${state}.json`, []), ...read(`stores/${state}-small.json`, [])].map((r) => [String(r[0]), r])); return cache[state].get(id); };
  await placeKnown(signs, extra);
  // Ticked boxes. Only people who can edit this repository can tick them.
  if (TOKEN && REPO) {
    try {
      issue = (await git('/issues?state=all&per_page=100&creator=github-actions%5Bbot%5D')).find((i) => i.title === TITLE && !i.pull_request && i.user?.login === 'github-actions[bot]') ?? null;
      for (const [, answer, data] of (issue?.body ?? '').matchAll(/- \[[xX]\] (?:Yes|No) <!--(yes|no) ([\w-]+)-->/g)) { const [key, sign] = JSON.parse(Buffer.from(data, 'base64url')); if (answer === 'yes') { signs[key] = sign; no.delete(`${key}|${sign.toLowerCase()}`); console.log(`You approved ${sign}.`); } else { no.add(`${key}|${sign.toLowerCase()}`); console.log(`You said no to ${sign}.`); } }
    } catch (e) { trouble = 1; console.log(`::error::Couldn't read your ticked boxes: ${e.message}`); }
  }
  let sent = []; try { sent = await getSent(); } catch (e) { trouble = 1; console.log(`::error::${e.message}`); }
  const waiting = new Map(); let added = 0;
  const votes = Map.groupBy(sent.filter((x) => !no.has(`${x.key}|${x.sign.toLowerCase()}`)), (x) => x.key);
  for (const [key, all] of votes) { const r = listing(key); if (!r || r[6] === 'O' || signs[key]) continue; const name = agreed(all, r[1]); if (name && !fits(name, r[1])) { signs[key] = name; added++; console.log(`Added ${name}: three phones agreed (${r[1]}, ${r[3]} ${key.slice(0, 2)})`); } }
  for (const { key, sign } of sent) {
    const r = listing(key), mark = `${key}|${sign.toLowerCase()}`;
    if (!r || r[6] === 'O' || no.has(mark) || (signs[key] && signs[key].toLowerCase() === sign.toLowerCase())) continue; // unknown listing, not a grocer, refused, or done
    if (!signs[key] && fits(sign, r[1])) { signs[key] = sign; added++; console.log(`Added ${sign} (${r[1]}, ${r[3]} ${key.slice(0, 2)})`); continue; }
    if (signs[key] && (fits(signs[key], sign) || alike(signs[key], sign))) continue; // the same name, written another way
    waiting.set(mark, { key, sign, listed: r[1], where: `${r[2]}, ${r[3]} ${key.slice(0, 2)}`, now: signs[key], times: (waiting.get(mark)?.times ?? 0) + 1 });
  }
  for (const key of Object.keys(signs)) if (existsSync(`stores/${key.slice(0, 2)}.json`) && !listing(key)) { console.log(`${signs[key]} is no longer on USDA's list, so it was removed.`); delete signs[key]; }
  // Small stores that have been named, with their places, since phones don't carry the small-store files.
  const little = Object.keys(signs).sort().map((key) => [key, listing(key)]).filter(([, r]) => r?.[6] === 'C').map(([key, r]) => ({ name: signs[key], state: key.slice(0, 2), lat: r[4], lon: r[5] }));
  const next = { version: 1, signs: Object.fromEntries(Object.entries(signs).sort()), extra, little, no: [...no].sort() }, text = JSON.stringify(next, null, 1);
  writeFileSync('stores/signs.json', text); index.signs = createHash('sha1').update(JSON.stringify([next.signs, extra, little])).digest('hex').slice(0, 10);
  writeFileSync('stores/index.json', JSON.stringify(index));
  const ask_ = [...waiting.values()].filter((w) => signs[w.key]?.toLowerCase() !== w.sign.toLowerCase()).sort((a, b) => b.times - a.times);
  try { await askOwner(ask_); } catch (e) { trouble = 1; console.log(`::error::Couldn't update your list: ${e.message}`); }
  console.log(`${sent.length} suggestions so far. ${added} added just now, ${ask_.length} waiting for your OK, ${Object.keys(signs).length} store names in all.`);
} catch (e) { trouble = 1; console.log(`::error::${e.message}`); }
process.exitCode = trouble;
