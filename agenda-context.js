const http = require('http');

const PORT = Number(process.env.OFFICE_PORT) || 4747;

const finish = () => process.exit(0);
setTimeout(finish, 2500).unref();

process.stdin.resume();
process.stdin.on('data', () => {});

const req = http.get({ host: '127.0.0.1', port: PORT, path: '/agenda/context', timeout: 2000 }, (res) => {
  if (res.statusCode !== 200) {
    res.resume();
    finish();
    return;
  }
  let body = '';
  res.setEncoding('utf8');
  res.on('data', (chunk) => {
    body += chunk;
  });
  res.on('end', () => {
    if (body.trim()) process.stdout.write(`${body.trim()}\n`);
    finish();
  });
});
req.on('error', finish);
req.on('timeout', () => {
  req.destroy();
  finish();
});
