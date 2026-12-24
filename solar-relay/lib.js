// Solar relay logic (Enphase Monitoring API v4). Storage is passed in as env.SOLAR with get/put/delete on strings.
//   /data                        public: cached production numbers, nothing secret in them
//   /login                       sends you to Enphase to approve access (once, or when re-authorization is needed)
//   /auth?k=ADMIN_KEY&code=...   stores the tokens (once)

const OAUTH = "https://api.enphaseenergy.com/oauth";
const API = "https://api.enphaseenergy.com/api/v4/systems";
const REDIRECT = "https://api.enphaseenergy.com/oauth/redirect_uri";
const TZ = "America/New_York";
const MONTH_CAP = 960; // the Watt plan is 1,000 requests a month: stay under it
const MIN_GAP = 10; // never ask more often than this, in minutes
const MAX_GAP = 90; // and when the day's allowance is nearly spent, never wait longer than this inside daylight
// Roughly where the panels are (city level), only to work out sunrise and sunset. Calls are spread over daylight; none at night.
const LAT = 39.2, LON = -77.3;
// THE ONE FLAG FOR THE METER. Until this moment the consumption sensors read backwards, so real use = 2 x solar - what Enphase reports.
// The meter was swapped on the morning of Dec 24, 2026; from then on Enphase's number is used as it is. If the new one turns out
// to be backwards too, set a date far ahead ("2099-01-01T00:00:00-05:00"). If this is wrong, the night hours come out impossible and no use is shown.
const CT_REVERSED_UNTIL = "2026-12-24T09:00:00-05:00";
const USE_END = 23 * 60 + 30; // last look at home use, in local minutes

const reply = (body, status = 200, type = "application/json") =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": type, "cache-control": "no-store" } });

function local(now) {
  const p = {};
  for (const x of new Intl.DateTimeFormat("en-CA", { timeZone: TZ, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(now))) p[x.type] = x.value;
  const left = new Date(Date.UTC(+p.year, +p.month, 0)).getUTCDate() - +p.day + 1;
  const min = +p.hour * 60 + +p.minute, doy = (Date.UTC(+p.year, +p.month - 1, +p.day) - Date.UTC(+p.year, 0, 0)) / 864e5;
  const off = Math.round((Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - Math.floor(now / 6e4) * 6e4) / 6e4); // local minus UTC, in minutes
  return { date: `${p.year}-${p.month}-${p.day}`, month: `${p.year}-${p.month}`, min, left, doy, off };
}

// The daylight window in local minutes: a little before sunrise to a little after sunset.
function window_(loc) {
  const rad = Math.PI / 180, dec = 23.44 * rad * Math.sin(2 * Math.PI * (284 + loc.doy) / 365);
  const half = Math.acos(Math.max(-1, Math.min(1, -Math.tan(LAT * rad) * Math.tan(dec)))) / rad * 4; // minutes from solar noon to sunset
  const noon = 720 - 4 * LON + loc.off;
  return { start: noon - half - 15, end: noon + half + 30 };
}

// Calls used this month and today. Each day may use its share of what is left of the month.
function budget(c, loc) {
  const n = c && c.month === loc.month ? c.n : 0, dn = c && c.day === loc.date ? c.dn : 0;
  return { n, dn, t: c ? c.t || 0 : 0, ok: dn < Math.ceil((MONTH_CAP - n + dn) / loc.left) };
}

// Home use comes in 15-minute steps for the whole day so far, so a look every 2 hours misses nothing (every hour if calls are plentiful).
const useGap = (loc, c) => (Math.ceil((MONTH_CAP - c.n + c.dn) / loc.left) >= 45 ? 60 : 120);
function useCalls(loc, c, w) { // calls that home use still needs today: 2 a look in daylight (use and solar), 1 in the evening
  const g = useGap(loc, c);
  return Math.ceil(Math.max(0, w.end - Math.max(loc.min, w.start)) / g) * 2 + Math.ceil(Math.max(0, USE_END - Math.max(loc.min, w.end)) / g);
}

// Minutes to wait before the next Enphase call, or null for none. Daylight gets the whole day's allowance, spread evenly;
// the night gets nothing except one closing call after dark, so the day's final total is saved.
function wait(d, loc, c) {
  const w = window_(loc), lastMin = d && d.date === loc.date ? local(d.asOf).min : -1;
  if (loc.min < w.start) return null;
  if (loc.min > w.end) return lastMin < w.end ? 0 : null;
  const allowance = Math.ceil((MONTH_CAP - c.n + c.dn) / loc.left), slots = Math.max(1, allowance - c.dn - 1 - useCalls(loc, c, w)); // keep 1 for the closing call, and those for home use
  return Math.min(MAX_GAP, Math.max(MIN_GAP, Math.ceil((w.end - Math.max(loc.min, w.start)) / slots)));
}

async function oauth(env, query) {
  const r = await fetch(`${OAUTH}/token?${query}`, { method: "POST", headers: { authorization: "Basic " + btoa(`${env.CLIENT_ID}:${env.CLIENT_SECRET}`) } });
  if (!r.ok) throw Object.assign(new Error("oauth " + r.status), { status: r.status });
  const t = await r.json();
  // Enphase issues a new refresh token with every refresh: always keep the newest pair.
  const tok = { access: t.access_token, refresh: t.refresh_token, exp: Date.now() + (t.expires_in || 86400) * 1000 };
  await env.SOLAR.put("tok", JSON.stringify(tok));
  await env.SOLAR.delete("reauth");
  return tok;
}

async function accessToken(env) {
  const get = async () => JSON.parse((await env.SOLAR.get("tok")) || "null");
  let tok = await get();
  if (!tok) return null;
  if (tok.exp - Date.now() > 300000) return tok.access;
  try {
    return (await oauth(env, `grant_type=refresh_token&refresh_token=${encodeURIComponent(tok.refresh)}`)).access;
  } catch (e) {
    tok = await get(); // another request may have refreshed it first
    if (tok && tok.exp - Date.now() > 300000) return tok.access;
    if ([400, 401, 403].includes(e.status)) await env.SOLAR.put("reauth", "1"); // refresh token is dead: sign in again
    return null;
  }
}

async function pull(env, d, now, loc) {
  const at = await accessToken(env);
  if (!at) return { d, err: "auth" };
  const r = await fetch(`${API}/${env.SYSTEM_ID}/summary?key=${encodeURIComponent(env.API_KEY)}`, { headers: { authorization: "Bearer " + at } });
  if (!r.ok) {
    if (r.status === 401) await env.SOLAR.put("tok", JSON.stringify({ ...JSON.parse(await env.SOLAR.get("tok")), exp: 0 }));
    return { d, err: "enphase " + r.status };
  }
  const s = await r.json(), sd = s.summary_date || loc.date, wh = s.energy_today || 0;
  const curve = d && d.date === loc.date ? d.curve.filter((p) => Math.abs(p[0] - loc.min) > 4).slice(-150) : [];
  curve.push([loc.min, s.current_power || 0]);
  const all = { ...(d ? d.days : {}), [sd]: wh };
  const days = Object.fromEntries(Object.keys(all).sort().slice(-14).map((k) => [k, all[k]]));
  return {
    d: {
      asOf: now, date: loc.date, powerW: s.current_power || 0, todayWh: sd === loc.date ? wh : 0,
      lifetimeWh: s.energy_lifetime || 0, reportAt: (s.last_report_at || 0) * 1000, sys: s.status || "", curve, days,
    },
  };
}

// 15-minute home use, from Enphase's consumption meter and the inverters' own production. Only today's hourly averages are given out.
async function pullUse(env, u, now, loc, c) {
  const w = window_(loc), dayStart = Math.floor(now / 60000) * 60 - loc.min * 60, at = await accessToken(env);
  const next = { date: loc.date, flag: CT_REVERSED_UNTIL, t: now, p: u && u.date === loc.date ? u.p : {}, last: u && u.date === loc.date ? u.last : -1, pt: u && u.date === loc.date ? u.pt : -1, out: u && u.date === loc.date ? u.out : null, err: null, stop: false };
  if (!at) return { ...next, err: "auth" };
  const get = async (path) => {
    const r = await fetch(`${API}/${env.SYSTEM_ID}/telemetry/${path}?start_at=${dayStart}&granularity=day&key=${encodeURIComponent(env.API_KEY)}`, { headers: { authorization: "Bearer " + at } });
    if (!r.ok) throw Object.assign(new Error(path), { err: `${path} ${r.status}`, stop: [401, 403, 404].includes(r.status) }); // not in the plan: stop asking today
    // each interval as [quarter of the day it lies in, minute it ends, Wh]
    return ((await r.json()).intervals || []).flat().filter((x) => x && x.end_at).map((x) => { const l = local(x.end_at * 1000 - 1000); return l.date === loc.date ? [Math.floor(l.min / 15), l.min + 1, x.enwh] : null; }).filter((x) => x && Number.isFinite(x[2]));
  };
  try {
    if (next.pt < w.end) { // after dark today's solar is final: no need to ask again
      const p = await get("production_micro");
      next.p = {}; next.last = -1; next.pt = loc.min;
      for (const [q, end, wh] of p) { next.p[q] = (next.p[q] || 0) + wh; next.last = Math.max(next.last, end); }
    }
    const raw = {};
    for (const [q, , wh] of await get("consumption_meter")) raw[q] = (raw[q] || 0) + wh;
    next.out = homeUse(raw, next.p, next.last, w, dayStart);
    if (next.out.meter) next.err = "meter";
  } catch (e) { next.err = e.err || "fetch"; next.stop = !!e.stop; }
  return next;
}

function homeUse(raw, p, last, w, dayStart) {
  const until = Date.parse(CT_REVERSED_UNTIL) / 1000;
  const use = {}; let dark = 0, bad = 0, reported = 0;
  for (const k of Object.keys(raw)) {
    const q = +k, isDark = (q + 1) * 15 <= w.start || q * 15 >= w.end;
    if (!isDark && (q + 1) * 15 > last) continue; // solar for this quarter hour is not in yet
    const sun = p[q] || 0, wh = dayStart + q * 900 < until ? 2 * sun - raw[q] : raw[q], fine = wh >= 5 && wh <= 6000; // a home never uses nothing: under 20 W is a wrong reading
    reported += raw[q];
    if (isDark) { dark++; if (!fine) bad++; }
    if (fine) use[q] = wh;
  }
  const hourly = (o) => { const h = {}; for (const k of Object.keys(o)) (h[Math.floor(k / 4)] ||= []).push(o[k]); return Object.keys(h).map(Number).sort((a, b) => a - b).map((i) => [i, h[i]]); };
  const solar = {}; for (let q = 0; (q + 1) * 15 <= last; q++) solar[q] = p[q] || 0;
  const meter = dark > 0 && bad > dark / 2; // with no sun the reading must be plain use: if not, the flag is wrong or the meter is, so show none of it
  const avg = ([h, v]) => [h, Math.round(v.reduce((a, b) => a + b, 0) / v.length * 4)];
  return { meter, hours: meter ? [] : hourly(use).filter(([, v]) => v.length >= 2).map(avg), solar: hourly(solar).filter(([, v]) => v.length === 4).map(avg),
    wh: meter ? 0 : Math.round(Object.values(use).reduce((a, b) => a + b, 0)), reportedWh: Math.round(reported), bad };
}

export async function handle(req, env) {
  const u = new URL(req.url), now = Date.now(), loc = local(now);
  const route = u.searchParams.get("r") || u.pathname.replace(/^\//, ""); // vercel.json rewrites add ?r=
  if (route === "login")
    return Response.redirect(`https://api.enphaseenergy.com/oauth/authorize?response_type=code&client_id=${env.CLIENT_ID}&redirect_uri=${REDIRECT}`, 302);
  if (route === "auth") {
    if (!env.ADMIN_KEY || u.searchParams.get("k") !== env.ADMIN_KEY) return reply("Forbidden", 403, "text/plain");
    try {
      await oauth(env, `grant_type=authorization_code&redirect_uri=${REDIRECT}&code=${encodeURIComponent(u.searchParams.get("code") || "")}`);
    } catch (e) {
      return reply(`Enphase said no (${e.status}). A code works once and expires quickly: open /login again for a fresh one.`, 400, "text/plain");
    }
    return reply("Connected. Open /data to check it, then close this tab.", 200, "text/plain");
  }
  if (route !== "data") return reply("Not found", 404, "text/plain");

  let d = JSON.parse((await env.SOLAR.get("data")) || "null");
  let reauth = !(await env.SOLAR.get("tok")) || !!(await env.SOLAR.get("reauth")), err = null;
  let c = budget(JSON.parse((await env.SOLAR.get("calls")) || "null"), loc), use = JSON.parse((await env.SOLAR.get("use")) || "null");
  const gap = wait(d, loc, c);
  if (!reauth && gap !== null && now - Math.max(d ? d.asOf : 0, c.t) >= gap * 60000) {
    if (!c.ok) err = "budget";
    else {
      await env.SOLAR.put("calls", JSON.stringify({ month: loc.month, n: c.n + 1, day: loc.date, dn: c.dn + 1, t: now }));
      try {
        const r = await pull(env, d, now, loc);
        d = r.d;
        err = r.err || null;
        if (r.d) await env.SOLAR.put("data", JSON.stringify(r.d));
      } catch (e) {
        err = "fetch";
      }
      reauth = !!(await env.SOLAR.get("reauth"));
    }
  }
  // Home use, on its own slower clock.
  c = budget(JSON.parse((await env.SOLAR.get("calls")) || "null"), loc);
  const w = window_(loc), today = use && use.date === loc.date && use.flag === CT_REVERSED_UNTIL, cost = today && use.pt >= w.end ? 1 : 2;
  if (!reauth && loc.min >= w.start && loc.min <= USE_END && !(today && use.stop) && (!today || now - use.t >= useGap(loc, c) * 60000) && c.dn + cost <= Math.ceil((MONTH_CAP - c.n + c.dn) / loc.left) && c.n + cost <= MONTH_CAP) {
    await env.SOLAR.put("calls", JSON.stringify({ month: loc.month, n: c.n + cost, day: loc.date, dn: c.dn + cost, t: c.t }));
    use = await pullUse(env, today ? use : null, now, loc, c);
    await env.SOLAR.put("use", JSON.stringify(use));
  }
  const shown = use && use.date === loc.date ? { asOf: use.t, err: use.err, ...(use.out || { hours: [], solar: [], wh: 0 }) } : null;
  return reply({ v: 1, ok: !!d, status: reauth ? "reauth" : "ok", err, now, ...d, use: shown });
}
