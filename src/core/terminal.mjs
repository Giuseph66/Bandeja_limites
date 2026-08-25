import { spawn } from "node:child_process";
import { access, constants } from "node:fs/promises";
import { delimiter, join } from "node:path";

/** Como cada emulador recebe o comando a executar. */
const TERMINALS = [
  { command: "gnome-terminal", args: (title) => [`--title=${title}`, "--"] },
  { command: "ptyxis", args: (title) => [`--title=${title}`, "--"] },
  { command: "konsole", args: (title) => ["-p", `tabtitle=${title}`, "-e"] },
  { command: "xfce4-terminal", args: (title) => [`--title=${title}`, "-x"] },
  { command: "kitty", args: (title) => ["--title", title] },
  { command: "alacritty", args: (title) => ["--title", title, "-e"] },
  { command: "wezterm", args: () => ["start", "--"] },
  { command: "foot", args: (title) => ["--title", title] },
  { command: "x-terminal-emulator", args: () => ["-e"] },
  { command: "xterm", args: (title) => ["-title", title, "-e"] },
];

async function onPath(command) {
  for (const directory of (process.env.PATH || "").split(delimiter).filter(Boolean)) {
    try {
      await access(join(directory, command), constants.X_OK);
      return true;
    } catch {
      // segue procurando
    }
  }
  return false;
}

export async function findTerminal() {
  for (const terminal of TERMINALS) {
    if (await onPath(terminal.command)) return terminal;
  }
  return null;
}

/**
 * Abre um terminal solto rodando o comando. Necessário para o login OAuth do
 * Claude Code, que é interativo e não cabe dentro do popover.
 */
export async function openInTerminal(commandLine, { title = "Bandeja Limite" } = {}) {
  const terminal = await findTerminal();
  if (!terminal) {
    throw new Error(
      "Nenhum emulador de terminal encontrado. Rode 'npm run accounts -- add' manualmente para logar a conta nova."
    );
  }

  const shellCommand = `${commandLine}; status=$?; echo; if [ $status -eq 0 ]; then echo "Conta adicionada. Pode fechar."; else echo "Falhou (código $status)."; fi; read -r -p "Enter para fechar..." _`;
  const child = spawn(terminal.command, [...terminal.args(title), "bash", "-lc", shellCommand], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  return terminal.command;
}

export function quoteArg(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}
