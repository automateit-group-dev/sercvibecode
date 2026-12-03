"use strict";

const $ = (id) => document.getElementById(id);

const state = {
  scope: "mine",
  preset: "month",
  from: "",
  to: "",
  portal: "",
  me: null,
  accessMode: null,
  currency: "",
  currencies: [],
  retries: 0,
  retryDelay: 3500,
  timer: null,
};

// ---- date helpers (local time) ----
function toDateStr(d) {
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
}
function todayStr() { return toDateStr(new Date()); }
function daysAgo(n) { const d = new Date(); d.setDate(d.getDate() - n); return toDateStr(d); }
function firstOfMonth() { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-01`; }
function firstOfQuarter() {
  const d = new Date();
  const q = Math.floor(d.getMonth() / 3) * 3 + 1;
  return `${d.getFullYear()}-${String(q).padStart(2, "0")}-01`;
}
function firstOfYear() { return `${new Date().getFullYear()}-01-01`; }

function resolvePreset(name) {
  const today = todayStr();
  switch (name) {
    case "today": return { from: today, to: today };
    case "7d": return { from: daysAgo(6), to: today };
    case "month": return { from: firstOfMonth(), to: today };
    case "quarter": return { from: firstOfQuarter(), to: today };
    case "year": return { from: firstOfYear(), to: today };
    default: return { from: "", to: "" };
  }
}

// ---- money / numbers ----
function moneyFmt(amount, currency) {
  // Нет значения — показываем прочерк, а не ноль: отсутствующая сумма и нулевая
  // сумма сделки — разные вещи.
  if (amount === null || amount === undefined || !Number.isFinite(Number(amount))) return "—";
  const cur = currency || state.currency;
  if (!cur) return new Intl.NumberFormat("ru-RU").format(Math.round(Number(amount)));
  try {
    return new Intl.NumberFormat("ru-RU", { style: "currency", currency: cur, maximumFractionDigits: 0 }).format(Number(amount));
  } catch {
    return `${new Intl.NumberFormat("ru-RU").format(Math.round(Number(amount)))} ${cur}`;
  }
}
function numFmt(n) { return new Intl.NumberFormat("ru-RU").format(Math.round(n)); }

// ---- loading / notice ----
function showLoading() {
  setKpis(0, 0, 0, true);
  $("funnelList").innerHTML = '<div class="empty">Загружаем данные…</div>';
}
function showError(text) {
  $("kpiOpen").textContent = "—";
  $("kpiWon").textContent = "—";
  $("kpiAvg").textContent = "—";
  $("kpiOpenSub").textContent = "";
  $("funnelList").innerHTML = '<div class="empty">Нет данных</div>';
  $("dealsBody").innerHTML = "";
  $("dealsEmpty").hidden = false;
  $("dealsEmpty").textContent = "Данные временно недоступны.";
  setNotice(text, true);
}

// Полная очистка показателей: используется, когда данные больше недействительны
// (отказ доступа, смена контекста), чтобы старые цифры не оставались на экране.
function clearDashboardData(message) {
  clearTimeout(state.timer);
  state.retries = 0;
  lastJson = null;
  lastSemantics = {};
  $("kpiOpen").textContent = "—";
  $("kpiWon").textContent = "—";
  $("kpiAvg").textContent = "—";
  $("kpiOpenSub").textContent = "";
  $("kpiWonSub").textContent = "";
  $("kpiAvgSub").textContent = "";
  $("funnelList").innerHTML = `<div class="empty">${escapeHtml(message || "Данных нет")}</div>`;
  $("funnelMeta").textContent = "";
  $("dealsBody").innerHTML = "";
  $("dealsEmpty").hidden = false;
  $("dealsEmpty").textContent = message || "Данных нет";
  $("updatedLabel").hidden = true;
  const box = $("currencyGroup");
  if (box) { box.hidden = true; box.innerHTML = ""; }
  state.currency = "";
  state.currencies = [];
}

// Нет подтверждённой сессии сотрудника: приложение не читает CRM ключом владельца,
// поэтому данные не показываются вообще — только объяснение, что делать.
function showSessionRequired(text) {
  clearDashboardData("Данные доступны только в сессии сотрудника");
  setNotice(text || "Откройте приложение из Битрикс24: CRM читается правами сотрудника, и без подтверждённой сессии доступ закрыт.", true);
}
function setNotice(text, isError) {
  const n = $("notice");
  if (!text) { n.hidden = true; n.textContent = ""; n.className = "notice"; return; }
  n.textContent = text;
  n.className = "notice" + (isError ? " err" : "");
  n.hidden = false;
}

function fmtAge(ms) {
  if (!Number.isFinite(ms)) return "";
  const s = Math.round(ms / 1000);
  if (s < 60) return "менее минуты назад";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} мин назад`;
  const h = Math.round(m / 60);
  return `${h} ч назад`;
}
function showUpdated(meta) {
  const el = $("updatedLabel");
  if (!meta || !meta.updatedAt) { el.hidden = true; return; }
  el.hidden = false;
  el.classList.toggle("warn", Boolean(meta.warning) && !meta.building);
  el.textContent = `обновлено ${fmtAge(meta.ageMs)}`;
  if (meta.warning) el.title = meta.warning;
}

// ---- rendering ----
function setKpis(open, won, avg, loading, amountsAvailable, partial) {
  const moneyOk = amountsAvailable !== false && !loading;
  const curLabel = state.currency ? `, ${state.currency}` : "";
  const partialNote = partial ? " · по частичной выборке" : "";
  const approx = partial ? "≈ " : "";
  const openAmt = loading ? "—" : moneyFmt(open.sum, state.currency);
  const openSub = loading ? "" : `${numFmt(open.count)} ${plural(open.count, "сделка", "сделки", "сделок")} открыто в периоде${curLabel}${partialNote}`;
  const wonSub = loading ? "" : `сумма ${moneyFmt(won.sum, state.currency)}${partialNote}`;
  const avgSub = loading ? "" : (moneyOk ? `средняя сумма сделки${curLabel}${partialNote}` : "средняя сумма недоступна: портал не вернул суммы");
  $("kpiOpen").textContent = loading ? "—" : (moneyOk ? approx + openAmt : "—");
  $("kpiOpenSub").textContent = openSub;
  $("kpiWon").textContent = loading ? "—" : (partial ? "≈ " : "") + numFmt(won.count);
  $("kpiWonSub").textContent = wonSub;
  $("kpiAvg").textContent = loading ? "—" : (moneyOk && avg != null ? approx + moneyFmt(avg, state.currency) : "—");
  $("kpiAvgSub").textContent = avgSub;
}

function plural(n, one, few, many) {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

const SEM_TEXT = { "": "В работе", P: "В работе", S: "Выиграно", F: "Провал" };

function renderFunnel(funnel) {
  const el = $("funnelList");
  if (!funnel || !funnel.length) {
    el.innerHTML = '<div class="empty">За выбранный период сделок нет</div>';
    $("funnelMeta").textContent = "";
    return;
  }
  $("funnelMeta").textContent = `${funnel.length} ${plural(funnel.length, "стадия", "стадии", "стадий")}`;
  const maxSum = Math.max(1, ...funnel.map((s) => s.sum));
  el.innerHTML = "";
  funnel.forEach((s, i) => {
    const row = document.createElement("div");
    const stageKnown = s.known !== false;
    row.className = `funnel-row ${stageKnown ? `sem-${s.semantics}` : "sem-unknown"}`;
    row.style.opacity = "0";
    row.style.transform = "translateY(4px)";
    const sumOk = s.sumPresent !== false && Number.isFinite(Number(s.sum));
    const pct = sumOk && s.sum > 0 ? Math.max(2, (s.sum / maxSum) * 100) : 0;
    // Неизвестная стадия не выдаётся за «в работе» — она так и подписана.
    const tag = stageKnown ? (SEM_TEXT[s.semantics] || "В работе") : "стадия неизвестна";
    row.innerHTML =
      `<div class="funnel-name"><b></b><span class="funnel-tag"></span></div>` +
      `<div class="funnel-track"><div class="funnel-fill" style="width:0%"></div></div>` +
      `<div class="funnel-nums"><div class="f-amt"></div><div class="f-cnt"></div></div>`;
    row.querySelector("b").textContent = s.name;
    row.querySelector(".funnel-tag").textContent = tag;
    row.querySelector(".f-amt").textContent = sumOk ? moneyFmt(s.sum, state.currency) : "—";
    row.querySelector(".f-cnt").textContent = `${numFmt(s.count)} ${plural(s.count, "сделка", "сделки", "сделок")}`;
    el.appendChild(row);
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        row.style.transition = "opacity .4s ease, transform .4s ease";
        row.style.opacity = "1";
        row.style.transform = "none";
        row.querySelector(".funnel-fill").style.width = pct + "%";
      });
    });
  });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function dateShort(iso) {
  if (!iso) return "—";
  try {
    const d = new Date(iso);
    return new Intl.DateTimeFormat("ru-RU", { day: "2-digit", month: "2-digit", year: "2-digit" }).format(d);
  } catch { return "—"; }
}

function renderRecent(recent) {
  const tbody = $("dealsBody");
  const empty = $("dealsEmpty");
  tbody.innerHTML = "";
  if (!recent || !recent.length) {
    empty.hidden = false;
    empty.textContent = "За выбранный период сделок нет";
    $("recentMeta").textContent = "";
    return;
  }
  empty.hidden = true;
  $("recentMeta").textContent = `${recent.length} ${plural(recent.length, "сделка", "сделки", "сделок")}`;
  const link = state.portal ? `https://${state.portal}/crm/deal/details/` : "";
  recent.forEach((d) => {
    const tr = document.createElement("tr");
    const title = link
      ? `<a href="${link}${d.id}/" target="_top">${escapeHtml(d.title)}</a>`
      : escapeHtml(d.title);
    const isMe = state.me && d.responsibleId === state.me.id;
    const respCls = isMe ? "me" : "";
    const resp = d.responsible || "Не назначен";
    const sem = d.stageId ? semOf(d.stageId) : "";
    tr.innerHTML =
      `<td class="col-title">${title}</td>` +
      `<td class="col-num">${moneyFmt(d.amount, d.currency)}</td>` +
      `<td><span class="stage-pill sem-${sem}">${escapeHtml(d.stageName)}</span></td>` +
      `<td><span class="resp ${respCls}">${escapeHtml(resp)}</span></td>` +
      `<td class="date">${dateShort(d.createdAt)}</td>`;
    tbody.appendChild(tr);
  });
}

// Храним семантику последней воронки, чтобы раскрасить стадии в таблице.
let lastSemantics = {};
let lastJson = null;
function semOf(code) { return lastSemantics[code] || ""; }

function render(json) {
  lastJson = json;
  state.currency = json.currency || "";
  state.currencies = Array.isArray(json.currencies) ? json.currencies : [];
  renderCurrencySwitcher(json);
  if (json.funnel) {
    lastSemantics = {};
    json.funnel.forEach((s) => { lastSemantics[s.code] = s.semantics; });
  }
  if (json.totals) {
    setKpis(
      { sum: json.totals.openSum, count: json.totals.openCount },
      { sum: json.totals.wonSum, count: json.totals.wonCount },
      json.totals.avgCheck,
      false,
      json.totals.amountsAvailable,
      json.totals.partial,
    );
  }
  renderFunnel(json.funnel);
  renderRecent(json.recent);
}

// Валюты показываем явно: денежные итоги по разным валютам не складываются,
// а расчёт всегда ведётся по одной выбранной валюте.
function renderCurrencySwitcher(json) {
  const box = $("currencyGroup");
  if (!box) return;
  const list = Array.isArray(json.currencies) ? json.currencies : [];
  if (list.length <= 1) { box.hidden = true; box.innerHTML = ""; return; }
  box.hidden = false;
  box.innerHTML = "";
  const caption = document.createElement("span");
  caption.className = "cur-label";
  caption.textContent = "Валюта:";
  box.appendChild(caption);
  list.forEach((c) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "chip" + (c.code === json.currency ? " chip-on" : "");
    btn.dataset.currency = c.code;
    btn.textContent = c.code;
    btn.title = `${numFmt(c.count)} ${plural(c.count, "сделка", "сделки", "сделок")} в этой валюте`;
    box.appendChild(btn);
  });
}

// ---- data loading ----
async function loadDashboard() {
  const q = new URLSearchParams({ scope: state.scope });
  if (state.from) q.set("from", state.from);
  if (state.to) q.set("to", state.to);
  if (state.currency) q.set("currency", state.currency);
  let res, json;
  try {
    res = await fetch("/api/dashboard?" + q.toString(), { cache: "no-store" });
    json = await res.json().catch(() => null);
  } catch {
    setNotice("Не удалось связаться с сервером.", true);
    return;
  }
  if (res.status === 401) {
    showSessionRequired(json && json.error);
    return;
  }
  if (res.status === 403) {
    // Отказ доступа: прежние данные недействительны — убираем их с экрана.
    clearDashboardData("Доступ к данным портала закрыт");
    setNotice((json && json.error) || "Доступ к данным портала закрыт. Проверьте права приложения.", true);
    return;
  }
  if (res.status === 202) {
    showLoading();
    if (json && json.meta) showUpdated(json.meta);
    scheduleRetry();
    return;
  }
  if (!res.ok) {
    const hint = json && json.hint ? ` ${json.hint}` : "";
    showError(((json && json.error) || `Ошибка ${res.status}`) + hint);
    if (json && json.meta) showUpdated(json.meta);
    state.retries = 0;
    return;
  }
  clearTimeout(state.timer);
  state.retries = 0;
  state.retryDelay = 3500;
  render(json);
  if (json.meta) {
    showUpdated(json.meta);
    setNotice(json.meta.warning || "");
  }
}

function scheduleRetry() {
  clearTimeout(state.timer);
  state.retries = (state.retries || 0) + 1;
  // Не повторяем бесконечно: после нескольких попыток показываем понятный итог,
  // а не бесконечное «загружается».
  if (state.retries > 25) {
    showError("Сборка данных не завершилась. Обновите страницу или сузьте период — например, выберите месяц вместо «всё время».");
    state.retries = 0;
    return;
  }
  state.retryDelay = Math.min(Math.round(state.retryDelay * 1.2), 12_000);
  state.timer = setTimeout(loadDashboard, state.retryDelay);
}

// ---- controls ----
function applySelection() {
  document.querySelectorAll("#scopeGroup .seg").forEach((b) => {
    b.classList.toggle("seg-on", b.dataset.scope === state.scope);
  });
  document.querySelectorAll(".chip").forEach((c) => {
    c.classList.toggle("chip-on", state.preset !== "custom" && c.dataset.preset === state.preset);
  });
  $("fromDate").value = state.from;
  $("toDate").value = state.to;
  showLoading();
  loadDashboard();
}
function onPresetClick(name) {
  state.preset = name;
  const r = resolvePreset(name);
  state.from = r.from;
  state.to = r.to;
  applySelection();
}

function onCustomApply() {
  const from = $("fromDate").value;
  const to = $("toDate").value;
  if (from && to && from > to) {
    setNotice("Дата начала позже даты окончания. Проверьте период.", false);
    return;
  }
  state.preset = "custom";
  state.from = from;
  state.to = to;
  applySelection();
}

// ---- init ----
async function initConfig() {
  try {
    const res = await fetch("/api/config", { cache: "no-store" });
    const cfg = await res.json();
    if (res.status === 401) { showSessionRequired(cfg && cfg.error); return; }
    state.accessMode = cfg.accessMode || null;
    state.portal = cfg.portal || "";
    state.me = cfg.me ? { id: cfg.me.id } : null;
    $("brandSub").textContent = cfg.periodLabel || "Сделки CRM";
    const badge = $("accessMode");
    if (cfg.accessMode) {
      badge.hidden = false;
      badge.classList.toggle("owner", cfg.accessMode === "owner");
      badge.textContent = cfg.accessMode === "owner" ? "Только владелец ключа" : "Права сотрудника";
      badge.title = cfg.accessNotice || "";
    }
    if (cfg.baseWarning) setNotice(cfg.baseWarning, false);
    // Конфиг может прийти позже первого снимка — перерисуем, чтобы появились
    // ссылки на портал и подсветка «моих» сделок.
    if (lastJson) render(lastJson);
  } catch { /* ignore */ }
}

function bindEvents() {
  document.querySelectorAll("#scopeGroup .seg").forEach((b) => {
    b.addEventListener("click", () => {
      state.scope = b.dataset.scope;
      applySelection();
    });
  });
  document.querySelectorAll(".chip").forEach((c) => {
    c.addEventListener("click", () => onPresetClick(c.dataset.preset));
  });
  $("applyCustom").addEventListener("click", onCustomApply);
  const currencyBox = $("currencyGroup");
  if (currencyBox) {
    currencyBox.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-currency]");
      if (!btn) return;
      state.currency = btn.dataset.currency;
      showLoading();
      loadDashboard();
    });
  }
  [$("fromDate"), $("toDate")].forEach((el) => {
    el.addEventListener("change", () => {
      if (el.value) state.preset = "custom";
    });
  });
}

// Отчёт о высоте для «Авто-высоты iframe» при встраивании в карточку.
function reportHeight() {
  const h = document.documentElement.scrollHeight;
  if (window.parent && window.parent !== window) {
    window.parent.postMessage({ type: "vibe:resize", height: h }, "*");
  }
}

async function boot() {
  bindEvents();
  const r = resolvePreset(state.preset);
  state.from = r.from;
  state.to = r.to;
  applySelection();
  await initConfig();
  const ro = new ResizeObserver(() => reportHeight());
  ro.observe(document.body);
  window.addEventListener("load", reportHeight);
  setTimeout(reportHeight, 600);
}

boot();
