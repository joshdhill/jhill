// Local test with a fake storage and a fake Enphase. Run: node test.mjs
import { handle } from "./lib.js";
import { GET } from "./api/relay.js";
import assert from "node:assert/strict";

const kv = new Map();
const env = {
  CLIENT_ID: "cid", CLIENT_SECRET: "sec", API_KEY: "apikey", ADMIN_KEY: "adm", SYSTEM_ID: "6459591",
  SOLAR: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => void kv.set(k, v), delete: async (k) => void kv.delete(k) },
};

let T = Date.parse("2026-12-17T17:00:00Z"); // 12:00 in Maryland
Date.now = () => T;
const sd = () => new Date(T - 5 * 3600e3).toISOString().slice(0, 10);
const log = [];
let power = 3200, today = 14000, life = 90000, tokenStatus = 200, n = 0;
globalThis.fetch = async (url, opts = {}) => {
  url = String(url);
  log.push((opts.method || "GET") + " " + url);
  if (url.startsWith("https://fake-redis.test")) { // Upstash REST: POST a JSON command, get {result}
    const [cmd, k, v] = JSON.parse(opts.body);
    assert.equal(opts.headers.authorization, "Bearer redis-token");
    if (cmd === "GET") return new Response(JSON.stringify({ result: kv.get(k) ?? null }));
    if (cmd === "SET") { kv.set(k, v); return new Response(JSON.stringify({ result: "OK" })); }
    if (cmd === "DEL") { kv.delete(k); return new Response(JSON.stringify({ result: 1 })); }
    throw new Error("unexpected redis command " + cmd);
  }
  if (url.includes("/oauth/token")) {
    assert.ok(opts.headers.authorization.startsWith("Basic "));
    if (tokenStatus !== 200) return new Response("{}", { status: tokenStatus });
    n++;
    return new Response(JSON.stringify({ access_token: "a" + n, refresh_token: "r" + n, expires_in: 86399 }));
  }
  if (url.includes("/summary")) {
    assert.ok(opts.headers.authorization.startsWith("Bearer a"));
    return new Response(JSON.stringify({ current_power: power, energy_today: today, energy_lifetime: life, summary_date: sd(), last_report_at: Math.floor(T / 1000), status: "normal" }));
  }
  if (url.includes("/telemetry/")) {
    const a = +new URL(url).searchParams.get("start_at"), micro = url.includes("production_micro"), step = micro ? 300 : 900, iv = [];
    assert.equal(new Date(a * 1000).toISOString().slice(11, 19), "05:00:00", "starts at local midnight");
    if (denyUse) return new Response("{}", { status: 401 });
    for (let e = a + step; e <= T / 1000 - 600; e += step) {
      const m = (e - a) / 60, sun = m > 460 && m <= 1000 ? 4000 : 0, home = HOME, wh = (w) => Math.round(w * step / 3600);
      if (micro) { if (m > 460 && m <= 1000) iv.push({ end_at: e, devices_reporting: 24, powr: sun, enwh: wh(sun) }); }
      else iv.push({ end_at: e, devices_reporting: 1, enwh: mode === "reversed" || (mode === "swap" && m <= 540) ? wh(2 * sun - home) : mode === "clamped" ? Math.max(0, wh(2 * sun - home)) : wh(home) });
    }
    return new Response(JSON.stringify({ system_id: 1, granularity: "day", intervals: iv }));
  }
  throw new Error("unexpected " + url);
};
let mode = "reversed", denyUse = false; const HOME = 1200;
const call = async (path) => {
  const r = await handle(new Request("https://x.test" + path), env);
  const type = r.headers.get("content-type") || "";
  return { status: r.status, loc: r.headers.get("location"), body: type.includes("json") ? await r.json() : await r.text() };
};
const pulls = () => log.filter((l) => l.includes("/summary")).length;
const minute = 60e3;

let r = await call("/data");
assert.equal(r.body.status, "reauth"); assert.equal(r.body.ok, false);
assert.equal((await call("/auth?k=bad&code=x")).status, 403);
assert.equal((await call("/auth?k=adm&code=abc")).status, 200);
r = await call("/login");
assert.equal(r.status, 302); assert.ok(r.loc.includes("client_id=cid"));

r = await call("/data");
assert.equal(r.body.status, "ok"); assert.equal(r.body.powerW, 3200); assert.equal(r.body.todayWh, 14000);
assert.equal(r.body.lifetimeWh, 90000); assert.deepEqual(r.body.curve, [[720, 3200]]);
await call("/data");
assert.equal(pulls(), 1, "second request inside 30 min is served from cache");

T += 31 * minute; power = 2900; today = 15500;
r = await call("/data");
assert.equal(pulls(), 2); assert.equal(r.body.curve.length, 2); assert.equal(r.body.todayWh, 15500);

T = Date.parse("2026-12-17T22:45:00Z"); power = 0; today = 17000; // 17:45 local, after sunset: one closing call
r = await call("/data");
assert.equal(pulls(), 3, "one closing call after dark"); assert.equal(r.body.todayWh, 17000);
T += 20 * minute; await call("/data");
assert.equal(pulls(), 3, "only one closing call");
T = Date.parse("2026-12-18T02:30:00Z"); await call("/data"); // 21:30 local
T = Date.parse("2026-12-18T08:00:00Z"); await call("/data"); // 03:00 local
assert.equal(pulls(), 3, "no calls at night at all");

T = Date.parse("2026-12-18T17:00:00Z"); power = 3000; today = 2000; life = 92000; // next day, token expired
r = await call("/data");
assert.ok(log.some((l) => l.includes("grant_type=refresh_token&refresh_token=r1")), "refreshes with the stored refresh token");
assert.equal(r.body.curve.length, 1, "curve restarts each day");
assert.deepEqual(Object.keys(r.body.days), ["2026-12-17", "2026-12-18"]);
assert.equal(r.body.lifetimeWh, 92000);

T += 31 * minute;
kv.set("tok", JSON.stringify({ access: "x", refresh: "dead", exp: 0 })); tokenStatus = 400;
r = await call("/data");
assert.equal(r.body.status, "reauth"); assert.equal(r.body.lifetimeWh, 92000, "keeps showing last values");
tokenStatus = 200;
assert.equal((await call("/auth?k=adm&code=fresh")).status, 200);
assert.equal((await call("/data")).body.status, "ok");

T += 100 * minute; // budget spent: the wait stretches to the 90-minute maximum, then the guard refuses
kv.set("calls", JSON.stringify({ month: "2026-12", n: 960, day: "2026-12-18", dn: 0, t: 0 }));
const before = pulls(); r = await call("/data");
assert.equal(pulls(), before); assert.equal(r.body.err, "budget");

// The Vercel entry: route comes from ?r= (set by vercel.json) and storage is Upstash REST.
assert.equal((await GET(new Request("https://x.test/api/relay?r=data"))).status, 500, "says so when storage is missing");
process.env.KV_REST_API_URL = "https://fake-redis.test"; process.env.KV_REST_API_TOKEN = "redis-token";
process.env.CLIENT_ID = "cid"; process.env.CLIENT_SECRET = "sec"; process.env.API_KEY = "apikey"; process.env.ADMIN_KEY = "adm";
T += 31 * minute;
const v = await GET(new Request("https://x.test/api/relay?r=data"));
assert.equal(v.status, 200); assert.equal((await v.json()).status, "ok");
assert.equal((await GET(new Request("https://x.test/api/relay?r=auth&k=adm&code=zz"))).status, 200);
assert.equal((await GET(new Request("https://x.test/api/relay?r=nope"))).status, 404);

// Pace: a December day has about 9.5 h of daylight, so the 29 or so calls of a day come every ~20 minutes, never faster than 10.
{ const kv0 = new Map(kv); kv.set("calls", JSON.stringify({ month: "2026-12", n: 523, day: "2026-12-19", dn: 0, t: 0 })); const mark = log.length;
  for (let i = 0; i < 40; i++) { T = Date.parse("2026-12-19T11:30:00Z") + i * 5 * minute; await call("/data"); } // 06:30 onwards, polled every 5 minutes
  const used = log.slice(mark).filter((l) => l.includes("/summary")).length; assert.ok(used >= 5 && used <= 9, "no calls before sunrise, then about one every 22 min: " + used); }
// Home use beside solar: a whole day, polled every 15 minutes, with the meter backwards.
const day = async (n0, every = 15, on = "2026-12-20") => { kv.delete("use"); kv.delete("data"); kv.set("calls", JSON.stringify({ month: "2026-12", n: n0, day: "", dn: 0, t: 0 })); const mark = log.length; let last;
  const t0 = Date.parse(on + "T05:00:00Z"); for (let t = t0; t < t0 + 24 * 60 * minute - minute; t += every * minute) { T = t; last = (await call("/data")).body; }
  const l = log.slice(mark).filter((x) => x.includes("/systems/")); return { last, all: l.length, sum: l.filter((x) => x.includes("/summary")).length, use: l.filter((x) => x.includes("/telemetry/")).length }; };
{ const x = await day(588), u = x.last.use; // 588 used, 12 days left: a share of 31
  console.log("day:", x.all, "calls,", x.sum, "summary,", x.use, "home use;", u.hours.length, "hours,", u.wh, "Wh");
  assert.ok(x.all <= 31 && x.sum >= 12, "stays in the share"); assert.equal(u.err, null); assert.ok(u.hours.length >= 21);
  assert.ok(u.hours.every(([, w]) => Math.abs(w - HOME) < 60), "true use comes out of a backwards meter: " + JSON.stringify(u.hours));
  assert.deepEqual(u.solar.find((h) => h[0] === 12), [12, 3996]);
  mode = "right"; const y = await day(588); assert.equal(y.last.use.err, "meter", "a fixed meter with the old flag shows nothing"); assert.equal(y.last.use.hours.length, 0); assert.ok(y.last.use.solar.length > 5);
  mode = "clamped"; assert.equal((await day(588)).last.use.err, "meter");
  // The swap: backwards until 9 AM on Dec 24, right after it, and right all day from Dec 25.
  mode = "swap"; const s1 = (await day(700, 15, "2026-12-24")).last.use; assert.equal(s1.err, null); assert.ok(s1.hours.length >= 21 && s1.hours.every(([, w]) => Math.abs(w - HOME) < 60), "swap day: " + JSON.stringify(s1.hours));
  mode = "right"; const s2 = (await day(730, 15, "2026-12-25")).last.use; assert.equal(s2.err, null); assert.ok(s2.hours.length >= 21 && s2.hours.every(([, w]) => Math.abs(w - HOME) < 60));
  mode = "reversed"; assert.equal((await day(730, 15, "2026-12-25")).last.use.err, "meter", "still backwards after the swap: shows nothing");
  mode = "reversed"; denyUse = true; const z = await day(588); assert.equal(z.last.use.err, "production_micro 401"); assert.equal(z.use, 1, "asks once a day if the plan says no"); assert.equal(z.last.status, "ok"); denyUse = false;
}
console.log("relay ok,", log.length, "fetches");
