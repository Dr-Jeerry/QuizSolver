'use strict';
/**
 * Token 用量统计 + 余额查询。
 *
 * 每次模型响应都会带回 usage（prompt_tokens / completion_tokens / total_tokens，
 * Anthropic 是 input_tokens / output_tokens）。这里把每次调用的用量累加并落盘到
 * out/usage.json（按模型、按阶段、按日期），供网页界面 / 扩展 popup / 命令行显示。
 *
 * 余额：DeepSeek 官方有 GET /user/balance；其他服务（含同济网关）没有公开的
 * 余额接口，只能显示用户在 config.json 里手填的 balance。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const OUT_DIR = path.join(__dirname, '..', 'out');
const MAX_RECENT = 60;
const BALANCE_TTL = 60 * 1000;

function usageFile() {
  return process.env.QUIZ_USAGE_FILE || path.join(OUT_DIR, 'usage.json');
}

function emptyBucket() {
  return { requests: 0, prompt: 0, completion: 0, total: 0, cached: 0, reasoning: 0, cost: 0 };
}

function emptyUsage() {
  return {
    version: 1,
    since: new Date().toISOString(),
    updatedAt: '',
    totals: emptyBucket(),
    byModel: {},
    byKind: {},
    byDay: {},
    recent: [],
  };
}

function localDateKey(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 读取累计用量（文件不存在或损坏时返回空账本，不抛错）。 */
function readUsage() {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(usageFile(), 'utf8'));
  } catch (_) {
    return emptyUsage();
  }
  const base = emptyUsage();
  const out = { ...base, ...(raw && typeof raw === 'object' ? raw : {}) };
  out.totals = { ...emptyBucket(), ...(out.totals || {}) };
  out.byModel = out.byModel && typeof out.byModel === 'object' ? out.byModel : {};
  out.byKind = out.byKind && typeof out.byKind === 'object' ? out.byKind : {};
  out.byDay = out.byDay && typeof out.byDay === 'object' ? out.byDay : {};
  out.recent = Array.isArray(out.recent) ? out.recent : [];
  return out;
}

function writeUsage(u) {
  const file = usageFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(u, null, 2));
  fs.renameSync(tmp, file);
}

/**
 * 把 OpenAI 风格 / Anthropic 风格的 usage 统一成
 * { prompt, completion, total, cached, reasoning }。
 */
function normalizeUsage(u) {
  if (!u || typeof u !== 'object') return null;
  if (u.prompt_tokens != null || u.completion_tokens != null || u.total_tokens != null) {
    const prompt = Number(u.prompt_tokens) || 0;
    const completion = Number(u.completion_tokens) || 0;
    return {
      prompt,
      completion,
      total: Number(u.total_tokens) || prompt + completion,
      cached: Number(u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || Number(u.prompt_cache_hit_tokens) || 0,
      reasoning: Number(u.completion_tokens_details && u.completion_tokens_details.reasoning_tokens) || 0,
    };
  }
  if (u.input_tokens != null || u.output_tokens != null) {
    const cached = Number(u.cache_read_input_tokens) || 0;
    const prompt = (Number(u.input_tokens) || 0) + cached + (Number(u.cache_creation_input_tokens) || 0);
    const completion = Number(u.output_tokens) || 0;
    return { prompt, completion, total: prompt + completion, cached, reasoning: 0 };
  }
  return null;
}

/**
 * 单价配置：pricing = { currency: 'CNY', '*': {input, output}, '模型名': {input, output} }
 * 单位：每百万 token 的价格。没有配置或模型没配单价时返回 null（界面显示「未配置单价」）。
 */
function priceOf(pricing, model) {
  if (!pricing || typeof pricing !== 'object') return null;
  const cand = (pricing.models && pricing.models[model]) || pricing[model] || pricing.default || pricing['*'] || null;
  if (!cand || typeof cand !== 'object') return null;
  const input = Number(cand.input);
  const output = Number(cand.output);
  if (!Number.isFinite(input) && !Number.isFinite(output)) return null;
  return { input: Number.isFinite(input) ? input : 0, output: Number.isFinite(output) ? output : 0 };
}

function calcCost(pricing, model, prompt, completion) {
  const p = priceOf(pricing, model);
  if (!p) return null;
  return ((Number(prompt) || 0) * p.input + (Number(completion) || 0) * p.output) / 1e6;
}

function addToBucket(b, e) {
  b.requests += 1;
  b.prompt += e.prompt;
  b.completion += e.completion;
  b.total += e.total;
  b.cached += e.cached;
  b.reasoning += e.reasoning;
  if (e.cost != null) b.cost += e.cost;
}

/**
 * 记一次模型调用的用量。返回记下的明细。
 * @param {{model:string, kind:string, usage:object, pricing?:object}} info
 */
function recordUsage(info) {
  const usage = normalizeUsage(info && info.usage);
  if (!usage) return null;
  const model = String((info && info.model) || 'unknown');
  const kind = String((info && info.kind) || 'chat');
  const pricing = info && info.pricing;
  const cost = calcCost(pricing, model, usage.prompt, usage.completion);
  const now = new Date();
  const entry = {
    at: now.toISOString(),
    model,
    kind,
    prompt: usage.prompt,
    completion: usage.completion,
    total: usage.total,
    cached: usage.cached,
    reasoning: usage.reasoning,
    cost: cost == null ? null : Math.round(cost * 1e6) / 1e6,
  };

  const u = readUsage();
  addToBucket(u.totals, entry);
  for (const [mapKey, key] of [['byModel', model], ['byKind', kind], ['byDay', localDateKey(now)]]) {
    const map = u[mapKey];
    if (!map[key]) map[key] = emptyBucket();
    addToBucket(map[key], entry);
  }
  u.recent.unshift(entry);
  if (u.recent.length > MAX_RECENT) u.recent.length = MAX_RECENT;
  u.updatedAt = now.toISOString();
  try {
    writeUsage(u);
  } catch (_) {
    /* 统计写盘失败不影响主流程 */
  }
  return entry;
}

/** 给界面用的汇总：账本 + 今日桶 + 是否配置了单价。 */
function getUsage(pricing) {
  const u = readUsage();
  const today = localDateKey();
  const todayBucket = { ...emptyBucket(), ...(u.byDay[today] || {}) };
  // 「已配置单价」必须至少有一个实际用过的模型能匹配到价格；
  // 以前只要 pricing 对象非空就为 true，给别的模型记账后界面会显示「¥0.00」而不是「未配置单价」。
  const models = Object.keys(u.byModel || {});
  const priced = !!pricing && (models.length
    ? models.some((m) => priceOf(pricing, m) != null)
    : (!!(pricing.models && Object.keys(pricing.models).length) || !!pricing.default || !!pricing['*']));
  return {
    ...u,
    today: { date: today, ...todayBucket },
    priced,
    pricing: pricing || null,
  };
}

function resetUsage() {
  const u = emptyUsage();
  try {
    writeUsage(u);
  } catch (_) {}
  return u;
}

/* ------------------------------ 余额 ------------------------------ */

const balanceCache = new Map();

function normalizeManual(b) {
  if (b == null || b === '') return null;
  if (typeof b === 'number' && Number.isFinite(b)) return { amount: b, currency: 'CNY', note: '' };
  if (typeof b === 'object' && b && Number.isFinite(Number(b.amount))) {
    return { amount: Number(b.amount), currency: String(b.currency || 'CNY'), note: String(b.note || '') };
  }
  return null;
}

/** 收集当前配置里的服务商（按 baseURL + key 去重）。 */
function listProviders(cfg) {
  const list = [];
  const seen = new Set();
  const add = (label, baseURL, apiKey, model) => {
    const b = String(baseURL || '').replace(/\/+$/, '');
    const k = String(apiKey || '');
    if (!b || !k) return;
    const id = b + '|' + crypto.createHash('sha1').update(k).digest('hex').slice(0, 12);
    if (seen.has(id)) return;
    seen.add(id);
    list.push({ label, baseURL: b, apiKey: k, model: String(model || '') });
  };
  add('解题', (cfg.solver && cfg.solver.baseURL) || cfg.baseURL, (cfg.solver && cfg.solver.apiKey) || cfg.apiKey, (cfg.solver && cfg.solver.model) || cfg.model);
  if (cfg.vision && cfg.vision.apiKey) add('识图', cfg.vision.baseURL || cfg.baseURL, cfg.vision.apiKey, cfg.vision.model || cfg.visionModel || cfg.model);
  return list;
}

/**
 * 查一个服务商的余额。
 * DeepSeek 官方：GET {root}/user/balance → { is_available, balance_infos: [...] }
 * 其他服务通常 404 / 401 → 返回 supported:false（界面提示改用手填余额）。
 */
async function queryBalance(baseURL, apiKey, timeoutMs = 6000) {
  if (!baseURL || !apiKey || /^mock$/i.test(apiKey)) return { supported: false, error: '未配置密钥' };
  const root = String(baseURL).replace(/\/+$/, '').replace(/\/v1$/i, '');
  const url = root + '/user/balance';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { Authorization: 'Bearer ' + apiKey, Accept: 'application/json' },
      signal: ctrl.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      if (res.status === 404 || res.status === 405) return { supported: false, error: '该服务没有公开的余额查询接口' };
      if (res.status === 401 || res.status === 403) return { supported: false, error: `该服务的密钥无权查询余额（HTTP ${res.status}）` };
      return { supported: false, error: '余额查询失败：HTTP ' + res.status };
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch (_) {
      return { supported: false, error: '余额接口返回的不是 JSON（可能不是余额接口）' };
    }
    if (Array.isArray(data.balance_infos) && data.balance_infos.length) {
      const infos = data.balance_infos.map((b) => ({
        currency: String(b.currency || ''),
        total: Number(b.total_balance) || 0,
        granted: Number(b.granted_balance) || 0,
        toppedUp: Number(b.topped_up_balance) || 0,
      }));
      const first = infos.find((x) => x.currency === 'CNY') || infos[0];
      return {
        supported: true,
        available: data.is_available !== false,
        currency: first.currency,
        total: first.total,
        granted: first.granted,
        toppedUp: first.toppedUp,
        infos,
      };
    }
    if (data.data && data.data.total_credits != null) {
      const total = Number(data.data.total_credits) || 0;
      const used = Number(data.data.total_usage) || 0;
      return { supported: true, available: true, currency: 'USD', total: total - used, granted: 0, toppedUp: total, infos: [] };
    }
    return { supported: false, error: '返回格式不是已知的余额格式' };
  } catch (e) {
    if (e && e.name === 'AbortError') return { supported: false, error: '余额查询超时' };
    return { supported: false, error: '余额查询失败：' + (e && e.message ? e.message : e) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 查所有服务商的余额（带 60 秒缓存）。
 * @param {object} cfg
 * @param {{refresh?:boolean, timeoutMs?:number}} opts
 */
async function getBalance(cfg, opts = {}) {
  const refresh = !!opts.refresh;
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 6000;
  const providers = listProviders(cfg || {});
  const results = await Promise.all(
    providers.map(async (p) => {
      const id = p.baseURL + '|' + crypto.createHash('sha1').update(p.apiKey).digest('hex').slice(0, 12);
      const hit = balanceCache.get(id);
      if (hit && !refresh && Date.now() - hit.at < BALANCE_TTL) {
        return { label: p.label, baseURL: p.baseURL, model: p.model, ...hit.value, cached: true };
      }
      const value = await queryBalance(p.baseURL, p.apiKey, timeoutMs);
      balanceCache.set(id, { at: Date.now(), value });
      return { label: p.label, baseURL: p.baseURL, model: p.model, ...value, cached: false };
    })
  );
  return { ok: true, manual: normalizeManual(cfg && cfg.balance), providers: results, updatedAt: Date.now() };
}

function clearBalanceCache() {
  balanceCache.clear();
}

module.exports = {
  normalizeUsage,
  priceOf,
  calcCost,
  recordUsage,
  readUsage,
  getUsage,
  resetUsage,
  normalizeManual,
  queryBalance,
  getBalance,
  clearBalanceCache,
  localDateKey,
  usageFile,
};
