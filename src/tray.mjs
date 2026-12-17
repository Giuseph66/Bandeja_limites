import electron from "electron";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { UsageService } from "./service.mjs";
import { startServer } from "./server.mjs";
import { captureLiveAccount, dismissTakeover, listAccounts, removeAccount, renameAccount, switchAccount } from "./core/accounts.mjs";
import { openInTerminal, quoteArg } from "./core/terminal.mjs";

const { app, BrowserWindow, ipcMain, screen, shell } = electron;

const HOST = "127.0.0.1";
const PORT = Number(process.env.BANDEJA_LIMITE_PORT || 8765);
const CONFIGURED_REFRESH_MS = Number(process.env.BANDEJA_LIMITE_REFRESH_MS || 300_000);
const REFRESH_MS = Number.isFinite(CONFIGURED_REFRESH_MS)
  ? Math.max(CONFIGURED_REFRESH_MS, 300_000)
  : 300_000;
const CLI_PATH = fileURLToPath(new URL("../bin/bandeja-limite.mjs", import.meta.url));
const UI_PATH = fileURLToPath(new URL("./ui/tray.html", import.meta.url));
const PRELOAD_PATH = fileURLToPath(new URL("./ui/preload.cjs", import.meta.url));
const PANEL_INDICATOR_PATH = fileURLToPath(new URL("./panel-indicator.js", import.meta.url));
const ASSETS_PATH = fileURLToPath(new URL("../assets/", import.meta.url));

const service = new UsageService({ cacheMs: REFRESH_MS });
let popover;
let panelIndicator;
let panelOutput = "";
let apiServer;
let refreshTimer;
let snapshot;
let refreshing = false;
let pendingRefreshes = 0;
let hideTimer = null;
const MIN_HEIGHT = 200;
const MIN_WIDTH = 600;
/** Duração da animação de recolher, antes de esconder a janela. */
const CLOSE_MS = 220;
let quitting = false;
let apiMessage = `API ativa em ${HOST}:${PORT}`;

app.setName("Bandeja Limite");
app.disableHardwareAcceleration();

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => showPopover());
  app.whenReady().then(startTray);
}

async function startTray() {
  createPopover();
  registerIpc();
  startPanelIndicator();

  updateSurfaces();
  startLocalApi();
  await refreshUsage(true);

  refreshTimer = setInterval(() => void refreshUsage(false), REFRESH_MS);
  refreshTimer.unref();
}

function createPopover() {
  popover = new BrowserWindow({
    width: 760,
    height: 420,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    backgroundColor: "#00000000",
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  popover.setAlwaysOnTop(true, "pop-up-menu");
  popover.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  popover.loadFile(UI_PATH);
  popover.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  popover.webContents.on("did-finish-load", sendState);
  popover.on("blur", () => {
    if (!popover.webContents.isDevToolsOpened()) dismissPopover();
  });
  popover.on("close", (event) => {
    if (!quitting) {
      event.preventDefault();
      dismissPopover();
    }
  });
}

function registerIpc() {
  ipcMain.handle("usage:refresh", async () => refreshUsage(true));
  ipcMain.handle("api:open", async () => shell.openExternal(`http://${HOST}:${PORT}/api/status`));
  ipcMain.on("popover:hide", () => dismissPopover());
  // A janela acompanha o conteúdo e continua centralizada sob a barra.
  ipcMain.on("popover:resize", (_event, height, width) => {
    if (!popover || !Number.isFinite(height) || !Number.isFinite(width)) return;
    const area = screen.getPrimaryDisplay().workArea;
    placePopover(
      Math.round(Math.max(MIN_WIDTH, Math.min(width, area.width - 16))),
      Math.round(Math.max(MIN_HEIGHT, Math.min(height, area.height - 16))),
    );
  });
  ipcMain.on("app:quit", () => app.quit());

  ipcMain.handle("accounts:list", async () => listAccounts());
  ipcMain.handle("accounts:switch", async (_event, id, options = {}) => guarded(async () => {
    const result = await switchAccount(String(id), { force: options?.force === true });
    await refreshUsage(true);
    return result;
  }));
  ipcMain.handle("accounts:rename", async (_event, id, label) => guarded(async () => {
    const account = await renameAccount(String(id), String(label));
    // Reflete o nome já, sem gastar uma consulta de limite só por isso.
    for (const provider of snapshot?.providers || []) {
      const cached = provider.accounts?.find((item) => item.id === account.id);
      if (cached) cached.label = account.label;
    }
    updateSurfaces();
    return account;
  }));
  ipcMain.handle("accounts:dismiss-takeover", async () => guarded(async () => {
    const result = await dismissTakeover();
    await refreshUsage(true);
    return result;
  }));
  ipcMain.handle("accounts:remove", async (_event, id) => guarded(async () => {
    const result = await removeAccount(String(id));
    await refreshUsage(true);
    return result;
  }));
  ipcMain.handle("accounts:capture", async () => guarded(async () => {
    const result = await captureLiveAccount();
    await refreshUsage(true);
    return result;
  }));
  // O login OAuth é interativo: abre num terminal solto, com CLAUDE_CONFIG_DIR
  // isolado, sem encostar na credencial ativa.
  ipcMain.handle("accounts:add", async () => guarded(async () => ({
    launched: true,
    terminal: await launchAccountLogin(),
  })));
}

/** Erro de conta nunca deve derrubar a bandeja — vira mensagem no painel. */
async function guarded(action) {
  try {
    return { ok: true, ...(await action()) };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

function startLocalApi() {
  apiServer = startServer({ host: HOST, port: PORT, service });
  apiServer.on("error", (error) => {
    apiMessage = error.code === "EADDRINUSE"
      ? `A porta ${PORT} já está em uso`
      : `API indisponível: ${error.message}`;
    updateSurfaces();
  });
}

async function refreshUsage(force) {
  if (refreshing && !force) return snapshot;
  pendingRefreshes += 1;
  refreshing = true;
  updateSurfaces();

  try {
    snapshot = await service.get({ force });
  } catch (error) {
    snapshot = { ok: false, checkedAt: new Date().toISOString(), providers: [], error: error.message };
  } finally {
    pendingRefreshes -= 1;
    refreshing = pendingRefreshes > 0;
    updateSurfaces();
  }
  return snapshot;
}

function showPopover() {
  if (!popover) return;
  clearTimeout(hideTimer);
  hideTimer = null;
  const [width, height] = popover.getSize();
  placePopover(width, height);
  sendState();
  popover.show();
  popover.focus();
  // O gerenciador de janelas pode reposicionar ao mostrar.
  placePopover(width, height);
  popover.webContents.send("popover:motion", "in");
  if (!snapshot) void refreshUsage(false);
}

/** Recolhe a gota antes de esconder a janela. */
function dismissPopover() {
  if (!popover?.isVisible() || hideTimer) return;
  popover.webContents.send("popover:motion", "out");
  hideTimer = setTimeout(() => {
    hideTimer = null;
    popover.hide();
  }, CLOSE_MS);
}

/**
 * Colada na barra superior do monitor principal, no centro. Só funciona sob
 * X11/XWayland (`--ozone-platform=x11`): no Wayland puro a posição é ignorada.
 */
function placePopover(width, height) {
  const area = screen.getPrimaryDisplay().workArea;
  popover.setBounds({ x: area.x + Math.round((area.width - width) / 2), y: area.y, width, height });
}

function updateSurfaces() {
  sendPanelState();
  sendState();
}

function sendState() {
  if (!popover || popover.isDestroyed() || popover.webContents.isLoading()) return;
  popover.webContents.send("usage:state", {
    snapshot,
    refreshing,
    apiMessage,
  });
}

function formatPercent(value) {
  return value !== null && value !== undefined && Number.isFinite(Number(value))
    ? `${Math.round(Number(value))}%`
    : "n/d";
}

function startPanelIndicator() {
  panelIndicator = spawn("gjs", [PANEL_INDICATOR_PATH, ASSETS_PATH], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  panelIndicator.stdout.setEncoding("utf8");
  panelIndicator.stdout.on("data", (chunk) => {
    panelOutput += chunk;
    const lines = panelOutput.split("\n");
    panelOutput = lines.pop() || "";
    for (const command of lines.map((line) => line.trim())) {
      if (command === "open") {
        if (popover?.isVisible() && !hideTimer) dismissPopover();
        else showPopover();
      }
      if (command === "refresh") void refreshUsage(true);
      if (command === "quit") app.quit();
      if (command === "add-account") void addAccountInTerminal();
      if (command.startsWith("switch:")) void switchFromPanel(command.slice("switch:".length));
    }
  });
  panelIndicator.on("error", (error) => {
    apiMessage = `Indicador indisponível: ${error.message}`;
    updateSurfaces();
  });
}

function sendPanelState() {
  if (!panelIndicator?.stdin?.writable) return;
  // A barra mostra a janela principal (5 horas / Principal), o primeiro bloco de cada cartão.
  const providers = snapshot?.providers || [];
  const provider = (id) => providers.find((item) => item.provider === id);
  const codex = provider("codex");
  const claude = provider("claude");
  panelIndicator.stdin.write(`${JSON.stringify({
    codex: formatPercent(codex?.quota?.remainingPercent),
    claude: formatPercent(claude?.quota?.remainingPercent),
    stale: Boolean(snapshot?.stale || codex?.stale || claude?.stale),
    accounts: (claude?.accounts || []).map((account) => ({
      id: account.id,
      label: account.label,
      active: Boolean(account.active),
      percent: formatPercent(account.quota?.remainingPercent),
    })),
  })}\n`);
}

async function switchFromPanel(id) {
  const result = await switchAccount(id).catch((error) => ({ error: error.message }));
  apiMessage = result?.error
    ? `Troca falhou: ${result.error}`
    : `Conta ativa: ${result?.account?.label || id}`;
  await refreshUsage(true);
}

function launchAccountLogin() {
  const command = `ELECTRON_RUN_AS_NODE=1 ${quoteArg(process.execPath)} ${quoteArg(CLI_PATH)} accounts add`;
  return openInTerminal(command, { title: "Adicionar conta Claude" });
}

async function addAccountInTerminal() {
  try {
    await launchAccountLogin();
  } catch (error) {
    apiMessage = error.message;
    updateSurfaces();
  }
}

app.on("window-all-closed", () => {});
app.on("before-quit", () => {
  quitting = true;
  if (refreshTimer) clearInterval(refreshTimer);
  if (apiServer?.listening) apiServer.close();
  if (panelIndicator && !panelIndicator.killed) panelIndicator.kill();
});
