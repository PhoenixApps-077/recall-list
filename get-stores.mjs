// THE STORE MAP
// Copies USDA's public list of food stores once a week, one file per state. Every day it also looks at the store names
// that shoppers sent in. A name that agrees with USDA's own listing is added by itself. So is any other name once three
// different phones have agreed on it, on three different days, with nobody disagreeing. The rest wait for the owner's OK.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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
// New York State licenses every food store, and lists the name on the sign next to the company name. That fills in shops
// USDA lists under a company name, and ones that don't take SNAP at all.
const NYS = (process.env.NYS_URL ?? 'https://data.ny.gov/api/v3/views/9a8c-vfzj/export.csv?accessType=DOWNLOAD https://data.ny.gov/resource/9a8c-vfzj.csv?$limit=200000').split(' '); // the second is a spare
const BATCH = process.env.BATCH_URL ?? 'https://geocoding.geo.census.gov/geocoder/locations/addressbatch';
const NOT_FOOD = /pharmac|\bdrugs?\b|\bcvs\b|walgreen|duane|rite aid|dollar|\b99 ?c|gopuff|hotel|\binn\b|\bgym\b|fitness|theat|cinema|staples|marshalls|maxx|home ?goods|best buy|michaels|hudson news|news ?stand|vape|smoke|tobacco|liquor|\bwines?\b|distribut|storage|vending|kiosk|cards?\b|gifts?\b|\btoys?\b|laundr|hardware|home depot|lowe.?s home|burlington|old navy|petco|petsmart|auto|church|school|college|hospital/i;
const CORNER = /\bdeli\b|bodega|convenience|mini ?-?ma?rt|candy|\bgas\b|\bfuel|petro|mobil\b|\bshell\b|sunoco|\bbp\b|exxon|gulf|citgo|getty|speedway|7 ?-?eleven|stewart.?s|cumberland|quick ?chek|express|snack|coffee|caf[eé]|\bnews\b/i;
const SUFFIX = /\b(?:inc|llc|corp|ltd|co|corporation|enterprises?|holdings?)\b\.?\s*(?:#?\d+)?$/i;
const COMPANY = /\b(?:inc|llc|corp|ltd|co|corporation|enterprises?|holdings?)\b\.?\s*(?:#?\d+)?$|^\d+[\d-]*\s/i;
const SHORT = { avenue: 'ave', av: 'ave', street: 'st', boulevard: 'blvd', road: 'rd', drive: 'dr', place: 'pl', turnpike: 'tpke', parkway: 'pkwy', highway: 'hwy', lane: 'ln', north: 'n', south: 's', east: 'e', west: 'w' };
const street = (t) => String(t).toLowerCase().replace(/^(\d+)-(\d+)/, '$1$2').replace(/[^a-z0-9 ]+/g, ' ').trim().split(/\s+/).map((w) => SHORT[w] ?? w.replace(/^(\d+)(?:st|nd|rd|th)$/, '$1')).slice(0, 3).join(' ');
async function getNewYork() {
  const old = new Map(read('stores/new-york-state.json', []).map((r) => [r[0], r]));
  let list = [...old.values()];
  try {
    let text = '', why = '';
    for (const url of NYS) {
      try { const res = await fetch(url, { signal: AbortSignal.timeout(180000) }); if (res.ok) { text = await res.text(); break; } why = `code ${res.status}`; } catch (e) { why = e.message; }
      console.log(`New York State's list didn't come from ${new URL(url).pathname} (${why}).`);
    }
    if (!text) throw new Error(why);
    const [head, ...lines] = readCsv(text.replace(/^\uFEFF/, '')), at = (re) => head.findIndex((h) => re.test(h.replace(/_/g, ' ').trim()));
    const C = { id: at(/^license number$/i), op: at(/^operation type$/i), entity: at(/^entity name$/i), dba: at(/^dba name$/i), no: at(/^street number$/i), road: at(/^street name$/i), city: at(/^city$/i), zip: at(/^zip/i), size: at(/^square/i), geo: at(/^georeference$/i) };
    const gone = Object.keys(C).filter((k) => C[k] < 0); if (gone.length) throw new Error(`its columns have changed (${gone.join(', ')})`);
    const t = (v) => String(v ?? '').replace(/#{2,}/g, ' ').replace(/\s+/g, ' ').trim(), fresh = [];
    for (const r of lines) {
      const id = Number(t(r[C.id])), dba = t(r[C.dba]).replace(/\s+(?:of\s+)?(?:NYC?|NEW YORK)$/i, ''), name = dba && !SUFFIX.test(dba) ? dba : t(r[C.entity]).replace(/\s+(?:of\s+)?(?:NYC?|NEW YORK)(?=\s+(?:inc|corp|llc))/i, '');
      if (!id || id > 99999999 || !/store/i.test(r[C.op] ?? '') || !name || NOT_FOOD.test(name)) continue;
      const [, lon, lat] = /POINT \((-?[\d.]+) (-?[\d.]+)\)/.exec(r[C.geo] ?? '') ?? [], was = old.get(id), road = `${t(r[C.no])} ${t(r[C.road])}`.trim(), same = was?.[2] === road;
      fresh.push([id, name, road, t(r[C.city]), lat ? Number(Number(lat).toFixed(5)) : same ? was[4] : null, lon ? Number(Number(lon).toFixed(5)) : same ? was[5] : null, Number(t(r[C.size]).replace(/,/g, '')) || 0, t(r[C.zip]).slice(0, 5), same ? was[8] ?? 0 : 0]);
    }
    if (fresh.length < Math.max(old.size * 0.8, process.env.NYS_URL ? 1 : 10000)) throw new Error(`only ${fresh.length} stores came back`);
    list = fresh.sort((a, b) => a[0] - b[0]); index.newYork = true;
  } catch (e) { trouble = 1; index.newYork = false; console.log(`::error::New York State's list: ${e.message}. ${old.size ? "Last week's was kept." : 'It was left out.'}`); }
  // Some have no place on the map. The Census Bureau's address finder fills those in, a thousand at a time. Two tries each.
  const lost = list.filter((r) => r[4] === null && r[8] < 2 && /^\d/.test(r[2])), began = Date.now();
  for (let i = 0; i < lost.length && Date.now() - began < 6 * 60000; i += 1000) {
    const some = lost.slice(i, i + 1000), form = new FormData();
    form.append('benchmark', 'Public_AR_Current');
    form.append('addressFile', new Blob([some.map((r) => `${r[0]},"${r[2].replace(/^(\d+)-(\d+)/, '$1$2').replace(/"/g, '')}","${r[3]}",NY,${r[7]}`).join('\n')], { type: 'text/csv' }), 'a.csv');
    try {
      const res = await fetch(BATCH, { method: 'POST', body: form, signal: AbortSignal.timeout(240000) }); if (!res.ok) throw new Error(`code ${res.status}`);
      const found = new Map(readCsv(await res.text()).filter((c) => c[2] === 'Match').map((c) => [Number(c[0]), c[5].split(',').map(Number)]));
      for (const r of some) { const p = found.get(r[0]); r[8]++; if (p?.length === 2 && p[1] > 40 && p[1] < 46) { r[4] = Number(p[1].toFixed(5)); r[5] = Number(p[0].toFixed(5)); } }
    } catch (e) { console.log(`The address finder didn't answer (${e.message}), so it'll be tried again next week.`); break; }
  }
  writeFileSync('stores/new-york-state.json', rows(list));
  console.log(`New York State lists ${list.length.toLocaleString()} food stores. ${list.filter((r) => r[4] === null).length.toLocaleString()} of them couldn't be placed on the map.`);
  return list;
}
// Joins the two by street address. USDA's listing stays, with the name on the sign added if it only had a company name.
function joinNewYork(usda, state) {
  const key = (road, zip) => `${street(road)}|${zip}`, there = new Map(), byKey = new Map();
  for (const r of usda) { const k = key(r[2], r[7]); if (!there.has(k)) there.set(k, []); there.get(k).push(r); }
  for (const s of state) { const k = key(s[2], s[7]), best = byKey.get(k); if (!best || s[6] > best[6]) byKey.set(k, s); } // one sign per address: the biggest shop there
  let named = 0, added = 0;
  for (const [k, s] of byKey) {
    const sign = s[1].replace(/\//g, ' ');
    if (there.has(k)) { for (const r of there.get(k)) if (r[6] !== 'O' && !SUFFIX.test(sign) && COMPANY.test(r[1].split('/').at(-1).trim()) && !fits(sign, r[1])) { r[1] = `${r[1]}/${sign}`; named++; } continue; }
    if (s[4] === null) continue;
    usda.push([9000000000 + s[0], sign, s[2], s[3], s[4], s[5], CORNER.test(sign) ? 'C' : s[6] >= 8000 && /super|market/i.test(sign) ? 'S' : 'P', s[7]]); added++;
  }
  console.log(`${named.toLocaleString()} New York stores got the name on their sign, and ${added.toLocaleString()} more were added.`);
}

// Overture Maps is a free, open list of places, made by Microsoft, Meta, Amazon and others. It adds the food shops that
// USDA doesn't list, in every state, and the names on the signs of those it lists under a company name. The whole list is
// enormous, so DuckDB, a free database tool, reads only the food shops out of it. There's a new edition about once a month.
const CATALOG = process.env.OVERTURE_URL ?? 'https://stac.overturemaps.org/catalog.json', DUCKDB = '1.5.6';
const SHOPS = ['grocery_store', 'butcher_shop', 'specialty_foods_store', 'produce_store', 'health_food_store', 'fishmonger', 'seafood_market', 'cheese_shop', 'imported_food_store', 'herb_and_spice_store'];
const NOT_SHOP = /\b(?:atm|coinstar|bitcoin|western union|lockers?|redbox|catering|restaurant|pizza|pizzeria|grill|cafeteria|pickup|delivery|warehouse|wholesale|corporate|office|headquarters|supplements?|vitamins?|nutrition|herbalife|gnc|cbd|dispensary|cannabis|processing|slaughter|taxidermy|food bank|pantry)\b/i;
const ABROAD = ['PR', 'VI'];
async function getOverture() {
  const res = await fetch(CATALOG, { signal: AbortSignal.timeout(60000) }); if (!res.ok) throw new Error(`its catalog answered with code ${res.status}`);
  const edition = String((await res.json()).latest ?? ''); if (!/^\d{4}-\d\d-\d\d\.\d+$/.test(edition)) throw new Error("its catalog doesn't say which edition is newest");
  if (edition === index.overture?.edition && index.overture.style === 1 && process.env.FRESH !== 'true') { console.log(`Overture's newest edition is still ${edition}, so its stores were kept.`); return null; }
  const dir = mkdtempSync(`${tmpdir()}/overture-`), env = { PATH: process.env.PATH, HOME: dir }; // the tool never sees this repository's secrets
  let tool = process.env.DUCKDB_TOOL;
  if (!tool) {
    const zip = await fetch(`https://github.com/duckdb/duckdb/releases/download/v${DUCKDB}/duckdb_cli-linux-amd64.zip`, { signal: AbortSignal.timeout(120000) }); if (!zip.ok) throw new Error(`the database tool couldn't be downloaded (code ${zip.status})`);
    writeFileSync(`${dir}/duckdb.zip`, Buffer.from(await zip.arrayBuffer())); execFileSync('unzip', ['-q', `${dir}/duckdb.zip`, '-d', dir], { env }); tool = `${dir}/duckdb`; chmodSync(tool, 0o755);
  }
  const quoted = (list) => list.map((x) => `'${x}'`).join(', ');
  const sql = `INSTALL httpfs; LOAD httpfs; SET s3_region = 'us-west-2';
COPY (
  SELECT id, names.primary AS name, addresses[1].freeform AS road, addresses[1].locality AS city, addresses[1].region AS region, addresses[1].country AS country, addresses[1].postcode AS zip,
    CAST(bbox.ymin AS DOUBLE) AS lat, CAST(bbox.xmin AS DOUBLE) AS lon, confidence AS sure
  FROM read_parquet('s3://overturemaps-us-west-2/release/${edition}/theme=places/type=place/*')
  WHERE bbox.xmin BETWEEN -180 AND -64 AND bbox.ymin BETWEEN 17 AND 72
    AND list_has_any(taxonomy.hierarchy, [${quoted(SHOPS)}])
    AND addresses[1].country IN (${quoted(['US', ...ABROAD])})
    AND confidence >= 0.6 AND coalesce(operating_status, 'open') = 'open'
) TO '${dir}/places.json' (FORMAT json);`;
  try { execFileSync(tool, ['-bail', '-c', sql], { env, cwd: dir, timeout: 10 * 60000, stdio: ['ignore', 'ignore', 'pipe'] }); }
  catch (e) { throw new Error(e.code === 'ETIMEDOUT' ? 'reading it took more than 10 minutes' : `the database tool said: ${String(e.stderr ?? e.message).replace(/\s+/g, ' ').trim().slice(0, 400)}`); }
  const t = (v) => String(v ?? '').replace(/\s+/g, ' ').trim(), places = [];
  for (const line of readFileSync(`${dir}/places.json`, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const x = JSON.parse(line), name = t(x.name).replace(/\//g, ' '), state = ABROAD.includes(x.country) ? x.country : t(x.region).toUpperCase().replace(/^US-/, '');
    if (!cleanSign(name) || name.length < 3 || !/^[A-Z]{2}$/.test(state) || SUFFIX.test(name) || NOT_FOOD.test(name) || NOT_SHOP.test(name)) continue;
    places.push({ state, id: 8000000000 + parseInt(createHash('sha1').update(String(x.id)).digest('hex').slice(0, 12), 16) % 1000000000, name, road: t(x.road), city: t(x.city), zip: t(x.zip).slice(0, 5), lat: Number(x.lat.toFixed(5)), lon: Number(x.lon.toFixed(5)), sure: Number(x.sure) || 0 });
  }
  if (places.length < (process.env.DUCKDB_TOOL ? 1 : 20000)) throw new Error(`only ${places.length} food shops came back`);
  index.overture = { edition, style: 1 };
  console.log(`Overture's ${edition} edition has ${places.length.toLocaleString()} US food shops.`);
  return places;
}
const isOverture = (r) => r[0] >= 8000000000 && r[0] < 9000000000;
function joinOverture(states, fresh) {
  let named = 0, added = 0, raised = 0;
  for (const [state, list] of Object.entries(states)) {
    // No new edition? Then what it gave last time is used again, and checked against USDA's newest list.
    const last = fresh ? [] : [...read(`stores/${state}.json`, []), ...read(`stores/${state}-small.json`, [])], was = new Map(last.map((r) => [r[0], r]));
    if (!fresh) for (const r of list) { const w = was.get(r[0]); if (w && r[6] === 'C' && w[6] === 'G') { r[6] = 'G'; raised++; } if (w && !r[1].includes('/') && w[1].startsWith(`${r[1]}/`)) { r[1] = w[1]; named++; } }
    const places = fresh ? fresh.get(state) ?? [] : last.filter(isOverture).map((r) => ({ state, id: r[0], name: r[1], road: r[2], city: r[3], lat: r[4], lon: r[5], zip: r[7], sure: 1 }));
    const there = new Map(), around = new Map(), ids = new Set(), box = (lat, lon) => `${Math.floor(lat / 0.004)},${Math.floor(lon / 0.004)}`, put = (map, k, r) => (map.has(k) ? map.get(k).push(r) : map.set(k, [r]));
    const key = (road, zip) => `${street(road)}|${zip}`, place = (r) => { put(there, key(r[2], r[7]), r); put(around, box(r[4], r[5]), r); ids.add(r[0]); };
    list.forEach(place);
    for (const p of places.sort((a, b) => b.sure - a.sure || a.id - b.id)) {
      const same = (/^\d/.test(p.road) && p.zip && there.get(key(p.road, p.zip))) || [];
      const near = []; for (const a of [-0.004, 0, 0.004]) for (const b of [-0.004, 0, 0.004]) near.push(...(around.get(box(p.lat + a, p.lon + b)) ?? []));
      const far = (r) => Math.hypot((r[4] - p.lat) * 111000, (r[5] - p.lon) * 111000 * Math.cos(p.lat * Math.PI / 180)), twin = [...same, ...near.filter((r) => far(r) < 250)].find((r) => fits(p.name, r[1]) || fits(r[1].split('/').at(-1), p.name));
      // USDA calls some small grocers convenience stores, which phones don't suggest.
      if (twin) { if (twin[6] === 'C' && !CORNER.test(twin[1]) && !CORNER.test(p.name)) { twin[6] = 'G'; raised++; } continue; }
      if (same.length) { for (const r of same) if (r[6] !== 'O' && !isOverture(r) && COMPANY.test(r[1].split('/').at(-1).trim())) { r[1] = `${r[1]}/${p.name}`; named++; if (r[6] === 'C' && !CORNER.test(p.name)) { r[6] = 'G'; raised++; } } continue; }
      if (p.sure < 0.75) continue;
      let id = p.id; while (ids.has(id)) id = id === 8999999999 ? 8000000000 : id + 1;
      const row = [id, p.name, p.road, p.city, p.lat, p.lon, CORNER.test(p.name) ? 'C' : 'G', p.zip]; list.push(row); place(row); added++;
    }
  }
  console.log(`From Overture: ${added.toLocaleString()} stores added, ${named.toLocaleString()} signs named, and ${raised.toLocaleString()} small grocers brought out of the convenience stores.`);
}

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
  const count = all.size + (index.added ?? 0);
  if (before && count < before * 0.8) throw new Error(`USDA's list shrank from ${before} stores to ${count}, which is unlikely to be right`);
  if (states.NY) joinNewYork(states.NY, await getNewYork());
  let places = null;
  try { places = await getOverture(); } catch (e) { trouble = 1; console.log(`::error::Overture's list: ${e.message}. ${index.overture ? "Last time's stores were kept." : 'It was left out, and will be tried again tomorrow.'}`); }
  joinOverture(states, places && Map.groupBy(places, (p) => p.state));
  // Bodegas and mini-marts go in a file of their own. Phones only fetch it when someone adds a store.
  for (const [state, every] of Object.entries(states)) {
    every.sort((a, b) => a[0] - b[0]);
    const list = every.filter((r) => r[6] !== 'C'), small = every.filter((r) => r[6] === 'C');
    writeFileSync(`stores/${state}-small.json`, rows(small));
    const text = rows(list), mark = createHash('sha1').update(text).digest('hex').slice(0, 10);
    if (index.states[state]?.mark !== mark) writeFileSync(`stores/${state}.json`, text);
    index.states[state] = { stores: list.length, small: small.length, mark };
  }
  index.added = Object.values(states).flat().filter((r) => r[0] >= 8000000000).length; index.style = index.overture ? 3 : 2;
  index.made = new Date(now).toISOString();
  console.log(`USDA lists ${all.size.toLocaleString()} food stores in ${Object.keys(states).length} states and territories.`);
}

// --- 2. chains registered under company names, found by street address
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
  if (!(now - Date.parse(index.made) < 6.5 * DAY) || index.style !== 3 || !index.newYork || process.env.FRESH === 'true') { try { await getUsda(); } catch (e) { if (!index.made) throw e; trouble = 1; console.log(`::error::${e.message}. Last week's list was kept.`); } }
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
