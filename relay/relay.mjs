// Мост pia ↔ свой посредник в Cloudflare (адрес и ключ — в secrets/relay.json, в git их нет).
// Держит исходящий WebSocket к воркеру; запросы агентов к /mcp/<ключ> приходят сюда,
// обрабатываются MCP-сервером (умения ask_pia, pia_result) и уходят в службу pia на 127.0.0.1.
// Запускается внутри службы pia (daemon.mjs → startRelay), отдельного процесса нет. Включено, если есть secrets/relay.json.
import fs from "node:fs";
import os from "node:os";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

const APP = `${os.homedir()}/.pi-agent`;
const LOG = `${APP}/relay/relay.log`;
const log = (s) => { try { fs.appendFileSync(LOG, `${new Date().toISOString()} ${s}\n`); } catch {} };
const secrets = () => JSON.parse(fs.readFileSync(`${APP}/secrets/relay.json`, "utf8"));
const server = () => JSON.parse(fs.readFileSync(`${APP}/server.json`, "utf8"));

async function api(path, opts = {}) {
  const { port, token } = server();
  const r = await fetch(`http://127.0.0.1:${port}${path}`, { ...opts, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(opts.headers || {}) } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `pia ответила ${r.status}`);
  return j;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));


// Ответ pia на сообщение агента: записи ассистента после его сообщения и до следующего сообщения пользователя.
// Агент видит только ответы на свои сообщения — остальной разговор ему не отдаём.
async function replyTo(seq, client) {
  const h = await api(`/api/history?after=${seq - 1}&limit=200`);
  const [mine, ...rest] = h.items;
  if (!mine || mine.seq !== seq || mine.role !== "user" || !String(mine.text).startsWith(`[${client}] `)) throw new Error("нет такого сообщения от этого агента");
  const out = [];
  for (const i of rest) { if (i.role === "user") break; if (i.role === "assistant") out.push(i.text); }
  return { busy: h.busy, text: out.join("\n\n") };
}

// Запросы агентов — по одному: пока pia занята (тобой в окне или прошлым запросом), новый ждёт,
// чтобы ответ не смешался с чужим разговором.
let queue = Promise.resolve();
function ask(text, waitSec, client) {
  const run = queue.then(async () => {
    const until = Date.now() + waitSec * 1000;
    while ((await api("/api/state")).busy) {
      if (Date.now() > until) return { done: false, busyBefore: true };
      await sleep(2000);
    }
    // в окне — только «[Instinct] текст»; правила для внешних агентов pia знает из памяти
    const { seq } = await api("/api/send", { method: "POST", body: JSON.stringify({ text: `[${client}] ${text}`, source: "remote" }) });
    await sleep(1500);
    while (Date.now() < until) {
      const r = await replyTo(seq, client);
      if (!r.busy && r.text) return { done: true, seq, text: r.text };
      await sleep(1500);
    }
    const r = await replyTo(seq, client);
    return { done: false, seq, text: r.text };
  });
  queue = run.catch(() => {});
  return run;
}

function makeMcp(client) {
  const mcp = new McpServer({ name: "pia", version: "1.1.0" });
  mcp.registerTool("ask_pia", {
    title: "Спросить pia",
    description: "Передать сообщение пользователя его личному помощнику pia на Mac и вернуть ответ. ВАЖНО: в text — ДОСЛОВНО слова пользователя, как он их написал: не пересказывай, не переформулируй, не дополняй и не переводи. Ответ pia тоже передай пользователю дословно.",
    inputSchema: { text: z.string().describe("Слова пользователя дословно, без пересказа"), wait_seconds: z.number().int().min(5).max(600).optional().describe("Сколько ждать ответа, по умолчанию 300") },
  }, async ({ text, wait_seconds }) => {
    const r = await ask(text, wait_seconds ?? 300, client);
    log(`ask от ${client}: ${r.done ? "ответ" : r.busyBefore ? "pia занята" : "ещё работает"}${r.seq ? ` seq=${r.seq}` : ""}`);
    if (r.busyBefore) return { content: [{ type: "text", text: "pia сейчас занята другим делом, сообщение не отправлено. Попробуй позже." }] };
    const tail = r.done ? "" : `\n\n[pia ещё работает. Позже вызови pia_result с seq=${r.seq}, чтобы забрать ответ.]`;
    return { content: [{ type: "text", text: (r.text || "(ответа пока нет)") + tail }] };
  });
  mcp.registerTool("pia_result", {
    title: "Забрать ответ pia",
    description: "Забрать ответ pia на прошлое сообщение, если ask_pia вернулся раньше, чем pia закончила. seq — номер из ответа ask_pia.",
    inputSchema: { seq: z.number().int() },
  }, async ({ seq }) => {
    const r = await replyTo(seq, client);
    return { content: [{ type: "text", text: `${r.text || "(ответа пока нет)"}${r.busy ? "\n\n[pia ещё работает]" : ""}` }] };
  });
  return mcp;
}

export async function handle(msg) {   // export — для проверки (tests)
  const client = (() => { try { return decodeURIComponent(msg.headers?.["x-pia-client"] || "") || "агент"; } catch { return "агент"; } })();
  const mcp = makeMcp(client);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await mcp.connect(transport);
  const req = new Request("https://pia-relay/mcp", { method: msg.method, headers: msg.headers || {}, body: msg.body ?? undefined });
  const res = await transport.handleRequest(req);
  const body = res.status === 202 || res.status === 204 ? null : await res.text();
  const headers = {}; res.headers.forEach((v, k) => { headers[k] = v; });
  mcp.close().catch(() => {});
  return { id: msg.id, status: res.status, headers, body };
}

let backoff = 1000, started = false;
export function startRelay() {
  if (started || !fs.existsSync(`${APP}/secrets/relay.json`)) return;
  started = true;
  connect();
}
function connect() {
  let ws, ping, lastPong = Date.now(), drop = () => {};
  try { const sec = secrets(); ws = new WebSocket(`${process.env.PIA_RELAY_URL || sec.url.replace(/^http/, "ws") + "/connect"}?key=${encodeURIComponent(sec.pia_key)}`); }
  catch (e) { log(`ошибка: ${e.message}`); return setTimeout(connect, backoff); }
  ws.onopen = () => { backoff = 1000; log("на связи"); lastPong = Date.now();
    ping = setInterval(() => {
      if (Date.now() - lastPong > 75_000) { log("нет ответа от посредника, переподключаюсь"); drop(); return; }
      try { ws.send("ping"); } catch {}
    }, 30_000);
  };
  ws.onmessage = async (ev) => {
    if (ev.data === "pong") { lastPong = Date.now(); return; }
    let msg; try { msg = JSON.parse(ev.data); } catch { return; }
    let out;
    try { out = await handle(msg); }
    catch (e) { out = { id: msg.id, status: 500, headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32603, message: String(e.message || e) } }) }; log(`сбой: ${e.message}`); }
    try { ws.send(JSON.stringify(out)); } catch {}
  };
  // мёртвое соединение закрывается без ожидания: старый сокет забываем и сразу подключаемся заново
  let closed = false;
  drop = (why) => { if (closed) return; closed = true; clearInterval(ping); if (why) log(why); try { ws.close(); } catch {} setTimeout(connect, backoff); backoff = Math.min(backoff * 2, 60_000); };
  ws.onclose = (ev) => drop(`связь закрыта ${ev.code}`);
  ws.onerror = () => {};
}
