// Код для подключения агента к pia (вводится на странице входа, живёт 10 минут).
// node relay/code.mjs           — новый код
// node relay/code.mjs list      — подключённые агенты
// node relay/code.mjs revoke ID — отключить агента
import fs from "node:fs";
import os from "node:os";
const key = JSON.parse(fs.readFileSync(`${os.homedir()}/.pi-agent/secrets/relay.json`, "utf8")).pia_key;
const base = "https://pia-relay.stpchv.workers.dev/admin";
const [cmd, id] = process.argv.slice(2);
const h = { authorization: `Bearer ${key}` };
if (cmd === "list") {
  const r = await (await fetch(`${base}/grants`, { headers: h })).json();
  for (const g of r.items) console.log(`${g.id}  ${g.metadata?.client ?? "?"}  с ${g.metadata?.at ?? new Date(g.createdAt * 1000).toISOString()}`);
  if (!r.items.length) console.log("подключённых агентов нет");
} else if (cmd === "revoke") {
  console.log((await fetch(`${base}/grants?id=${encodeURIComponent(id)}`, { method: "DELETE", headers: h })).status === 200 ? "отключён" : "не вышло");
} else {
  const r = await (await fetch(`${base}/code`, { method: "POST", headers: h })).json();
  console.log(`${r.code} (действует ${r.minutes} мин)`);
}
