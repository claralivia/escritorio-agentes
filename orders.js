const { spawn, execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const SESSIONS_FILE = path.join(__dirname, 'sessions.json');
const CONFIG_FILE = path.join(__dirname, 'config.local.json');
const RUN_TIMEOUT_MS = 10 * 60 * 1000;
const ACCOUNT_CACHE_MS = 30 * 1000;
const MAX_TRANSCRIPT = 200;
const MAX_ORDER_CHARS = 4000;
const MAX_SUMMARY = 300;
const AGENT_NAME = /^[A-Za-z0-9_-]+$/;
const SHELL_SPECIAL = /[()*\r\n]/;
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

const createOrders = ({ broadcast }) => {
  const config = loadConfig();
  const claudePath = resolveClaude(config.claudePath);
  const sessions = readJson(SESSIONS_FILE, {});
  const transcripts = new Map();
  const running = new Map();
  const pending = new Map();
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
    if (data.session_id) state.sawSession = true;
    if (data.type === 'assistant' && data.message && Array.isArray(data.message.content)) {
      data.message.content.forEach((block) => {
        if (block.type === 'text' && block.text) {
          state.lastText = block.text;
          note(agent, 'text', block.text);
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
    if (!data.is_error && data.result && data.result !== state.lastText) note(agent, 'text', data.result);
  };

  const run = async (agent, prompt, shown, extraAllowed) => {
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
    if (allowed.length) args.push('--allowedTools', allowed.join(','));
    if (denied.length) args.push('--disallowedTools', denied.join(','));

    const child = spawn(claudePath, args, {
      cwd: config.workdir,
      env: cleanEnv(),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    running.set(agent, child);
    setPending(agent, []);
    setRunning(agent, true);
    note(agent, 'order', shown);

    const state = { sawSession: false, lastText: '', denials: [] };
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
    });
    child.stdin.end(prompt);
    return { status: 202 };
  };

  const start = async (agent, text) => {
    const order = typeof text === 'string' ? text.trim() : '';
    if (!order || order.length > MAX_ORDER_CHARS) return { status: 400, error: 'ordem vazia ou longa demais' };
    return run(agent, order, order, []);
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
    broadcast({ type: 'order-reset', agent });
    return true;
  };

  const snapshot = () => ({
    orderable: Object.keys(config.orderable),
    running: [...running.keys()],
    transcripts: Object.fromEntries(transcripts),
    approvals: Object.fromEntries(pending),
  });

  return { start, approve, deny, stop, newSession, snapshot, getAccount };
};

module.exports = { createOrders };
