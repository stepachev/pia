// Резерв и восстановление данных pia — часть самой pia (как keep-awake.mjs): отдельных скриптов и служб нет.
//  • Раз в сутки демон сам запускает резерв (daemon.mjs → maybeBackup) дочерним процессом `node backup.mjs --run`.
//  • Вручную: `pia --backup-data` (резерв сейчас), `pia --restore-data` (восстановление на этом устройстве).
// Куда: ПРИВАТНЫЙ репозиторий GitHub <вы>/pia-data (создаётся сам, нужен gh с входом).
//  • git: заметки памяти, json/jsonl состояния, файлы, вложения;
//  • Release (тег latest + снимки snap-ГГГГ-ММ-ДД, хранится 7): облегчённая переписка memory.sqlite (только тексты диалогов).
// Не входят: secrets/, токены и ключи, server.json, логи, backups/, скриншоты, memory-worker.sqlite, ocr.sqlite.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { DatabaseSync } from "node:sqlite";
import { APP } from "./shared.mjs";

const KEEP = Number(process.env.KEEP_SNAPSHOTS ?? 7);
const REPO_DIR = `${APP}/data-repo`;
const STATE_FILE = `${APP}/backup-state.json`;
const LOG = `${APP}/backup-data.log`;
const DAY = () => new Date().toISOString().slice(0, 10);
const STATE_FILES = ["chats.json", "history.json", "helpers.json", "model-picks.json", "memory-state.json", "models.json", "mcp.json", "feed.jsonl"];
const SECRET_RE = /sk-ant-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|(token|password|passwd|secret|api[_-]?key)"?[ ]*[:=][ ]*"?[A-Za-z0-9_./+-]{20,}/i;
const say = (s) => console.log(`[${new Date().toTimeString().slice(0, 8)}] ${s}`);
const readState = () => { try { return JSON.parse(fs.readFileSync(STATE_FILE, "utf8")); } catch { return {}; } };
const writeState = (o) => fs.writeFileSync(STATE_FILE, JSON.stringify({ ...readState(), ...o }, null, 2));

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 << 20, timeout: opts.timeout ?? 600_000, cwd: opts.cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  if (r.error) throw new Error(`${cmd}: ${r.error.message}`);
  if (r.status !== 0 && !opts.soft) throw new Error(`${cmd} ${args.slice(0, 3).join(" ")}: ${(r.stderr || r.stdout || "").trim().slice(-400)}`);
  return r;
}
const gh = (args, o) => run("gh", args, o).stdout.trim();
function ghReady() { try { return spawnSync("gh", ["auth", "status"], { stdio: "ignore", timeout: 15_000 }).status === 0; } catch { return false; } }

// ── облегчённая копия переписки ──
// Остаются тексты диалогов (user/assistant/compaction); результаты инструментов — до 500 символов; картинки, base64,
// размышления, system-промпты вырезаны; секреты заменены. Для past_search / past_read (они читают только kind, model[0].content, timestamp).
const LIM = { "pi.user": 8000, "pi.assistant": 8000, "pi.compaction": 12000, "pi.tool-result": 500 };
const REDACT = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[секрет скрыт]"],
  [/sk-ant-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}/g, "[секрет скрыт]"],
  [/((?:token|password|passwd|secret|api[_-]?key)"?[ ]*[:=][ ]*"?)[A-Za-z0-9_.\/+-]{20,}/gi, "$1[секрет скрыт]"],
];
const clip = (s, n) => { s = String(s).replace(/[A-Za-z0-9+\/=_-]{300,}/g, "[вырезано]"); for (const [re, to] of REDACT) s = s.replace(re, to); return s.length > n ? s.slice(0, n) + "…[обрезано]" : s; };
function slimMsg(m, n) {
  const out = { role: m.role };
  for (const k of ["timestamp", "toolCallId", "toolName", "isError"]) if (m[k] !== undefined) out[k] = m[k];
  if (typeof m.content === "string") out.content = clip(m.content, n);
  else if (Array.isArray(m.content)) {
    out.content = [];
    for (const x of m.content) {
      if (x?.type === "text") out.content.push({ type: "text", text: clip(x.text ?? "", n) });
      else if (x?.type === "image") out.content.push({ type: "text", text: "[картинка вырезана]" });
      else if (x?.type === "toolCall") {
        const a = clip(JSON.stringify(x.arguments ?? {}), 300_000); let args;
        try { args = a.length > 300 ? { _обрезано: a.slice(0, 300) } : JSON.parse(a); } catch { args = { _обрезано: a.slice(0, 300) }; }
        out.content.push({ type: "toolCall", id: x.id, name: x.name, arguments: args });
      }
    }
    if (!out.content.length) out.content.push({ type: "text", text: "" });
  }
  return out;
}
function slimDb(file) {
  const db = new DatabaseSync(file);
  const upd = db.prepare("update entries set record = ? where id = ?"), del = db.prepare("delete from entries where id = ?");
  let kept = 0, dropped = 0;
  db.exec("begin");
  for (const r of db.prepare("select id, record from entries").all()) {
    let e; try { e = JSON.parse(r.record); } catch { del.run(r.id); dropped++; continue; }
    const n = LIM[e.kind];
    if (!n) { del.run(r.id); dropped++; continue; }
    const o = { kind: e.kind, id: e.id, conversationId: e.conversationId, model: (e.model ?? []).map((m) => slimMsg(m, n)) };
    if (e.byTaskId !== undefined) o.byTaskId = e.byTaskId;
    upd.run(JSON.stringify(o), r.id); kept++;
  }
  db.exec("commit");
  db.exec("vacuum");
  const ok = db.prepare("pragma integrity_check").get().integrity_check === "ok";
  db.close();
  return { kept, dropped, ok };
}

const copyFilter = (src) => !/(^|\/)(\.git|\.DS_Store)$/.test(src);
function cpIf(from, to) { if (fs.existsSync(from)) fs.cpSync(from, to, { recursive: true, filter: copyFilter }); }
function scanTree(dir) {
  const hits = [];
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === ".git") continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && SECRET_RE.test(fs.readFileSync(p, "latin1"))) hits.push(path.relative(dir, p));
    }
  })(dir);
  return hits;
}

// ── резерв ──
export async function backupData() {
  if (!ghReady()) throw new Error("нужен gh с входом: gh auth login");
  const slug = process.env.PIA_DATA_REPO || `${gh(["api", "user", "-q", ".login"])}/pia-data`;
  const lock = `${APP}/.backup-data.lock`;
  try { if (Date.now() - fs.statSync(lock).mtimeMs > 6 * 3600_000) fs.rmSync(lock, { recursive: true }); } catch {}
  try { fs.mkdirSync(lock); } catch { throw new Error("резерв уже идёт"); }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pia-backup-"));
  try {
    if (run("gh", ["repo", "view", slug], { soft: true }).status !== 0) {
      say(`создаю приватный репозиторий ${slug}`);
      gh(["repo", "create", slug, "--private", "--description", "Резерв данных pia (приватный)"]);
    }
    if (gh(["repo", "view", slug, "--json", "visibility", "-q", ".visibility"]) !== "PRIVATE") throw new Error(`${slug} не приватный — резерв остановлен`);
    if (!fs.existsSync(`${REPO_DIR}/.git`)) {
      fs.rmSync(REPO_DIR, { recursive: true, force: true });
      if (run("gh", ["repo", "clone", slug, REPO_DIR], { soft: true }).status !== 0) {
        fs.mkdirSync(REPO_DIR, { recursive: true });
        run("git", ["init", "-q", "-b", "main"], { cwd: REPO_DIR }); run("git", ["remote", "add", "origin", `https://github.com/${slug}.git`], { cwd: REPO_DIR });
      }
    }
    const git = (...a) => run("git", a, { cwd: REPO_DIR });
    if (!run("git", ["config", "user.name"], { cwd: REPO_DIR, soft: true }).stdout.trim()) { git("config", "user.name", "pia backup"); git("config", "user.email", "pia-backup@localhost"); }
    run("git", ["pull", "-q", "--rebase", "origin", "main"], { cwd: REPO_DIR, soft: true });

    say("собираю текстовое");
    for (const d of ["память", "state", "files", "вложения", "extensions"]) fs.rmSync(`${REPO_DIR}/${d}`, { recursive: true, force: true });
    fs.mkdirSync(`${REPO_DIR}/state`, { recursive: true });
    cpIf(`${APP}/pia/память`, `${REPO_DIR}/память`);
    for (const f of STATE_FILES) cpIf(`${APP}/${f}`, `${REPO_DIR}/state/${f}`);
    cpIf(`${APP}/pia/files`, `${REPO_DIR}/files`);
    cpIf(`${APP}/вложения`, `${REPO_DIR}/вложения`);
    for (const d of ["x-hide-seen", "youtube-boost"]) cpIf(`${APP}/pia/${d}`, `${REPO_DIR}/extensions/${d}`);

    say("проверяю на секреты");
    const hits = scanTree(REPO_DIR);
    if (hits.length) throw new Error(`в данных похоже на секрет: ${hits.join(", ")}. Резерв остановлен, ничего не выложено.`);

    let gz = null;
    if (fs.existsSync(`${APP}/memory.sqlite`)) {
      say("копирую переписку (консистентно) и облегчаю");
      const copy = `${tmp}/memory.sqlite`;
      const src = new DatabaseSync(`${APP}/memory.sqlite`, { readOnly: true });
      src.exec("pragma busy_timeout = 60000");
      src.exec(`vacuum into '${copy.replace(/'/g, "''")}'`); src.close();
      const r = slimDb(copy);
      if (!r.ok) throw new Error("облегчённая копия не прошла integrity_check");
      if (SECRET_RE.test(fs.readFileSync(copy, "latin1"))) throw new Error("в переписке похоже на секрет — резерв остановлен");
      gz = `${tmp}/memory.sqlite.gz`;
      await pipeline(fs.createReadStream(copy), zlib.createGzip({ level: 6 }), fs.createWriteStream(gz));
      say(`переписка: ${r.kept} записей, ${(fs.statSync(gz).size / 1048576).toFixed(1)} МБ в архиве`);
    }

    git("add", "-A");
    if (run("git", ["diff", "--cached", "--quiet"], { cwd: REPO_DIR, soft: true }).status !== 0) git("commit", "-q", "-m", `резерв ${DAY()} ${new Date().toTimeString().slice(0, 5)}`);
    git("push", "-q", "origin", "HEAD:main");
    say("заметки и состояние — в git");

    if (gz) {
      const sha = crypto.createHash("sha256").update(fs.readFileSync(gz)).digest("hex");
      if (fs.statSync(gz).size > 1.9 * 1024 ** 3) throw new Error("архив больше 1,9 ГБ — в релиз не влезет");
      fs.writeFileSync(`${tmp}/manifest.json`, JSON.stringify({ date: DAY(), time: new Date().toISOString(), host: os.hostname(), os: process.platform, "memory.sqlite.gz": { sha256: sha } }));
      for (const tag of ["latest", `snap-${DAY()}`]) {
        if (run("gh", ["release", "view", tag, "-R", slug], { soft: true }).status !== 0) gh(["release", "create", tag, "-R", slug, "--title", tag, "--notes", `Снимок данных pia ${DAY()}`, "--latest=false"]);
        say(`загружаю в релиз ${tag}`);
        gh(["release", "upload", tag, gz, `${tmp}/manifest.json`, "-R", slug, "--clobber"], { timeout: 1_800_000 });
        for (const n of gh(["release", "view", tag, "-R", slug, "--json", "assets", "-q", ".assets[].name"]).split("\n"))
          if (n && n !== "memory.sqlite.gz" && n !== "manifest.json") run("gh", ["release", "delete-asset", tag, n, "-R", slug, "-y"], { soft: true });
      }
      const tags = JSON.parse(gh(["release", "list", "-R", slug, "-L", "100", "--json", "tagName"])).map((r) => r.tagName).filter((t) => t.startsWith("snap-")).sort().reverse();
      for (const old of tags.slice(KEEP)) { say(`удаляю старый снимок ${old}`); run("gh", ["release", "delete", old, "-R", slug, "-y", "--cleanup-tag"], { soft: true }); }
    }
    writeState({ lastOk: Date.now(), lastError: null });
    say(`готово: https://github.com/${slug}/releases`);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); fs.rmSync(lock, { recursive: true, force: true }); }
}

// ── восстановление ──
// opts: { tag: "latest"|"snap-…", dest: другая папка (проверка; службу не трогает), repo, stopStart: {stop, start} }
export async function restoreData(opts = {}) {
  let token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || "";
  if (!token) { const r = spawnSync("gh", ["auth", "token"], { encoding: "utf8" }); if (r.status === 0) token = r.stdout.trim(); }
  if (!token) throw new Error("нужен вход в GitHub: поставьте gh и выполните «gh auth login» — или задайте GH_TOKEN (доступ к pia-data)");
  const tag = opts.tag || "latest", dest = opts.dest || APP, real = dest === APP;
  const H = { Authorization: `Bearer ${token}`, "User-Agent": "pia" };
  const api = async (p, accept = "application/vnd.github+json") => { const r = await fetch(`https://api.github.com/${p}`, { headers: { ...H, Accept: accept }, signal: AbortSignal.timeout(120_000) }); if (!r.ok) throw new Error(`GitHub ${p}: ${r.status}`); return r; };
  const slug = opts.repo || process.env.PIA_DATA_REPO || `${(await (await api("user")).json()).login}/pia-data`;
  say(`источник: ${slug}, снимок: ${tag}`);
  const w = fs.mkdtempSync(path.join(os.tmpdir(), "pia-restore-"));
  try {
    say("качаю заметки и состояние (git)");
    run("git", ["-c", "credential.helper=", "clone", "-q", "--depth", "1", `https://x-access-token:${token}@github.com/${slug}.git`, `${w}/git`], { timeout: 300_000 });
    say(`качаю переписку из релиза ${tag}`);
    const rel = await (await api(`repos/${slug}/releases/tags/${tag}`)).json();
    const asset = (n) => rel.assets.find((a) => a.name === n);
    const a = asset("memory.sqlite.gz");
    let dbFile = null;
    if (a) {
      const download = async (asset, to) => {   // потоком в файл (arrayBuffer на больших ответах GitHub зависает)
        const r = await fetch(`https://api.github.com/repos/${slug}/releases/assets/${asset.id}`, { headers: { ...H, Accept: "application/octet-stream" }, signal: AbortSignal.timeout(1_800_000) });
        if (!r.ok) throw new Error(`скачивание ${asset.name}: ${r.status}`);
        await pipeline(Readable.fromWeb(r.body), fs.createWriteStream(to));
      };
      await download(a, `${w}/memory.sqlite.gz`);
      const man = asset("manifest.json");
      if (man) {
        await download(man, `${w}/manifest.json`);
        const m = JSON.parse(fs.readFileSync(`${w}/manifest.json`, "utf8"));
        const sha = crypto.createHash("sha256").update(fs.readFileSync(`${w}/memory.sqlite.gz`)).digest("hex");
        if (m["memory.sqlite.gz"]?.sha256 && m["memory.sqlite.gz"].sha256 !== sha) throw new Error("контрольная сумма не сошлась — файл повреждён");
      }
      dbFile = `${w}/memory.sqlite`;
      await pipeline(fs.createReadStream(`${w}/memory.sqlite.gz`), zlib.createGunzip(), fs.createWriteStream(dbFile));
      const db = new DatabaseSync(dbFile, { readOnly: true });
      const ok = db.prepare("pragma integrity_check").get().integrity_check === "ok"; db.close();
      if (!ok) throw new Error("integrity_check не ok — ничего не заменено");
      say("переписка: integrity_check ok");
    } else say("в релизе нет файла переписки — восстановлю только заметки и состояние");

    let save = null;
    if (real) { say("останавливаю службу pia"); try { await opts.stop?.(); } catch {} await new Promise((r) => setTimeout(r, 2000)); save = `${dest}/backups/before-restore-${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}`; say(`текущие данные сохраняю рядом: ${save}`); }
    const keep = (rel_) => { if (save && fs.existsSync(`${dest}/${rel_}`)) { fs.mkdirSync(path.dirname(`${save}/${rel_}`), { recursive: true }); fs.cpSync(`${dest}/${rel_}`, `${save}/${rel_}`, { recursive: true }); } };
    const putDir = (from, to) => { if (!fs.existsSync(from)) return; keep(to); fs.rmSync(`${dest}/${to}`, { recursive: true, force: true }); fs.mkdirSync(path.dirname(`${dest}/${to}`), { recursive: true }); fs.cpSync(from, `${dest}/${to}`, { recursive: true }); };
    fs.mkdirSync(`${dest}/pia`, { recursive: true });
    const g = `${w}/git`;
    putDir(`${g}/память`, "pia/память"); putDir(`${g}/files`, "pia/files"); putDir(`${g}/вложения`, "вложения");
    for (const d of ["x-hide-seen", "youtube-boost"]) putDir(`${g}/extensions/${d}`, `pia/${d}`);
    for (const f of STATE_FILES.filter((x) => x !== "mcp.json")) if (fs.existsSync(`${g}/state/${f}`)) { keep(f); fs.copyFileSync(`${g}/state/${f}`, `${dest}/${f}`); }
    if (fs.existsSync(`${g}/state/mcp.json`)) {   // в mcp.json пути конкретной машины — существующий не затираем
      if (fs.existsSync(`${dest}/mcp.json`)) { fs.copyFileSync(`${g}/state/mcp.json`, `${dest}/mcp.json.from-backup`); say("mcp.json уже есть — оставлен; копия из резерва: mcp.json.from-backup"); }
      else fs.copyFileSync(`${g}/state/mcp.json`, `${dest}/mcp.json`);
    }
    if (dbFile) { for (const s of ["", "-wal", "-shm"]) { keep(`memory.sqlite${s}`); fs.rmSync(`${dest}/memory.sqlite${s}`, { force: true }); } fs.copyFileSync(dbFile, `${dest}/memory.sqlite`); }
    if (real) { say("запускаю службу pia"); try { await opts.start?.(); } catch { say("службу не удалось запустить — выполните: pia --start"); } }
    say(real ? "готово. Дальше: войдите в модель — «pia login» (токены и ключи в резерв не входят)." : `готово: разложено в ${dest} (живые данные и служба не тронуты)`);
  } finally { fs.rmSync(w, { recursive: true, force: true }); }
}

// ── для демона: раз в сутки, без дублей после перезапуска (время последнего резерва — в backup-state.json) ──
export function maybeBackup(log = () => {}) {
  try {
    const st = readState(), now = Date.now();
    if (now - (st.lastOk ?? 0) < 23 * 3600_000 || now - (st.lastTry ?? 0) < 3 * 3600_000) return;
    if (!ghReady()) { if (!st.noGhLogged) { log("резерв данных пропущен: нет gh с входом (gh auth login)"); writeState({ noGhLogged: true }); } return; }
    writeState({ lastTry: now, noGhLogged: false });
    const fd = fs.openSync(LOG, "a");
    spawn(process.execPath, [new URL(import.meta.url).pathname, "--run"], { detached: true, stdio: ["ignore", fd, fd], env: { ...process.env, NODE_NO_WARNINGS: "1" } }).unref();
    log("резерв данных запущен");
  } catch (e) { log(`резерв данных: ${e?.message ?? e}`); }
}

// node backup.mjs --run | --restore [--tag T] [--dest D] [--repo R]
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const a = process.argv.slice(2), opt = (n) => { const i = a.indexOf(n); return i >= 0 ? a[i + 1] : undefined; };
  try {
    if (a[0] === "--run") { await backupData(); }
    else if (a[0] === "--restore") await restoreData({ tag: opt("--tag"), dest: opt("--dest"), repo: opt("--repo") });
    process.exit(0);
  } catch (e) { say(`ОШИБКА: ${e?.message ?? e}`); if (a[0] === "--run") try { writeState({ lastError: String(e?.message ?? e) }); } catch {} process.exit(1); }
}
