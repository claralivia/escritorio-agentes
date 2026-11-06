const { spawn, execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LIST_LIMIT = 50;
const HEAD_BYTES = 200 * 1024;
const TAIL_BYTES = 100 * 1024;
const SESSIONS_FILE = path.join(__dirname, 'sessions.json');
const CONFIG_FILE = path.join(__dirname, 'config.local.json');
const RUN_TIMEOUT_MS = 10 * 60 * 1000;
const ACCOUNT_CACHE_MS = 30 * 1000;
const MAX_TRANSCRIPT = 200;
const MAX_ORDER_CHARS = 4000;
const MAX_SUMMARY = 300;
const AGENT_NAME = /^[A-Za-z0-9_-]+$/;
const SHELL_SPECIAL = /[()*\r\n]/;
const MAX_HOPS = 3;
const MAX_TASK = 1500;
const MAX_CONTEXT = 3000;
const MAX_HANDOFFS_PER_RUN = 3;
const HANDOFF_LINE = /^[ \t]*\[\[PASSAR[ \t]+para=([A-Za-z0-9_-]+)\]\][ \t]*(.*)$/gim;
const STRIPPED_ENV = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
];

const readJson = (file, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    return fallback;
  }
};

const loadConfig = () => {
  const config = readJson(CONFIG_FILE, {});
  return {
    workdir: config.workdir || process.cwd(),
    claudePath: config.claudePath || '',
    orderable: config.orderable || {},
  };
};

const resolveClaude = (configured) => {
  if (configured && fs.existsSync(configured)) return configured;
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (let i = 0; i < dirs.length; i += 1) {
    const exe = path.join(dirs[i], 'claude.exe');
    if (fs.existsSync(exe)) return exe;
    const cmd = path.join(dirs[i], 'claude.cmd');
    if (!fs.existsSync(cmd)) continue;
    const match = fs.readFileSync(cmd, 'utf8').match(/%dp0%\\([^"\r\n]*claude\.exe)/i);
    if (!match) continue;
    const resolved = path.join(dirs[i], match[1]);
    if (fs.existsSync(resolved)) return resolved;
  }
  return '';
};

const cleanEnv = () => {
  const env = { ...process.env };
  STRIPPED_ENV.forEach((name) => delete env[name]);
  return env;
};

const baseName = (value) => (typeof value === 'string' && value ? path.basename(value.replace(/\\/g, '/')) : '');

const describeToolUse = (block) => {
  const input = block.input || {};
  const file = baseName(input.file_path || input.path);
  return file ? `${block.name}: ${file}` : block.name;
};

const buildApproval = (denial) => {
  const tool = denial && denial.tool_name;
  if (typeof tool !== 'string' || !tool) return null;
  const input = denial.tool_input || {};
  const command = typeof input.command === 'string' ? input.command : '';
  const target = input.file_path || input.path || input.notebook_path || '';
  const isShell = tool === 'Bash' || tool === 'PowerShell';
  const label = isShell ? command : (target ? `${tool}: ${target}` : tool);
  let rule = tool;
  if (isShell) rule = command && !SHELL_SPECIAL.test(command) ? `${tool}(${command})` : null;
  return {
    id: crypto.randomUUID(),
    tool,
    rule,
    label: (label || tool).slice(0, MAX_SUMMARY),
    broad: !!rule && rule === tool && !tool.startsWith('mcp__'),
  };
};

const unique = (list) => [...new Set(list.filter(Boolean))];

const extractHandoffs = (text) => {
  const found = [];
  const clean = String(text || '').replace(HANDOFF_LINE, (line, to, task) => {
    found.push({ to, task: task.trim() });
    return '';
  }).replace(/\n{3,}/g, '\n\n').trim();
  return { clean, found };
};

const readChunk = (file, start, length) => {
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const read = fs.readSync(fd, buffer, 0, length, start);
    return buffer.toString('utf8', 0, read);
  } finally {
    fs.closeSync(fd);
  }
};

const lastMatch = (text, key) => {
  const pattern = new RegExp(`"${key}":"((?:[^"\\\\]|\\\\.)*)"`, 'g');
  let found = '';
  let match = pattern.exec(text);
  while (match) {
    try {
      found = JSON.parse(`"${match[1]}"`);
    } catch (error) {
      found = match[1];
    }
    match = pattern.exec(text);
  }
  return found;
};

const titleOf = (file, size) => {
  try {
    const head = readChunk(file, 0, Math.min(size, HEAD_BYTES));
    const tail = size > HEAD_BYTES ? readChunk(file, Math.max(0, size - TAIL_BYTES), TAIL_BYTES) : '';
    const text = `${head}\n${tail}`;
    const title = lastMatch(text, 'aiTitle') || lastMatch(text, 'lastPrompt');
    return title.replace(/\s+/g, ' ').trim().slice(0, 90);
  } catch (error) {
    return '';
  }
};

const createOrders = ({ broadcast, roster }) => {
  const config = loadConfig();
  const claudePath = resolveClaude(config.claudePath);
  const sessions = readJson(SESSIONS_FILE, {});
  const transcripts = new Map();
  const running = new Map();
  const pending = new Map();
  const handoffs = new Map();
  const hops = new Map();
  const chains = new Map();
  const sessionAllow = new Map();
  let accountCache = { at: 0, value: null };

  const saveSessions = () => {
    fs.writeFile(SESSIONS_FILE, JSON.stringify(sessions, null, 2), () => {});
  };

  const note = (agent, kind, text) => {
    const list = transcripts.get(agent) || [];
    const item = { ts: Date.now(), kind, text };
    list.push(item);
    if (list.length > MAX_TRANSCRIPT) list.shift();
    transcripts.set(agent, list);
    broadcast({ type: 'order', agent, item });
  };

  const setRunning = (agent, value) => {
    broadcast({ type: 'run', agent, running: value });
  };

  const setPending = (agent, list) => {
    if (list.length) pending.set(agent, list);
    else pending.delete(agent);
    broadcast({ type: 'approvals', agent, list });
  };

  const setHandoffs = (agent, list) => {
    if (list.length) handoffs.set(agent, list);
    else handoffs.delete(agent);
    broadcast({ type: 'handoffs', agent, list });
  };

  const protocolText = (agent) => {
    if (config.handoff === false) return '';
    const others = (roster ? roster() : []).filter((item) => item.id !== agent && config.orderable[item.id]);
    if (!others.length) return '';
    const list = others.map((item) => `${item.id}: ${String(item.role || '').replace(/\s+/g, ' ').trim()}`).join(' | ');
    return `Você trabalha num escritório de agentes. Se, depois de concluir a sua parte, outra agente precisar continuar o trabalho, termine a resposta com uma linha por repasse, neste formato exato: [[PASSAR para=nome-da-agente]] tarefa em uma frase, com o contexto necessário. Só peça repasse quando fizer sentido e nunca para você mesma. A Clara aprova cada repasse antes de ele acontecer. Agentes disponíveis: ${list}`;
  };

  const getAccount = () =>
    new Promise((resolve) => {
      if (accountCache.value && Date.now() - accountCache.at < ACCOUNT_CACHE_MS) {
        resolve(accountCache.value);
        return;
      }
      if (!claudePath) {
        resolve({ loggedIn: false, error: 'claude não encontrado' });
        return;
      }
      execFile(claudePath, ['auth', 'status'], { timeout: 15000, env: cleanEnv(), windowsHide: true }, (error, stdout) => {
        let value = { loggedIn: false, error: 'não foi possível ler a conta' };
        try {
          const data = JSON.parse(stdout);
          value = {
            loggedIn: !!data.loggedIn,
            authMethod: data.authMethod,
            email: data.email,
            orgName: data.orgName,
            subscriptionType: data.subscriptionType,
            loginExpiresAt: data.loginExpiresAt,
          };
        } catch (parseError) {
          // mantém o valor de erro
        }
        accountCache = { at: Date.now(), value };
        resolve(value);
      });
    });

  const handleLine = (agent, line, state) => {
    let data;
    try {
      data = JSON.parse(line);
    } catch (error) {
      return;
    }
    if (data.session_id) {
      state.sawSession = true;
      if (!state.sessionId) state.sessionId = data.session_id;
    }
    if (data.type === 'assistant' && data.message && Array.isArray(data.message.content)) {
      data.message.content.forEach((block) => {
        if (block.type === 'text' && block.text) {
          const parsed = extractHandoffs(block.text);
          state.lastRaw = block.text;
          state.handoffs.push(...parsed.found);
          if (parsed.clean) {
            state.lastText = parsed.clean;
            note(agent, 'text', parsed.clean);
          }
        }
        if (block.type === 'tool_use') note(agent, 'tool', describeToolUse(block));
      });
      return;
    }
    if (data.type !== 'result') return;
    (data.permission_denials || []).forEach((denial) => {
      const approval = buildApproval(denial);
      if (!approval) return;
      state.denials.push(approval);
      note(agent, 'denied', `precisa de aprovação: ${approval.label}`);
    });
    if (data.is_error) note(agent, 'error', data.result || 'a execução terminou com erro');
    if (!data.is_error && data.result && data.result !== state.lastRaw) {
      const parsed = extractHandoffs(data.result);
      state.handoffs.push(...parsed.found);
      if (parsed.clean && parsed.clean !== state.lastText) {
        state.lastText = parsed.clean;
        note(agent, 'text', parsed.clean);
      }
    }
  };

  const run = async (agent, prompt, shown, extraAllowed, meta) => {
    const info = meta || { hop: hops.get(agent) || 0, chain: chains.get(agent) || [agent] };
    const rule = config.orderable[agent];
    if (!AGENT_NAME.test(agent) || !rule) return { status: 403, error: 'agente não liberado para receber ordens' };
    if (!claudePath) return { status: 500, error: 'executável do claude não encontrado' };
    if (running.has(agent)) return { status: 409, error: 'o agente já está trabalhando' };

    const account = await getAccount();
    if (!account.loggedIn || account.authMethod !== 'claude.ai') {
      return { status: 412, error: `login por assinatura não está ativo (método: ${account.authMethod || 'nenhum'})` };
    }

    const session = sessions[agent] || { id: crypto.randomUUID(), started: false };
    sessions[agent] = session;
    const allowed = unique([...(rule.allowedTools || []), ...(sessionAllow.get(agent) || []), ...extraAllowed]);
    const denied = unique(rule.disallowedTools || []);
    const args = [
      '-p',
      '--agent', agent,
      session.started ? '--resume' : '--session-id', session.id,
      '--output-format', 'stream-json',
      '--verbose',
      '--permission-prompts', 'none',
    ];
    const protocol = protocolText(agent);
    if (protocol) args.push('--append-system-prompt', protocol);
    if (session.started && session.fork) args.push('--fork-session');
    if (allowed.length) args.push('--allowedTools', allowed.join(','));
    if (denied.length) args.push('--disallowedTools', denied.join(','));

    const child = spawn(claudePath, args, {
      cwd: config.workdir,
      env: cleanEnv(),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    running.set(agent, child);
    hops.set(agent, info.hop);
    chains.set(agent, info.chain);
    setHandoffs(agent, []);
    setPending(agent, []);
    setRunning(agent, true);
    note(agent, 'order', shown);

    const state = { sawSession: false, sessionId: '', lastText: '', lastRaw: '', denials: [], handoffs: [] };
    let buffer = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill(), RUN_TIMEOUT_MS);

    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop();
      lines.forEach((line) => line.trim() && handleLine(agent, line, state));
    });
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-600);
    });
    child.on('error', (error) => note(agent, 'error', `falha ao iniciar: ${error.message}`));
    child.on('close', (code) => {
      clearTimeout(timer);
      if (buffer.trim()) handleLine(agent, buffer, state);
      if (state.sawSession && !session.started) {
        session.started = true;
        saveSessions();
      }
      if (session.fork && state.sessionId && state.sessionId !== session.id) {
        session.id = state.sessionId;
        session.fork = false;
        saveSessions();
        broadcast({ type: 'session', agent, info: sessionInfo(agent) });
      }
      if (code !== 0 && code !== null) note(agent, 'error', stderr.trim() || `saiu com código ${code}`);
      running.delete(agent);
      setRunning(agent, false);
      const seen = new Set();
      setPending(agent, state.denials.filter((item) => {
        const key = item.rule || item.label;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      }));
      note(agent, 'done', 'ordem concluída');
      const created = [];
      const seenHandoff = new Set();
      state.handoffs.forEach((item) => {
        const key = `${item.to}|${item.task}`;
        if (seenHandoff.has(key)) return;
        seenHandoff.add(key);
        if (created.length >= MAX_HANDOFFS_PER_RUN) return;
        if (item.to === agent || !config.orderable[item.to] || config.handoff === false) {
          note(agent, 'error', `repasse ignorado: ${item.to} não está disponível`);
          return;
        }
        if (info.chain.includes(item.to)) {
          note(agent, 'error', `repasse para ${item.to} ignorado: ela já participou desta cadeia`);
          return;
        }
        if (info.hop + 1 > MAX_HOPS) {
          note(agent, 'error', `repasse para ${item.to} ignorado: limite de ${MAX_HOPS} repasses seguidos`);
          return;
        }
        if (!item.task || item.task.length > MAX_TASK) {
          note(agent, 'error', `repasse para ${item.to} ignorado: tarefa vazia ou longa demais`);
          return;
        }
        created.push({
          id: crypto.randomUUID(),
          from: agent,
          to: item.to,
          task: item.task,
          hop: info.hop + 1,
          chain: [...info.chain, item.to],
          context: state.lastText.slice(0, MAX_CONTEXT),
        });
      });
      if (created.length) setHandoffs(agent, created);
    });
    child.stdin.end(prompt);
    return { status: 202 };
  };

  const start = async (agent, text) => {
    const order = typeof text === 'string' ? text.trim() : '';
    if (!order || order.length > MAX_ORDER_CHARS) return { status: 400, error: 'ordem vazia ou longa demais' };
    return run(agent, order, order, [], { hop: 0, chain: [agent] });
  };

  const handoffApprove = async (agent, id, editedTask) => {
    const list = handoffs.get(agent) || [];
    const item = list.find((entry) => entry.id === id);
    if (!item) return { status: 404, error: 'repasse não encontrado' };
    const task = typeof editedTask === 'string' && editedTask.trim() ? editedTask.trim() : item.task;
    if (task.length > MAX_TASK) return { status: 400, error: 'tarefa longa demais' };
    if (running.has(item.to)) return { status: 409, error: `${item.to} está trabalhando, espere terminar` };
    const prompt = `${agent} passou esta tarefa para você: ${task}\n\nResposta de ${agent}, para contexto:\n${item.context || '(sem resposta registrada)'}`;
    const result = await run(item.to, prompt, `Recebido de ${agent}: ${task}`, [], { hop: item.hop, chain: item.chain });
    if (result.status !== 202) return result;
    setHandoffs(agent, (handoffs.get(agent) || []).filter((entry) => entry.id !== id));
    note(agent, 'done', `Repassado para ${item.to}`);
    broadcast({ type: 'handoff-go', from: agent, to: item.to });
    return result;
  };

  const handoffDeny = (agent, id) => {
    const list = handoffs.get(agent) || [];
    const rest = list.filter((entry) => entry.id !== id);
    if (rest.length === list.length) return false;
    setHandoffs(agent, rest);
    note(agent, 'error', 'repasse recusado por você');
    return true;
  };

  const approve = async (agent, ids, scope) => {
    const list = pending.get(agent) || [];
    const chosen = list.filter((item) => ids.includes(item.id) && item.rule);
    if (!chosen.length) return { status: 404, error: 'nenhum pedido de aprovação válido' };
    const rules = chosen.map((item) => item.rule);
    const labels = chosen.map((item) => item.label).join('; ');
    if (scope === 'session') {
      const current = sessionAllow.get(agent) || [];
      sessionAllow.set(agent, unique([...current, ...rules]));
    }
    const prompt = `O usuário concedeu a permissão que estava bloqueada: ${labels}. Continue a tarefa de onde parou.`;
    return run(agent, prompt, `Permissão concedida: ${labels}`, rules);
  };

  const deny = (agent, ids) => {
    const list = pending.get(agent) || [];
    const rest = list.filter((item) => !ids.includes(item.id));
    if (rest.length === list.length) return false;
    setPending(agent, rest);
    note(agent, 'error', 'pedido recusado por você');
    return true;
  };

  const stop = (agent) => {
    const child = running.get(agent);
    if (!child) return false;
    child.kill();
    note(agent, 'error', 'parado por você');
    return true;
  };

  const newSession = (agent) => {
    if (running.has(agent)) return false;
    delete sessions[agent];
    transcripts.delete(agent);
    sessionAllow.delete(agent);
    saveSessions();
    setPending(agent, []);
    setHandoffs(agent, []);
    hops.delete(agent);
    chains.delete(agent);
    broadcast({ type: 'order-reset', agent });
    broadcast({ type: 'session', agent, info: null });
    return true;
  };

  const projectDir = () => {
    const wanted = config.workdir.replace(/[^A-Za-z0-9]/g, '-').toLowerCase();
    let names = [];
    try {
      names = fs.readdirSync(PROJECTS_DIR);
    } catch (error) {
      return '';
    }
    const hit = names.find((name) => name.toLowerCase() === wanted);
    return hit ? path.join(PROJECTS_DIR, hit) : '';
  };

  const listSessions = () => {
    const dir = projectDir();
    if (!dir) return [];
    const usedBy = {};
    Object.keys(sessions).forEach((agent) => {
      if (sessions[agent] && sessions[agent].id) usedBy[sessions[agent].id] = agent;
    });
    return fs.readdirSync(dir)
      .filter((name) => name.endsWith('.jsonl') && UUID.test(name.slice(0, -6)))
      .map((name) => {
        const stat = fs.statSync(path.join(dir, name));
        return { id: name.slice(0, -6), mtime: stat.mtimeMs, size: stat.size, file: path.join(dir, name) };
      })
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, LIST_LIMIT)
      .map((item) => ({
        id: item.id,
        mtime: item.mtime,
        size: item.size,
        title: titleOf(item.file, item.size),
        usedBy: usedBy[item.id] || '',
      }));
  };

  function sessionInfo(agent) {
    const session = sessions[agent];
    if (!session) return null;
    return { id: session.id, title: session.title || '', started: !!session.started, fork: !!session.fork };
  }

  const attach = (agent, sessionId, fork) => {
    if (!config.orderable[agent]) return { status: 403, error: 'agente não liberado para receber ordens' };
    if (running.has(agent)) return { status: 409, error: 'o agente está trabalhando, espere terminar ou pare' };
    if (typeof sessionId !== 'string' || !UUID.test(sessionId)) return { status: 400, error: 'sessão inválida' };
    const dir = projectDir();
    if (!dir || !fs.existsSync(path.join(dir, `${sessionId}.jsonl`))) return { status: 404, error: 'sessão não encontrada' };
    const file = path.join(dir, `${sessionId}.jsonl`);
    const title = titleOf(file, fs.statSync(file).size);
    sessions[agent] = { id: sessionId, started: true, fork: !!fork, title: fork && title ? `${title} (cópia)` : title };
    saveSessions();
    transcripts.delete(agent);
    sessionAllow.delete(agent);
    setPending(agent, []);
    broadcast({ type: 'order-reset', agent });
    broadcast({ type: 'session', agent, info: sessionInfo(agent) });
    note(agent, 'done', `${fork ? 'Cópia da sessão' : 'Sessão'}: ${title || sessionId}`);
    return { status: 200 };
  };

  const snapshot = () => ({
    orderable: Object.keys(config.orderable),
    running: [...running.keys()],
    transcripts: Object.fromEntries(transcripts),
    approvals: Object.fromEntries(pending),
    handoffs: Object.fromEntries(handoffs),
    sessions: Object.fromEntries(Object.keys(sessions).map((agent) => [agent, sessionInfo(agent)])),
  });

  return { start, approve, deny, handoffApprove, handoffDeny, stop, newSession, attach, listSessions, snapshot, getAccount };
};

module.exports = { createOrders };
