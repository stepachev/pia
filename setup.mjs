// Настройка прямо в чате, без кнопок: «провайдер» — подключить провайдера, «модель» — сменить главную модель.
// Это команды службы (без модели — работают, даже когда ни одного провайдера ещё нет). Отвечает служебными строками в ленте;
// ни сами команды, ни ключи и коды не попадают в разговор модели, базу разговоров и память (только в ленту, ключ — скрытым).
// Вход — те же механизмы pi-ai, что у /login в pi; доступ пишется в ~/.pi/agent/auth.json, выбор моделей — в models.json.
import fs from "node:fs";
import os from "node:os";
import crypto from "node:crypto";
import { PRESETS, readConfig, writeModelsConfig, loadProvider, credentials, hasAccess, clearDead, isDead, builtinProviderIds, AUTH_FILE, AUTH_ERROR } from "./providers.mjs";

const APP = process.env.PIA_HOME || `${os.homedir()}/.pi-agent`;
const PICKS = `${APP}/model-picks.json`;

const MENU = [
  { id: "anthropic", title: "Claude", words: ["claude", "клод", "anthropic", "антропик"] },
  { id: "openai-codex", title: "ChatGPT", words: ["chatgpt", "чатгпт", "чат гпт", "gpt", "openai", "codex"] },
  { id: "opencode-go", title: "OpenCode Go", words: ["opencode", "opencode go", "опенкод"] },
  { id: "openrouter", title: "OpenRouter", words: ["openrouter", "опенроутер"] },
  { id: "google", title: "Gemini", words: ["gemini", "google", "гемини", "джемини"] },
  { id: "local", title: "Локальная (Ollama, LM Studio)", words: ["локальная", "локальные", "local", "ollama", "оллама", "lm studio", "lmstudio"] },
];
const PROVIDER_WORDS = ["провайдер", "провайдеры", "provider", "providers", "/провайдер", "/provider", "/login"];
const MODEL_WORDS = ["модель", "модели", "model", "models", "/модель", "/model"];
const SETTINGS_WORDS = ["настройки", "настройка", "settings", "/настройки", "/settings"];
const CANCEL_WORDS = ["отмена", "отмени", "отменить", "cancel", "не надо", "выход", "назад"];
const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"];
const KEY_HINTS = {
  anthropic: "console.anthropic.com → API Keys", "openai-codex": "", openai: "platform.openai.com/api-keys", google: "aistudio.google.com/apikey",
  openrouter: "openrouter.ai/keys", "opencode-go": "opencode.ai → Go → API keys", xai: "console.x.ai", groq: "console.groq.com/keys", deepseek: "platform.deepseek.com/api_keys", mistral: "console.mistral.ai/api-keys",
};
const LOCAL = { ollama: { name: "Ollama", baseUrl: "http://localhost:11434/v1" }, lmstudio: { name: "LM Studio", baseUrl: "http://localhost:1234/v1" } };

const norm = (s) => String(s).toLowerCase().replace(/ё/g, "е").replace(/[«»"'.!,:;]/g, "").replace(/\s+/g, " ").trim();
// Похоже на обычное сообщение, а не на ответ в выборе — тогда выбор отменяется, сообщение уходит модели
const chatty = (s) => /\?/.test(s) || s.trim().split(/\s+/).length > 4;
const mask = (s) => { const t = s.trim(); return t.length <= 8 ? "••••" : `${t.slice(0, 4)}…${t.slice(-4)}`; };
const providerTitle = (id, cfg = {}) => MENU.find((m) => m.id === id)?.title ?? cfg.providers?.[id]?.name ?? PRESETS[id]?.title ?? id;
function deviceId() {
  const f = `${APP}/install-id`;
  try { return fs.readFileSync(f, "utf8").trim(); } catch {}
  const id = crypto.randomUUID(); try { fs.writeFileSync(f, id, { mode: 0o600 }); } catch {}
  return id;
}
const connectedIds = (cfg) => {
  let auth = {}; try { auth = JSON.parse(fs.readFileSync(AUTH_FILE, "utf8")); } catch {}
  return [...new Set([...Object.keys(auth), ...Object.keys(cfg.providers ?? {})])];
};
// старые модели, которых не должно быть в выборе
const HIDDEN_MODELS = /claude-opus-4-5/;
const readPicks = () => { try { return JSON.parse(fs.readFileSync(PICKS, "utf8")); } catch { return []; } };

/**
 * feed — лента; getRoles() — текущие роли; onRolesChanged() — перечитать models.json и применить (async);
 * isBusy() — главный сейчас отвечает; log(e) — в errors.log.
 */
export function createSetup({ feed, getRoles, onRolesChanged, isBusy = () => false, log = () => {} }) {
  let pending = null;          // { kind: "choice", onPick, at } | { kind: "prompt", resolve, reject, secret, at }
  let loginAbort = null;
  const say = (t) => feed.addService(t);

  function cancel(silent = true) {
    const p = pending; pending = null;
    if (p?.kind === "prompt") p.reject?.(new Error("отменено"));
    loginAbort?.abort(); loginAbort = null;
    if (!silent) say("Ок, отменил.");
  }

  // Ждём выбора следующим сообщением: onPick(line) → true (принято) / false (не понял, ждём дальше)
  // test(line) — похоже ли на ответ из списка; не похоже — выбор закрывается, сообщение уходит модели
  const askChoice = (text, onPick, test) => { pending = { kind: "choice", onPick, test, at: Date.now() }; say(text); };

  // ── Настройки: меню из модели и провайдера ──
  function showSettings() {
    const pick = (l) => { const q = norm(l); return q === "1" || MODEL_WORDS.includes(q) ? "m" : q === "2" || PROVIDER_WORDS.includes(q) ? "p" : null; };
    askChoice("1. Модель\n2. Провайдер", async (l) => {
      const k = pick(l); if (!k) return false;
      pending = null;
      if (k === "m") await showModels(); else showProviders();
      return true;
    }, (l) => !!pick(l));
  }

  // ── Провайдер ──
  function showProviders(head = "С каким провайдером работаем?") {
    const cfg = readConfig().config;
    const have = new Set(connectedIds(cfg));
    const lines = MENU.map((p, i) => `${i + 1}. ${p.title}${have.has(p.id) || (p.id === "local" && Object.keys(LOCAL).some((k) => have.has(k))) ? " — подключён" : ""}`);
    const findHit = (line) => {
      const n = norm(line);
      const byNum = /^\d+$/.test(n) ? MENU[Number(n) - 1] : undefined;
      return byNum ?? MENU.find((p) => p.words.includes(n) || norm(p.title) === n)
        ?? (builtinProviderIds().includes(n) ? { id: n, title: providerTitle(n) } : undefined);
    };
    askChoice(`${head}\n\n${lines.join("\n")}`, async (line) => {
      const hit = findHit(line);
      if (!hit) { say(noBrain() ? "Сначала выбери мне мозги — напиши название или номер из списка." : "Не знаю такого. Напиши название из списка или номер."); return false; }
      pending = null;
      // не ждём: вход ждёт следующих сообщений пользователя, а отправка этого должна завершиться сразу
      (hit.id === "local" ? Promise.resolve(localFlow()) : providerFlow(hit.id)).catch((e) => { log(e); say(`Не вышло: ${e?.message ?? e}`); });
      return true;
    }, (line) => !!findHit(line));
  }

  async function providerFlow(id) {
    const cfg = readConfig().config;
    let provider;
    try { provider = await loadProvider(id, cfg); } catch (e) { say(`Не получилось загрузить ${providerTitle(id)}: ${e.message}`); return; }
    const methods = [];
    if (provider.auth?.oauth) methods.push(["oauth", "Вход по подписке"]);
    if (provider.auth?.apiKey) methods.push(["api_key", "API-ключ"]);
    if (!methods.length) { say(`У ${providerTitle(id)} нет входа через pia.`); return; }
    if (methods.length === 1) return login(id, provider, methods[0][0]);
    const findM = (line) => {
      const n = norm(line);
      return /^\d+$/.test(n) ? methods[Number(n) - 1]
        : /ключ|key|api/.test(n) ? methods.find((x) => x[0] === "api_key") : /подпис|вход|браузер|oauth|login/.test(n) ? methods.find((x) => x[0] === "oauth") : undefined;
    };
    askChoice(`${providerTitle(id)}: как подключаем?\n\n${methods.map((m, i) => `${i + 1}. ${m[1]}`).join("\n")}`, async (line) => {
      const m = findM(line);
      if (!m) { say("Напиши 1 или 2."); return false; }
      pending = null;
      login(id, provider, m[0]).catch((e) => { log(e); say(`Не вышло: ${e?.message ?? e}`); });
      return true;
    }, (line) => !!findM(line));
  }

  // Вопрос входа (код, ключ, выбор) — ответом в чате
  function prompt(p, id) {
    return new Promise((resolve, reject) => {
      if (p.type === "select") {
        const opts = p.options ?? [];
        const ru = (l) => /device code|headless/i.test(l) ? "По коду — для сервера или другого компьютера" : /browser/i.test(l) ? "Через браузер на этом компьютере" : l;
        const head = /login method/i.test(p.message) ? `${providerTitle(id)}: как входим?` : p.message;
        askChoice(`${head}\n\n${opts.map((o, i) => `${i + 1}. ${ru(o.label)}`).join("\n")}`, (line) => {
          const n = norm(line);
          const o = /^\d+$/.test(n) ? opts[Number(n) - 1] : opts.find((x) => norm(x.label) === n || x.id === n);
          if (!o) { say("Напиши номер из списка."); return false; }
          pending = null; resolve(o.id); return true;
        });
        pending.reject = reject;
        return;
      }
      const secret = p.type === "secret" || p.type === "manual_code";
      let text = p.type === "manual_code" ? "Войдёшь — я сам увижу. Если браузер в конце покажет ошибку или код, вставь сюда адрес из его строки или этот код."
        : p.type === "secret" ? `Вставь сюда API-ключ ${providerTitle(id)}${KEY_HINTS[id] ? ` (взять: ${KEY_HINTS[id]})` : ""}. В переписке он не останется.` : p.message;
      const mine = { kind: "prompt", secret, at: Date.now(), resolve: (v) => resolve(v), reject };
      pending = mine;
      p.signal?.addEventListener("abort", () => { if (pending === mine) pending = null; reject(new Error("aborted")); }, { once: true });
      say(text);
    });
  }
  function notify(e) {
    if (e.type === "auth_url") say(`Открой ссылку и войди:\n${e.url}`);
    else if (e.type === "device_code") say(`Открой ${e.verificationUri} и введи код: ${e.userCode}`);
    else if (e.type === "info" && /[а-яё]/i.test(e.message)) say([e.message, ...(e.links ?? []).map((l) => `${l.label ?? "Ссылка"}: ${l.url}`)].join("\n"));
  }

  async function login(id, provider, type) {
    const { createModels } = await import("@earendil-works/pi-ai");
    const m = createModels({ credentials });
    m.setProvider(provider);
    const ac = new AbortController(); loginAbort = ac;
    try {
      await m.login(id, type, { signal: ac.signal, prompt: (p) => prompt(p, id), notify }, { getDeviceId: deviceId });
    } catch (e) {
      if (ac.signal.aborted || /aborted|отменено/i.test(String(e?.message))) return;
      log(e); say(`Не получилось подключить ${providerTitle(id)}: ${e?.message ?? e}`); return;
    } finally { if (loginAbort === ac) loginAbort = null; if (pending?.kind === "prompt") pending = null; }
    clearDead(id);
    await afterConnect(id, m);
  }

  // Пробный запрос к самой дешёвой модели провайдера
  async function probe(id, m) {
    const list = m.getModels?.(id) ?? [];
    const want = PRESETS[id]?.fast ?? PRESETS[id]?.main;
    const model = (want && m.getModel(id, want)) || list[0];
    if (!model) return "нет ни одной модели";
    try {
      const r = await m.completeSimple(model, { messages: [{ role: "user", timestamp: Date.now(), content: "Ответь одним словом: ок" }] }, { maxTokens: 16, sessionId: `pia-probe-${crypto.randomUUID()}` });
      if (r?.stopReason === "error" || r?.errorMessage) return r.errorMessage ?? "ошибка";
      return null;
    } catch (e) { return e?.message ?? String(e); }
  }

  async function afterConnect(id, m) {
    const title = providerTitle(id);
    const bad = m ? await probe(id, m) : null;
    if (bad && AUTH_ERROR.test(String(bad))) { await credentials.delete(id).catch(() => {}); say(`${title}: ключ или вход не подошёл (${String(bad).slice(0, 200)}). Напиши «провайдер», чтобы попробовать ещё раз.`); return; }
    if (bad) { say(`Вход в ${title} сохранён, но пробный запрос не прошёл: ${String(bad).slice(0, 300)}`); return; }
    const cfg = readConfig().config;
    const main = getRoles().main;
    const mainOk = hasAccess(main.provider, cfg) && !isDead(main.provider) && main.provider !== id;
    if (!mainOk && main.provider !== id) {
      // главного без доступа нет — весь набор переезжает на нового провайдера
      const next = { ...cfg, provider: id };
      delete next.roles;
      writeModelsConfig(next);
      await onRolesChanged();
      const r = getRoles().main;
      say(`Готово, ${title} подключён. Пиши!`);
    } else {
      await onRolesChanged();
      say(`${title} подключён. Переключиться на его модель — напиши «модель».`);
    }
  }

  // ── Локальная модель ──
  function localFlow() {
    askChoice("Где работает модель?\n\n1. Ollama\n2. LM Studio\n\nИли напиши адрес, например http://localhost:8000/v1", async (line) => {
      const n = norm(line);
      let kind, baseUrl, name;
      if (n === "1" || /ollama|оллама/.test(n)) ({ name, baseUrl } = LOCAL[kind = "ollama"]);
      else if (n === "2" || /lm ?studio/.test(n)) ({ name, baseUrl } = LOCAL[kind = "lmstudio"]);
      else if (/^https?:\/\//i.test(line.trim())) { kind = "local"; name = "Локальная"; baseUrl = line.trim().replace(/\/+$/, ""); }
      else { say("Напиши 1, 2 или адрес."); return false; }
      pending = null;
      connectLocal(kind, name, baseUrl).catch((e) => { log(e); say(`Не вышло: ${e?.message ?? e}`); });
      return true;
    });
  }
  async function connectLocal(kind, name, baseUrl) {
    {
      let found = [];
      try {
        const r = await fetch(`${baseUrl}/models`, { signal: AbortSignal.timeout(4000) });
        found = ((await r.json())?.data ?? []).map((x) => x.id).filter(Boolean);
      } catch {}
      if (!found.length) { say(`По адресу ${baseUrl} никто не отвечает или там нет моделей. Запусти ${name} и напиши «провайдер» ещё раз.`); return; }
      const save = async (model) => {
        const cfg = readConfig().config;
        const entry = { name, baseUrl, api: "openai-completions", models: found.map((id) => ({ id, input: ["text"], contextWindow: 32768 })) };
        writeModelsConfig({ ...cfg, providers: { ...(cfg.providers ?? {}), [kind]: entry } });
        const main = getRoles().main;
        const first = !hasAccess(main.provider, cfg) || isDead(main.provider);
        if (first) { const c2 = readConfig().config; writeModelsConfig({ ...c2, provider: kind, roles: { main: model } }); }
        await onRolesChanged();
        say(first ? `Готово, ${name} подключена. Пиши!` : `${name} подключена. Переключиться на неё — напиши «модель».`);
      };
      await save(found[0]);
    }
  }

  // ── Модель (меняет только главного) ──
  async function catalog() {
    const cfg = readConfig().config;
    const all = [];
    for (const id of connectedIds(cfg)) {
      try {
        const p = await loadProvider(id, cfg);
        for (const m of p.getModels()) if (!HIDDEN_MODELS.test(m.id)) all.push({ provider: id, id: m.id, name: m.name || m.id, title: providerTitle(id, cfg) });
      } catch {}
    }
    return all;
  }
  // Название без провайдера; провайдер в скобках — только если такое же название есть у другого
  let dupNames = new Set();
  const label = (m) => (dupNames.has(m.name) ? `${m.name} (${m.title})` : m.name);
  const same = (a, b) => a.provider === b.provider && a.id === b.id;

  async function showModels() {
    const all = await catalog();
    const seen = new Map(); dupNames = new Set();
    for (const m of all) { if (seen.has(m.name) && seen.get(m.name) !== m.provider) dupNames.add(m.name); seen.set(m.name, m.provider); }
    if (!all.length) { say("Ни одного провайдера ещё не подключено. Напиши «провайдер»."); return; }
    const cur = getRoles().main;
    const find = (provider, id) => all.find((m) => m.provider === provider && m.id === id);
    const list = [];
    const push = (m) => { if (m && !list.some((x) => same(x, m)) && list.length < 9) list.push(m); };
    push(find(cur.provider, cur.modelId));
    for (const k of readPicks()) { const i = k.indexOf("/"); push(find(k.slice(0, i), k.slice(i + 1))); }
    const cfg = readConfig().config;
    for (const pid of connectedIds(cfg)) {
      const pr = PRESETS[pid];
      if (pr) for (const r of ["main", "smart", "opus", "fast"]) push(find(pid, pr[r]));
      else for (const m of all.filter((x) => x.provider === pid).slice(0, 3)) push(m);
    }
    const curM = find(cur.provider, cur.modelId);
    const lines = list.map((m, i) => `${i + 1}. ${label(m)}${curM && same(m, curM) ? ` ${cur.thinking} — сейчас` : ""}`);
    if (!curM) lines.unshift(`Сейчас: ${cur.modelId} ${cur.thinking}`);
    say(lines.join("\n"));
    pending = { kind: "choice", at: Date.now(), onPick: (line) => pickModel(line, list, all), test: (line) => modelMatches(line, list, all) };
  }

  function modelMatches(line, list, all) {
    const words = norm(line).split(" ");
    if (LEVELS.includes(words.at(-1))) words.pop();
    const q = words.join(" ");
    if (!q) return words.length < norm(line).split(" ").length;
    if (/^\d+$/.test(q)) return !!list[Number(q) - 1];
    const terms = q.split(" ").filter(Boolean);
    const hay = (m) => norm(`${m.id} ${m.name} ${m.title} ${m.provider}`).replace(/[-_/]/g, " ") + " " + norm(m.id);
    return all.some((m) => terms.every((t) => hay(m).includes(t)));
  }

  async function pickModel(line, list, all) {
    const words = norm(line).split(" ");
    let level;
    if (LEVELS.includes(words.at(-1))) level = words.pop();
    const q = words.join(" ");
    const cur = getRoles().main;
    if (!q && level) { pending = null; await apply({ provider: cur.provider, id: cur.modelId, name: cur.modelId, title: providerTitle(cur.provider) }, level); return true; }
    if (/^\d+$/.test(q) && list[Number(q) - 1]) { pending = null; await apply(list[Number(q) - 1], level); return true; }
    const terms = q.split(" ").filter(Boolean);
    const hay = (m) => norm(`${m.id} ${m.name} ${m.title} ${m.provider}`).replace(/[-_/]/g, " ") + " " + norm(m.id);
    let hits = all.filter((m) => terms.every((t) => hay(m).includes(t)));
    const exact = hits.filter((m) => norm(m.id) === q || norm(m.name) === q);
    if (exact.length === 1) hits = exact;
    if (hits.length === 1) { pending = null; await apply(hits[0], level); return true; }
    if (!hits.length) { say(`Не нашёл «${line.trim()}».`); return false; }
    const top = hits.slice(0, 10);
    say(top.map((m, i) => `${i + 1}. ${label(m)}`).join("\n") + (hits.length > 10 ? `\n…и ещё ${hits.length - 10}, уточни` : ""));
    pending = { kind: "choice", at: Date.now(), onPick: (l) => pickModel(l, top, all), test: (l) => modelMatches(l, top, all) };
    return true;
  }

  async function apply(m, level) {
    const cfg = readConfig().config;
    const next = { ...cfg, roles: { ...(cfg.roles ?? {}), main: `${m.provider}/${m.id}` } };
    if (level) next.thinking = { ...(cfg.thinking ?? {}), main: level };
    writeModelsConfig(next);
    try { fs.writeFileSync(PICKS, JSON.stringify([`${m.provider}/${m.id}`, ...readPicks().filter((k) => k !== `${m.provider}/${m.id}`)].slice(0, 5))); } catch {}
    await onRolesChanged();
    const r = getRoles().main;
    say(`Готово, теперь ${label(m)} ${r.thinking}.${isBusy() ? " Заработает после текущего ответа." : ""}`);
  }

  /**
   * Перехват сообщения пользователя. own — текст без автоконтекста окна. Возвращает элемент ленты (сообщение обработано здесь)
   * или null (обычное сообщение — дальше модели).
   */
  async function intercept(own, source) {
    const line = own.trim();
    const n = norm(line);
    if (pending && Date.now() - pending.at > 10 * 60_000) cancel();
    const isProv = PROVIDER_WORDS.includes(n), isModel = MODEL_WORDS.includes(n), isSet = SETTINGS_WORDS.includes(n);
    if (isProv || isModel || isSet) {
      if (pending) cancel(true);
      const item = feed.addUser({ text: line, source });
      try { if (isSet) showSettings(); else if (isProv) showProviders(); else await showModels(); } catch (e) { log(e); say(`Не вышло: ${e?.message ?? e}`); }
      return item;
    }
    // мозгов нет — отвечать некому: на любое сообщение снова список
    if (line && !pending && !loginAbort && noBrain()) { const item = feed.addUser({ text: line, source }); showProviders("Сначала выбери мне мозги:"); return item; }
    if (!line || (!pending && !loginAbort)) return null;
    if (CANCEL_WORDS.includes(n)) { const item = feed.addUser({ text: line, source }); cancel(false); return item; }
    if (!pending) return null;   // вход идёт сам (ждём браузер или код) — обычные сообщения уходят модели
    if (pending.kind === "prompt") {
      // ключи и коды — без пробелов и кириллицы; иначе человек пишет о другом — вход отменяем
      if (pending.secret && (/\s/.test(line) || /[а-яё]/i.test(line))) { cancel(); say("Вход отменён."); return null; }
      const item = feed.addUser({ text: pending.secret ? mask(line) : line, source });
      const p = pending; pending = null; p.resolve(line);
      return item;
    }
    // выбор из списка; похоже на обычное сообщение (вопрос, длинная фраза) — выбор отменяем, сообщение уходит модели
    if (!noBrain() && (chatty(line) || (pending.test && !pending.test(line)))) { pending = null; return null; }
    const p = pending;
    const item = feed.addUser({ text: line, source });
    try { await p.onPick(line); } catch (e) { log(e); say(`Не вышло: ${e?.message ?? e}`); pending = null; }
    return item;
  }

  // У главного нет рабочего входа (первая установка или вход отвалился, а другого нет)
  function noBrain() { const mp = getRoles().main.provider; return !hasAccess(mp, readConfig().config) || isDead(mp); }
  const GREET = "Привет! Чтобы начать, выбери мне мозги:";
  // При запуске службы: мозгов нет — первым сообщением список (не повторяя, если он уже последний в ленте)
  function greet() {
    const last = feed.items?.at(-1);
    // после перезапуска — короткое «тут», чтобы убрать плашку и показать что служба жива
    // (если при этом вход отвалился — после «Тут» ещё и список провайдеров)
    const restartMarker = `${APP}/.restart-pending`;
    const marked = fs.existsSync(restartMarker);
    if (marked) { try { fs.unlinkSync(restartMarker); } catch {} }
    if (marked || (last?.service && String(last.text).startsWith("pia перезапустилась"))) say("Тут");
    if (!noBrain()) return;
    const first = !connectedIds(readConfig().config).length;
    const head = first ? GREET : `${providerTitle(getRoles().main.provider)} больше не пускает. Выбери мне другие мозги:`;
    if (last?.service && String(last.text).startsWith(head)) {
      // список уже на экране — просто снова ждём ответа на него
      const say0 = feed.addService; feed.addService = () => last; try { showProviders(head); } finally { feed.addService = say0; }
      return;
    }
    showProviders(head);
  }

  return { intercept, cancel, greet, noBrain, get pending() { return !!pending; } };
}
