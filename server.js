import http from "node:http";
import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Загрузка `.env` для локального запуска: ищем вверх от файла сервера, а не от рабочей
// директории. На сервере `.env` нет вовсе — три управляемые переменные приходят через
// окружение процесса, и там эти значения уже в process.env, поэтому файл не читается.
function loadEnvUpwards(startDir, maxLevels = 4) {
  let dir = path.resolve(startDir);
  for (let level = 0; level <= maxLevels; level += 1) {
    const file = path.join(dir, ".env");
    if (existsSync(file)) {
      try {
        for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
          const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim());
          if (!m || m[1] in process.env) continue;
          process.env[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
        }
      } catch {
        // Нечитаемый файл — считаем отсутствующим.
      }
      return file;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

const KEY_FROM_ENVIRONMENT = typeof process.env.BITRIX_API_KEY === "string" && process.env.BITRIX_API_KEY !== "";
const ENV_FILE = loadEnvUpwards(__dirname);

const PORT = process.env.PORT || 3000;
const BASE = process.env.BITRIX_API_BASE_URL || "";
const KEY = process.env.BITRIX_API_KEY || "";
const PORTAL_DOMAIN = process.env.BITRIX_PORTAL_DOMAIN || "";
const PUBLIC_DIR = path.join(__dirname, "public");

const MIME_BY_EXT = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

const PORTAL_TIMEOUT_MS = Number(process.env.PORTAL_TIMEOUT_MS || 180_000);
const BASE_REFRESH_MS = 30 * 60_000;
const SNAPSHOT_REFRESH_MS = 5 * 60_000;
// После неудачной сборки не зацикливаемся: повтор — только спустя кулдаун.
const RETRY_COOLDOWN_MS = 30_000;
// Отказы, после которых прежние данные нельзя показывать вообще: доступ отозван,
// права не хватает, сессия не подтверждена.
const AUTH_ERROR_KINDS = new Set([
  "no_session", "denied", "no_portal_access", "scope_denied",
  "read_only_key", "access_denied", "forbidden", "tariff",
]);

// Минимальный набор скоупов, который РЕАЛЬНО нужен приложению. Скоупы не объявляются
// кодом — они принадлежат ключу, — поэтому здесь они зафиксированы как константа:
// по ней /api/health и /api/selfcheck показывают, что коду требуется только это, а
// любые другие права у ключа — избыточные и к приложению отношения не имеют.
//   crm  — сделки и стадии: /deals/aggregate, /deals/search, /statuses/search, /deal-categories
//   user — ответственные и текущий пользователь: /users/search, /users/me
const REQUIRED_SCOPES = Object.freeze(["crm", "user"]);

// Модель доступа:
//   portal (по умолчанию) — многопользовательская. CRM читается правами вошедшего
//     сотрудника: сессию шлюза (X-Vibe-Authorization) передаём в Vibe API как есть.
//     Ключ приложения (vibe_app_…) нужен только для публикации; без сессии — 401.
//   owner — дашборд только для владельца личного ключа. Запросы идут ключом
//     приложения (READONLY), сервер не подставляет никого, доступ к приложению
//     ограничивается OWNER_ONLY на стороне платформы.
const ACCESS_MODE = String(process.env.APP_ACCESS_MODE || "portal").toLowerCase() === "owner" ? "owner" : "portal";

console.log(
  KEY
    ? `portal key loaded from ${KEY_FROM_ENVIRONMENT ? "the environment" : ENV_FILE}`
    : `NO portal key: ${ENV_FILE ? `${ENV_FILE} has no BITRIX_API_KEY` : "no .env found and none in the environment"}` +
      " — /api/* will report the missing key until it appears",
);

// ---- portal access ---------------------------------------------------------

class PortalError extends Error {
  constructor(kind, message, status, extra = {}) {
    super(message);
    this.kind = kind;
    this.status = status ?? null;
    this.code = extra.code ?? null;
    this.scope = extra.scope ?? null;
    this.userMessage = extra.userMessage ?? null;
    this.switchUrl = extra.switchUrl ?? null;
  }
}

const KIND_BY_CODE = new Map([
  ["MISSING_API_KEY", "no_key"],
  ["TOKEN_MISSING", "no_portal_access"],
  ["SCOPE_DENIED", "scope_denied"],
  ["WRITE_BLOCKED_READONLY_KEY", "read_only_key"],
  ["BITRIX_ACCESS_DENIED", "access_denied"],
  ["B24_TARIFF_RESTRICTION", "tariff"],
]);

const LIMIT_CODES = new Set([
  "LIMIT_EXCEEDED", "AGGREGATION_LIMIT", "TOO_MANY_RECORDS",
  "QUERY_LIMIT_EXCEEDED", "MAX_RECORDS_EXCEEDED", "AGGREGATE_LIMIT_EXCEEDED",
]);

function missingScope(message, details) {
  if (typeof details.requiredScope === "string") return details.requiredScope;
  const m = /(?:'|")([\w:-]+(?:\.[\w:-]+)*)(?:'|")/.exec(message)
    || /\b(vibe:[\w-]+(?:\.[\w-]+)*)/.exec(message)
    || /scope:\s*([\w:-]+(?:\.[\w:-]+)*)/i.exec(message);
  return m ? m[1] : null;
}

function cabinetLink(switchUrl) {
  if (typeof switchUrl !== "string" || !switchUrl) return null;
  try {
    const origin = new URL(BASE).origin;
    const url = new URL(switchUrl, origin);
    return url.origin === origin ? url.href : null;
  } catch {
    return null;
  }
}

function toPortalError(status, data) {
  const nested = data?.error && typeof data.error === "object" ? data.error : {};
  const code = nested.code ?? data?.code ?? null;
  const message = nested.message ?? (typeof data?.error === "string" ? data.error : null) ?? `portal_error_${status}`;
  const details = nested.details ?? data?.details ?? {};
  const userMessage = [nested.userMessage, data?.userMessage].find((v) => typeof v === "string" && v.trim()) ?? null;
  const kind = status === 429 ? "rate_limited"
    : (status === 413 || LIMIT_CODES.has(code)) ? "aggregation_limit"
    : KIND_BY_CODE.get(code) ?? (status === 401 ? "denied" : status === 403 ? "forbidden" : "portal_error");
  return new PortalError(kind, message, status, {
    code,
    userMessage,
    scope: kind === "scope_denied" ? missingScope(message, details) : null,
    switchUrl: kind === "read_only_key" ? cabinetLink(details.switchUrl) : null,
  });
}

// `auth` — подтверждённая сессия сотрудника из шлюза ("Bearer vibe_session_…").
// В режиме portal она обязательна: запрос к Vibe API идёт от лица сотрудника, и
// права CRM применяются его, а не владельца ключа.
async function portal(pathname, { method = "GET", body, auth } = {}) {
  if (!BASE) throw new PortalError("no_key", "BITRIX_API_BASE_URL is absent");
  if (ACCESS_MODE === "owner" && !KEY) throw new PortalError("no_key", "BITRIX_API_KEY is absent");
  if (ACCESS_MODE !== "owner" && !auth) throw new PortalError("no_session", `${pathname} called without an employee session`);
  // Все обращения к порталу — чтения. На 429 повторяем с экспоненциальной паузой
  // (1с → 2с → 4с) и с учётом заголовков Retry-After / X-RateLimit-*, как требует
  // принцип «уважайте rate limit».
  const MAX_ATTEMPTS = 3;
  for (let attempt = 1; ; attempt += 1) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), PORTAL_TIMEOUT_MS);
    const startedAt = Date.now();
    let res;
    try {
      res = await fetch(`${BASE}${pathname}`, {
        method,
        headers: {
          ...(auth ? { Authorization: auth } : { "X-Api-Key": KEY }),
          Accept: "application/json",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: ctl.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      const kind = err?.name === "AbortError" ? "timeout" : "unreachable";
      throw new PortalError(kind, `${pathname} ${kind} after ${Date.now() - startedAt}ms`);
    }
    clearTimeout(timer);
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (res.status === 429 && attempt < MAX_ATTEMPTS) {
      const delay = retryAfterMs(res) ?? 1000 * 2 ** (attempt - 1);
      console.log(`[portal] ${pathname} 429 -> retry ${attempt} after ${delay}ms`);
      await sleep(delay);
      continue;
    }
    if (!res.ok) throw toPortalError(res.status, data);
    console.log(`[portal] ${pathname} -> ${res.status} in ${Date.now() - startedAt}ms`);
    return data?.data ?? data;
  }
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

// Заголовки ограничения: Retry-After в секундах либо X-RateLimit-Reset (сможет быть
// epoch-seconds или миллисекундами). Возвращает задержку в мс или null, если заголовка нет.
function retryAfterMs(res) {
  const ra = res.headers.get("retry-after");
  if (ra) {
    const n = Number(ra);
    if (Number.isFinite(n) && n >= 0) return Math.min(n * 1000, 30_000);
  }
  const reset = res.headers.get("x-ratelimit-reset");
  if (reset) {
    const n = Number(reset);
    if (Number.isFinite(n) && n > 0) {
      const ms = n > 10_000 ? n : n * 1000; // epoch-мс или секунды до сброса
      return Math.min(ms, 30_000);
    }
  }
  return null;
}

const HTTP_BY_KIND = {
  no_key: 503, timeout: 504, unreachable: 504, rate_limited: 429, portal_error: 502,
  denied: 403, no_portal_access: 403, scope_denied: 403, read_only_key: 403,
  access_denied: 403, tariff: 403, forbidden: 403,
  no_session: 401,
  aggregation_limit: 422,
};
const TEXT_BY_KIND = {
  no_key: "Приложение запущено без ключа приложения — данные портала недоступны.",
  timeout: "Портал отвечает дольше обычного, данные ещё не обновились. Он под нагрузкой — попробуйте через несколько минут.",
  unreachable: "Не удалось связаться с порталом. Похоже на временный сбой сети.",
  rate_limited: "Слишком много запросов к порталу. Данные обновятся через несколько минут.",
  denied: "Ключ приложения больше не действует: он отозван, истёк или недействителен. Переподключение Битрикс24 его не заменит: привяжите в карточке «Приложение» действующий ключ с нужными правами и опубликуйте приложение заново.",
  no_portal_access: "У ключа приложения нет действующего подключения к порталу Битрикс24. Причина видна на странице ключа в кабинете VibeCode; иногда доступ должен выдать администратор портала. Переподключать Битрикс24 не нужно: у приложения свой ключ.",
  scope_denied: "Ключу приложения не хватает права на эти данные. Добавьте нужное право ключу в кабинете VibeCode или привяжите в карточке «Приложение» ключ с нужным правом и опубликуйте приложение заново. Переподключать Битрикс24 не нужно: у приложения свой ключ.",
  read_only_key: "Ключ приложения открыт только на чтение, поэтому запись не выполнена. Переключите ключ приложения на чтение и запись в кабинете VibeCode.",
  access_denied: "Битрикс24 отказал в доступе: у сотрудника, от имени которого работает приложение, нет прав на эти данные. Права выдаёт администратор портала.",
  tariff: "Тариф портала Битрикс24 не включает эту возможность.",
  forbidden: "Платформа VibeCode отказала в доступе к данным портала.",
  portal_error: "Портал вернул ошибку при запросе данных.",
  no_session: "Нужна сессия сотрудника: откройте приложение из Битрикс24. Прямой доступ без подтверждённой сессии не разрешён.",
  aggregation_limit: "Портал не смог посчитать такой большой период: превышен лимит агрегации. Сузьте период — например, выберите месяц или квартал вместо «всё время».",
};

function failureText(error) {
  if (!error) return null;
  if (error.userMessage) return error.userMessage;
  if (error.kind === "scope_denied" && error.scope) {
    return `Ключу приложения не хватает права «${error.scope}». Добавьте это право ключу в кабинете VibeCode или привяжите в карточке «Приложение» ключ с этим правом и опубликуйте приложение заново. Переподключать Битрикс24 не нужно: у приложения свой ключ.`;
  }
  if (error.kind === "read_only_key" && error.switchUrl) {
    return `${TEXT_BY_KIND.read_only_key} Страница ключа: ${error.switchUrl}`;
  }
  return TEXT_BY_KIND[error.kind] || TEXT_BY_KIND.portal_error;
}

// ---- base reference data (stages, users, me) --------------------------------

// Стадии: сам справочник живёт в контексте доступа (см. ниже), общий только фолбэк.
const FALLBACK_STAGES = {
  NEW: { name: "Новая", semantics: "" },
  PREPARATION: { name: "Предоплата собрана", semantics: "" },
  PREPAYMENT_INVOICE: { name: "Счёт предоплаты", semantics: "" },
  EXECUTING: { name: "В работе", semantics: "" },
  FINAL_INVOICE: { name: "Счёт в работу", semantics: "" },
  WON: { name: "Успешно реализовано", semantics: "S" },
  LOSE: { name: "Сделка провалена", semantics: "F" },
};

// Идентичность приходит из заголовков Gateway (X-Vibe-*), а не из query-параметров,
// которые может подделать клиент.
function headerValue(req, name) {
  const v = req.headers[name] || req.headers[name.toLowerCase()];
  return v == null ? "" : String(v);
}

function userName(u) {
  const parts = [u?.name, u?.lastName].filter((v) => typeof v === "string" && v.trim());
  return parts.join(" ") || (u?.id ? `Пользователь #${u.id}` : "—");
}

function tokenHash(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex").slice(0, 16);
}

// ---- сессия сотрудника ------------------------------------------------------

const SESSION_TTL_MS = 60_000;
const sessionCache = new Map(); // hash -> {hash, auth, userId, name, scopes, mode, checkedAt}
let ownerIdentity = null;       // {id, name, at} — только для режима owner

// Проверка сессии: GET /v1/me с пробросом Authorization из заголовка шлюза.
// Возвращает фактические id, имя, скоупы и accessMode — им и доверяем.
async function fetchMe(auth) {
  if (!BASE) throw new PortalError("no_key", "BITRIX_API_BASE_URL is absent");
  const origin = new URL(BASE).origin;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 20_000);
  try {
    const r = await fetch(`${origin}/v1/me`, {
      headers: { Authorization: auth, Accept: "application/json" },
      signal: ctl.signal,
    });
    const j = await r.json().catch(() => null);
    if (!r.ok) throw toPortalError(r.status, j);
    return j && j.data ? j.data : j;
  } catch (err) {
    if (err instanceof PortalError) throw err;
    throw new PortalError(err?.name === "AbortError" ? "timeout" : "unreachable", `v1/me failed: ${err?.message || err}`);
  } finally {
    clearTimeout(timer);
  }
}

// Сессия сотрудника из шлюза. null — сессии нет (в режиме portal это 401 у вызывающего).
async function resolveSession(req) {
  if (ACCESS_MODE === "owner") {
    if (!KEY) throw new PortalError("no_key", "owner mode without BITRIX_API_KEY");
    if (!ownerIdentity || Date.now() - ownerIdentity.at > 10 * 60_000) {
      const payload = await portal("/users/me", {});
      const id = payload && payload.id != null ? Number(payload.id) : null;
      ownerIdentity = { id, name: payload ? userName(payload) : null, at: Date.now() };
    }
    return { mode: "owner", hash: "owner", auth: null, userId: ownerIdentity.id, name: ownerIdentity.name, scopes: null };
  }

  const auth = headerValue(req, "x-vibe-authorization");
  if (!auth) return null;
  const hash = tokenHash(auth);
  const cached = sessionCache.get(hash);
  if (cached && Date.now() - cached.checkedAt < SESSION_TTL_MS) return cached;

  const payload = await fetchMe(auth);
  const userId = payload && payload.id != null ? Number(payload.id) : null;
  const session = {
    mode: "portal",
    hash,
    auth,
    userId,
    name: payload ? userName(payload) : null,
    scopes: Array.isArray(payload?.scopes) ? payload.scopes : null,
    accessMode: payload?.accessMode ?? null,
    checkedAt: Date.now(),
  };
  sessionCache.set(hash, session);
  return session;
}

// ---- контекст доступа: справочники и снимки у каждого свои -------------------

const contexts = new Map(); // "owner" | "s_<hash>" -> {stages, users, ready, loadedAt, loading}

function contextKey(session) {
  return session.mode === "owner" ? "owner" : `s_${session.hash}`;
}

function contextFor(session) {
  const key = contextKey(session);
  let ctx = contexts.get(key);
  if (!ctx) {
    ctx = { stages: new Map(), users: new Map(), ready: false, loadedAt: 0, loading: null };
    contexts.set(key, ctx);
  }
  return ctx;
}

async function loadStages(ctx, entityId, auth) {
  const rows = await portal("/statuses/search", {
    method: "POST",
    body: { filter: { entityId }, limit: 500 },
    auth,
  });
  const list = Array.isArray(rows) ? rows : [];
  for (const r of list) {
    if (r == null || r.statusId === null || r.statusId === undefined) continue;
    ctx.stages.set(String(r.statusId), {
      name: (typeof r.name === "string" && r.name.trim()) ? r.name : String(r.statusId),
      semantics: typeof r.semantics === "string" ? r.semantics : "",
      sort: Number.isFinite(Number(r.sort)) ? Number(r.sort) : Infinity,
    });
  }
}

// Справочники грузятся правами того же контекста, что и данные: у каждого сотрудника
// свои доступные пользователи и стадии, поэтому общий кэш здесь недопустим.
async function loadContext(session, ctx) {
  try {
    const users = await portal("/users/search", {
      method: "POST",
      body: { limit: 5000, select: ["id", "name", "lastName"] },
      auth: session.auth,
    });
    const list = Array.isArray(users) ? users : [];
    for (const u of list) if (u && u.id != null) ctx.users.set(u.id, userName(u));
  } catch (err) {
    console.log(`[ctx] users failed (${contextKey(session)}): ${err.kind} — ${err.message}`);
  }
  // Справочник стадий: отдельно фиксируем, удалось ли его прочитать. Если нет,
  // семантика стадий неизвестна, и считать такие сделки «в работе» нельзя.
  let stagesOk = false;
  try {
    let categories = [];
    try {
      const cats = await portal("/deal-categories", { method: "GET", auth: session.auth });
      categories = Array.isArray(cats) ? cats : [];
    } catch (err) {
      console.log(`[ctx] deal-categories failed (${contextKey(session)}): ${err.kind} — ${err.message}`);
    }
    await loadStages(ctx, "DEAL_STAGE", session.auth);
    stagesOk = ctx.stages.size > 0;
    for (const c of categories) {
      if (c && c.id != null) {
        try { await loadStages(ctx, `DEAL_STAGE_${c.id}`, session.auth); } catch { /* non-fatal */ }
      }
    }
  } catch (err) {
    console.log(`[ctx] stages failed (${contextKey(session)}): ${err.kind} — ${err.message}`);
  }
  ctx.stagesOk = stagesOk;
  ctx.ready = true;
  ctx.loadedAt = Date.now();
}

async function ensureContext(session) {
  const ctx = contextFor(session);
  const fresh = ctx.ready && Date.now() - ctx.loadedAt < BASE_REFRESH_MS;
  if (fresh) return ctx;
  if (!ctx.loading) {
    ctx.loading = loadContext(session, ctx)
      .catch((err) => console.log(`[ctx] load failed (${contextKey(session)}): ${err?.message || err}`))
      .finally(() => { ctx.loading = null; });
  }
  if (!ctx.ready) await ctx.loading.catch(() => {});
  return ctx;
}

// Возвращает known: true только для стадии из справочника (или известного кода).
// У неизвестной стадии semantics = null: её нельзя отнести ни к «в работе», ни к
// «выиграно», ни к «провал» — иначе KPI считались бы по догадке.
function stageInfo(ctx, code) {
  const key = String(code);
  const info = ctx?.stages?.get(key);
  if (info) return { ...info, known: true };
  const fb = FALLBACK_STAGES[key];
  // Код из стандартного набора известен и без справочника — его семантику не угадываем.
  if (fb) return { name: fb.name, semantics: fb.semantics, sort: Infinity, known: true };
  return { name: `Стадия ${key}`, semantics: null, sort: Infinity, known: false };
}

function isOpenSemantics(sem) {
  return sem === "P" || sem === "O" || sem === "PREPARATION" ? true : (sem === "" ? true : false);
}

// ---- per-period cache -------------------------------------------------------
// Ключ снимка включает КОНТЕКСТ ДОСТУПА: режим и хеш сессии сотрудника. Снимок,
// собранный правами одного сотрудника, никогда не отдаётся другому — иначе права
// при чтении CRM не применялись бы. Портал медленный: сбор идёт в фоне, посетителю
// отдаётся готовый снимок или 202 «загружается».
const periodCache = new Map();
const CACHE_MAX = 40;

function periodKey(session, scope, from, to, viewerId, currency) {
  const who = scope === "mine" ? (viewerId != null ? String(viewerId) : "anon") : "*";
  return `${contextKey(session)}|${scope}|${who}|${from || "*"}|${to || "*"}|${currency || "*"}`;
}

function dateFilter(from, to) {
  if (from && to) return { $gte: `${from}T00:00:00`, $lte: `${to}T23:59:59` };
  if (from) return { $gte: `${from}T00:00:00` };
  if (to) return { $lte: `${to}T23:59:59` };
  return undefined;
}

function visibleFilter(scope, from, to, viewerId) {
  const filter = {};
  const created = dateFilter(from, to);
  if (created) filter.createdAt = created;
  // Никакой подстановки владельца ключа: нет личности сотрудника — «Мои сделки»
  // недоступны, и вызывающий получает явный отказ вместо чужих данных.
  if (scope === "mine") {
    if (viewerId == null) throw new PortalError("no_session", "mine scope requires an employee identity");
    filter.assignedById = viewerId;
  }
  return filter;
}

function sealCache() {
  const keys = [...periodCache.keys()];
  while (periodCache.size > CACHE_MAX) {
    // Удаляем самую старую запись (по времени последнего обновления).
    keys.sort((a, b) => (periodCache.get(b).at || 0) - (periodCache.get(a).at || 0));
    const toDrop = keys.pop();
    if (toDrop) periodCache.delete(toDrop);
  }
}

// Vibe API отдаёт агрегаты в groups[].aggregates.<field>.<function>:
//   aggregates["*"].count, aggregates.amount.sum.
// Функция возвращает { present, value }: отсутствующее значение — это НЕ ноль,
// поэтому такие суммы нельзя складывать и нельзя показывать как 0.
function parseAggValue(raw) {
  if (raw === null || raw === undefined) return { present: false, value: 0 };
  if (typeof raw === "string" && raw.trim() === "") return { present: false, value: 0 };
  const n = Number(raw);
  return Number.isFinite(n) ? { present: true, value: n } : { present: false, value: 0 };
}

function aggregateValue(group, field, fn) {
  const node = group && group.aggregates ? group.aggregates[field] : null;
  if (node && node[fn] !== undefined) return parseAggValue(node[fn]);
  // Запасные формы ответа: плоские group[fn] / group[field] (старые сборки прокси).
  if (group && group[fn] !== undefined) return parseAggValue(group[fn]);
  if (group && field !== "amount" && group[field] !== undefined) return parseAggValue(group[field]);
  return { present: false, value: 0 };
}

function groupKeyOf(group, field) {
  const raw = group?.[field] ?? group?.key ?? null;
  return raw === null || raw === undefined ? null : String(raw);
}

async function aggregateCurrencies(session, filter) {
  const res = (await portal("/deals/aggregate", {
    method: "POST",
    body: {
      aggregate: [{ field: "*", function: "count" }, { field: "amount", function: "sum" }],
      groupBy: "currency",
      ...(Object.keys(filter).length ? { filter } : {}),
    },
    auth: session.auth,
  })) || {};
  const groups = Array.isArray(res.groups) ? res.groups : [];
  const out = [];
  for (const g of groups) {
    const code = groupKeyOf(g, "currency");
    if (!code) continue;
    const count = aggregateValue(g, "*", "count");
    const sum = aggregateValue(g, "amount", "sum");
    out.push({ code: code.toUpperCase(), count: count.value, countPresent: count.present, sum: sum.value, sumPresent: sum.present });
  }
  out.sort((a, b) => (b.count - a.count) || a.code.localeCompare(b.code));
  return { currencies: out, truncated: Boolean(res.meta && res.meta.truncated) };
}

async function buildPeriod(session, scope, from, to, currencyParam) {
  const viewerId = session.userId != null ? session.userId : null;
  const key = periodKey(session, scope, from, to, viewerId, currencyParam);
  const entry = periodCache.get(key) || { data: null, at: 0, error: null, truncated: false, building: true };
  entry.building = true;
  periodCache.set(key, entry);
  try {
    const ctx = await ensureContext(session);
    const filter = visibleFilter(scope, from, to, viewerId);

    // Валюты: денежные итоги по разным валютам нельзя складывать без конвертации.
    const currencyAgg = await aggregateCurrencies(session, filter);
    const currencies = currencyAgg.currencies;
    const wanted = currencyParam && currencies.some((c) => c.code === currencyParam) ? currencyParam : null;
    const target = wanted ? currencies.find((c) => c.code === wanted) : (currencies[0] || null);
    const currency = target ? target.code : null;

    // Разбивка по стадиям — только по выбранной валюте, иначе суммы смешаются.
    const stageFilter = { ...filter, ...(currency ? { currency } : {}) };
    const agg = (await portal("/deals/aggregate", {
      method: "POST",
      body: {
        aggregate: [{ field: "*", function: "count" }, { field: "amount", function: "sum" }],
        groupBy: "stageId",
        ...(Object.keys(stageFilter).length ? { filter: stageFilter } : {}),
      },
      auth: session.auth,
    })) || {};
    const groups = Array.isArray(agg.groups) ? agg.groups : [];
    const aggMeta = agg.meta || {};
    const truncated = Boolean(aggMeta.truncated) || currencyAgg.truncated;

    const byStage = [];
    let openSum = 0;
    let openCount = 0;
    let wonCount = 0;
    let wonSum = 0;
    let totalSum = 0;
    let totalCount = 0;
    let sumsAvailable = true;
    let countsAvailable = true;
    let unknownStageCount = 0;
    let unknownStageSum = 0;
    for (const g of groups) {
      const code = groupKeyOf(g, "stageId");
      if (code == null) continue;
      const info = stageInfo(ctx, code);
      const countAgg = aggregateValue(g, "*", "count");
      const sumAgg = aggregateValue(g, "amount", "sum");
      const count = countAgg.value;
      const sum = sumAgg.value;
      if (!countAgg.present) countsAvailable = false;
      if (!sumAgg.present) sumsAvailable = false;
      totalCount += count;
      totalSum += sum;
      if (!info.known) {
        // Стадия не из справочника (справочник недоступен или стадия неизвестна):
        // не относим её ни к «в работе», ни к «выиграно» — считаем отдельно.
        unknownStageCount += count;
        unknownStageSum += sum;
      } else {
        if (isOpenSemantics(info.semantics)) { openSum += sum; openCount += count; }
        if (info.semantics === "S") { wonCount += count; wonSum += sum; }
      }
      byStage.push({
        code,
        name: info.name,
        semantics: info.semantics,
        known: info.known,
        sort: info.sort,
        count,
        sum,
        sumPresent: sumAgg.present,
      });
    }
    if (target && !target.sumPresent) sumsAvailable = false;
    byStage.sort((a, b) => (a.sort - b.sort) || a.name.localeCompare(b.name, "ru"));

    // Полнота данных: сверяем счёт групп со счётом агрегата по валюте. Если числа
    // расходятся — группы обрезаны, и KPI по ним частичные.
    const expectedCount = target && target.countPresent ? target.count : null;
    const countMismatch = expectedCount != null && expectedCount !== totalCount;
    const stagesComplete = Boolean(ctx.stagesOk && ctx.stages.size > 0);
    const partial = truncated || !sumsAvailable || !countsAvailable || countMismatch || !stagesComplete;

    // Последние 20 сделок — по той же валюте, что и показатели.
    const recentRows = await portal("/deals/search", {
      method: "POST",
      body: {
        ...(Object.keys(stageFilter).length ? { filter: stageFilter } : {}),
        sort: { createdAt: "desc" },
        limit: 20,
        select: ["id", "title", "amount", "currency", "stageId", "assignedById", "createdAt"],
      },
      auth: session.auth,
    });
    const recentList = Array.isArray(recentRows) ? recentRows : [];
    const recent = recentList.map((d) => ({
      id: d.id,
      title: d.title || `Сделка #${d.id}`,
      amount: Number.isFinite(Number(d.amount)) ? Number(d.amount) : null,
      currency: d.currency || currency || null,
      stageId: d.stageId != null ? String(d.stageId) : "",
      stageName: d.stageId != null ? stageInfo(ctx, d.stageId).name : "—",
      responsible: d.assignedById != null ? (ctx.users.get(d.assignedById) || `Пользователь #${d.assignedById}`) : "Не назначен",
      responsibleId: d.assignedById != null ? d.assignedById : null,
      createdAt: d.createdAt || null,
    }));

    // Средний чек — сумма и количество из ОДНОЙ выборки (те же группы), поэтому
    // частичный счёт по всему периоду сюда не подставляется. Если выборка неполная,
    // показатель помечается как частичный.
    const avgCheck = sumsAvailable && countsAvailable && totalCount > 0 ? totalSum / totalCount : null;
    const avgPartial = truncated || countMismatch;
    entry.data = {
      generatedAt: new Date().toISOString(),
      scope,
      from,
      to,
      currency,
      currencies: currencies.map((c) => ({ code: c.code, count: c.count, sum: c.sum, sumPresent: c.sumPresent })),
      multiCurrency: currencies.length > 1,
      completeness: {
        truncated,
        stagesComplete,
        sumsAvailable,
        countsAvailable,
        countMismatch,
        expectedCount,
        unknownStageCount,
        unknownStageSum,
        partial,
      },
      totals: {
        totalCount,
        totalSum,
        openSum,
        openCount,
        wonCount,
        wonSum,
        avgCheck,
        avgPartial,
        amountsAvailable: sumsAvailable,
        partial,
      },
      funnel: byStage,
      recent,
      truncated,
    };
    entry.at = Date.now();
    entry.error = null;
    entry.truncated = truncated;
    console.log(`[period] ${key} built: ${totalCount} deals, ${byStage.length} stages, ${recent.length} recent, currency=${currency || "—"}, sums=${sumsAvailable}, partial=${partial}${unknownStageCount ? `, unknownStages=${unknownStageCount}` : ""}`);
  } catch (err) {
    entry.error = {
      kind: err.kind || "portal_error", message: err.message, code: err.code ?? null,
      scope: err.scope ?? null, userMessage: err.userMessage ?? null, switchUrl: err.switchUrl ?? null,
    };
    entry.failedAt = Date.now();
    // Отказ авторизации/прав: прежний снимок больше не действителен — его нельзя
    // выдавать, иначе приложение показывало бы данные после 401/403.
    if (AUTH_ERROR_KINDS.has(entry.error.kind)) {
      entry.data = null;
      entry.at = 0;
    }
    console.log(`[period] ${key} failed: ${entry.error.kind}${entry.error.code ? ` (${entry.error.code})` : ""} — ${err.message}`);
  } finally {
    entry.building = false;
    sealCache();
  }
}

// ---- http server ------------------------------------------------------------

function respondNoSession(res) {
  res.writeHead(401, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify({
    error: TEXT_BY_KIND.no_session,
    code: "no_session",
    accessMode: ACCESS_MODE,
  }));
}

// Терминальный отказ: понятный статус и текст, без повторов «сборка идёт».
function sendFailure(res, error, retryAfterMs) {
  const status = HTTP_BY_KIND[error.kind] || 502;
  const hint = error.kind === "aggregation_limit"
    ? "Сузьте период: выберите месяц или квартал вместо «всё время»."
    : error.kind === "rate_limited" ? "Портал ограничил частоту запросов — повторите чуть позже." : null;
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify({
    error: failureText(error),
    code: error.kind,
    portalCode: error.code || null,
    hint,
    ...(Number.isFinite(retryAfterMs) ? { retryAfterMs } : {}),
  }));
}

// Предупреждение о неполноте: показываем, почему KPI частичные, а не молчим.
function completenessWarning(data) {
  const c = data && data.completeness;
  if (!c || !c.partial) return null;
  const parts = [];
  if (c.truncated) parts.push("портал вернул неполный срез — сузьте период");
  if (!c.stagesComplete) parts.push("справочник стадий недоступен, часть сделок не отнесена к «в работе» или «выиграно»");
  if (c.countMismatch) parts.push("счёт сделок в группах не совпал с общим — показатели посчитаны по частичной выборке");
  if (!c.sumsAvailable) parts.push("портал не вернул суммы — денежные показатели недоступны");
  if (!parts.length) parts.push("данные неполные");
  const unknown = c.unknownStageCount ? ` Сделок с неизвестной стадией: ${c.unknownStageCount}.` : "";
  return `Показатели по частичной выборке: ${parts.join("; ")}.${unknown}`;
}

const server = http.createServer(async (req, res) => {
  try {
    let url;
    try {
      url = new URL(req.url, "http://localhost");
    } catch {
      res.writeHead(400).end("Bad request");
      return;
    }

    if (url.pathname === "/api/config") {
      const session = await resolveSession(req);
      if (!session) { respondNoSession(res); return; }
      const body = {
        portal: PORTAL_DOMAIN,
        accessMode: ACCESS_MODE,
        sessionMode: session.mode,
        me: session.userId != null ? { id: session.userId, name: session.name } : null,
        viewerId: session.userId ?? null,
        requiredScopes: REQUIRED_SCOPES,
        accessNotice: ACCESS_MODE === "owner"
          ? "Доступ только у владельца ключа (OWNER_ONLY): данные читаются личным ключом."
          : "Доступ по правам сотрудника: CRM читается его сессией из Битрикс24.",
        periodLabel: session.name ? `${session.name} · ${PORTAL_DOMAIN || "портал"}` : (PORTAL_DOMAIN || null),
      };
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(body));
      return;
    }

    // Самопроверка: фактические права того контекста, которым читается CRM.
    if (url.pathname === "/api/selfcheck") {
      const session = await resolveSession(req);
      if (!session) { respondNoSession(res); return; }
      let actual = session.scopes;
      if (session.mode === "owner" && !actual) {
        try {
          const origin = new URL(BASE).origin;
          const r = await fetch(`${origin}/v1/me`, { headers: { "X-Api-Key": KEY, Accept: "application/json" } });
          const j = await r.json().catch(() => null);
          actual = Array.isArray(j?.data?.scopes) ? j.data.scopes : (Array.isArray(j?.scopes) ? j.scopes : null);
        } catch { actual = null; }
      }
      const missing = actual ? REQUIRED_SCOPES.filter((s) => !actual.includes(s)) : null;
      const extra = actual ? actual.filter((s) => !REQUIRED_SCOPES.includes(s)) : null;
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({
        accessMode: ACCESS_MODE,
        sessionMode: session.mode,
        viewer: { id: session.userId, name: session.name },
        requiredScopes: REQUIRED_SCOPES,
        scopes: actual,
        missingScopes: missing,
        extraScopes: extra,
      }));
      return;
    }

    if (url.pathname === "/api/dashboard") {
      const session = await resolveSession(req);
      if (!session) { respondNoSession(res); return; }
      const scope = url.searchParams.get("scope") === "mine" ? "mine" : "all";
      if (scope === "mine" && session.userId == null) { respondNoSession(res); return; }
      const rawFrom = url.searchParams.get("from") || "";
      const rawTo = url.searchParams.get("to") || "";
      const from = /^\d{4}-\d{2}-\d{2}$/.test(rawFrom) ? rawFrom : "";
      const to = /^\d{4}-\d{2}-\d{2}$/.test(rawTo) ? rawTo : "";
      const rawCurrency = url.searchParams.get("currency") || "";
      const currencyParam = /^[A-Za-z]{3}$/.test(rawCurrency) ? rawCurrency.toUpperCase() : "";
      const viewerId = scope === "mine" ? session.userId : null;
      const key = periodKey(session, scope, from, to, viewerId, currencyParam);
      let entry = periodCache.get(key);
      if (!entry) {
        entry = { data: null, at: 0, error: null, failedAt: 0, truncated: false, building: false };
        periodCache.set(key, entry);
      }
      const meta = {
        scope, from, to, currency: currencyParam || null, building: entry.building, accessMode: ACCESS_MODE,
        updatedAt: entry.at ? new Date(entry.at).toISOString() : null,
        ageMs: entry.at ? Date.now() - entry.at : null,
        warning: entry.error ? failureText(entry.error) : completenessWarning(entry.data),
      };

      // Отказ доступа (сессия/права): прежний снимок недействителен — удаляем его и
      // отвечаем понятным статусом, а не отдаём старые данные.
      if (entry.error && AUTH_ERROR_KINDS.has(entry.error.kind)) {
        periodCache.delete(key);
        sendFailure(res, entry.error);
        return;
      }

      // Сборка уже идёт — просим подождать (только пока она действительно идёт).
      if (!entry.data && entry.building) {
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          error: "Данные ещё загружаются. Портал отвечает медленно — это нормально, подождите.",
          meta: { ...meta, building: true },
        }));
        return;
      }

      // Сборка завершилась ошибкой и данных нет — терминальный результат.
      // Повтор запускаем только после кулдауна, чтобы не зацикливать сборку.
      if (!entry.data && entry.error) {
        const sinceFail = Date.now() - (entry.failedAt || 0);
        if (sinceFail >= RETRY_COOLDOWN_MS) {
          entry.error = null;
          void buildPeriod(session, scope, from, to, currencyParam);
          res.writeHead(202, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            error: "Повторяем сборку данных после сбоя. Подождите.",
            meta: { ...meta, building: true },
          }));
          return;
        }
        sendFailure(res, entry.error, RETRY_COOLDOWN_MS - sinceFail);
        return;
      }

      if (entry.data) {
        if (Date.now() - entry.at > SNAPSHOT_REFRESH_MS && !entry.building) {
          void buildPeriod(session, scope, from, to, currencyParam);
        }
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ ...entry.data, meta }));
        return;
      }

      // Данных нет и ошибки нет — первая сборка.
      void buildPeriod(session, scope, from, to, currencyParam);
      res.writeHead(202, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        error: "Данные ещё загружаются. Портал отвечает медленно — это нормально, подождите.",
        meta: { ...meta, building: true },
      }));
      return;
    }

    if (url.pathname === "/api/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        accessMode: ACCESS_MODE,
        keyPresent: Boolean(KEY),
        keySource: KEY ? (KEY_FROM_ENVIRONMENT ? "environment" : ENV_FILE) : null,
        baseUrlPresent: Boolean(BASE),
        portalTimeoutMs: PORTAL_TIMEOUT_MS,
        requiredScopes: REQUIRED_SCOPES,
        contexts: contexts.size,
        periodCacheSize: periodCache.size,
      }));
      return;
    }

    // static
    const rel = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    const isDotfile = rel.split("/").some((seg) => seg.startsWith("."));
    const filePath = path.resolve(PUBLIC_DIR, rel);
    const insidePublic = filePath === PUBLIC_DIR || filePath.startsWith(PUBLIC_DIR + path.sep);
    if (isDotfile || !insidePublic) {
      res.writeHead(403).end("Forbidden");
      return;
    }
    try {
      const file = await readFile(filePath);
      const type = MIME_BY_EXT[path.extname(filePath).toLowerCase()] || "application/octet-stream";
      res.writeHead(200, { "Content-Type": type });
      res.end(file);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        res.writeHead(404).end("Not found");
      } else {
        console.log(`[static] ${rel} failed: ${err?.code || err?.message || err}`);
        res.writeHead(500).end("Internal error");
      }
    }
  } catch (err) {
    // Любая неожиданная ошибка — не роняем процесс, возвращаем читаемый 500 и
    // пишем причину в лог (виден в vibecode_logs и через /api/health).
    console.log(`[request] ${req.method} ${req.url} failed: ${err?.stack || err?.message || err}`);
    try { res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" }); } catch { /* headers already sent */ }
    res.end("Internal server error");
  }
});

server.listen(PORT, () => console.log(`listening on ${PORT}`));

// Фон прочнее: не даём случайной отложенной ошибке уронить всю публикацию.
process.on("unhandledRejection", (err) => {
  console.log(`[process] unhandledRejection: ${err?.stack || err?.message || err}`);
});
process.on("uncaughtException", (err) => {
  console.log(`[process] uncaughtException: ${err?.stack || err?.message || err}`);
});

console.log(
  ACCESS_MODE === "owner"
    ? "access mode: owner (личный ключ, OWNER_ONLY — данные владельца ключа)"
    : "access mode: portal (CRM читается правами сотрудника; без сессии — 401)",
);

// Чистим контексты и снимки неактивных сессий: кэш не должен превращаться в
// неучтённую копию данных портала, собранную чужими правами.
const CONTEXT_TTL_MS = 30 * 60_000;
setInterval(() => {
  const now = Date.now();
  for (const [key, ctx] of contexts) {
    if (key !== "owner" && ctx.ready && now - ctx.loadedAt > CONTEXT_TTL_MS) contexts.delete(key);
  }
  for (const [hash, s] of sessionCache) {
    if (now - s.checkedAt > CONTEXT_TTL_MS) sessionCache.delete(hash);
  }
}, 5 * 60_000).unref();
