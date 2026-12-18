import { handle } from "../lib.js";

// Storage is Upstash Redis (Vercel Marketplace). Its integration adds these variables to the project.
const redis = (env) => {
  const url = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL, token = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  const run = async (...cmd) => {
    const r = await fetch(url, { method: "POST", headers: { authorization: "Bearer " + token }, body: JSON.stringify(cmd) });
    if (!r.ok) throw new Error("redis " + r.status);
    return (await r.json()).result;
  };
  return { get: (k) => run("GET", k), put: (k, v) => run("SET", k, v), delete: (k) => run("DEL", k) };
};

export function GET(request) {
  const store = redis(process.env);
  if (!store) return new Response("Storage is not connected: add an Upstash Redis database to this Vercel project.", { status: 500 });
  return handle(request, { ...process.env, SYSTEM_ID: process.env.SYSTEM_ID || "6459591", SOLAR: store });
}
