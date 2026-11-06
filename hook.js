const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.OFFICE_PORT) || 4747;
const DEBUG_FILE = path.join(__dirname, 'debug-keys.jsonl');
const DEBUG_MAX_BYTES = 60 * 1024;

const finish = () => process.exit(0);
setTimeout(finish, 1500).unref();

const base = (value) => (typeof value === 'string' && value ? path.basename(value.replace(/\\/g, '/')) : '');

const firstWord = (value) => {
  if (typeof value !== 'string') return '';
  const word = value.trim().split(/\s+/)[0] || '';
  return base(word).slice(0, 24);
};

const logKeys = (payload) => {
  try {
    const size = fs.existsSync(DEBUG_FILE) ? fs.statSync(DEBUG_FILE).size : 0;
    if (size > DEBUG_MAX_BYTES) return;
    const line = {
      hook: payload.hook_event_name,
      keys: Object.keys(payload),
      inputKeys: Object.keys(payload.tool_input || {}),
      tool: payload.tool_name,
    };
    fs.appendFileSync(DEBUG_FILE, `${JSON.stringify(line)}\n`);
  } catch (error) {
    // diagnóstico é opcional
  }
};

const buildEvent = (payload) => {
  const input = payload.tool_input || {};
  const event = {
    hook: payload.hook_event_name,
    session: payload.session_id,
    agent: payload.agent_type || null,
    tool: payload.tool_name || '',
  };
  if (event.tool === 'Agent' || event.tool === 'Task') {
    event.target = input.subagent_type || 'general-purpose';
    event.desc = typeof input.description === 'string' ? input.description.slice(0, 80) : '';
  }
  if (event.tool === 'Bash' || event.tool === 'PowerShell') {
    event.cmd = firstWord(input.command);
    if (typeof input.description === 'string') event.note = input.description.slice(0, 70);
  }
  const file = base(input.file_path || input.notebook_path);
  if (file) event.file = file;
  if (event.hook === 'Notification') event.text = typeof payload.message === 'string' ? payload.message.slice(0, 80) : '';
  if (event.hook === 'SubagentStart' || event.hook === 'SubagentStop') {
    event.agent = payload.agent_type || event.agent;
  }
  return event;
};

const send = (event) => {
  const body = JSON.stringify(event);
  const req = http.request(
    {
      host: '127.0.0.1',
      port: PORT,
      path: '/event',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: 800,
    },
    (res) => {
      res.resume();
      res.on('end', finish);
    },
  );
  req.on('error', finish);
  req.on('timeout', () => {
    req.destroy();
    finish();
  });
  req.end(body);
};

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  raw += chunk;
});
process.stdin.on('end', () => {
  try {
    const payload = JSON.parse(raw);
    logKeys(payload);
    send(buildEvent(payload));
  } catch (error) {
    finish();
  }
});
