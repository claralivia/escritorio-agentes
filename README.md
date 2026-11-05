# Escritório de agentes

Página local em pixel art que mostra os agentes do Claude Code trabalhando, como um escritório. Cada agente de `~/.claude/agents` tem uma mesa e um boneco. O boneco muda conforme o estado: parado, trabalhando, esperando você ou concluído. Um balão mostra o que ele está fazendo, e a lateral traz o feed ao vivo.

A visualização funciona com os hooks, sem login nem custo extra. Há também um piloto de ordens: agentes liberados em `config.local.json` recebem tarefas pela própria página (veja "Ordens pelo escritório").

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

## Salas

Cada agente fica numa sala do escritório (Recepção, Desenvolvimento, Qualidade, Git e PRs, Planejamento e Suporte). Agentes que não estão em nenhuma sala, como os de outras sessões, vão para "Visitantes". O nome da sala mostra quantas agentes estão trabalhando nela.

Para montar as suas salas, adicione `rooms` ao `config.local.json`. Cada sala tem `id`, `name`, `theme` (`wood`, `carpet`, `tiles` ou `green`) e a lista `agents`. Os `id` `recepcao`, `dev`, `qualidade`, `git`, `planejamento` e `suporte` ganham decoração própria (sofá, racks, quadros de checklist, de branches e de kanban, arquivo).

```json
{
  "rooms": [
    { "id": "recepcao", "name": "Recepção", "theme": "carpet", "agents": ["claude"] },
    { "id": "qualidade", "name": "Qualidade", "theme": "tiles", "agents": ["auditora", "qa"] }
  ]
}
```

O desenho fica em `public/scene.js` (pixel art em canvas, sem imagens). As personagens são todas mulheres, e o cabelo, a pele, a roupa e os acessórios de cada uma saem do nome da agente, então não mudam entre aberturas.

## Ordens pelo escritório (piloto)

Clique no nome de um agente liberado, escreva a tarefa e envie. O servidor roda `claude -p --agent <nome>` na pasta de trabalho, e a resposta aparece ao vivo no painel. Cada agente guarda o seu `session-id` em `sessions.json`, então as ordens seguintes continuam a mesma conversa (`--resume`). "Nova conversa" começa outra.

1. Copie `config.example.json` para `config.local.json` e ajuste:
   - `workdir`: a pasta onde o agente trabalha (carrega o `CLAUDE.md`, a memória do projeto e os hooks dela).
   - `orderable`: os agentes liberados, cada um com `allowedTools` (o que roda sem pedir) e `disallowedTools`. O que não estiver liberado é negado e aparece como "bloqueado por permissão".
2. Reinicie o servidor.

Sobre custo e login:

- O processo usa o login de assinatura do `claude` já ativo na máquina. As variáveis `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` e as de Bedrock, Vertex e Foundry são removidas do ambiente dele, e a ordem é recusada se o método de login não for `claude.ai`. O consumo sai do limite da assinatura da conta ativa.
- O cabeçalho mostra a conta ativa (lida de `claude auth status`). Evite trocar de conta com um agente rodando.
- As rotas de ordem exigem um token gerado a cada início do servidor e conferem o `Host` e a `Origin`, para que outra página aberta no navegador não consiga disparar agentes.
- Cada ordem tem limite de 10 minutos.

## Limites de uso

O cabeçalho mostra dois medidores da conta ativa: a janela de 5 horas e a semanal, com o percentual usado, a cor de alerta (âmbar a partir de 70%, vermelho a partir de 90%) e quando a janela reinicia. Os dados guardados são separados por conta, então ao trocar de conta com o `cswap` o painel mostra os números da conta que estiver ativa. Dado com mais de 30 minutos aparece esmaecido.

A única fonte documentada desses números é a `statusLine` do Claude Code, então ela precisa estar ligada no `settings.local.json`:

```json
{
  "statusLine": {
    "type": "command",
    "command": "node \"C:/caminho/para/escritorio-agentes/statusline.js\""
  }
}
```

O script também imprime `5h 37% · 7d 78%` na barra de status do terminal. Se você já tem uma `statusLine`, ela é um objeto único: faça o seu script repassar a entrada para o `statusline.js`.

Limitações da documentação oficial:

- `rate_limits` só é enviado para assinaturas Pro, Max e Ultra, e só depois da primeira resposta de uma sessão. Para uma conta que não envia, o painel mostra "esta conta não informou".
- A statusLine só roda com uma sessão ativa. Com tudo parado, o último valor recebido continua na tela.
- Execuções automáticas (`claude -p`, usadas nas ordens) não rodam a statusLine.

## Privacidade

O hook envia para o servidor local apenas: o evento, o nome da ferramenta, o nome do arquivo (sem o caminho), a primeira palavra do comando e o nome do agente. Nunca envia o conteúdo de arquivos, o comando inteiro nem prompts. O servidor escuta só em `127.0.0.1`.

Os eventos ficam em `events.jsonl` e as chaves dos payloads em `debug-keys.jsonl`. Ambos estão no `.gitignore`.

## Como funciona

- `hook.js`: lê o JSON do hook no stdin, reduz aos campos acima e faz um POST para o servidor. Falha em silêncio e nunca imprime nada, para não interferir no Claude Code.
- `server.js`: guarda o estado de cada agente, lê a lista de agentes em `~/.claude/agents` e transmite as mudanças por SSE.
- `public/index.html`: desenha o escritório em canvas e mostra o feed.

O agente de cada evento vem do campo `agent_type` do payload. Eventos sem esse campo pertencem à sessão principal.

## Limites

- Sem `config.local.json`, nenhum agente recebe ordens e a página só mostra o que os hooks informam.
- As ordens não têm aprovação de permissão pela página ainda: o que não está em `allowedTools` é negado.
- Um agente em estado "trabalhando" volta a "parado" depois de 3 minutos sem eventos.
