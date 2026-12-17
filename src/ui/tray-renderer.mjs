import { countdown, levelFor, parseReset, suggestAccount, tightestWindow } from "./limits.mjs";

const panel = document.querySelector(".island");
const providersElement = document.querySelector("#providers");
const alertsElement = document.querySelector("#alerts");
const subtitle = document.querySelector("#subtitle");
const statusText = document.querySelector("#status-text");
const refreshButton = document.querySelector('[data-action="refresh"]');

const ICONS = {
  pencil: "M11 2.5 13.5 5 5.5 13l-3.2.7.7-3.2zM9.5 4 12 6.5",
  trash: "M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.5 9h6l.5-9",
  plus: "M8 3.5v9M3.5 8h9",
};
const LOGOS = { claude: "../../assets/claude.svg", codex: "../../assets/openai.svg" };

let lastState = null;
let busyAccountId = null;
let editingId = null;
let confirmingId = null;
let notice = null;
let noticeTimer = null;
let alertsHtml = "";

refreshButton.addEventListener("click", () => window.bandeja.refresh());
document.querySelector('[data-action="hide"]').addEventListener("click", () => window.bandeja.hide());
document.querySelector('[data-action="api"]').addEventListener("click", () => window.bandeja.openApi());
document.querySelector('[data-action="quit"]').addEventListener("click", () => window.bandeja.quit());
providersElement.addEventListener("click", onClick);
alertsElement.addEventListener("click", onClick);
providersElement.addEventListener("keydown", onRenameKey);
providersElement.addEventListener("focusout", (event) => {
  // Adia: redesenhar já no blur engoliria o clique que tirou o foco.
  if (event.target.matches(".rename-input")) setTimeout(() => void saveRename(event.target), 150);
});

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || event.defaultPrevented) return;
  if (!confirmingId) return window.bandeja.hide();
  confirmingId = null;
  render();
});

window.bandeja.onMotion?.((direction) => {
  document.body.classList.toggle("open", direction === "in");
});

window.bandeja.onState((state) => {
  lastState = state;
  render();
});

// Só os textos de contagem mudam: redesenhar a lista derrubaria foco e edição.
setInterval(() => {
  for (const element of document.querySelectorAll("[data-reset-at]")) {
    element.textContent = countdown(element.dataset.resetAt, Date.now(), { prefix: element.dataset.prefix });
  }
}, 15_000);

new ResizeObserver(fitWindow).observe(panel);
for (const element of [providersElement, alertsElement]) {
  new MutationObserver(fitWindow).observe(element, { childList: true, subtree: true });
}

const COLUMN = 220;

/** Pede ao processo principal o tamanho que o conteúdo precisa, sem rolagem. */
function fitWindow() {
  const chrome = panel.offsetHeight - providersElement.clientHeight;
  const below = parseFloat(getComputedStyle(document.body).paddingBottom);
  const columns = accountsPerRow();
  const codex = lastState?.snapshot?.providers?.some((provider) => provider.provider === "codex");
  const width = columns * (COLUMN + 6) + (codex ? COLUMN + 18 : 0) + 72;
  window.bandeja.resize?.(Math.ceil(chrome + providersElement.scrollHeight + below), width);
}

/** Até três contas lado a lado; depois disso, nova linha. */
function accountsPerRow() {
  return Math.max(1, Math.min(3, claudeProvider()?.accounts?.length || 1));
}

function showNotice(message, tone = "info") {
  notice = message ? { message, tone } : null;
  clearTimeout(noticeTimer);
  if (message) noticeTimer = setTimeout(() => { notice = null; renderAlerts(); }, 8_000);
  renderAlerts();
}

function onClick(event) {
  const target = event.target.closest("[data-action]");
  if (!target || target.disabled) return;
  const { action, id } = target.dataset;

  // Salva o nome em edição antes que o clique troque o estado e descarte o texto.
  const openInput = providersElement.querySelector(".rename-input");
  if (openInput) void saveRename(openInput);

  if (action === "add" || action === "login") return void addAccount(action === "login");
  if (action === "switch") return void switchAccount(id);
  if (action === "repair") return void switchAccount(id, { message: "Corrigindo a identidade…" });
  if (action === "restore") return void switchAccount(id, { force: true, message: "Restaurando o login…" });
  if (action === "keep") return void dismissTakeover();
  if (action === "remove") return void removeAccount(id);
  if (action === "rename") {
    editingId = id;
    confirmingId = null;
  }
  if (action === "ask-remove") confirmingId = id;
  if (action === "cancel-remove") confirmingId = null;
  render({ force: true });

  const input = providersElement.querySelector(".rename-input");
  if (action === "rename" && input) {
    input.focus();
    input.select();
  }
  if (action === "ask-remove") providersElement.querySelector('[data-action="cancel-remove"]')?.focus();
}

function onRenameKey(event) {
  if (!event.target.matches(".rename-input")) return;
  if (event.key === "Enter") void saveRename(event.target);
  if (event.key === "Escape") {
    event.preventDefault();
    editingId = null;
    render();
  }
}

async function saveRename(input) {
  const id = input.dataset.id;
  if (editingId !== id) return;
  const label = input.value.trim();
  editingId = null;

  if (label && label !== input.defaultValue) {
    const result = await window.bandeja.accounts.rename(id, label);
    if (result?.ok === false) showNotice(result.error, "error");
  }
  render();
}

async function switchAccount(id, { force = false, message = "Trocando de conta…" } = {}) {
  if (busyAccountId) return;
  busyAccountId = id;
  showNotice(message);
  render();

  const result = await window.bandeja.accounts.switch(id, { force });
  busyAccountId = null;

  if (result?.ok === false) showNotice(result.error, "error");
  else if (result?.alreadyActive) showNotice("Esta conta já estava em uso.");
  else showNotice(`Agora em uso: ${result?.account?.label || id}. Reinicie as sessões abertas do Claude Code.`, "success");
  render();
}

async function dismissTakeover() {
  const result = await window.bandeja.accounts.dismissTakeover?.();
  if (result?.ok === false) showNotice(result.error, "error");
}

async function addAccount(relogin = false) {
  const result = await window.bandeja.accounts.add();
  if (result?.ok === false) showNotice(result.error, "error");
  else showNotice(relogin
    ? "Terminal aberto: entre na mesma conta para renovar o acesso."
    : "Terminal aberto: conclua o login no navegador.");
}

async function removeAccount(id) {
  if (busyAccountId) return;
  busyAccountId = id;
  confirmingId = null;
  render();

  const result = await window.bandeja.accounts.remove(id);
  busyAccountId = null;

  if (result?.ok === false) showNotice(result.error, "error");
  else showNotice("Conta removida. Um backup da credencial ficou guardado.", "success");
  render();
}

function claudeProvider() {
  return lastState?.snapshot?.providers?.find((provider) => provider.provider === "claude") || null;
}

function render({ force = false } = {}) {
  if (!lastState) return;
  const { snapshot, refreshing, apiMessage } = lastState;

  document.body.classList.toggle("is-refreshing", refreshing);
  refreshButton.disabled = refreshing;
  subtitle.textContent = subtitleFor(snapshot, refreshing);
  // O endereço completo fica no title; no topo basta a porta.
  statusText.textContent = String(apiMessage).replace(/^API ativa em [^:]+:/, "API :");
  statusText.title = apiMessage;
  renderAlerts();

  // Um nome sendo digitado não pode ser apagado por uma atualização em segundo plano.
  if (!force && editingId && providersElement.querySelector(".rename-input")) return;

  const focused = document.activeElement?.closest?.("#providers [data-action]")?.dataset;
  const providers = [...(snapshot?.providers || [])].sort((a, b) => (b.provider === "claude") - (a.provider === "claude"));
  providersElement.innerHTML = providers.length
    ? providers.map(providerSection).join("")
    : `<p class="empty">${escapeHtml(snapshot?.error || "Aguardando o primeiro retorno do Claude e do Codex…")}</p>`;

  if (focused) {
    providersElement
      .querySelector(`[data-action="${CSS.escape(focused.action)}"][data-id="${CSS.escape(focused.id || "")}"]`)
      ?.focus();
  }
}

function subtitleFor(snapshot, refreshing) {
  if (refreshing) return "Sincronizando limites…";
  if (!snapshot?.checkedAt) return "Quanto resta de cada limite";

  const next = claudeProvider()?.accounts?.find((account) => account.active)?.quota?.metadata?.nextRefreshAt;
  const wait = next && Date.parse(next) > Date.now() ? ` · próxima ${formatClock(next)}` : "";
  const prefix = snapshot.stale ? "Dado antigo, de" : "Quanto resta ·";
  return `${prefix} ${formatClock(snapshot.checkedAt)}${wait}`;
}

function labelOf(id) {
  return claudeProvider()?.accounts?.find((account) => account.id === id)?.label || id;
}

function renderAlerts() {
  const alerts = [];
  const claude = claudeProvider();

  if (notice) alerts.push(alert(notice.tone, notice.message));

  if (claude?.liveMissing) {
    alerts.push(alert("error", "O Claude Code ficou sem login", `O cofre ainda guarda ${labelOf(claude.activeAccountId)}.`, [
      { action: "restore", id: claude.activeAccountId, label: "Restaurar", primary: true },
    ]));
  } else if (claude?.takeover) {
    const { from, to } = claude.takeover;
    alerts.push(alert("warning", `O Claude Code voltou para ${labelOf(to)}`, `Uma sessão aberta antes da troca ainda usava essa conta. Feche-a e volte para ${labelOf(from)}.`, [
      { action: "keep", id: to, label: "Manter" },
      { action: "switch", id: from, label: "Voltar", primary: true },
    ]));
  } else if (claude?.identityConflict && claude.activeAccountId) {
    alerts.push(alert("error", "Login e identidade não batem", `O Claude Code mostra outra conta. Corrigir mantém ${labelOf(claude.activeAccountId)}.`, [
      { action: "repair", id: claude.activeAccountId, label: "Corrigir", primary: true },
    ]));
  }

  const suggestion = suggestAccount(claude?.accounts);
  if (suggestion) {
    alerts.push(alert(
      "warning",
      `${suggestion.active.label} está no fim: ${formatPercent(suggestion.current)}`,
      `${suggestion.account.label} tem ${formatPercent(suggestion.remaining)} livre.`,
      [{ action: "switch", id: suggestion.account.id, label: "Trocar", primary: true }]
    ));
  }

  // Só reescreve quando muda, para o leitor de tela não repetir o aviso.
  const html = alerts.join("");
  if (html !== alertsHtml) alertsElement.innerHTML = alertsHtml = html;
}

function alert(tone, title, detail = "", buttons = []) {
  const locked = busyAccountId ? " disabled" : "";
  return `
    <div class="alert" data-tone="${tone}" role="status">
      <p class="alert-text">
        ${detail ? `<strong>${escapeHtml(title)}</strong><span>${escapeHtml(detail)}</span>` : escapeHtml(title)}
      </p>
      ${buttons.length ? `<div class="alert-actions">${buttons.map((button) => `
        <button class="${button.primary ? "button button--primary" : "text-button"}" data-action="${button.action}" data-id="${escapeHtml(button.id)}"${locked}>${button.label}</button>`).join("")}
      </div>` : ""}
    </div>`;
}

function providerSection(provider) {
  const isClaude = provider.provider === "claude";
  const accounts = provider.accounts || [];
  let body;

  if (!isClaude) body = codexCard(provider);
  else if (accounts.length) body = accounts.map(accountCard).join("");
  else body = `<p class="empty">Nenhuma conta salva ainda. Adicione uma para alternar entre elas aqui.</p>`;

  return `
    <section class="provider" data-provider="${escapeHtml(provider.provider)}">
      <div class="section-head">
        <img src="${LOGOS[provider.provider] || ""}" alt="" />
        <h2>${isClaude ? "Claude" : "Codex"}</h2>
        ${isClaude
          ? `<button class="text-button" data-action="add" data-id="" title="Logar outra conta sem mexer na atual">${icon("plus")}Adicionar conta</button>`
          : ""}
      </div>
      <div class="stack" style="--per-row: ${isClaude ? accountsPerRow() : 1}">${body}</div>
    </section>`;
}

function codexCard(provider) {
  const plan = provider.plan ? `Plano ${provider.plan}` : "Sem plano";
  return `
    <article class="card">
      <div class="card-head">
        <div class="identity">
          <div class="name"><strong>OpenAI</strong></div>
          <span class="meta">${escapeHtml(plan)}</span>
        </div>
      </div>
      ${quotaBody(provider.quota)}
    </article>`;
}

function accountCard(account) {
  const id = escapeHtml(account.id);
  const label = escapeHtml(account.label);
  const busy = busyAccountId === account.id;
  const locked = busyAccountId ? " disabled" : "";

  // A organização pessoal se chama "<e-mail>'s Organization": repetiria o nome.
  const org = account.orgName?.includes(account.email) ? null : account.orgName;
  const email = account.email && account.email !== account.label ? account.email : org;
  const plan = account.plan ? account.plan[0].toUpperCase() + account.plan.slice(1) : "Sem plano";
  const meta = [plan, email].filter(Boolean).join(" · ");

  const name = editingId === account.id
    ? `<input class="rename-input" data-id="${id}" value="${label}" maxlength="40" aria-label="Novo nome da conta" />`
    : `<div class="name">
         <strong title="${label}">${label}</strong>
         <button class="icon-button rename" data-action="rename" data-id="${id}" title="Renomear" aria-label="Renomear ${label}">${icon("pencil")}</button>
       </div>`;

  const remove = account.active
    ? ""
    : `<button class="icon-button remove" data-action="ask-remove" data-id="${id}" title="Remover do cofre" aria-label="Remover ${label}"${locked}>${icon("trash")}</button>`;
  const action = account.active
    ? `<span class="in-use">Em uso</span>`
    : `<button class="button" data-action="switch" data-id="${id}"${locked}>${busy ? "Trocando…" : "Usar esta conta"}</button>`;

  let footer = "";
  if (confirmingId === account.id && !account.active) {
    footer = `
      <div class="inline-action">
        <span>Remover do cofre? Um backup da credencial fica guardado.</span>
        <button class="text-button" data-action="cancel-remove" data-id="${id}">Cancelar</button>
        <button class="button button--danger" data-action="remove" data-id="${id}">Remover</button>
      </div>`;
  } else if (account.needsLogin) {
    footer = `
      <div class="inline-action">
        <span>O acesso desta conta expirou. Entre de novo para voltar a ver o limite.</span>
        <button class="button button--primary" data-action="login" data-id="${id}">Entrar</button>
      </div>`;
  }

  return `
    <article class="card${busy ? " is-busy" : ""}"${account.active ? " data-active" : ""}>
      <div class="card-head">
        <div class="identity">
          ${name}
          <span class="meta" title="${escapeHtml(meta)}">${escapeHtml(meta)}</span>
        </div>
        ${remove}
      </div>
      ${account.needsLogin && !(account.quota?.windows || []).length ? "" : quotaBody(account.quota)}
      ${footer ? "" : `<div class="card-action">${action}</div>`}
      ${footer}
    </article>`;
}

function quotaBody(quota = {}) {
  const windows = quota.windows || [];
  if (!windows.length) return `<p class="note note--solo">${escapeHtml(quota.reason || "Limite indisponível no momento.")}</p>`;

  const tightest = tightestWindow(quota)?.remainingPercent;
  let note = "";
  if (quota.status === "stale") {
    note = `<p class="note" data-tone="warning">Mostrando o último valor lido. ${escapeHtml(quota.metadata?.lastError || "")}</p>`;
  } else if (tightest <= 0) {
    note = `<p class="note" data-tone="critical">Limite esgotado até a renovação.</p>`;
  }

  return `<ul class="windows" style="--columns: ${Math.min(windows.length, 3)}">${windows.map((window) => windowTile(window, windows.length)).join("")}</ul>${note}`;
}

function windowTile(window, siblings) {
  // Com três colunas "renova em" não cabe; o horário exato fica no title.
  const prefix = siblings >= 3 ? "em " : "renova em ";
  const remaining = window.remainingPercent;
  const fill = Number.isFinite(remaining) ? Math.max(0, Math.min(100, remaining)) : 0;
  const date = parseReset(window.resetAt);
  const label = window.label.replace("Semanal ", "");
  const reset = date ? countdown(date.toISOString(), Date.now(), { prefix }) : remaining >= 100 ? "sem uso ainda" : "sem previsão";
  const value = Number.isFinite(remaining) ? `${Math.round(remaining)}<small>%</small>` : "n/d";

  return `
    <li class="window" data-level="${levelFor(remaining)}" title="${escapeHtml(window.label)}: ${formatPercent(remaining)} restante">
      <div class="tank">
        <div class="liquid" style="--remaining: ${fill}"${fill ? "" : " data-empty"} aria-hidden="true"></div>
        <span class="window-value">${value}</span>
      </div>
      <span class="window-label">${escapeHtml(label)}</span>
      <span class="window-reset"${date ? ` data-reset-at="${date.toISOString()}" data-prefix="${prefix}" title="Renova ${formatDateTime(date)}"` : ""}>${reset}</span>
    </li>`;
}

function icon(name) {
  return `<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="${ICONS[name]}" /></svg>`;
}

function formatPercent(value) {
  return Number.isFinite(value) ? `${Math.round(value)}%` : "n/d";
}

function formatClock(value) {
  return new Intl.DateTimeFormat("pt-BR", { hour: "2-digit", minute: "2-digit" }).format(new Date(value));
}

function formatDateTime(date) {
  return new Intl.DateTimeFormat("pt-BR", { weekday: "short", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }).format(date);
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}
