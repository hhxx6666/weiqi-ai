'use strict';

const http = require('node:http');
const { randomBytes, timingSafeEqual } = require('node:crypto');
const go = require('./go-engine.js');
const { group } = require('./go-ending.js');
const { KataGoBridge } = require('./katago-bridge.js');

const maxBodyBytes = 64 * 1024;
const maxMoves = 1500;
const defaultOrigins = ['http://127.0.0.1:8080', 'http://localhost:8080'];
const validToken = /^[A-Za-z0-9_-]{22,128}$/;

function parseBoard(input, n) {
  if (Array.isArray(input)) {
    if (input.length === n * n && input.every(stone => stone === 0 || stone === 1 || stone === 2)) {
      return Int8Array.from(input);
    }
    throw new Error('棋盘数组须包含 ' + n * n + ' 个 0、1 或 2');
  }
  if (typeof input === 'string') {
    const rows = input.trim().split(/\r?\n/).map(row => row.trim());
    if (rows.length === n && rows.every(row => row.length === n && /^[.XOBW]+$/i.test(row))) {
      return go.fromAscii(rows.join('\n')).board;
    }
  }
  throw new Error('棋盘文本须为 ' + n + ' 行、每行 ' + n + ' 个棋盘字符');
}

function parsePosition(payload, defaultSize) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('请求须为 JSON 对象');
  const { boardSize: n = defaultSize, komi = 7.5, maxVisits = 400, maxTime = 15 } = payload;
  if (![9, 13, 19].includes(n)) throw new Error('boardSize 须为 9、13 或 19');
  if (typeof komi !== 'number' || !Number.isInteger(komi * 2) || Math.abs(komi) > 400) {
    throw new Error('komi 须为 −400 到 400 之间的整数或半整数');
  }
  if (!Number.isInteger(maxVisits) || maxVisits < 1 || maxVisits > 20000) {
    throw new Error('maxVisits 须为 1 到 20000 之间的整数');
  }
  if (!Number.isFinite(maxTime) || maxTime <= 0 || maxTime > 30) {
    throw new Error('maxTime 须大于 0 秒且不超过 30 秒');
  }

  const hasHistory = ['initialBoard', 'initialPlayer', 'moves'].some(key => Object.hasOwn(payload, key));
  if (hasHistory && ('board' in payload || 'toMove' in payload)) {
    throw new Error('起始盘面与走子记录须独立于单盘面请求');
  }
  if ('rules' in payload) throw new Error('此接口使用围棋应用的固定规则');
  const moves = hasHistory ? payload.moves : [];
  const initialPlayer = hasHistory ? payload.initialPlayer : (payload.toMove ?? go.BLACK);
  if (initialPlayer !== go.BLACK && initialPlayer !== go.WHITE) throw new Error('行棋方须为 1 或 2');
  if (!Array.isArray(moves) || moves.length > maxMoves) throw new Error('moves 须为不超过 1500 手的数组');
  const initialBoard = parseBoard(hasHistory ? payload.initialBoard : payload.board, n);

  const adjacent = go.neighbors(n);
  const checked = new Set();
  for (let index = 0; index < initialBoard.length; index++) {
    if (!initialBoard[index] || checked.has(index)) continue;
    const stones = group(initialBoard, n, index);
    if (!stones.some(stone => adjacent[stone].some(neighbor => !initialBoard[neighbor]))) {
      throw new Error('起始盘面含无气的棋块');
    }
    for (const stone of stones) checked.add(stone);
  }

  const position = go.newPosition(n, komi);
  position.board.set(initialBoard);
  position.toMove = initialPlayer;
  position.hash = go.boardHash(position.board, n, initialPlayer);
  position.history = [position.hash + '|' + initialPlayer];
  for (const [index, entry] of moves.entries()) {
    const { color, move } = entry || {};
    if (!Number.isInteger(move) || move < go.PASS || move >= n * n || color !== position.toMove) {
      throw new Error('第 ' + (index + 1) + ' 手坐标或行棋方无效');
    }
    if (position.passes >= 2) throw new Error('双方连续停一手之后无法继续分析后续落子');
    const played = go.play(position, move, color);
    if (!played.ok) throw new Error('第 ' + (index + 1) + ' 手违反对局规则（' + played.reason + '）');
  }
  return { initialBoard, initialPlayer, moves, n, komi, maxVisits, maxTime };
}

function readJson(req, bodyTimeoutMs) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    const timer = setTimeout(() => fail(408, '接收请求超时'), bodyTimeoutMs);

    function settle() {
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('close', onClose);
    }

    function fail(status, message) {
      settle();
      reject(Object.assign(new Error(message), { status }));
    }

    function onData(chunk) {
      bytes += chunk.length;
      if (bytes > maxBodyBytes) fail(413, '请求体超过 64 KiB');
      else chunks.push(chunk);
    }

    function onEnd() {
      settle();
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { fail(400, 'JSON 解析失败'); }
    }

    function onClose() { fail(400, '请求已断开'); }

    req.on('data', onData);
    req.once('end', onEnd);
    req.once('close', onClose);
  });
}

function createKataGoServer({ bridge, token, allowedOrigins = defaultOrigins, maxConcurrent = 2,
  bodyTimeoutMs = 5000, boardSize = 19 } = {}) {
  if (typeof token !== 'string' || !validToken.test(token)) {
    throw new Error('KATAGO_TOKEN 须为 22 到 128 个字母、数字、下划线或连字符');
  }
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 8) {
    throw new Error('KATAGO_MAX_CONCURRENT 须为 1 到 8 之间的整数');
  }
  if (![9, 13, 19].includes(boardSize)) throw new Error('BOARD 须为 9、13 或 19');
  const origins = new Set(allowedOrigins);
  for (const origin of origins) {
    let parsed;
    try { parsed = new URL(origin); } catch { /* Report invalid origins below. */ }
    if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || origin !== parsed.origin) {
      throw new Error('KATAGO_ORIGINS 须为逗号分隔的 HTTP(S) 来源，不含路径或通配符');
    }
  }
  const expectedAuth = Buffer.from('Bearer ' + token);
  let active = 0;
  const server = http.createServer({
    headersTimeout: 5000, requestTimeout: 10000, connectionsCheckingInterval: 1000,
  }, async (req, res) => {
    const headers = {
      'Cache-Control': 'no-store',
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      Vary: 'Origin',
    };
    req.on('error', () => { /* Socket failures close the request or response. */ });
    const send = (code, obj, extra) => {
      if (res.destroyed) return;
      res.writeHead(code, { ...headers, ...extra });
      res.end(code === 204 ? undefined : JSON.stringify(obj));
    };
    const fail = (code, error, extra = { Connection: 'close' }) => send(code, { ok: false, error }, extra);
    const port = server.address()?.port;
    const suffix = port === 80 ? '' : ':' + port;
    if (req.headers.host !== '127.0.0.1' + suffix && req.headers.host !== 'localhost' + suffix) {
      return fail(403, 'KataGo 服务仅接受本机地址');
    }

    const origin = req.headers.origin;
    if (origin !== undefined) {
      if (!origins.has(origin)) return fail(403, '此网页来源未获授权');
      headers['Access-Control-Allow-Origin'] = origin;
    }
    const health = req.url === '/health';
    const analyze = req.url === '/analyze';
    if (!health && !analyze) return fail(404, '接口不存在');
    const method = health ? 'GET' : 'POST';
    if (req.method === 'OPTIONS' && origin && req.headers['access-control-request-method'] === method) {
      return send(204, null, {
        'Access-Control-Allow-Methods': method,
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      });
    }
    if (req.method !== method) return fail(405, '请求方法不支持', { Allow: method, Connection: 'close' });
    const suppliedAuth = Buffer.from(req.headers.authorization || '');
    if (suppliedAuth.length !== expectedAuth.length || !timingSafeEqual(suppliedAuth, expectedAuth)) {
      return fail(401, 'KataGo 访问令牌缺失或错误', { 'WWW-Authenticate': 'Bearer', Connection: 'close' });
    }
    if (health) return send(200, { ok: true, engine: 'katago' });
    if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
      return fail(415, '须使用 application/json');
    }
    if (Number(req.headers['content-length']) > maxBodyBytes) return fail(413, '请求体超过 64 KiB');
    if (active >= maxConcurrent) return fail(429, 'KataGo 正忙，请稍后重试', { 'Retry-After': '1', Connection: 'close' });

    active++;
    try {
      let position;
      try {
        position = parsePosition(await readJson(req, bodyTimeoutMs), boardSize);
      } catch (error) {
        return fail(error.status ?? 400, error.message);
      }
      if (res.destroyed) return;
      const { raw, ...result } = await bridge.analyze(position);
      send(200, result);
    } catch (error) {
      if (error.code === 'KATAGO_TIMEOUT') fail(504, 'KataGo 分析超时');
      else fail(502, 'KataGo 分析失败，请检查模型和配置');
    } finally {
      active--;
    }
  });
  server.maxConnections = 32;
  server.on('close', () => bridge.close());
  return server;
}

if (require.main === module) {
  const env = process.env;
  const port = Number(env.PORT ?? 8100);
  const boardSize = Number(env.BOARD ?? 19);
  const timeoutMs = Number(env.KATAGO_TIMEOUT ?? 30000);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120000) {
    throw new Error('KATAGO_TIMEOUT 须为 1000 到 120000 毫秒之间的整数');
  }
  const bridge = new KataGoBridge({
    bin: env.KATAGO_BIN || 'katago', model: env.KATAGO_MODEL, config: env.KATAGO_CFG,
    args: env.KATAGO_ARGS ? env.KATAGO_ARGS.split(' ') : null, timeoutMs,
  });
  const token = env.KATAGO_TOKEN ?? randomBytes(24).toString('base64url');
  let server;
  try {
    server = createKataGoServer({
      bridge, token, boardSize, maxConcurrent: Number(env.KATAGO_MAX_CONCURRENT ?? 2),
      allowedOrigins: env.KATAGO_ORIGINS === undefined ? defaultOrigins : env.KATAGO_ORIGINS.split(',').map(origin => origin.trim()),
    });
  } catch (error) {
    bridge.close();
    throw error;
  }
  server.on('error', error => { bridge.close(); console.error(error.message); process.exitCode = 1; });
  server.listen(port, '127.0.0.1', () => {
    console.log('[katago-server] http://127.0.0.1:' + server.address().port);
    if (env.KATAGO_TOKEN === undefined) console.log('[katago-server] 本次启动的访问令牌 ' + token);
  });
  process.once('SIGINT', () => { bridge.close(); server.close(); });
  process.once('SIGTERM', () => { bridge.close(); server.close(); });
}

module.exports = { createKataGoServer };
