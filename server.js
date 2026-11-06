const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { createOrders } = require('./orders');
const { createCalendar } = require('./calendar');

const PORT = Number(process.env.OFFICE_PORT) || 4747;
const HOST = '127.0.0.1';
const AGENTS_DIR = path.join(os.homedir(), '.claude', 'agents');
const MAIN_ID = 'claude';
const LOG_FILE = path.join(__dirname, 'events.jsonl');
const DONE_TO_IDLE_MS = 12000;
const STALE_MS = 180000;
const FEED_LIMIT = 120;
const MAX_BODY = 64 * 1024;

const agents = new Map();
const feed = [];
const clients = new Set();

const parseFrontmatter = (text) => {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return {};
  const data = {};
  match[1].split(/\r?\n/).forEach((line) => {
    const kv = line.match(/^([A-Za-z]+):\s*(.*)$/);
    if (kv) data[kv[1]] = kv[2].trim();
  });
  return data;
};

const shorten = (text, max) => {
  if (!text) return '';
  return text.length > max ? `${text.slice(0, max - 1).trim()}…` : text;
};

const splitList = (value) => (value || '').split(',').map((item) => item.trim()).filter(Boolean);

const modeOf = (meta) => {
  const tools = splitList(meta.tools);
  const blocked = splitList(meta.disallowedTools);
  if (tools.length) return tools.some((tool) => /^(Edit|Write|NotebookEdit)$/.test(tool)) ? 'write' : 'read';
  return blocked.includes('Edit') && blocked.includes('Write') ? 'read' : 'write';
};

const makeAgent = (id, role, kind, mode) => ({
  id,
  role: shorten(role || '', 140),
  kind,
  mode: mode || 'write',
  status: 'idle',
  task: '',
  tool: '',
  workStart: 0,
  updated: Date.now(),
  since: Date.now(),
});

const loadRoster = () => {
  if (!agents.has(MAIN_ID)) {
    agents.set(MAIN_ID, makeAgent(MAIN_ID, 'Sessão principal do Claude: recebe seus pedidos e delega.', 'main'));
  }
  let files = [];
  try {
    files = fs.readdirSync(AGENTS_DIR).filter((f) => f.endsWith('.md'));
  } catch (error) {
    return;
  }
  files.forEach((file) => {
    try {
      const meta = parseFrontmatter(fs.readFileSync(path.join(AGENTS_DIR, file), 'utf8'));
      const id = meta.name || path.basename(file, '.md');
      if (agents.has(id)) {
        agents.get(id).role = shorten(meta.description || '', 140);
        agents.get(id).mode = modeOf(meta);
        return;
      }
      agents.set(id, makeAgent(id, meta.description, 'mine', modeOf(meta)));
    } catch (error) {
      // arquivo ilegível é ignorado
    }
  });
};

const ensureAgent = (id) => {
  if (agents.has(id)) return agents.get(id);
  const guest = makeAgent(id, 'Agente de passagem (não está em ~/.claude/agents).', 'guest');
  agents.set(id, guest);
  return guest;
};

const broadcast = (payload) => {
  const line = `data: ${JSON.stringify(payload)}\n\n`;
  clients.forEach((res) => res.write(line));
};

const TOKEN = crypto.randomBytes(16).toString('hex');
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const orders = createOrders({
  broadcast,
  roster: () => [...agents.values()].map((agent) => ({ id: agent.id, role: agent.role })),
});
const calendar = createCalendar({ broadcast });

const DEFAULT_ROOMS = [
  { id: 'recepcao', name: 'Recepção', theme: 'carpet', agents: ['claude'] },
  { id: 'dev', name: 'Desenvolvimento', theme: 'wood', agents: ['front-end', 'testes', 'banco-de-dados'] },
  { id: 'qualidade', name: 'Qualidade', theme: 'tiles', agents: ['auditora', 'revisora', 'qa', 'ajustes'] },
  { id: 'git', name: 'Git e PRs', theme: 'green', agents: ['commits', 'pull-requests'] },
  { id: 'planejamento', name: 'Planejamento', theme: 'carpet', agents: ['planejadora', 'documentacao', 'mensagens'] },
  { id: 'suporte', name: 'Suporte', theme: 'wood', agents: ['suporte'] },
];

const loadRooms = () => {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.local.json'), 'utf8'));
    if (Array.isArray(config.rooms) && config.rooms.length) return config.rooms;
  } catch (error) {
    return DEFAULT_ROOMS;
  }
  return DEFAULT_ROOMS;
};

const CHARACTERS_FILE = path.join(__dirname, 'characters.json');
const STYLE_IDS = ['long', 'bob', 'bun', 'pony', 'curly'];
const COLOR = /^#[0-9a-f]{6}$/i;
let characters = {};
try {
  characters = JSON.parse(fs.readFileSync(CHARACTERS_FILE, 'utf8'));
} catch (error) {
  characters = {};
}

const cleanLook = (look) => {
  const out = {};
  if (!look || typeof look !== 'object') return out;
  ['skin', 'hair', 'top', 'bottom'].forEach((key) => {
    if (typeof look[key] === 'string' && COLOR.test(look[key])) out[key] = look[key].toLowerCase();
  });
  if (STYLE_IDS.includes(look.style)) out.style = look.style;
  ['glasses', 'skirt'].forEach((key) => {
    if (typeof look[key] === 'boolean') out[key] = look[key];
  });
  return out;
};

const saveCharacter = (agentId, look) => {
  if (!/^[A-Za-z0-9_-]+$/.test(agentId || '')) return false;
  const clean = cleanLook(look);
  if (Object.keys(clean).length) characters[agentId] = clean;
  else delete characters[agentId];
  fs.writeFile(CHARACTERS_FILE, JSON.stringify(characters, null, 2), () => {});
  broadcast({ type: 'characters', characters });
  return true;
};

const USAGE_FILE = path.join(__dirname, 'usage.json');
let usageStore = {};
try {
  usageStore = JSON.parse(fs.readFileSync(USAGE_FILE, 'utf8'));
} catch (error) {
  usageStore = {};
}

const pickWindow = (win) => {
  if (!win || typeof win.used_percentage !== 'number') return null;
  return {
    used: Math.max(0, Math.min(100, win.used_percentage)),
    resetsAt: Number(win.resets_at) || 0,
  };
};

const saveUsage = async (body) => {
  const account = await orders.getAccount();
  if (!account.loggedIn) return;
  const key = (account.email || account.orgName || 'conta').toLowerCase();
  const limits = (body && body.rate_limits) || {};
  const fiveHour = pickWindow(limits.five_hour);
  const sevenDay = pickWindow(limits.seven_day);
  const previous = usageStore[key] || {};
  const label = `${account.orgName || 'pessoal'} (${account.subscriptionType || 'plano'})`;
  const hasLimits = !!(fiveHour || sevenDay);
  const entry = hasLimits
    ? { label, fiveHour, sevenDay, updatedAt: Date.now() }
    : { ...previous, label, noLimitsSeenAt: Date.now() };
  usageStore[key] = entry;
  fs.writeFile(USAGE_FILE, JSON.stringify(usageStore, null, 2), () => {});
  broadcast({ type: 'usage', key, entry });
};

const guarded = (req, res) => {
  const origin = req.headers.origin;
  const okHost = ALLOWED_HOSTS.has(req.headers.host);
  const okOrigin = !origin || ALLOWED_HOSTS.has(origin.replace(/^https?:\/\//, ''));
  const okToken = req.headers['x-office-token'] === TOKEN;
  if (okHost && okOrigin && okToken) return true;
  res.writeHead(403).end();
  return false;
};

const HISTORY_FILE = path.join(__dirname, 'history.json');
const HISTORY_DAYS = 30;
let history = {};
try {
  history = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
} catch (error) {
  history = {};
}

const dayKey = () => {
  const d = new Date();
  const pad = (n) => (n < 10 ? `0${n}` : String(n));
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

const todayStats = (id) => {
  const key = dayKey();
  history[key] = history[key] || {};
  history[key][id] = history[key][id] || { workedMs: 0, done: 0, tools: 0 };
  return history[key][id];
};

let historyTimer = null;
const touchHistory = () => {
  if (historyTimer) return;
  historyTimer = setTimeout(() => {
    historyTimer = null;
    Object.keys(history).sort().slice(0, -HISTORY_DAYS).forEach((key) => delete history[key]);
    fs.writeFile(HISTORY_FILE, JSON.stringify(history), () => {});
    broadcast({ type: 'history', day: history[dayKey()] || {} });
  }, 3000);
};

const closeWork = (agent) => {
  if (!agent.workStart) return;
  todayStats(agent.id).workedMs += Date.now() - agent.workStart;
  agent.workStart = 0;
  touchHistory();
};

const hostAllowed = (req, res) => {
  if (ALLOWED_HOSTS.has(req.headers.host) && !req.headers.origin) return true;
  res.writeHead(403).end();
  return false;
};

const setStatus = (agent, status, task, tool) => {
  if (agent.status !== 'working' && status === 'working') agent.workStart = Date.now();
  if (agent.status === 'working' && status !== 'working') closeWork(agent);
  agent.status = status;
  agent.task = task ?? agent.task;
  agent.tool = tool ?? agent.tool;
  agent.updated = Date.now();
  if (status !== 'done') agent.since = agent.since || Date.now();
  broadcast({ type: 'agent', agent });
};

const describeTool = (ev) => {
  const { tool = '', file, cmd, target, desc } = ev;
  if (tool === 'Read') return `lendo ${file || 'arquivo'}`;
  if (tool === 'Edit' || tool === 'MultiEdit') return `editando ${file || 'arquivo'}`;
  if (tool === 'Write') return `escrevendo ${file || 'arquivo'}`;
  if (tool === 'NotebookEdit') return `editando ${file || 'notebook'}`;
  if (tool === 'Grep') return 'pesquisando no código';
  if (tool === 'Glob') return 'procurando arquivos';
  if (tool === 'Bash' || tool === 'PowerShell') {
    if (ev.note) return `rodando: ${shorten(ev.note, 60)}`;
    return cmd ? `rodando ${cmd}` : 'rodando comando';
  }
  if (tool === 'WebFetch' || tool === 'WebSearch') return 'pesquisando na web';
  if (tool === 'Agent' || tool === 'Task') return `chamando ${target || 'agente'}${desc ? `: ${shorten(desc, 50)}` : ''}`;
  if (/^Task(Create|Update|List|Get)|TodoWrite/.test(tool)) return 'organizando tarefas';
  if (tool.startsWith('mcp__playwright')) return 'no navegador (Playwright)';
  if (tool.startsWith('mcp__figma')) return 'olhando o Figma';
  if (tool.startsWith('mcp__claude_ai_Gmail')) return 'no Gmail';
  if (tool.startsWith('mcp__claude_ai_Google_Drive')) return 'no Drive';
  if (tool.startsWith('mcp__')) return `usando ${tool.split('__')[1]}`;
  return tool ? `usando ${tool}` : 'trabalhando';
};

const pushFeed = (agentId, text) => {
  const item = { ts: Date.now(), agent: agentId, text };
  feed.push(item);
  if (feed.length > FEED_LIMIT) feed.shift();
  broadcast({ type: 'feed', item });
};

const scheduleIdle = (agent) => {
  const stamp = agent.updated;
  setTimeout(() => {
    if (agent.status !== 'done' || agent.updated !== stamp) return;
    setStatus(agent, 'idle', '', '');
  }, DONE_TO_IDLE_MS);
};

const IGNORED_TOOLS = new Set(['SubagentHandback']);

const ingest = (ev) => {
  if (IGNORED_TOOLS.has(ev.tool)) return;
  const agent = ensureAgent(ev.agent || MAIN_ID);
  const hook = ev.hook;

  if (hook === 'PreToolUse') {
    const text = describeTool(ev);
    setStatus(agent, 'working', text, ev.tool);
    pushFeed(agent.id, text);
    todayStats(agent.id).tools += 1;
    touchHistory();
    if ((ev.tool === 'Agent' || ev.tool === 'Task') && ev.target) {
      const target = ensureAgent(ev.target);
      const task = ev.desc ? shorten(ev.desc, 60) : 'recebeu uma tarefa';
      setStatus(target, 'working', task, '');
      pushFeed(target.id, `recebeu: ${task}`);
    }
    return;
  }

  if (hook === 'PostToolUse') {
    agent.updated = Date.now();
    if (agent.status === 'waiting') setStatus(agent, 'working', agent.task, agent.tool);
    return;
  }

  if (hook === 'UserPromptSubmit') {
    setStatus(agent, 'working', 'recebeu seu pedido', '');
    pushFeed(agent.id, 'recebeu seu pedido');
    return;
  }

  if (hook === 'SubagentStart') {
    setStatus(agent, 'working', 'começou a trabalhar', '');
    pushFeed(agent.id, 'começou a trabalhar');
    return;
  }

  if (hook === 'SubagentStop' || hook === 'Stop') {
    if (agent.status === 'working') todayStats(agent.id).done += 1;
    setStatus(agent, 'done', 'terminou', '');
    pushFeed(agent.id, 'terminou');
    scheduleIdle(agent);
    return;
  }

  if (hook === 'Notification') {
    const text = ev.text ? shorten(ev.text, 70) : 'precisa de você';
    setStatus(agent, 'waiting', text, '');
    pushFeed(agent.id, `espera por você: ${text}`);
  }
};

setInterval(() => {
  const now = Date.now();
  agents.forEach((agent) => {
    if (agent.status !== 'working' && agent.status !== 'waiting') return;
    if (now - agent.updated < STALE_MS) return;
    setStatus(agent, 'idle', '', '');
  });
}, 5000);

const readBody = (req, res, onDone) => {
  let size = 0;
  const chunks = [];
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > MAX_BODY) {
      res.writeHead(413).end();
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => onDone(Buffer.concat(chunks).toString('utf8')));
};

const serveIndex = (res) => {
  fs.readFile(path.join(__dirname, 'public', 'index.html'), (error, data) => {
    if (error) {
      res.writeHead(500).end('index.html não encontrado');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(data.toString('utf8').replace('__OFFICE_TOKEN__', TOKEN));
  });
};

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];

  if (req.method === 'GET' && url === '/') {
    serveIndex(res);
    return;
  }

  if (req.method === 'GET' && url === '/scene.js') {
    fs.readFile(path.join(__dirname, 'public', 'scene.js'), (error, data) => {
      if (error) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(data);
    });
    return;
  }

  if (req.method === 'GET' && url === '/favicon.ico') {
    res.writeHead(204).end();
    return;
  }

  if (req.method === 'GET' && url === '/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
    });
    loadRoster();
    res.write(`data: ${JSON.stringify({ type: 'snapshot', agents: [...agents.values()], feed, orders: orders.snapshot(), usage: usageStore, rooms: loadRooms(), history: history[dayKey()] || {}, characters })}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }

  if (req.method === 'POST' && url === '/event') {
    readBody(req, res, (body) => {
      try {
        const ev = JSON.parse(body);
        ingest(ev);
        if (!ev.demo) fs.appendFile(LOG_FILE, `${JSON.stringify({ ts: Date.now(), ...ev })}\n`, () => {});
        res.writeHead(204).end();
      } catch (error) {
        res.writeHead(400).end();
      }
    });
    return;
  }

  if (req.method === 'POST' && url === '/usage') {
    readBody(req, res, (body) => {
      try {
        saveUsage(JSON.parse(body)).catch(() => {});
        res.writeHead(204).end();
      } catch (error) {
        res.writeHead(400).end();
      }
    });
    return;
  }

  if (req.method === 'GET' && url === '/agenda') {
    if (!guarded(req, res)) return;
    calendar.today(false).then((data) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(data));
    }).catch(() => res.writeHead(500).end());
    return;
  }

  if (req.method === 'GET' && url === '/agenda/context') {
    if (!hostAllowed(req, res)) return;
    calendar.contextText().then((text) => {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(text);
    }).catch(() => res.writeHead(204).end());
    return;
  }

  if (req.method === 'GET' && url === '/sessions') {
    if (!guarded(req, res)) return;
    let list = [];
    try {
      list = orders.listSessions();
    } catch (error) {
      list = [];
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(list));
    return;
  }

  if (req.method === 'GET' && url === '/account') {
    if (!guarded(req, res)) return;
    orders.getAccount().then((account) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(account));
    });
    return;
  }

  if (req.method === 'POST' && ['/reset', '/order', '/stop', '/new-session', '/approve', '/deny', '/character', '/attach', '/agenda/config', '/agenda/refresh', '/handoff/approve', '/handoff/deny'].includes(url)) {
    if (!guarded(req, res)) return;
    readBody(req, res, async (body) => {
      let data = {};
      try {
        data = JSON.parse(body || '{}');
      } catch (error) {
        res.writeHead(400).end();
        return;
      }
      if (url === '/reset') {
        agents.forEach((agent) => setStatus(agent, 'idle', '', ''));
        res.writeHead(204).end();
        return;
      }
      if (url === '/order') {
        const result = await orders.start(data.agent, data.text);
        res.writeHead(result.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: result.error || null }));
        return;
      }
      if (url === '/approve') {
        const ids = Array.isArray(data.ids) ? data.ids.filter((id) => typeof id === 'string') : [];
        const result = await orders.approve(data.agent, ids, data.scope === 'session' ? 'session' : 'once');
        res.writeHead(result.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: result.error || null }));
        return;
      }
      if (url === '/deny') {
        const ids = Array.isArray(data.ids) ? data.ids.filter((id) => typeof id === 'string') : [];
        res.writeHead(orders.deny(data.agent, ids) ? 204 : 409).end();
        return;
      }
      if (url === '/handoff/approve') {
        const result = await orders.handoffApprove(data.agent, data.id, data.task);
        res.writeHead(result.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: result.error || null }));
        return;
      }
      if (url === '/handoff/deny') {
        res.writeHead(orders.handoffDeny(data.agent, data.id) ? 204 : 409).end();
        return;
      }
      if (url === '/agenda/config') {
        const saved = calendar.saveConfig({ url: data.url, contextEnabled: data.contextEnabled, shareTitles: data.shareTitles });
        if (!saved.ok) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: saved.error }));
          return;
        }
        const fresh = await calendar.refreshAndBroadcast(true);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: fresh.error || null }));
        return;
      }
      if (url === '/agenda/refresh') {
        await calendar.refreshAndBroadcast(true);
        res.writeHead(204).end();
        return;
      }
      if (url === '/attach') {
        const result = orders.attach(data.agent, data.sessionId, data.fork === true);
        res.writeHead(result.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: result.error || null }));
        return;
      }
      if (url === '/character') {
        res.writeHead(saveCharacter(data.agent, data.look) ? 204 : 400).end();
        return;
      }
      const done = url === '/stop' ? orders.stop(data.agent) : orders.newSession(data.agent);
      res.writeHead(done ? 204 : 409).end();
    });
    return;
  }

  res.writeHead(404).end();
});

loadRoster();
server.listen(PORT, HOST, () => {
  process.stdout.write(`Meu escritório em http://${HOST}:${PORT}\n`);
});
