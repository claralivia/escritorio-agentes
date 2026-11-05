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
const AGENT_NAME = /^[A-Za-z0-9_-]+$/;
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

const createOrders = ({ broadcast }) => {
  const config = loadConfig();
  const claudePath = resolveClaude(config.claudePath);
  const sessions = readJson(SESSIONS_FILE, {});
  const transcripts = new Map();
  const running = new Map();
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
      note(agent, 'denied', `bloqueado por permissão: ${denial.tool_name}`);
    });
    if (data.is_error) note(agent, 'error', data.result || 'a execução terminou com erro');
    if (!data.is_error && data.result && data.result !== state.lastText) note(agent, 'text', data.result);
  };

  const start = async (agent, text) => {
    const rule = config.orderable[agent];
    if (!AGENT_NAME.test(agent) || !rule) return { status: 403, error: 'agente não liberado para receber ordens' };
    if (!claudePath) return { status: 500, error: 'executável do claude não encontrado' };
    if (running.has(agent)) return { status: 409, error: 'o agente já está trabalhando' };
    const order = typeof text === 'string' ? text.trim() : '';
    if (!order || order.length > MAX_ORDER_CHARS) return { status: 400, error: 'ordem vazia ou longa demais' };

    const account = await getAccount();
    if (!account.loggedIn || account.authMethod !== 'claude.ai') {
      return { status: 412, error: `login por assinatura não está ativo (método: ${account.authMethod || 'nenhum'})` };
    }

    const session = sessions[agent] || { id: crypto.randomUUID(), started: false };
    sessions[agent] = session;
    const args = [
      '-p',
      '--agent', agent,
      session.started ? '--resume' : '--session-id', session.id,
      '--output-format', 'stream-json',
      '--verbose',
      '--permission-prompts', 'none',
      '--allowedTools', (rule.allowedTools || []).join(','),
      '--disallowedTools', (rule.disallowedTools || []).join(','),
    ];
    const child = spawn(claudePath, args, {
      cwd: config.workdir,
      env: cleanEnv(),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    running.set(agent, child);
    setRunning(agent, true);
    note(agent, 'order', order);

    const state = { sawSession: false, lastText: '' };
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
      note(agent, 'done', 'ordem concluída');
    });
    child.stdin.end(order);
    return { status: 202 };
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
    saveSessions();
    broadcast({ type: 'order-reset', agent });
    return true;
  };

  const snapshot = () => ({
    orderable: Object.keys(config.orderable),
    running: [...running.keys()],
    transcripts: Object.fromEntries(transcripts),
  });

  return { start, stop, newSession, snapshot, getAccount };
};

module.exports = { createOrders };
