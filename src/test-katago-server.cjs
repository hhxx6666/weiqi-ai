const assert = require('node:assert/strict');
const { once } = require('node:events');
const http = require('node:http');
const { test } = require('node:test');
const { createKataGoServer } = require('./katago-server.js');
const { parse } = require('./go-record.js');

const token = 'a-valid-test-token-for-the-local-bridge';
const trusted = 'http://127.0.0.1:8080';
const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json', origin: trusted };
const empty = { boardSize: 9, board: Array(81).fill(0) };

async function fixture(t, analyze, options = {}) {
  const bridge = { analyze, close() {} };
  const server = createKataGoServer({ ...options, bridge, token });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = 'http://127.0.0.1:' + server.address().port;
  t.after(() => new Promise(resolve => server.close(resolve)));
  return {
    address,
    analyze: (payload = empty, options = {}) => fetch(address + '/analyze', {
      method: 'POST', headers, body: JSON.stringify(payload), ...options,
    }),
  };
}

test('checks exact origin, token, content type and preflight before handing off work', async t => {
  let calls = 0;
  const service = await fixture(t, async () => { calls++; return { move: -1, raw: { internal: true } }; });
  const preflight = await fetch(service.address + '/analyze', {
    method: 'OPTIONS',
    headers: { origin: trusted, 'access-control-request-method': 'POST' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), trusted);
  assert.match(preflight.headers.get('access-control-allow-headers'), /Authorization/);
  assert.equal(await preflight.text(), '');

  for (const origin of ['https://example.test', 'http://127.0.0.1:9080', 'null']) {
    const rejected = await service.analyze(empty, { headers: { ...headers, origin } });
    assert.equal(rejected.status, 403);
    assert.equal(rejected.headers.get('access-control-allow-origin'), null);
  }
  const wrongHost = await new Promise((resolve, reject) => {
    http.get(service.address + '/health', { headers: { ...headers, host: 'example.test' } }, res => {
      res.resume();
      resolve(res.statusCode);
    }).on('error', reject);
  });
  assert.equal(wrongHost, 403);
  assert.equal((await fetch(service.address + '/health')).status, 401);
  assert.equal((await fetch(service.address + '/health', { headers })).status, 200);
  assert.equal((await service.analyze(empty, { headers: { ...headers, authorization: 'Bearer wrong' } })).status, 401);
  assert.equal((await service.analyze(empty, { headers: { ...headers, 'content-type': 'text/plain' } })).status, 415);
  assert.equal(calls, 0);
  const allowed = await service.analyze();
  assert.equal(allowed.status, 200);
  assert.deepEqual(await allowed.json(), { move: -1 });
  assert.equal(calls, 1);
  const localClient = await service.analyze(empty, { headers: { authorization: headers.authorization, 'content-type': headers['content-type'] } });
  assert.equal(localClient.status, 200);
});

test('accepts playable SGF history and rejects ko and superko recaptures before KataGo', async t => {
  const calls = [];
  const service = await fixture(t, async position => { calls.push(position); return { move: -1 }; });
  const record = parse('(;GM[1]FF[4]SZ[13]KM[6.5]PL[B]AB[bc][cb][dc][ic][hd][jd][ie][bi][ch][di]AW[cc][bd][dd][ce][hc][ib][jc][ci][bj][dj][ck];B[cd];W[id];B[cj];W[cc];B[ic];W[ci])');
  const initialBoard = Array(record.size ** 2).fill(0);
  for (const { color, move } of record.setup) initialBoard[move] = color;
  const initial = { boardSize: record.size, komi: record.komi, initialBoard, initialPlayer: record.toMove };
  const prefix = record.moves.slice(0, -1);
  assert.equal((await service.analyze({ ...initial, moves: prefix })).status, 200);
  assert.deepEqual(calls[0].moves, prefix);
  assert.deepEqual([...calls[0].initialBoard], initialBoard);
  assert.equal(calls[0].komi, 6.5);

  const ko = await service.analyze({ ...initial, moves: [prefix[0], prefix[3]] });
  assert.equal(ko.status, 400);
  assert.match((await ko.json()).error, /（ko）/);
  const superko = await service.analyze({ ...initial, moves: record.moves });
  assert.equal(superko.status, 400);
  assert.match((await superko.json()).error, /第 6 手.*superko/);
  assert.equal(calls.length, 1);
});

test('validates request limits and rejects ambiguous records', async t => {
  const service = await fixture(t, async () => assert.fail('invalid request reached KataGo'));
  for (const payload of [
    { ...empty, komi: '7.5' },
    { ...empty, komi: 6.25 },
    { ...empty, maxVisits: 20001 },
    { ...empty, maxTime: 31 },
    { ...empty, boardSize: 99 },
    { ...empty, board: Array(81).fill(1) },
    { ...empty, moves: [] },
    { boardSize: 9, initialBoard: empty.board, initialPlayer: 1, moves: [{ color: 2, move: 3 }] },
    { boardSize: 9, initialBoard: empty.board, initialPlayer: 1, moves: Array(1501).fill({ color: 1, move: -1 }) },
  ]) {
    assert.equal((await service.analyze(payload)).status, 400);
  }
  const excess = await service.analyze(empty, { body: ' '.repeat(65 * 1024) });
  assert.equal(excess.status, 413);
});

test('rejects excess work and releases the request slot after a timeout', async t => {
  let release;
  let began;
  const analyzing = new Promise(resolve => { began = resolve; });
  let callCount = 0;
  const service = await fixture(t, () => {
    if (callCount++ > 0) return Promise.resolve({ move: -1 });
    began();
    return new Promise((_, reject) => {
      release = () => reject(Object.assign(new Error('private engine output'), { code: 'KATAGO_TIMEOUT' }));
    });
  }, { maxConcurrent: 1 });
  const first = service.analyze();
  await analyzing;
  try {
    const busy = await service.analyze();
    assert.equal(busy.status, 429);
    assert.equal(busy.headers.get('retry-after'), '1');
  } finally {
    release();
  }
  const timedOut = await first;
  assert.equal(timedOut.status, 504);
  assert.doesNotMatch(await timedOut.text(), /private engine output/);
  assert.equal((await service.analyze()).status, 200);
});

test('times out a slow upload before the engine starts', async t => {
  const service = await fixture(t, async () => assert.fail('incomplete request reached KataGo'), { bodyTimeoutMs: 50 });
  const status = await new Promise((resolve, reject) => {
    const request = http.request(service.address + '/analyze', {
      method: 'POST', headers: { ...headers, 'content-length': '8' },
    }, response => {
      response.resume();
      resolve(response.statusCode);
    });
    request.on('error', reject);
    request.write('{');
  });
  assert.equal(status, 408);
});
