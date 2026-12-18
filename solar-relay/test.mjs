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
  throw new Error("unexpected " + url);
};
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

T = Date.parse("2026-12-18T02:30:00Z"); power = 0; // 21:30 local, night
await call("/data");
assert.equal(pulls(), 3, "night pull after 4 h");
T += 120 * minute; await call("/data");
assert.equal(pulls(), 3, "no night pull inside 4 h");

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

T += 31 * minute;
kv.set("calls", JSON.stringify({ month: "2026-12", n: 900, day: "2026-12-18", dn: 0, t: 0 }));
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

console.log("relay ok,", log.length, "fetches");
