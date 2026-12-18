// Solar relay logic (Enphase Monitoring API v4). Storage is passed in as env.SOLAR with get/put/delete on strings.
//   /data                        public: cached production numbers, nothing secret in them
//   /login                       sends you to Enphase to approve access (once, or when re-authorization is needed)
//   /auth?k=ADMIN_KEY&code=...   stores the tokens (once)

const OAUTH = "https://api.enphaseenergy.com/oauth";
const API = "https://api.enphaseenergy.com/api/v4/systems";
const REDIRECT = "https://api.enphaseenergy.com/oauth/redirect_uri";
const TZ = "America/New_York";
const MONTH_CAP = 900; // the Watt plan is about 1,000 requests a month: stay under it
const DAY_MIN = 30; // minutes between Enphase calls while producing
const DAWN_MIN = 60; // 6:00 to 20:30 local, but not producing (yet, or any more)
const NIGHT_MIN = 240; // the rest of the night

const reply = (body, status = 200, type = "application/json") =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": type, "cache-control": "no-store" } });

function local(now) {
  const p = {};
  for (const x of new Intl.DateTimeFormat("en-CA", { timeZone: TZ, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(now))) p[x.type] = x.value;
  const left = new Date(Date.UTC(+p.year, +p.month, 0)).getUTCDate() - +p.day + 1;
  return { date: `${p.year}-${p.month}-${p.day}`, month: `${p.year}-${p.month}`, min: +p.hour * 60 + +p.minute, left };
}

// Calls used this month and today. Each day may use its share of what is left of the month.
function budget(c, loc) {
  const n = c && c.month === loc.month ? c.n : 0, dn = c && c.day === loc.date ? c.dn : 0;
  return { n, dn, t: c ? c.t || 0 : 0, ok: dn < Math.ceil((MONTH_CAP - n) / loc.left) };
}

function minAge(d, loc) {
  if (loc.min < 360 || loc.min > 1230) return NIGHT_MIN;
  return d && d.powerW > 0 ? DAY_MIN : DAWN_MIN;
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
  const c = budget(JSON.parse((await env.SOLAR.get("calls")) || "null"), loc);
  if (!reauth && now - Math.max(d ? d.asOf : 0, c.t) >= minAge(d, loc) * 60000) {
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
  return reply({ v: 1, ok: !!d, status: reauth ? "reauth" : "ok", err, now, ...d });
}
