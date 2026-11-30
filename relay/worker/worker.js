// Посредник pia в Cloudflare. Вход как у Yab: агент подключается к https://<воркер>/mcp,
// открывается страница входа, туда вводится код, который pia говорит в окне (relay/code.mjs → /admin/code).
// pia на Mac держит сюда WebSocket (/connect?key=PIA_KEY); запросы агентов пересылаются в pia.
import { DurableObject } from "cloudflare:workers";
import { OAuthProvider } from "@cloudflare/workers-oauth-provider";

const te = new TextEncoder();
const eq = (a, b) => typeof a === "string" && typeof b === "string" && a.length === b.length && crypto.subtle.timingSafeEqual(te.encode(a), te.encode(b));
const relay = (env) => env.RELAY.get(env.RELAY.idFromName("pia"));
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const bearer = (req) => (/^Bearer\s+(.+)$/i.exec(req.headers.get("authorization") || "") || [])[1];

function page(body) {
  return new Response(`<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Подключение к pia</title>
<style>body{font:17px -apple-system,system-ui,sans-serif;background:#f4f4f2;color:#222;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}
.c{background:#fff;padding:32px;border-radius:18px;max-width:360px;width:90%;box-shadow:0 4px 30px #0001}h1{font-size:22px;margin:0 0 8px}p{color:#666;margin:0 0 20px;line-height:1.4}
input{font:600 28px ui-monospace,monospace;letter-spacing:6px;text-align:center;width:100%;box-sizing:border-box;padding:12px;border:1px solid #ccc;border-radius:12px;text-transform:uppercase}
button{margin-top:14px;width:100%;padding:14px;font:600 17px -apple-system,sans-serif;border:0;border-radius:12px;background:#222;color:#fff}.e{color:#c33}</style></head>
<body><div class="c">${body}</div></body></html>`, { headers: { "content-type": "text/html; charset=utf-8" } });
}
function form(sid, client, err) {
  return page(`<h1>Подключение к pia</h1><p>Агент «${esc(client)}» просит доступ. Попроси у pia: «дай код для подключения» — и введи его здесь.</p>
${err ? `<p class="e">${esc(err)}</p>` : ""}<form method="post" action="/authorize"><input type="hidden" name="sid" value="${esc(sid)}">
<input name="code" autocomplete="one-time-code" maxlength="6" autofocus required><button>Подключить</button></form>`);
}

const site = {
  async fetch(req, env) {
    const url = new URL(req.url);
    const stub = relay(env);
    if (url.pathname === "/connect") {
      if (!eq(url.searchParams.get("key"), env.PIA_KEY)) return new Response("нет", { status: 401 });
      return stub.fetch(req);
    }
    if (url.pathname.startsWith("/admin/")) {
      if (!eq(bearer(req), env.PIA_KEY)) return new Response("нет", { status: 401 });
      if (url.pathname === "/admin/code") return stub.fetch(new Request("https://do/code", { method: "POST" }));
      if (url.pathname === "/admin/grants" && req.method === "GET") return Response.json(await env.OAUTH_PROVIDER.listUserGrants("owner"));
      if (url.pathname === "/admin/grants" && req.method === "DELETE") { await env.OAUTH_PROVIDER.revokeGrant(url.searchParams.get("id"), "owner"); return Response.json({ ok: true }); }
      return new Response("нет такого", { status: 404 });
    }
    if (url.pathname === "/authorize" && req.method === "GET") {
      let ar; try { ar = await env.OAUTH_PROVIDER.parseAuthRequest(req); } catch (e) { return page(`<h1>Ошибка</h1><p>${esc(e.message)}</p>`); }
      const client = (await env.OAUTH_PROVIDER.lookupClient(ar.clientId))?.clientName || "агент";
      const sid = crypto.randomUUID();
      await env.OAUTH_KV.put(`pending:${sid}`, JSON.stringify({ ar, client }), { expirationTtl: 1800 });
      return form(sid, client);
    }
    if (url.pathname === "/authorize" && req.method === "POST") {
      const f = await req.formData();
      const sid = String(f.get("sid") || ""), code = String(f.get("code") || "").trim().toUpperCase();
      const p = await env.OAUTH_KV.get(`pending:${sid}`, "json");
      if (!p) return page(`<h1>Время вышло</h1><p>Начни подключение в агенте заново.</p>`);
      const r = await stub.fetch(new Request("https://do/check", { method: "POST", body: code }));
      if (!r.ok) return form(sid, p.client, (await r.text()) || "Код не подошёл");
      await env.OAUTH_KV.delete(`pending:${sid}`);
      const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({ request: p.ar, userId: "owner", metadata: { client: p.client, at: new Date().toISOString() }, scope: p.ar.scope, props: { client: p.client } });
      return Response.redirect(redirectTo, 302);
    }
    if (url.pathname === "/") return page(`<h1>pia</h1><p>Адрес для подключения агента: <b>${esc(url.origin)}/mcp</b></p>`);
    return new Response("Not found", { status: 404 });
  },
};

// адрес воркера берётся из запроса — в коде нет ничего личного
let provider;
const makeProvider = (origin) => new OAuthProvider({
  apiRoute: "/mcp",
  // имя агента (из входа) — мосту, чтобы в окне было видно, кто спрашивает
  apiHandler: { fetch: (req, env, ctx) => { const r = new Request(req); r.headers.set("x-pia-client", encodeURIComponent(ctx.props?.client || "агент")); return relay(env).fetch(r); } },
  defaultHandler: site,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/token",
  clientRegistrationEndpoint: "/register",
  scopesSupported: ["pia"],
  resourceMetadata: { resource: `${origin}/mcp` },
  accessTokenTTL: 30 * 24 * 3600,
});
export default { fetch: (req, env, ctx) => (provider ??= makeProvider(new URL(req.url).origin)).fetch(req, env, ctx) };

export class Relay extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.pending = new Map();
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/connect") {
      if (req.headers.get("Upgrade") !== "websocket") return new Response("нужен websocket", { status: 426 });
      for (const old of this.ctx.getWebSockets()) try { old.close(1000, "новое подключение"); } catch {}
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }
    if (url.pathname === "/code") {
      const abc = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
      const b = crypto.getRandomValues(new Uint8Array(6));
      const code = [...b].map((x) => abc[x % abc.length]).join("");
      await this.ctx.storage.put("code", { code, until: Date.now() + 10 * 60_000, tries: 0 });
      return Response.json({ code, minutes: 10 });
    }
    if (url.pathname === "/check") {
      const given = await req.text();
      const c = await this.ctx.storage.get("code");
      if (!c || Date.now() > c.until) return new Response("Код устарел, попроси у pia новый", { status: 403 });
      if (eq(given, c.code)) { await this.ctx.storage.delete("code"); return new Response("ok"); }
      c.tries++;
      if (c.tries >= 5) { await this.ctx.storage.delete("code"); return new Response("Слишком много попыток, попроси у pia новый код", { status: 403 }); }
      await this.ctx.storage.put("code", c);
      return new Response("Код не подошёл", { status: 403 });
    }
    // живой мост — тот, что пинговал за последние 75 с (Mac мог уснуть, не закрыв соединение)
    const ws = this.ctx.getWebSockets().find((w) => { const t = this.ctx.getWebSocketAutoResponseTimestamp(w); return t && Date.now() - t.getTime() < 75_000; });
    if (!ws) return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "pia сейчас не на связи (Mac выключен или спит)" } }, { status: 503 });
    const id = crypto.randomUUID();
    const headers = {};
    for (const k of ["x-pia-client", "content-type", "accept", "mcp-session-id", "mcp-protocol-version", "last-event-id"]) { const v = req.headers.get(k); if (v) headers[k] = v; }
    const body = req.method === "GET" || req.method === "HEAD" ? null : await req.text();
    const answer = new Promise((resolve) => {
      const t = setTimeout(() => { this.pending.delete(id); resolve({ status: 504, headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "pia не ответила вовремя" } }) }); }, 15 * 60_000);
      this.pending.set(id, { ws, done: (r) => { clearTimeout(t); resolve(r); } });
    });
    ws.send(JSON.stringify({ id, method: req.method, headers, body }));
    const r = await answer;
    return new Response(r.body ?? null, { status: r.status ?? 200, headers: r.headers ?? {} });
  }
  async webSocketMessage(ws, msg) {
    let r; try { r = JSON.parse(msg); } catch { return; }
    const p = this.pending.get(r?.id);
    if (p) { this.pending.delete(r.id); p.done(r); }
  }
  // связь с Mac оборвалась — ответить ждущим агентам сразу, а не через 15 минут
  failPending(ws) {
    for (const [id, p] of this.pending) if (p.ws === ws) { this.pending.delete(id); p.done({ status: 503, headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "связь с pia оборвалась (перезапуск или Mac уснул), повтори запрос" } }) }); }
  }
  async webSocketClose(ws, code) { this.failPending(ws); try { ws.close(code, "закрыто"); } catch {} }
  async webSocketError(ws) { this.failPending(ws); }
}
