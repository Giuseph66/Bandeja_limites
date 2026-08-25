const providersElement = document.querySelector("#providers");
const statusStrip = document.querySelector(".status-strip");
const statusText = document.querySelector("#status-text");
const updatedAt = document.querySelector("#updated-at");
const noticeElement = document.querySelector("#notice");
const refreshButton = document.querySelector('[data-action="refresh"]');

let lastState = null;
let busyAccountId = null;
let notice = null;
let noticeTimer = null;

document.querySelector('[data-action="hide"]').addEventListener("click", () => window.bandeja.hide());
document.querySelector('[data-action="api"]').addEventListener("click", () => window.bandeja.openApi());
document.querySelector('[data-action="quit"]').addEventListener("click", () => window.bandeja.quit());
refreshButton.addEventListener("click", () => window.bandeja.refresh());

providersElement.addEventListener("click", onProvidersClick);

window.bandeja.onState((state) => {
  lastState = state;
  renderState(state);
});

function showNotice(message, tone = "info") {
  notice = message ? { message, tone } : null;
  renderNotice();
  clearTimeout(noticeTimer);
  if (message) noticeTimer = setTimeout(() => { notice = null; renderNotice(); }, 6_000);
}

function renderNotice() {
  noticeElement.hidden = !notice;
  if (!notice) return;
  noticeElement.dataset.tone = notice.tone;
  noticeElement.textContent = notice.message;
}

async function onProvidersClick(event) {
  const removeTarget = event.target.closest("[data-remove-account]");
  if (removeTarget) {
    event.stopPropagation();
    return removeAccount(removeTarget.dataset.removeAccount, removeTarget.dataset.label);
  }

  const addTarget = event.target.closest('[data-action="add-account"]');
  if (addTarget) return addAccount();

  const row = event.target.closest("[data-switch-account]");
  if (row && !row.hasAttribute("data-active")) return switchAccount(row.dataset.switchAccount);
}

async function switchAccount(id) {
  if (busyAccountId) return;
  busyAccountId = id;
  renderState(lastState);
  showNotice("Trocando de conta…", "info");

  const result = await window.bandeja.accounts.switch(id);
  busyAccountId = null;

  if (result?.ok === false) showNotice(result.error, "error");
  else if (result?.alreadyActive) showNotice("Esta conta já estava ativa.", "info");
  else showNotice(`Conta ativa: ${result?.account?.label || id}. Reinicie sessões abertas do Claude Code.`, "success");

  renderState(lastState);
}

async function addAccount() {
  const result = await window.bandeja.accounts.add();
  if (result?.ok === false) showNotice(result.error, "error");
  else showNotice("Terminal aberto: conclua o login no navegador.", "info");
}

async function removeAccount(id, label) {
  if (busyAccountId) return;
  if (!window.confirm(`Remover a conta "${label || id}" do cofre?\n\nUm backup da credencial fica guardado.`)) return;

  busyAccountId = id;
  renderState(lastState);
  const result = await window.bandeja.accounts.remove(id);
  busyAccountId = null;

  showNotice(result?.ok === false ? result.error : `Conta "${label || id}" removida.`, result?.ok === false ? "error" : "success");
  renderState(lastState);
}

function renderState(state) {
  if (!state) return;
  const { snapshot, refreshing, apiMessage } = state;

  document.body.classList.toggle("is-refreshing", refreshing);
  statusStrip.classList.toggle("is-loading", refreshing);
  refreshButton.disabled = refreshing;

  statusText.textContent = refreshing
    ? "Sincronizando limites…"
    : (snapshot?.stale ? "Exibindo último estado conhecido" : apiMessage);
  updatedAt.textContent = snapshot?.checkedAt ? formatClock(snapshot.checkedAt) : "agora";

  renderNotice();

  const providers = snapshot?.providers || [];
  if (providers.length === 0) {
    providersElement.innerHTML = `<div class="empty-state">${escapeHtml(snapshot?.error || "Aguardando dados dos providers…")}</div>`;
    return;
  }
  providersElement.innerHTML = providers.map(providerCard).join("");
}

function providerCard(provider) {
  const quota = provider.quota || {};
  const remaining = clampPercent(quota.remainingPercent);
  const windows = quota.windows || [];
  const name = provider.provider === "claude" ? "Claude" : "Codex";
  const plan = provider.plan || "sem plano";

  return `
    <article class="provider-card" data-provider="${escapeHtml(provider.provider)}">
      <div class="provider-main">
        <div class="gauge" style="--value: ${remaining}">
          <div class="gauge-inner">
            <strong>${formatPercent(quota.remainingPercent)}</strong>
            <small>restante</small>
          </div>
        </div>
        <div class="provider-content">
          <div class="provider-heading">
            <h2>${name}</h2>
            <span class="plan-badge">${escapeHtml(plan)}</span>
          </div>
          ${windows.length > 0
            ? `<div class="window-list">${windows.map(windowRow).join("")}</div>`
            : `<p class="provider-error">${escapeHtml(quota.reason || "Limite indisponível")}</p>`}
        </div>
      </div>
      ${provider.provider === "claude" ? accountsSection(provider) : ""}
    </article>`;
}

function accountsSection(provider) {
  const accounts = provider.accounts || [];
  const rows = accounts.length > 0
    ? accounts.map(accountRow).join("")
    : `<p class="accounts-empty">Nenhuma conta no cofre. Adicione a primeira para poder alternar.</p>`;

  return `
    <section class="accounts">
      <div class="accounts-header">
        <span class="accounts-title">Contas</span>
        <button class="chip-button" data-action="add-account" title="Logar outra conta num diretório isolado">+ conta</button>
      </div>
      <div class="account-list">${rows}</div>
    </section>`;
}

function accountRow(account) {
  const quota = account.quota || {};
  // A barra acompanha o número ao lado dela: ambos são "quanto sobra".
  const remaining = clampPercent(quota.remainingPercent);
  const busy = busyAccountId === account.id;
  const activeAttribute = account.active ? " data-active" : "";
  const disabled = busyAccountId && !busy ? " data-disabled" : "";

  return `
    <div class="account-row${busy ? " is-busy" : ""}" data-switch-account="${escapeHtml(account.id)}"${activeAttribute}${disabled}
         title="${escapeHtml(account.email || account.label)}${account.orgName ? ` · ${escapeHtml(account.orgName)}` : ""}">
      <span class="account-dot" aria-hidden="true"></span>
      <span class="account-label">${escapeHtml(account.label)}</span>
      <span class="account-plan">${escapeHtml(account.plan || "—")}</span>
      <span class="account-usage">
        <span class="account-usage-value">${formatPercent(quota.remainingPercent)}</span>
        <span class="mini-meter"><span class="mini-meter-fill" style="--remaining: ${remaining}"></span></span>
      </span>
      ${account.active
        ? `<span class="account-flag">ativa</span>`
        : `<button class="account-remove" data-remove-account="${escapeHtml(account.id)}" data-label="${escapeHtml(account.label)}" title="Remover do cofre" aria-label="Remover conta">×</button>`}
    </div>`;
}

function windowRow(window) {
  const used = clampPercent(window.usedPercent);
  return `
    <div class="window-row">
      <div class="window-meta">
        <span class="window-label">${escapeHtml(window.label)}</span>
        <span class="window-reset">${formatReset(window.resetAt)}</span>
      </div>
      <div class="meter" title="${formatPercent(window.usedPercent)} usado">
        <div class="meter-fill" style="--used: ${used}"></div>
      </div>
    </div>`;
}

function clampPercent(value) {
  if (value === null || value === undefined || value === "") return 0;
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.min(100, number)) : 0;
}

function formatPercent(value) {
  return value !== null && value !== undefined && value !== "" && Number.isFinite(Number(value))
    ? `${Math.round(Number(value))}%`
    : "n/d";
}

function formatClock(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "agora";
  return new Intl.DateTimeFormat("pt-BR", { hour: "2-digit", minute: "2-digit" }).format(date);
}

function formatReset(value) {
  if (!value) return "sem reset";
  const date = typeof value === "number" ? new Date(value * 1000) : new Date(value);
  if (Number.isNaN(date.getTime())) return "reset indefinido";

  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  const time = new Intl.DateTimeFormat("pt-BR", { hour: "2-digit", minute: "2-digit" }).format(date);
  if (sameDay) return `hoje, ${time}`;
  return new Intl.DateTimeFormat("pt-BR", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date).replace(" de ", " ");
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}
