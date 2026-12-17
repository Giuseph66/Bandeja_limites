# Bandeja Limite

API Node.js local para consultar uso do Codex e Claude Code.

## Bandeja Node

```bash
npm install
npm run tray
```

O painel é uma gota que escorre da barra superior, no centro do monitor
principal, com cada limite mostrado como um tanque de líquido. Em sessões
Wayland o app roda via XWayland (`--ozone-platform=x11`, já nos scripts `tray` e
`start`), porque o Wayland puro não deixa a janela escolher a própria posição.

A bandeja inicia a API automaticamente, atualiza Codex e Claude a cada minuto e
mostra quanto resta de cada limite e quando cada um renova. Contas podem ser
renomeadas no próprio painel, e ele sugere outra quando a ativa está no fim. No GNOME, o painel precisa ter suporte
a AppIndicator habilitado.

## Executar

```bash
npm run api
```

Servidor padrão: `http://127.0.0.1:8765`.

Para alterar a porta:

```bash
BANDEJA_LIMITE_PORT=9000 npm run api
```

## Múltiplas contas do Claude Code

O painel lista todas as contas Claude cadastradas, com o limite de cada uma, e
troca a conta ativa com um clique. Também dá para trocar pelo menu do indicador
no painel do GNOME (submenu **Contas**) ou pela CLI.

### Por que trocar um arquivo resolve as três superfícies

CLI, extensão do VS Code e app desktop leem a **mesma** credencial:

| Superfície | Como resolve a credencial |
| --- | --- |
| CLI (`claude`) | `CLAUDE_CONFIG_DIR ?? ~/.claude` + `/.credentials.json` |
| Extensão VS Code | executa `resources/native-binary/claude` — mesmo binário, mesmo arquivo |
| App desktop | `process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude")` + `/.credentials.json` |

Por isso a bandeja troca esse arquivo em vez de criar um `CLAUDE_CONFIG_DIR` por
pasta ou um perfil de VS Code por conta: uma troca vale para tudo, e nenhuma
conta precisa deslogar.

**Reinicie as sessões abertas depois de trocar.** Uma sessão do Claude Code
iniciada antes da troca continua com o token da conta anterior na memória. Como
o refresh token só vale uma vez por renovação, essa sessão e a bandeja acabam
renovando o mesmo token, e a segunda recebe `invalid_grant` — é isso que fazia
contas pedirem login de novo. A bandeja agora:

- renova uma conta por vez, com trava entre processos;
- não renova a conta que está viva no `~/.claude` (quem renova é o Claude Code);
- pergunta ao servidor (`/api/oauth/profile`) de quem é um token desconhecido,
  em vez de confiar no `.claude.json`, que uma sessão antiga pode regravar;
- avisa quando uma sessão antiga voltou o Claude Code para outra conta, mostra
  **Entrar** na conta cujo acesso expirou e **Restaurar** quando o login some.

### Token e identidade são arquivos diferentes

O token de acesso é opaco (`sk-ant-oat01-…`, não é JWT) e não carrega quem é o
dono. Quem responde isso é o `.claude.json`, na chave `oauthAccount` — tanto que
`claude auth status` funciona com a rede bloqueada.

Por isso a troca move **os dois**:

| Arquivo | O que carrega |
| --- | --- |
| `<config>/.credentials.json` | `claudeAiOauth` — token de acesso e de refresh |
| `<config>/.claude.json` | `oauthAccount`, `userID`, `cachedUsageUtilization` |

Trocar só a credencial faria o Claude Code reportar a conta anterior e, pior, a
sincronização seguinte atribuiria o token de uma conta ao cofre de outra.

Do `.claude.json` só essas três chaves viajam. `projects`, `mcpServers`,
settings e os caches indexados por uuid (`passesEligibilityCache`,
`groveConfigCache`, `fableOverageConsentV2`, `hasShownOpus46Notice`) ficam
compartilhados — mapa por uuid já convive com várias contas sozinho.

A escrita respeita o `.claude.json.lock` que o próprio Claude Code usa. Ele
deixa esse diretório para trás ao sair, então sobra vazia não bloqueia: a janela
de stale é curta. Depois de gravar, o `accountUuid` é reconferido; se o Claude
Code reescreveu o arquivo no meio, a troca é desfeita e nada é confirmado.

### Trocar no meio de uma conversa

- **O transcript sobrevive.** Fica em `~/.claude/projects/<pasta>/<sessão>.jsonl`,
  por diretório de projeto, sem vínculo com conta. `--continue` e `--resume`
  seguem funcionando depois da troca.
- **A sessão em andamento não é interrompida** — e também não muda de conta.
  Não há watcher no arquivo de credencial: o processo segue com o token que já
  carregou, então a conta **anterior** continua sendo cobrada até a sessão
  reiniciar.
- **O que o Claude Code derruba ao detectar troca de conta:** sessão de Remote
  Control, memória de organização, auto-revive de stash (`owner mismatch`) e
  conexões marcadas como `account_boundary`, que voltam só na sessão seguinte.
- **O que vive no servidor não atravessa:** sessões cloud, agentes em background
  e artifacts pertencem à org da conta.

**Você não perde a conversa — retome com `--resume`.** Verificado na prática:
uma sessão criada na conta pessoal foi retomada pela conta da empresa e
recuperou o contexto inteiro. O transcript é local, então a conta nova relê a
conversa do disco.

```bash
# 1. saia da sessão (o transcript é salvo sozinho)
# 2. troque a conta na bandeja
# 3. na MESMA pasta:
claude --resume                  # escolhe no seletor
claude --resume <sessão>         # direto pelo id
claude --resume <sessão> --fork-session   # mantém a original intacta
```

Não copie e cole a conversa: o transcript carrega chamadas de ferramenta,
resultados e edições de arquivo. Colar texto joga fora essa estrutura toda e
leva só a prosa.

Resumindo: troque entre sessões e retome com `--resume`, nunca no meio de um
turno.

### Onde ficam as contas

```
~/.local/share/bandeja-limite/
├── accounts.json                              índice (rótulo, e-mail, plano, conta ativa)
├── accounts/claude/<id>/.credentials.json     token de cada conta (0600)
├── accounts/claude/<id>/identity.json         oauthAccount/userID de cada conta
└── backups/                                   cópias antes de cada gravação
```

A credencial ativa é atribuída a uma conta pelo `accountUuid` — estável e local.
Impressão digital do refresh token e e-mail são só fallback.

O cofre é `0700`, cada credencial `0600`. Na primeira execução a conta que já
está logada é adotada automaticamente — nada se perde.

### Comandos

```bash
npm run accounts -- list
npm run accounts -- add --label "Empresa"   # login isolado, não toca na conta ativa
npm run accounts -- use <id>                # troca a conta ativa
npm run accounts -- capture                 # adota a conta logada agora
npm run accounts -- rename <id> "Cliente B"
npm run accounts -- remove <id>
npm run accounts -- sync                    # espelha no cofre o token renovado
```

`add` roda `claude auth login` com `CLAUDE_CONFIG_DIR` apontando para um
diretório temporário: o login novo acontece sem encostar na credencial ativa.
Pelo painel, o botão **+ conta** abre esse mesmo fluxo num terminal, porque o
OAuth é interativo.

### Cuidados de operação

- **Sessão aberta não troca sozinha.** CLI, VS Code e desktop já rodando seguem
  com o token que carregaram na memória. Reinicie a sessão depois de trocar.
- **Conta sem identidade salva não pode ser ativada.** A troca é recusada em vez
  de deixar token e metadado apontando para contas diferentes. Ative a conta e
  rode `accounts capture` para gravá-la.
- **Sincronia é obrigatória.** O Claude Code renova o token no lugar e pode
  rotacionar o refresh token. A bandeja espelha isso no cofre a cada ciclo de
  atualização; sem isso a cópia guardada envelhece e a conta pediria login de novo.
- **Escrita atômica.** A credencial é gravada num temporário e renomeada, então
  um leitor nunca vê arquivo pela metade. Depois da gravação o conteúdo é
  reconferido; se não bater, o índice não é atualizado.
- **A troca não passa pela API HTTP.** `/api/accounts` é só leitura e não devolve
  token. Trocar de conta é ação da bandeja ou da CLI.
- **Sem rotação automática ao bater o limite.** A troca é sempre manual.

Cada conta tem seu próprio cache e backoff de consulta de quota, e as chamadas
saem escalonadas — quatro contas não viram quatro requisições simultâneas.

## Rotas

`/health`, `/api/status`, `/api/usage/codex`, `/api/usage/claude` e
`/api/accounts` (lista de contas, sem token).
Use `?refresh=1` para ignorar o cache de 5 segundos.

Exemplo:

```bash
curl http://127.0.0.1:8765/api/status
```

O login, versão e plano são consultados nos CLIs. A quota do Claude é consultada
em `/api/oauth/usage`, usando o token local do Claude Code sem retorná-lo pela
API. O Codex usa o token local e o endpoint OAuth de uso do ChatGPT.

## CLI

```bash
npm run usage
npm run usage -- --format json --refresh
npm run usage -- --provider claude
```

Os providers ficam separados por estratégia de coleta em `src/providers/`.
Para adicionar outro serviço, crie um provider com o mesmo snapshot de quota e
registre-o em `src/providers/index.mjs`.

## Testes

```bash
npm test
```

Roda o cofre de contas inteiro (captura, troca, rotação de token, remoção,
backups, falhas) num sandbox com `CLAUDE_CONFIG_DIR` e `XDG_DATA_HOME`
temporários — a credencial real não é tocada.
