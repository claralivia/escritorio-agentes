const http = require('http');

const PORT = Number(process.env.OFFICE_PORT) || 4747;

const pick = (win) => {
  if (!win || typeof win.used_percentage !== 'number') return null;
  return { used_percentage: win.used_percentage, resets_at: win.resets_at };
};

const label = (limits) => {
  const parts = [];
  if (limits.five_hour) parts.push(`5h ${Math.round(limits.five_hour.used_percentage)}%`);
  if (limits.seven_day) parts.push(`7d ${Math.round(limits.seven_day.used_percentage)}%`);
  return parts.join(' · ');
};

const finish = () => process.exit(0);
setTimeout(finish, 1500).unref();

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  raw += chunk;
});
process.stdin.on('end', () => {
  let limits = {};
  try {
    const data = JSON.parse(raw);
    const source = data.rate_limits || {};
    limits = { five_hour: pick(source.five_hour), seven_day: pick(source.seven_day) };
  } catch (error) {
    finish();
    return;
  }
  process.stdout.write(label(limits));
  const body = JSON.stringify({ rate_limits: limits });
  const req = http.request(
    {
      host: '127.0.0.1',
      port: PORT,
      path: '/usage',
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
});
