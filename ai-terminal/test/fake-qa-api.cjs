// Stand-in for the QA dashboard API in restart tests (the real one opens data/dashboard.db, which tests must not touch).
// GET /api/status answers { activeRunId } read from FAKE_QA_STATE (a JSON file the test edits). FAKE_QA_CRASH=1 exits at once.
const http = require('node:http');
const fs = require('node:fs');

if (process.env.FAKE_QA_CRASH === '1') { console.error('fake api: simulated startup crash'); process.exit(1); }
const port = Number(process.env.DASHBOARD_PORT);
const state = () => { try { return JSON.parse(fs.readFileSync(process.env.FAKE_QA_STATE, 'utf8')); } catch { return {}; } };

http.createServer((req, res) => {
  if (req.url === '/api/status') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ activeRunId: state().activeRunId ?? null, pid: process.pid })); }
  res.writeHead(404); res.end();
}).listen(port, '127.0.0.1', () => console.log(`fake QA API on ${port} pid ${process.pid}`));
