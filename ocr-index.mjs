// Текст на картинках из разговоров — только для поиска по прошлым разговорам (past_search / past_read).
// Модели этот текст не отправляется: контекст не тяжелеет. Картинки берём из самой истории (memory.sqlite:
// там они лежат целиком, а файлы в mac-images служба удаляет через 3 дня), распознаём встроенным
// macOS Vision (runtime-bin/pia-ocr, локально) и кладём в ocr.sqlite: (запись, № картинки) → текст.
// Запускается службой при старте и после сообщений; один за раз; прерванный продолжает с того же места.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
const run = promisify(execFile);

const APP = path.dirname(new URL(import.meta.url).pathname);
const BIN = `${APP}/runtime-bin/pia-ocr`, SRC = `${APP}/ocr.swift`;
const LOCK = `${APP}/ocr-index.lock`, LOG = `${APP}/ocr-index.log`;
const log = (m) => fs.appendFileSync(LOG, `${new Date().toISOString()} ${m}\n`);

try {   // один за раз
  const pid = Number(fs.readFileSync(LOCK, "utf8"));
  if (pid && pid !== process.pid) { try { process.kill(pid, 0); process.exit(0); } catch {} }
} catch {}
fs.writeFileSync(LOCK, String(process.pid));
process.on("exit", () => { try { if (Number(fs.readFileSync(LOCK, "utf8")) === process.pid) fs.unlinkSync(LOCK); } catch {} });

// распознавалка: собрать, если нет или исходник новее
try { if (fs.statSync(BIN).mtimeMs < fs.statSync(SRC).mtimeMs) throw 0; }
catch {
  try { await run("swiftc", ["-O", SRC, "-o", BIN], { timeout: 300_000 }); log("pia-ocr собран"); }
  catch (e) { log(`pia-ocr не собрался: ${e?.message ?? e}`); process.exit(1); }
}

const db = new DatabaseSync(`${APP}/ocr.sqlite`);
db.exec(`pragma journal_mode = wal;
  create table if not exists ocr (entry_id integer not null, idx integer not null, text text not null, primary key (entry_id, idx)) strict;
  create table if not exists state (k text primary key, v integer not null) strict;`);
const getLast = () => db.prepare("select v from state where k = 'last'").get()?.v ?? 0;
const setLast = db.prepare("insert into state (k, v) values ('last', ?) on conflict (k) do update set v = excluded.v");
const put = db.prepare("insert or replace into ocr (entry_id, idx, text) values (?, ?, ?)");
const src = new DatabaseSync(`${APP}/memory.sqlite`, { readOnly: true });
// только id: тяжёлые записи (с картинками до ~1 МБ) читаем по одной
const nextIds = src.prepare(`select id from entries where id > ? and json_extract(record,'$.kind') in ('pi.user','pi.tool-result')
  and instr(record, '"type":"image"') > 0 order by id limit 50`);
const maxId = src.prepare("select max(id) m from entries");
const one = src.prepare("select record from entries where id = ?");
const EXT = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };

let done = 0, failed = 0;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pia-ocr-"));
try {
  for (;;) {
    const top = maxId.get()?.m ?? 0;
    const ids = nextIds.all(getLast()).map((r) => r.id);
    if (!ids.length) { setLast.run(Math.max(getLast(), top)); break; }   // дальше картинок нет — запомнить, докуда смотрели
    for (const id of ids) {
      const content = JSON.parse(one.get(id).record).model?.[0]?.content;
      const imgs = Array.isArray(content) ? content.filter((c) => c?.type === "image" && c.data) : [];
      let idx = 0;
      for (const img of imgs) {
        idx++;
        const file = path.join(tmp, `${id}-${idx}.${EXT[img.mimeType] ?? "png"}`);
        fs.writeFileSync(file, Buffer.from(img.data, "base64"));
        const ocr = () => run(BIN, [file], { timeout: 180_000, maxBuffer: 4 << 20 });
        try {
          const { stdout } = await ocr().catch(() => new Promise((r) => setTimeout(r, 2000)).then(ocr));   // случайный сбой Vision — ещё раз
          put.run(id, idx, stdout.trim()); done++;
        } catch (e) { put.run(id, idx, ""); failed++; log(`запись ${id} картинка ${idx}: ${String(e?.message ?? e).slice(0, 120)}`); }
        finally { fs.rmSync(file, { force: true }); }
      }
      setLast.run(id);
    }
  }
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
if (done || failed) log(`распознано картинок: ${done}${failed ? `, не вышло: ${failed}` : ""}`);
