#!/usr/bin/env node

import { UsageService } from "../src/service.mjs";
import {
  captureLiveAccount,
  listAccounts,
  loginNewAccount,
  removeAccount,
  renameAccount,
  switchAccount,
  syncActiveAccount,
} from "../src/core/accounts.mjs";

const args = process.argv.slice(2);
const command = args[0] || "usage";

function flag(name) {
  const index = args.indexOf(name);
  return index === -1 ? null : args[index + 1];
}

function usageHelp() {
  console.error(`Uso:
  bandeja-limite usage [--format text|json] [--provider codex|claude] [--refresh]
  bandeja-limite accounts list [--format text|json]
  bandeja-limite accounts add [--label "Empresa"]     login novo em config dir isolado
  bandeja-limite accounts capture [--label "Pessoal"] adota a conta já logada
  bandeja-limite accounts use <id>                    troca a conta ativa
  bandeja-limite accounts rename <id> "<rótulo>"
  bandeja-limite accounts remove <id>
  bandeja-limite accounts sync                        espelha a credencial ativa no cofre`);
}

async function runUsage() {
  const format = flag("--format") || "text";
  const providerId = flag("--provider");
  const result = await new UsageService().get({ providerId, force: args.includes("--refresh") });

  if (format === "json") {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  for (const provider of result.providers) {
    const primary = provider.quota.windows?.[0];
    const used = primary?.usedPercent == null ? "n/d" : `${primary.usedPercent.toFixed(0)}% usado`;
    const reset = primary?.resetAt ? `reset: ${primary.resetAt}` : "reset: n/d";
    console.log(`${provider.provider.padEnd(8)} ${used.padEnd(14)} ${reset}`);

    for (const account of provider.accounts || []) {
      const accountPrimary = account.quota?.windows?.[0];
      const accountUsed = accountPrimary?.usedPercent == null ? "n/d" : `${accountPrimary.usedPercent.toFixed(0)}% usado`;
      console.log(`  ${account.active ? "*" : " "} ${account.id.padEnd(28)} ${(account.plan || "—").padEnd(8)} ${accountUsed}`);
    }
  }
}

async function runAccounts() {
  const subcommand = args[1] || "list";

  if (subcommand === "list") {
    const { activeId, accounts } = await listAccounts();
    if ((flag("--format") || "text") === "json") {
      console.log(JSON.stringify({ activeId, accounts }, null, 2));
      return;
    }
    if (accounts.length === 0) {
      console.log("Cofre vazio. Rode 'accounts capture' para adotar a conta logada.");
      return;
    }
    for (const account of accounts) {
      const mark = account.active ? "*" : " ";
      console.log(`${mark} ${account.id.padEnd(30)} ${(account.plan || "—").padEnd(8)} ${account.email || ""}`);
    }
    return;
  }

  if (subcommand === "add") {
    console.log("Abrindo login do Claude Code num diretório isolado. A conta ativa não será tocada.\n");
    const result = await loginNewAccount({ label: flag("--label") });
    console.log(result.created
      ? `Conta adicionada: ${result.account.id} (${result.account.email || "sem e-mail"})`
      : `Conta já existia no cofre, credencial atualizada: ${result.account.id}`);
    return;
  }

  if (subcommand === "capture") {
    const result = await captureLiveAccount({ label: flag("--label") });
    console.log(result.created
      ? `Conta ativa adotada: ${result.account.id}`
      : `Conta já estava no cofre: ${result.account.id}`);
    return;
  }

  if (subcommand === "use") {
    const id = args[2];
    if (!id) throw new Error("Informe o id da conta. Veja 'accounts list'.");
    const result = await switchAccount(id, { force: args.includes("--force") });
    console.log(result.alreadyActive
      ? `"${id}" já era a conta ativa.`
      : `Conta ativa agora: ${result.account.label} (${result.account.email || id}).\nReinicie sessões abertas do Claude Code para elas pegarem a credencial nova.`);
    return;
  }

  if (subcommand === "rename") {
    const account = await renameAccount(args[2], args.slice(3).join(" "));
    console.log(`Renomeada: ${account.id} → ${account.label}`);
    return;
  }

  if (subcommand === "remove") {
    const result = await removeAccount(args[2]);
    console.log(`Removida: ${result.removed} (backup da credencial guardado).`);
    return;
  }

  if (subcommand === "sync") {
    const result = await syncActiveAccount();
    console.log(result.synced ? `Cofre sincronizado com "${result.activeId}".` : `Nada sincronizado: ${result.reason}`);
    return;
  }

  usageHelp();
  process.exit(2);
}

try {
  if (command === "usage") await runUsage();
  else if (command === "accounts") await runAccounts();
  else {
    usageHelp();
    process.exit(2);
  }
} catch (error) {
  console.error(`Erro: ${error.message}`);
  process.exit(1);
}
