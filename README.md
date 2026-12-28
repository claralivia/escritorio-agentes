# Escritório de agentes

Página local em pixel art que mostra os agentes do Claude Code trabalhando, como um escritório. Cada agente de `~/.claude/agents` tem uma mesa e um boneco. O boneco muda conforme o estado: parado, trabalhando, esperando você ou concluído. Um balão mostra o que ele está fazendo, e a lateral traz o feed ao vivo.

A visualização funciona com os hooks, sem login nem custo extra. Agentes liberados em `config.local.json` também recebem tarefas pela própria página, com aprovação de permissões (veja "Ordens pelo escritório").

![Escritório com os agentes trabalhando (demonstração)](docs/escritorio.png)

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

O visual é de escritório aconchegante: madeira, papel de parede, cortinas, luzinhas e um cantinho de descanso no chão que sobra em cada sala.

A cena se ajusta ao tamanho da janela: ela escolhe quantas salas por linha dão o maior tamanho e não tem barra de rolagem.

## Vida no escritório

- **Passeios:** agentes paradas que ficam na fileira de baixo da sala passam pelo corredor, às vezes entram na sala ao lado e voltam. Quando recebem trabalho, voltam e sentam. Também tomam café de vez em quando.
- **Dia e noite:** o escritório escurece à noite, as janelas mostram estrelas e lua, e as luminárias acendem. Para ver outro horário, abra `http://127.0.0.1:4747/?hora=22`.
- **Detalhes:** relógio de parede com a hora real, quadros, bebedouro, cafeteira e gatinhos dormindo pelas salas.
- **Modo de cada agente:** um ícone na etiqueta mostra se ela só lê (👁) ou também escreve (✎), a partir das ferramentas do arquivo dela em `~/.claude/agents`.
- **Personalizar:** clique numa agente e abra "Personalizar" para trocar cabelo, pele, blusa, saia ou calça, penteado, óculos e saia. Fica salvo em `characters.json`. "Restaurar original" desfaz.
- **Hoje:** o painel mostra o tempo de trabalho, as tarefas concluídas e a quantidade de ações de cada agente no dia. Os dados ficam em `history.json` (30 dias).

## Agenda do dia

O painel "Agenda de hoje" mostra as reuniões do dia da sua agenda do Google, com horário, o botão "Entrar" (Meet, Zoom ou Teams) e o local. A reunião em andamento fica em verde, a próxima em azul e as que já passaram esmaecem. Eventos de dia inteiro viram etiquetas, e o resumo no topo da página diz "Próxima às 14:00 (em 25 min)". Com os avisos ligados, o navegador avisa 5 minutos antes de cada reunião.

**Como conectar:** no Google Agenda, abra as configurações da sua agenda, vá em "Integrar agenda" e copie o "Endereço secreto no formato iCal". Cole no painel e clique em "Conectar". Se esse campo não aparecer numa conta do Google Workspace, o administrador precisa liberar o compartilhamento da agenda.

- O endereço dá acesso de leitura à sua agenda. Ele fica em `calendar.local.json`, que está no `.gitignore`, e só o servidor local o usa. A página nunca recebe o endereço. Só aceita endereços que começam com `https://calendar.google.com/calendar/ical/`.
- Não usa o conector do Google Agenda do Claude, não gasta tokens e não depende de qual conta do Claude está ativa. A agenda é atualizada a cada 5 minutos, e o botão "Atualizar" força na hora.
- Entende eventos que se repetem (diários, semanais, mensais, anuais, com exceções e ocorrências movidas), fusos horários, eventos recusados e cancelados. Não trata regras raras de repetição (`BYSETPOS`) nem eventos de vários dias que se repetem.

**Plantões e contexto para as agentes:** o servidor reconhece eventos pelo título (em `calendar.js`, a lista `DEFAULT_MARKERS`; para trocar, ponha `markers` em `calendar.local.json`). Por padrão reconhece eventos com "plantão" no título e mostra uma etiqueta amarela. Isso vale para qualquer sessão do Claude Code aberta na pasta de trabalho, não só para as ordens do painel: o hook `agenda-context.js`, ligado em `SessionStart`, injeta um resumo curto no início de cada sessão, por exemplo:

```
Contexto da agenda de hoje (sexta-feira, 06/11), vindo do Google Agenda:
Hoje é dia de plantão.
Reuniões hoje: 6, entre 09:15 e 18:30.
```

- **Por padrão não vão os títulos das reuniões**, só a quantidade e o intervalo, porque a agenda pode ter assuntos que não precisam ir para o modelo. A opção "Incluir os títulos das reuniões nesse contexto" liga isso.
- A opção "Dar o contexto da agenda às agentes" desliga todo o contexto. Sem agenda conectada, o hook não escreve nada.
- O ligamento do hook no `settings.local.json`:

  ```json
  {
    "hooks": {
      "SessionStart": [
        { "hooks": [ { "type": "command", "command": "node \"C:/caminho/para/escritorio-agentes/agenda-context.js\"", "shell": "bash", "timeout": 5 } ] }
      ]
    }
  }
  ```

## Música

O botão "♪ Música" abre um mini-player no canto da tela, com atalhos para três transmissões de lo-fi e synthwave no YouTube e uma playlist de lo-fi no Spotify. Também dá para colar um link do YouTube (vídeo, transmissão ao vivo ou playlist) ou do Spotify (playlist, álbum, música, artista ou podcast). Fechar o painel não para a música, e "Parar música" encerra.

- Usa os players oficiais embutidos, sem chave de API. O YouTube é carregado por `youtube-nocookie.com`. A música só é carregada depois que você escolhe uma, e a última escolha fica salva só para o botão "Retomar a última".
- O navegador não deixa tocar sozinho ao abrir a página: é preciso clicar uma vez.
- No Spotify, sem login neste navegador, o player toca só prévias de 30 segundos. Com login, o comportamento depende da sua conta.
- Transmissões ao vivo podem sair do ar. A "lofi hip hop radio" da Lofi Girl estava indisponível quando os atalhos foram escolhidos, por isso não está na lista. Se um atalho parar de funcionar, cole outro link.
- Só links dos endereços oficiais do YouTube e do Spotify são aceitos.

## Avisos

Os botões "Avisos" e "Som" no topo ligam notificações do navegador e um bipe quando uma agente precisa de você, pede aprovação ou termina um trabalho de mais de 10 segundos, e quando um limite de uso passa de 80% ou de 95%. A notificação do sistema só aparece se a aba não estiver em foco, e o navegador pede permissão na primeira vez. A escolha fica salva no navegador.

## Ordens pelo escritório

Clique no nome de um agente liberado, escreva a tarefa e envie. O servidor roda `claude -p --agent <nome>` na pasta de trabalho, e a resposta aparece ao vivo no painel. Cada agente guarda o seu `session-id` em `sessions.json`, então as ordens seguintes continuam a mesma conversa (`--resume`). "Nova conversa" começa outra.

1. Copie `config.example.json` para `config.local.json` e ajuste:
   - `workdir`: a pasta onde o agente trabalha (carrega o `CLAUDE.md`, a memória do projeto e os hooks dela).
   - `orderable`: os agentes liberados, cada um com `allowedTools` (o que roda sem pedir) e `disallowedTools`. O que não estiver liberado é negado e aparece como "bloqueado por permissão".
2. Reinicie o servidor.

Repasse de tarefas entre agentes:

- Quando uma agente termina e entende que outra deveria continuar, ela pede o repasse. Aparece um balão âmbar "quer passar para X" na mesa dela e, ao clicar nela, um cartão "Passar para X?" com a tarefa já escrita e editável. **Nada passa sozinho**: cada repasse usa o limite da conta ativa, então você aprova.
- **Enviar** roda a agente de destino com a tarefa e com a resposta da primeira como contexto (até 3000 caracteres). Um envelope voa da mesa de uma até a da outra. **Recusar** descarta.
- Como a agente sabe pedir: a cada ordem o servidor acrescenta ao prompt dela uma instrução curta (`--append-system-prompt`) com a lista das outras agentes liberadas e o formato `[[PASSAR para=nome]] tarefa`. A linha é escondida da conversa e vira o cartão. A linha só vale sozinha em uma linha, no começo dela.
- **Proteções contra laço e gasto:** no máximo 3 repasses seguidos, nunca para quem já participou da cadeia, nunca para si mesma, no máximo 3 pedidos por execução, e só para agentes que estão em `orderable`. Uma ordem que você dá à mão começa uma cadeia nova. Para desligar tudo, ponha `"handoff": false` no `config.local.json`.
- A agente de destino só começa se estiver parada. Cada uma continua com as suas próprias permissões: o que ela não pode fazer ainda cai no cartão de aprovação.

Escolher a sessão de cada agente:

- Em "Sessão", o botão "Trocar sessão" abre a lista das sessões da pasta de trabalho (as 50 mais recentes), com título, idade, tamanho e busca pelo título. O título é o que o Claude Code gerou para a sessão.
- **Continuar** segue na mesma conversa: o que a agente fizer é acrescentado a ela. **Copiar** cria uma cópia com o mesmo contexto e deixa a original como está. A etiqueta "ativa agora, prefira copiar" aparece nas sessões mexidas nos últimos 10 minutos, como a que você está usando no VS Code. Continuar nelas pode misturar as duas conversas.
- A agente passa a trabalhar com o contexto da sessão escolhida (conversa, `CLAUDE.md` e memória carregados nela). Uma sessão grande custa mais limite a cada ordem, porque o contexto inteiro é reenviado.
- A escolha fica em `sessions.json`. "Nova conversa" volta a começar do zero. Só dá para trocar com a agente parada.

Aprovação de permissões:

- Quando uma agente tenta algo que não está em `allowedTools`, a ordem termina e aparece um cartão "Precisa de aprovação" com o pedido exato (o comando ou o arquivo). A etiqueta da agente também avisa.
- **Aprovar** roda a agente de novo, na mesma conversa, liberando só aquele pedido naquela execução. **Aprovar até reiniciar** vale também para as próximas ordens dela, até o servidor reiniciar ou você começar uma nova conversa. **Recusar** descarta o pedido.
- Para comandos de shell a regra é o comando exato. Comandos com parênteses, asterisco ou quebra de linha não podem ser liberados com segurança e só aceitam "Recusar". Para `Edit`, `Write` e `NotebookEdit` a liberação vale para qualquer arquivo durante aquela execução, e o cartão avisa isso.
- O `config.example.json` mostra uma agente só de leitura e outra que escreve: a que escreve começa só com leitura liberada e tudo o mais passa pela sua aprovação.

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

O hook envia para o servidor local apenas: o evento, o nome da ferramenta, o nome do arquivo (sem o caminho), a primeira palavra do comando, a descrição curta que o Claude escreve para cada comando (até 70 caracteres, usada no balão) e o nome do agente. Nunca envia o conteúdo de arquivos, o comando inteiro nem prompts. O servidor escuta só em `127.0.0.1`.

Os eventos ficam em `events.jsonl` e as chaves dos payloads em `debug-keys.jsonl`. Ambos estão no `.gitignore`.

## Como funciona

- `hook.js`: lê o JSON do hook no stdin, reduz aos campos acima e faz um POST para o servidor. Falha em silêncio e nunca imprime nada, para não interferir no Claude Code.
- `server.js`: guarda o estado de cada agente, lê a lista de agentes em `~/.claude/agents` e transmite as mudanças por SSE.
- `public/index.html`: desenha o escritório em canvas e mostra o feed.

O agente de cada evento vem do campo `agent_type` do payload. Eventos sem esse campo pertencem à sessão principal.

## Limites

- Sem `config.local.json`, nenhum agente recebe ordens e a página só mostra o que os hooks informam.
- Só um agente deve usar o navegador do Playwright por vez. A página não impede dois ao mesmo tempo.
- Para o servidor subir sozinho com o Windows, crie um atalho para `iniciar-silencioso.vbs` na pasta `shell:startup` (Win+R). Para desligar, apague o atalho. O script roda o servidor sem janela e grava o log em `server.log`.
- Um agente em estado "trabalhando" volta a "parado" depois de 3 minutos sem eventos.
