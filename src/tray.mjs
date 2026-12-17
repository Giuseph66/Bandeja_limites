import electron from "electron";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { UsageService } from "./service.mjs";
import { startServer } from "./server.mjs";
import { captureLiveAccount, dismissTakeover, listAccounts, removeAccount, renameAccount, switchAccount } from "./core/accounts.mjs";
import { openInTerminal, quoteArg } from "./core/terminal.mjs";
import { tightestWindow } from "./ui/limits.mjs";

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
let lastAnchor = null;
const MIN_HEIGHT = 260;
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
    width: 404,
    height: 596,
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
    if (!popover.webContents.isDevToolsOpened()) popover.hide();
  });
  popover.on("close", (event) => {
    if (!quitting) {
      event.preventDefault();
      popover.hide();
    }
  });
}

function registerIpc() {
  ipcMain.handle("usage:refresh", async () => refreshUsage(true));
  ipcMain.handle("api:open", async () => shell.openExternal(`http://${HOST}:${PORT}/api/status`));
  ipcMain.on("popover:hide", () => popover?.hide());
  // O painel cresce com o conteúdo, até caber na tela.
  ipcMain.on("popover:resize", (_event, height) => {
    if (!popover || !Number.isFinite(height)) return;
    const workArea = screen.getDisplayNearestPoint(lastAnchor || screen.getCursorScreenPoint()).workArea;
    const target = Math.round(Math.max(MIN_HEIGHT, Math.min(height, workArea.height - 24)));
    const [width, current] = popover.getSize();
    if (target === current) return;
    popover.setSize(width, target, false);
    if (popover.isVisible()) positionPopover(lastAnchor);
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
  positionPopover();
  sendState();
  popover.show();
  popover.focus();
  if (!snapshot) void refreshUsage(false);
}

function positionPopover(anchor = screen.getCursorScreenPoint()) {
  lastAnchor = anchor;
  const windowBounds = popover.getBounds();
  const workArea = screen.getDisplayNearestPoint(anchor).workArea;

  let x = Math.round(anchor.x - windowBounds.width / 2);
  let y = anchor.y > workArea.y + workArea.height / 2
    ? anchor.y - windowBounds.height - 12
    : workArea.y + 12;

  x = Math.max(workArea.x + 8, Math.min(x, workArea.x + workArea.width - windowBounds.width - 8));
  y = Math.max(workArea.y + 8, Math.min(y, workArea.y + workArea.height - windowBounds.height - 8));
  popover.setPosition(x, y, false);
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
      if (command === "open") showPopover();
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
  const providers = snapshot?.providers || [];
  const provider = (id) => providers.find((item) => item.provider === id);
  const codex = provider("codex");
  const claude = provider("claude");
  panelIndicator.stdin.write(`${JSON.stringify({
    codex: formatPercent(tightestWindow(codex?.quota)?.remainingPercent),
    claude: formatPercent(tightestWindow(claude?.quota)?.remainingPercent),
    stale: Boolean(snapshot?.stale || codex?.stale || claude?.stale),
    accounts: (claude?.accounts || []).map((account) => ({
      id: account.id,
      label: account.label,
      active: Boolean(account.active),
      percent: formatPercent(tightestWindow(account.quota)?.remainingPercent),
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
