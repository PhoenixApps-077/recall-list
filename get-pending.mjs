// Asks FDA for food recalls it hasn't finished rating, plus ones that changed lately, and saves them as pending.json.
// The key comes from this repository's secrets. It is never printed or saved.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const URL_ = process.env.FDA_URL ?? 'https://www.accessdata.fda.gov/rest/iresapi/recalls/';
const user = (process.env.FDA_USER ?? '').trim(), key = (process.env.FDA_KEY ?? '').trim();
const FILE = 'pending.json', DAY = 86400000, now = Date.now(), PAGE = Number(process.env.FDA_PAGE ?? 2500);
const CENTERS = "{'centercd':['CFSAN','HFP']}"; // FDA's food centers, under the old name and the new one
const COLUMNS = 'productid,recalleventid,producttypeshort,recallnum,productdescriptiontxt,codeinformation,productshortreasontxt,firmlegalnam,distributionareasummarytxt,centerclassificationtypetxt,recallinitiationdt,enforcementreportdt,postedinternetdt,eventlmd';
const MEANING = { 401: "FDA didn't accept the key. Check that FDA_USER is the email you registered and FDA_KEY is the whole key, with no spaces.", 418: 'too many rows were asked for at once' };
class Stop extends Error {}

const usDate = (t) => { const d = new Date(t); return `${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}/${d.getUTCFullYear()}`; };
// FDA has several ways to write a date. All of them become 20261227.
const compact = (v) => { const s = String(v ?? '').trim(); if (!s) return ''; const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(s), iso = /^(\d{4})-?(\d\d)-?(\d\d)/.exec(s); if (us) return us[3] + us[1].padStart(2, '0') + us[2].padStart(2, '0'); if (iso) return iso[1] + iso[2] + iso[3]; const t = Date.parse(s.replace(/^(\w+),\s*/, '$1 ')); return Number.isNaN(t) ? '' : new Date(t - new Date(t).getTimezoneOffset() * 60000).toISOString().slice(0, 10).replaceAll('-', ''); };
const text = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();

let calls = 0;
async function page(filter, start) {
  const payload = JSON.stringify({ displaycolumns: COLUMNS, filter, start, rows: PAGE, sort: 'productid', sortorder: 'desc' });
  let last;
  for (let i = 0; i < 4; i++) {
    if (i) await new Promise((r) => setTimeout(r, i * (process.env.FDA_URL ? 10 : 15000)));
    try {
      const res = await fetch(`${URL_}?signature=${Date.now()}${++calls}`, { method: 'POST', signal: AbortSignal.timeout(120000), body: new URLSearchParams({ payload }),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Authorization-User': user, 'Authorization-Key': key, 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' } }); // the same headers as FDA's own example
      const body = await res.text(); let j;
      try { j = JSON.parse(body); } catch { throw new Error(`FDA sent a web page instead of data (code ${res.status})`); }
      const low = Object.fromEntries(Object.entries(j).map(([k, v]) => [k.toUpperCase(), v])), code = Number(low.APIRETURNCODE ?? low.STATUSCODE ?? res.status);
      if (code === 412) return { rows: [], total: 0 };
      if (code !== 400 && code !== 200) throw new Stop(MEANING[code] ?? `FDA answered with code ${code}: ${text(low.MESSAGE).slice(0, 200)}`);
      const r = low.RESULT ?? {}, up = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k.toLowerCase(), v]));
      const rows = Array.isArray(r) ? r.map(up) : (r.DATA ?? r.data ?? []).map((d) => Object.fromEntries((r.COLUMNS ?? r.columns ?? []).map((c, n) => [String(c).toLowerCase(), d[n]])));
      return { rows, total: Number(low.RESULTCOUNT) || 0 };
    } catch (e) { if (e instanceof Stop) throw e; last = e; }
  }
  throw last;
}
async function all(filter) {
  const out = new Map();
  for (let start = 1, n = 0; n < 20; n++, start += PAGE) { const { rows, total } = await page(filter, start); for (const x of rows) out.set(String(x.productid), x); if (rows.length < PAGE || (total > rows.length && out.size >= total)) break; }
  return out;
}

try {
  if (!user || !key) throw new Stop('The key is missing. Add FDA_USER and FDA_KEY under Settings, Secrets and variables, Actions.');
  const pending = await all(`[${CENTERS},{'centerclassificationtypetxt':['NC']}]`);
  // Once rated, a recall leaves the pending list but takes a while to reach FDA's public feed. This covers the gap.
  const recent = await all(`[${CENTERS},{'eventlmdfrom':'${usDate(now - 60 * DAY)}'}]`);
  const oldest = compact(usDate(now - 540 * DAY));
  const recalls = [...new Map([...recent, ...pending]).values()].map((x) => ({
    product_id: String(x.productid), event_id: String(x.recalleventid ?? ''), type: text(x.producttypeshort), recall_number: /^[A-Z]-\d+-\d{4}$/.test(text(x.recallnum)) ? text(x.recallnum) : '',
    product_description: text(x.productdescriptiontxt), code_info: text(x.codeinformation), reason_for_recall: text(x.productshortreasontxt), recalling_firm: text(x.firmlegalnam), distribution_pattern: text(x.distributionareasummarytxt),
    classification: pending.has(String(x.productid)) ? 'Not Yet Classified' : text(x.centerclassificationtypetxt), recall_initiation_date: compact(x.recallinitiationdt), report_date: compact(x.postedinternetdt) || compact(x.enforcementreportdt) || compact(x.eventlmd),
  })).filter((x) => x.product_description && (!x.type || /food|diet/i.test(x.type)) && (x.recall_initiation_date || '9') >= oldest).sort((a, b) => Number(b.product_id) - Number(a.product_id));
  if (!recalls.length) throw new Stop('FDA sent an empty list, which is unlikely to be right.');
  const dated = recalls.filter((x) => x.recall_initiation_date).length; if (dated < recalls.length * 0.8) throw new Stop('The dates are written in a way this job does not understand.');
  const old = existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf8')) : { recalls: [] };
  const same = JSON.stringify(old.recalls) === JSON.stringify(recalls), n = recalls.filter((x) => x.classification === 'Not Yet Classified').length;
  console.log(`${n} recalls FDA is still rating, and ${recalls.length - n} others that changed in the last 60 days.`);
  console.log('Newest:', recalls.slice(0, 5).map((x) => `${x.recall_initiation_date} ${x.recalling_firm}: ${x.product_description.slice(0, 70)}`).join('\n        '));
  if (same && now - Date.parse(old.made) < 20 * 3600000) console.log('Nothing new since last time.');
  else { writeFileSync(FILE, JSON.stringify({ version: 1, made: new Date(now).toISOString(), recalls }, null, 0).replaceAll('},{', '},\n{')); console.log('Saved.'); }
} catch (e) { console.log(`::error::${e.message}`); console.log('The last good list was kept.'); process.exitCode = 1; }
