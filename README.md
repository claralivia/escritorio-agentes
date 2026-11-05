# Escritório de agentes

Página local em pixel art que mostra os agentes do Claude Code trabalhando, como um escritório. Cada agente de `~/.claude/agents` tem uma mesa e um boneco. O boneco muda conforme o estado: parado, trabalhando, esperando você ou concluído. Um balão mostra o que ele está fazendo, e a lateral traz o feed ao vivo.

Versão 1: só visualização. As ordens continuam sendo dadas no Claude Code.

## Requisitos

- Node 20 ou superior. Não há dependências para instalar.
- Claude Code com hooks.

## Como usar

1. Inicie o servidor:

   ```
   npm start
   ```

   No Windows, o `iniciar-escritorio.cmd` também abre o navegador. A página fica em `http://127.0.0.1:4747`. Para trocar a porta, defina `OFFICE_PORT` (no servidor e no hook).

2. Ligue os hooks no `settings.local.json` do projeto que você quer acompanhar, trocando o caminho pelo da sua máquina. Repita o bloco para cada evento: `PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `Stop`, `SubagentStart`, `SubagentStop` e `Notification`.

   ```json
   {
     "hooks": {
       "PreToolUse": [
         {
           "hooks": [
             {
               "type": "command",
               "command": "node \"C:/caminho/para/escritorio-agentes/hook.js\"",
               "shell": "bash",
               "timeout": 5
             }
           ]
         }
       ]
     }
   }
   ```

   Se já houver hooks no mesmo evento, adicione um novo item ao array em vez de substituir.

3. Abra a página. O botão "Simular atividade" gera eventos de exemplo para testar o visual sem uma sessão real.

## Privacidade

O hook envia para o servidor local apenas: o evento, o nome da ferramenta, o nome do arquivo (sem o caminho), a primeira palavra do comando e o nome do agente. Nunca envia o conteúdo de arquivos, o comando inteiro nem prompts. O servidor escuta só em `127.0.0.1`.

Os eventos ficam em `events.jsonl` e as chaves dos payloads em `debug-keys.jsonl`. Ambos estão no `.gitignore`.

## Como funciona

- `hook.js`: lê o JSON do hook no stdin, reduz aos campos acima e faz um POST para o servidor. Falha em silêncio e nunca imprime nada, para não interferir no Claude Code.
- `server.js`: guarda o estado de cada agente, lê a lista de agentes em `~/.claude/agents` e transmite as mudanças por SSE.
- `public/index.html`: desenha o escritório em canvas e mostra o feed.

O agente de cada evento vem do campo `agent_type` do payload. Eventos sem esse campo pertencem à sessão principal.

## Limites

- Só mostra o que os hooks informam. Não controla os agentes.
- Um agente em estado "trabalhando" volta a "parado" depois de 3 minutos sem eventos.
