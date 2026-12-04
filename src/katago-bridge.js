/*!
 * katago-bridge.js — 把 KataGo 接成"职业段位"的执子者
 * ---------------------------------------------------------------
 * 走 KataGo 官方 Analysis Engine（JSON over stdin/stdout），比 GTP 好解析、
 * 支持批量、返回胜率/目差/候选点，正好对上本项目的面板接口。
 *
 * 前提：本机装了 KataGo 二进制 + 一个权重文件。
 *   https://github.com/lightvector/KataGo/releases
 *   权重：kata1-b18c384nbt-*.bin.gz（约 100MB，CPU 也能跑，GPU 更快）
 *
 * 用法：
 *   const { KataGoBridge } = require('./katago-bridge.js');
 *   const kg = new KataGoBridge({
 *     bin: '/opt/katago/katago',
 *     model: '/opt/katago/kata1-b18c384nbt.bin.gz',
 *     config: '/opt/katago/analysis.cfg',
 *   });
 *   const res = await kg.analyze({ initialBoard, initialPlayer: 1, moves, komi: 7.5, maxVisits: 400 });
 *   // res = { move: 172, winrate: 0.53, scoreLead: 3.4, candidates: [...] }
 *   kg.close();
 */
'use strict';

const { spawn } = require('child_process');
const readline = require('readline');

const LET = 'ABCDEFGHJKLMNOPQRST';
const rules = Object.freeze({
  ko: 'SITUATIONAL', scoring: 'AREA', tax: 'NONE', suicide: false,
  hasButton: false, whiteHandicapBonus: '0', friendlyPassOk: true,
});

function gtpCoord(idx, n) {
  if (idx == null || idx < 0) return 'pass';
  const x = idx % n, y = Math.floor(idx / n);
  return LET[x] + (n - y);
}

function gtpToIdx(str, n) {
  if (!str || str.toLowerCase() === 'pass') return -1;
  const x = LET.indexOf(str[0].toUpperCase());
  const y = n - parseInt(str.slice(1), 10);
  if (x < 0 || isNaN(y)) return -1;
  return y * n + x;
}

/** 起始盘面 → KataGo 的 initialStones */
function toInitialStones(board, n) {
  const out = [];
  for (let i = 0; i < board.length; i++) {
    if (!board[i]) continue;
    out.push([board[i] === 1 ? 'B' : 'W', gtpCoord(i, n)]);
  }
  return out;
}

class KataGoBridge {
  constructor(opts) {
    opts = opts || {};
    this.bin = opts.bin || 'katago';
    this.model = opts.model;
    this.config = opts.config;
    this.timeoutMs = opts.timeoutMs || 30000;
    this.args = opts.args || null;      // 自定义参数（测试/自编译版本用）
    this.n = opts.boardSize || 19;
    this.proc = null;
    this.seq = 0;
    this.pending = new Map();
    this.closed = false;
    this.stopping = false;
    this._start();
  }

  _start() {
    if (!this.args && !this.model) throw new Error('KataGoBridge: 缺少 model 权重路径');
    const args = this.args || ['analysis', '-model', this.model];
    if (!this.args && this.config) args.push('-config', this.config);
    const proc = spawn(this.bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = proc;

    const rl = readline.createInterface({ input: proc.stdout });
    rl.on('line', (line) => {
      let msg;
      try { msg = JSON.parse(line); } catch (e) { return; }
      const slot = this.pending.get(msg.id);
      if (!slot) return;
      if (msg.error) {
        this.pending.delete(msg.id);
        slot.reject(new Error('KataGo: ' + msg.error));
        return;
      }
      if (msg.warning) {
        if (msg.field === 'rules') slot.ruleWarning = msg.warning;
        return;
      }
      if (msg.isDuringSearch) return;
      // 一个请求可能回多个 turn，这里只关心 analyzeTurns 指定的那个
      if (msg.turnNumber != null && slot.turn != null && msg.turnNumber !== slot.turn) return;
      this.pending.delete(msg.id);
      if (slot.ruleWarning) slot.reject(new Error('KataGo: ' + slot.ruleWarning));
      else if (msg.noResults) slot.reject(new Error('KataGo 未返回分析结果'));
      else slot.resolve(msg);
    });

    let stderrTail = '';
    proc.stderr.on('data', (d) => {
      stderrTail = (stderrTail + d.toString()).slice(-2000);
    });

    proc.on('error', error => this._stop(error));
    proc.stdin.on('error', error => this._stop(error));
    proc.on('close', (code) => {
      this._rejectPending(new Error('KataGo 进程退出 code=' + code + ' ' + stderrTail));
      this.proc = null;
      this.stopping = false;
    });
  }

  _rejectPending(error) {
    for (const slot of this.pending.values()) slot.reject(error);
    this.pending.clear();
  }

  _stop(error) {
    if (!this.proc || this.stopping) return;
    this.stopping = true;
    this._rejectPending(error);
    this.proc.kill('SIGKILL');
  }

  _request(payload, turn) {
    if (this.closed) return Promise.reject(new Error('KataGo 连接已关闭'));
    if (this.stopping) return Promise.reject(new Error('KataGo 进程正在停止'));
    if (!this.proc) this._start();
    const id = 'q' + (++this.seq);
    payload.id = id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const error = new Error('KataGo 超时（' + this.timeoutMs + 'ms）');
        error.code = 'KATAGO_TIMEOUT';
        this._stop(error);
      }, this.timeoutMs);
      this.pending.set(id, {
        turn,
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.proc.stdin.write(JSON.stringify(payload) + '\n');
    });
  }

  /**
   * For a static position, callers may pass `board` and `toMove` instead of setup and moves.
   * @returns {Promise<{move:number, winrate:number, scoreLead:number, candidates:Array, raw:object}>}
   */
  async analyze(p) {
    const n = p.n || this.n;
    const komi = p.komi == null ? 7.5 : p.komi;
    const initialBoard = p.initialBoard ?? p.board;
    const initialPlayer = p.initialPlayer ?? p.toMove;
    const moves = (p.moves ?? []).map(({ color, move }) => [color === 2 ? 'W' : 'B', gtpCoord(move, n)]);
    const turn = moves.length;
    const overrideSettings = { reportAnalysisWinratesAs: 'BLACK', ignorePreRootHistory: false };
    if (p.maxTime) overrideSettings.maxTime = p.maxTime;

    const payload = {
      initialStones: toInitialStones(initialBoard, n),
      initialPlayer: initialPlayer === 2 ? 'W' : 'B',
      moves,
      rules,
      komi: komi,
      boardXSize: n,
      boardYSize: n,
      analyzeTurns: [turn],
      maxVisits: p.maxVisits || 400,
      includePolicy: false,
      overrideSettings,
    };

    const msg = await this._request(payload, turn);
    const infos = (msg.moveInfos || []).slice().sort((a, b) => (a.order || 0) - (b.order || 0));
    const root = msg.rootInfo || {};
    const candidates = infos.slice(0, 8).map((m, i) => ({
      move: gtpToIdx(m.move, n),
      order: m.order == null ? i : m.order,
      visits: m.visits,
      winrate: m.winrate,          // 黑视角
      scoreLead: m.scoreLead,      // 正 = 黑领先
    }));

    const best = candidates.length ? candidates[0].move : -1;
    return {
      move: best,
      winrate: root.winrate,
      scoreLead: root.scoreLead,
      visits: root.visits,
      candidates: candidates,
      engine: 'katago',
      raw: msg,
    };
  }

  close() {
    this.closed = true;
    this._stop(new Error('KataGo 连接已关闭'));
  }
}

module.exports = { KataGoBridge, gtpCoord, gtpToIdx, toInitialStones };
