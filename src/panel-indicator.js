#!/usr/bin/gjs

imports.gi.versions.Gtk = "3.0";
imports.gi.versions.AyatanaAppIndicator3 = "0.1";

const { AyatanaAppIndicator3, GLib, Gtk } = imports.gi;

Gtk.init(null);

const iconPath = ARGV[0];

function commandItem(menu, label, command) {
  const item = Gtk.MenuItem.new_with_label(label);
  item.connect("activate", () => print(command));
  menu.append(item);
  return item;
}

function createProviderIndicator(id, icon, initialLabel) {
  const indicator = AyatanaAppIndicator3.Indicator.new(
    `bandeja-limite-${id}`,
    icon,
    AyatanaAppIndicator3.IndicatorCategory.APPLICATION_STATUS
  );
  indicator.set_icon_theme_path(iconPath);
  indicator.set_icon_full(icon, id === "codex" ? "Codex" : "Claude");
  indicator.set_status(AyatanaAppIndicator3.IndicatorStatus.ACTIVE);
  indicator.set_label(initialLabel, "100%");

  const menu = new Gtk.Menu();
  const statusItem = Gtk.MenuItem.new_with_label("Aguardando limites…");
  statusItem.set_sensitive(false);
  menu.append(statusItem);
  menu.append(new Gtk.SeparatorMenuItem());

  // Só o Claude tem cofre de contas; o Codex segue com uma conta só.
  let accountsMenu = null;
  if (id === "claude") {
    const accountsItem = Gtk.MenuItem.new_with_label("Contas");
    accountsMenu = new Gtk.Menu();
    accountsItem.set_submenu(accountsMenu);
    menu.append(accountsItem);
    menu.append(new Gtk.SeparatorMenuItem());
  }

  const openItem = commandItem(menu, "Abrir painel", "open");
  commandItem(menu, "Atualizar agora", "refresh");
  menu.append(new Gtk.SeparatorMenuItem());
  commandItem(menu, "Sair", "quit");

  menu.show_all();
  indicator.set_menu(menu);
  indicator.set_secondary_activate_target(openItem);
  return { indicator, statusItem, accountsMenu };
}

function rebuildAccountsMenu(menu, accounts) {
  if (!menu) return;
  for (const child of menu.get_children()) menu.remove(child);

  if (!accounts || accounts.length === 0) {
    const empty = Gtk.MenuItem.new_with_label("Nenhuma conta no cofre");
    empty.set_sensitive(false);
    menu.append(empty);
  } else {
    for (const account of accounts) {
      const mark = account.active ? "● " : "○ ";
      const label = `${mark}${account.label}${account.percent ? `  ${account.percent}` : ""}`;
      const item = Gtk.MenuItem.new_with_label(label);
      if (account.active) item.set_sensitive(false);
      else item.connect("activate", () => print(`switch:${account.id}`));
      menu.append(item);
    }
  }

  menu.append(new Gtk.SeparatorMenuItem());
  commandItem(menu, "Adicionar conta…", "add-account");
  menu.show_all();
}

const codexIndicator = createProviderIndicator("codex", "openai", "--");
const claudeIndicator = createProviderIndicator("claude", "claude", "--");

function updateState(state) {
  const codexValue = state.codex || "n/d";
  const claudeValue = state.claude || "n/d";
  const stale = state.stale ? " • cache" : "";
  codexIndicator.indicator.set_label(codexValue, "100%");
  claudeIndicator.indicator.set_label(claudeValue, "100%");
  const status = `Codex ${codexValue} · Claude ${claudeValue}${stale}`;
  codexIndicator.statusItem.set_label(status);
  claudeIndicator.statusItem.set_label(status);
  rebuildAccountsMenu(claudeIndicator.accountsMenu, state.accounts);
}

const input = GLib.IOChannel.unix_new(0);
input.set_encoding("UTF-8");
input.set_buffered(true);

GLib.io_add_watch(
  input,
  GLib.PRIORITY_DEFAULT,
  GLib.IOCondition.IN | GLib.IOCondition.HUP,
  (channel, condition) => {
    if (condition & GLib.IOCondition.HUP) {
      Gtk.main_quit();
      return GLib.SOURCE_REMOVE;
    }

    const [status, line] = channel.read_line();
    if (status === GLib.IOStatus.NORMAL && line) {
      try {
        updateState(JSON.parse(line));
      } catch (error) {
        printerr(`Estado inválido: ${error.message}`);
      }
    }
    return GLib.SOURCE_CONTINUE;
  }
);

Gtk.main();
