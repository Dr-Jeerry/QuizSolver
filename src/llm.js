'use strict';
const usageStore = require('./usage');
/**
 * LLM 客户端：任意 OpenAI 兼容接口（/chat/completions）。
 * 两个阶段：
 *   1) 识别阶段 —— 把题目（截图或网页文本）转成结构化 JSON
 *   2) 推理阶段 —— 纯文本模型逐题推理并给出答案
 * 也支持一步到位（vision 直接输出答案）。
 */

function joinURL(base, p) {
  return base.replace(/\/+$/, '') + '/' + p.replace(/^\/+/, '');
}

/** 判断 baseURL / apiKey 是否指向 Anthropic 风格接口（/v1/messages）。 */
function isAnthropic(baseURL, apiKey) {
  const b = String(baseURL || '').toLowerCase();
  const k = String(apiKey || '');
  return /anthropic|claude/i.test(b) || /^sk-ant-/i.test(k);
}

/** 把 OpenAI 风格的图片内容转成 Anthropic 风格（image_url → image source）。 */
function toAnthropicContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content;
  return content.map((part) => {
    if (part && part.type === 'image_url' && part.image_url && part.image_url.url) {
      const url = String(part.image_url.url);
      const m = url.match(/^data:([^;]+);base64,(.+)$/);
      if (m) return { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } };
      return { type: 'image', source: { type: 'url', url } };
    }
    return part;
  });
}

/** 题干里出现这些字样就按多选题处理 */
const MULTI_HINT = /多选|多项选择|可多选|不定项|选出所有|选出全部|不止一个|至少两项|multiple\s*choice|select\s+all/i;

/**
 * 把很长的网页文本按「题目边界」切成多段，避免单次请求被截断导致漏题。
 * 优先在行首题号（"1." / "第2、" 等）处切，保证每段尽量从一个新题目开始；
 * 没有题号边界可切时再硬切，兜底保证单段不超长。
 */
function chunkPageText(text, maxChars = 9000) {
  const s = String(text || '');
  if (s.length <= maxChars) return [s];
  const marker = /^\s*(?:第\s*)?\d{1,3}\s*[.、．)）]/;
  const chunks = [];
  let cur = '';
  for (const line of s.split('\n')) {
    if (marker.test(line) && cur && cur.length + line.length + 1 > maxChars) {
      chunks.push(cur);
      cur = '';
    }
    cur += (cur ? '\n' : '') + line;
  }
  if (cur) chunks.push(cur);
  // 硬切兜底：仍有超长段（单道超长题 / 没有题号边界的长文本）时按行重叠切，
  // 避免一道题被拦腰截断、前后两段都因「不完整」被模型丢弃（漏题的根因之一）。
  const OVERLAP = 800;
  const out = [];
  for (const c of chunks) {
    if (c.length <= maxChars) { out.push(c); continue; }
    let start = 0;
    while (start < c.length) {
      let end = Math.min(c.length, start + maxChars);
      const nl = c.lastIndexOf('\n', end - 1);
      if (nl > start) end = nl + 1; // 尽量在行尾切，别从句子中间截断
      if (c.length - end <= OVERLAP) end = c.length; // 尾部剩余不多，直接收尾，避免产生冗余小段
      out.push(c.slice(start, end));
      if (end >= c.length) break;
      const back = c.lastIndexOf('\n', end - OVERLAP);
      start = back > start ? back + 1 : end; // 回退重叠并落在行首
    }
  }
  return out;
}

/**
 * 把模型给出的答案统一成选项 label 数组（升序）。
 * 兼容："B" / "AC" / "A、C" / "A,C" / ["A","C"] / "选项A和C" / 直接回选项原文。
 */
function toLabelList(raw, options) {
  const valid = new Set(options.map((o) => String(o.label).toUpperCase()));
  const out = [];
  const push = (lab) => {
    const L = String(lab == null ? '' : lab).trim().toUpperCase();
    if (valid.has(L) && !out.includes(L)) out.push(L);
  };

  const parts = Array.isArray(raw) ? raw : [raw];
  for (const part of parts) {
    const s = String(part == null ? '' : part).trim();
    if (!s) continue;

    if (valid.has(s.toUpperCase())) { push(s); continue; }

    // 纯字母串："AC" / "A,C" / "A、C" / "（A）（C）" / "A 和 C"
    const letters = s.toUpperCase().match(/[A-H]/g) || [];
    const stripped = s.replace(/[\s,，、;；/|&+和与及（）()【】\[\].:：]/g, '');
    if (letters.length && stripped.toUpperCase() === letters.join('')) {
      letters.forEach(push);
      continue;
    }

    // "选项A和C" / "答案AC" 这类：去掉中文说明词后只剩字母
    const residue = s
      .replace(/[A-Ha-h]/g, '')
      .replace(/选项|答案|选择|应选|正确|和|与|及|都|是|为|项/g, '')
      .replace(/[\s,，、;；/|&+（）()【】\[\].:：]/g, '');
    if (letters.length && residue === '') {
      letters.forEach(push);
      continue;
    }

    // 模型直接回了选项原文：命中哪个算哪个（可能多个）
    let matched = false;
    for (const o of options) {
      const t = String(o.text || '').trim();
      if (!t) continue;
      const hit = t.length >= 2 ? s.includes(t) : s === t;
      if (hit) { push(o.label); matched = true; }
    }
    if (matched) continue;

    // 兜底：句子里出现的第一个字母
    if (letters.length) push(letters[0]);
  }
  return out.sort();
}

/**
 * 修模型偶尔吐出的畸形 JSON。
 *
 * 实测真实模型（Qwen3.8-Flash-Next）会输出
 *   "next" \t,{"text":"下一题",...}
 * ——键后面本该是冒号，却给了一个 tab 加逗号，JSON.parse 直接失败。
 * 这类畸形无法用「抠括号」解决，只能先做几处定向修补。
 */
function repairJSON(text) {
  let s = String(text);
  // 1) 去掉字符串外的裸控制字符（tab / 垂直制表 / 换页等），保留 \n \r \t 以外的一律换空格
  s = s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ' ');
  // 2) 键后面缺冒号：「"key" , {」或「"key" , [」→ 「"key" : {」
  //    合法 JSON 里不可能出现「字符串紧跟逗号再接对象」，所以这处修补是安全的。
  s = s.replace(/("(?:[^"\\]|\\.)*")\s*,\s*(?=[{[])/g, '$1:');
  // 3) 尾随逗号：{"a":1,} / [1,2,]
  s = s.replace(/,(\s*[}\]])/g, '$1');
  // 4) 全角标点（模型中文语境下偶发）
  s = s.replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/：/g, ':').replace(/，/g, ',');
  return s;
}

/** 从模型输出里抠出第一个完整 JSON 对象/数组 */
function extractJSON(text) {
  if (!text) return null;
  const s = String(text).trim();
  try { return JSON.parse(s); } catch (_) {}
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    try { return JSON.parse(fenced[1].trim()); } catch (_) {}
  }
  const fixed = repairJSON(s);
  if (fixed !== s) {
    try { return JSON.parse(fixed); } catch (_) {}
  }
  const start = s.search(/[[{]/);
  if (start < 0) return null;
  const scanned = scanJSON(s, start);
  if (scanned) return scanned;
  // 抠出来的片段仍不合法时，用修补后的文本再扫一次
  if (fixed !== s) {
    const st2 = fixed.search(/[[{]/);
    if (st2 >= 0) {
      const second = scanJSON(fixed, st2);
      if (second) return second;
    }
  }
  return null;
}

/** 从 start 处的括号起做深度扫描，返回解析结果或 null */
function scanJSON(s, start) {
  const open = s[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === open) depth++;
    else if (c === close) {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(s.slice(start, i + 1)); } catch (_) { return null; }
      }
    }
  }
  return null;
}

class LLM {
  constructor(cfg, { fetchImpl } = {}) {
    this.cfg = cfg;
    this.fetch = fetchImpl || globalThis.fetch;
    // 本实例期间每次模型响应的用量明细（供 /api/solve 等返回本次消耗）
    this.usageLog = [];
  }

  /** 本实例累计消耗（本次请求/本次监测期间用了多少 token）。 */
  _delta() {
    const d = { requests: 0, prompt: 0, completion: 0, total: 0, cached: 0, reasoning: 0, cost: 0, priced: false };
    for (const e of this.usageLog) {
      d.requests += 1;
      d.prompt += e.prompt || 0;
      d.completion += e.completion || 0;
      d.total += e.total || 0;
      d.cached += e.cached || 0;
      d.reasoning += e.reasoning || 0;
      if (e.cost != null) { d.cost += e.cost; d.priced = true; }
    }
    d.cost = Math.round(d.cost * 1e6) / 1e6;
    return d;
  }

  get enabled() {
    return !!(this.cfg.apiKey || this.cfg.solver?.apiKey || this.cfg.vision?.apiKey);
  }

  get isMock() {
    // 'mock' 是显式开关：只要任一密钥写成 mock 就走离线模拟，便于不花钱跑通流程。
    // 这样即使 config.json 里 vision 用的是真密钥，QUIZ_API_KEY=mock 也能整体降级为模拟。
    const keys = [this.cfg.apiKey, this.cfg.solver?.apiKey, this.cfg.vision?.apiKey].filter(Boolean);
    return keys.some((k) => /^mock$/i.test(String(k)));
  }

  /** 是否配置了可能支持图片的模型 */
  get hasVision() {
    const v = this.cfg.vision || {};
    if (v.model && v.apiKey) return true;
    if (this.cfg.visionModel) return true;
    const name = String(this.cfg.model || '');
    return /vl|vision|gpt-4o|gpt-4\.1|gemini|claude|qwen.*-vl|glm-4v|internvl|llava/i.test(name);
  }

  async chat(messages, opts = {}) {
    const { model, temperature, maxTokens, json = true, provider } = opts;
    if (this.isMock) return mockChat(messages);

    const p = provider || {};
    const baseURL = (p.baseURL || this.cfg.baseURL || '').replace(/\/+$/, '');
    const apiKey = p.apiKey || this.cfg.apiKey;

    if (isAnthropic(baseURL, apiKey)) {
      return this.chatAnthropic(messages, opts);
    }

    const body = {
      model: model || p.model || this.cfg.model,
      messages,
      temperature: temperature != null ? temperature : this.cfg.temperature,
      max_tokens: maxTokens || this.cfg.maxTokens,
      stream: false,
    };
    if (json) body.response_format = { type: 'json_object' };

    // 429 / 并发限制 / 5xx / 网络抖动：指数退避重试（最多 3 次）。
    // 慕课监测时模型服务偶尔返回「并发限制，请稍后再试」，以前会直接失败并
    // 把错误弹成浮层，用户看到的就是「没有识别到题目」。
    const retryable = (status, detail) =>
      status === 429 ||
      status === 503 ||
      status >= 500 ||
      /并发限制|请稍后再试|rate.?limit|too many requests|concurrent/i.test(detail || '');

    // 单次请求超时：默认用配置的 timeoutMs；复核等场景可以单独传更短的 timeoutMs，
    // 避免一个慢模型把整轮复核拖到 90 秒。
    const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : this.cfg.timeoutMs;
    let res;
    let lastErr = '';
    for (let attempt = 0; attempt < 3; attempt++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        res = await this.fetch(joinURL(baseURL, 'chat/completions'), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + apiKey,
          },
          body: JSON.stringify(body),
          signal: ctrl.signal,
        });
      } catch (e) {
        clearTimeout(timer);
        if (e.name === 'AbortError') throw new Error(`模型请求超时（${timeoutMs}ms）`);
        lastErr = e.message;
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
          continue;
        }
        throw new Error('模型请求失败: ' + e.message);
      }
      clearTimeout(timer);

      const text = await res.text();
      if (res.ok) {
        let data;
        try { data = JSON.parse(text); } catch (e) {
          throw new Error('模型返回非 JSON: ' + text.slice(0, 300));
        }
        const ue = usageStore.recordUsage({ model: body.model, kind: opts.kind || 'chat', usage: data.usage, pricing: this.cfg.pricing }); if (ue) this.usageLog.push(ue);
        const choice = data.choices?.[0];
        const content = choice?.message?.content;
        const out = typeof content === 'string' ? content : JSON.stringify(content || '');
        // 推理模型（如 DeepSeek-V4.1-Flash）的思考 token 也算进 max_tokens。
        // max_tokens 不够时 finish_reason 是 length、content 是空字符串。
        // 旧代码直接把空串返回，solveQuestions 解析不到答案就每题默认成 A —— 静默全错。
        if (choice?.finish_reason === 'length') {
          const usable = json ? extractJSON(out) != null : out.trim().length > 0;
          const curMax = Number(body.max_tokens) || 1600;
          const tried = Number(opts._truncRetry) || 0;
          if (!usable && tried < 2 && curMax < 16000) {
            // 先自动把上限翻倍重试（最多两次，封顶 16000），不用用户改配置。
            return this.chat(messages, {
              ...opts,
              maxTokens: Math.min(16000, curMax * 2),
              _truncRetry: tried + 1,
            });
          }
          if (!usable) {
            const err = new Error(
              `模型输出被截断（finish_reason=length，max_tokens=${curMax}）。推理模型的思考过程也计入 max_tokens，` +
              '请在 config.json 把 maxTokens 调大（如 6000），或减少一次发送的题数。'
            );
            err.code = 'OUTPUT_TRUNCATED';
            err.reasoning = String(choice?.message?.reasoning || '');
            throw err;
          }
        }
        return out;
      }

      let detail = text.slice(0, 500);
      try { detail = JSON.parse(text).error?.message || detail; } catch (_) {}
      if (retryable(res.status, detail) && attempt < 2) {
        await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
        continue;
      }
      // 有些服务不支持 response_format，去掉重试一次
      if (json && res.status === 400 && /response_format|json/i.test(detail)) {
        return this.chat(messages, { ...opts, json: false });
      }
      throw new Error(`模型返回 ${res.status}: ${detail}`);
    }
    throw new Error('模型请求失败: ' + (lastErr || '多次重试仍失败'));
  }

  /**
   * Anthropic 风格接口（/v1/messages）。
   * 与 OpenAI 的差异：system 是顶层字段、max_tokens 必填、没有 response_format、
   * 图片用 source（base64/url）、截断标志是 stop_reason==='max_tokens'。
   */
  async chatAnthropic(messages, opts = {}) {
    const { model, temperature, maxTokens, json = true, provider } = opts;
    const p = provider || {};
    const baseURL = (p.baseURL || this.cfg.baseURL || '').replace(/\/+$/, '');
    const apiKey = p.apiKey || this.cfg.apiKey;

    const systemMsgs = messages.filter((m) => m.role === 'system');
    const msgs = messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({ ...m, content: toAnthropicContent(m.content) }));
    const body = {
      model: model || p.model || this.cfg.model,
      messages: msgs,
      max_tokens: maxTokens || this.cfg.maxTokens,
      temperature: temperature != null ? temperature : this.cfg.temperature,
      stream: false,
    };
    if (systemMsgs.length) body.system = systemMsgs.map((m) => m.content).join('\n\n');

    const url = /\/v1$/.test(baseURL) ? joinURL(baseURL, 'messages') : joinURL(baseURL, 'v1/messages');

    const retryable = (status, detail) =>
      status === 429 ||
      status === 503 ||
      status >= 500 ||
      /rate.?limit|too many requests|overloaded|并发限制/i.test(detail || '');

    const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : this.cfg.timeoutMs;
    let res;
    let lastErr = '';
    for (let attempt = 0; attempt < 3; attempt++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        res = await this.fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify(body),
          signal: ctrl.signal,
        });
      } catch (e) {
        clearTimeout(timer);
        if (e.name === 'AbortError') throw new Error(`模型请求超时（${timeoutMs}ms）`);
        lastErr = e.message;
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
          continue;
        }
        throw new Error('模型请求失败: ' + e.message);
      }
      clearTimeout(timer);

      const text = await res.text();
      if (res.ok) {
        let data;
        try { data = JSON.parse(text); } catch (e) {
          throw new Error('模型返回非 JSON: ' + text.slice(0, 300));
        }
        const ue = usageStore.recordUsage({ model: body.model, kind: opts.kind || 'chat', usage: data.usage, pricing: this.cfg.pricing }); if (ue) this.usageLog.push(ue);
        const out = (data.content || []).map((c) => (c && c.text ? c.text : '')).join('');
        if (data.stop_reason === 'max_tokens') {
          const usable = json ? extractJSON(out) != null : out.trim().length > 0;
          const curMax = Number(body.max_tokens) || 1600;
          const tried = Number(opts._truncRetry) || 0;
          if (!usable && tried < 2 && curMax < 16000) {
            return this.chatAnthropic(messages, {
              ...opts,
              maxTokens: Math.min(16000, curMax * 2),
              _truncRetry: tried + 1,
            });
          }
          if (!usable) {
            const err = new Error(`模型输出被截断（stop_reason=max_tokens，max_tokens=${curMax}）。请调大 maxTokens。`);
            err.code = 'OUTPUT_TRUNCATED';
            throw err;
          }
        }
        return out;
      }

      let detail = text.slice(0, 500);
      try { detail = JSON.parse(text).error?.message || detail; } catch (_) {}
      if (retryable(res.status, detail) && attempt < 2) {
        await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
        continue;
      }
      throw new Error(`模型返回 ${res.status}: ${detail}`);
    }
    throw new Error('模型请求失败: ' + (lastErr || '多次重试仍失败'));
  }

  /**
   * 视觉服务的 provider（baseURL / apiKey / model）。
   * 只有填了独立密钥才认为 vision 是独立服务，否则整体回退到顶层配置。
   */
  visionProvider() {
    const vision = this.cfg.vision && this.cfg.vision.apiKey ? this.cfg.vision : {};
    return {
      baseURL: vision.baseURL || this.cfg.baseURL,
      apiKey: vision.apiKey || this.cfg.apiKey,
      model: vision.model || this.cfg.visionModel || this.cfg.model,
    };
  }

  /**
   * 通用视觉调用：给一张图 + 一段提示词，返回解析后的 JSON。
   * 视觉定位（找选项框、找按钮框）用它，和「转录题目」解耦。
   */
  async visionJSON(imageBase64, prompt, opts = {}) {
    const mime = opts.mime || 'image/png';
    const provider = this.visionProvider();
    const content = [
      { type: 'text', text: prompt },
      { type: 'image_url', image_url: { url: `data:${mime};base64,${imageBase64}` } },
    ];
    const out = await this.chat(
      [{ role: 'user', content }],
      { model: provider.model, json: true, provider, temperature: opts.temperature ?? 0, kind: 'vision' }
    );
    const first = extractJSON(out);
    if (first) return first;

    // 模型偶尔吐出的 JSON 修不回来（实测 Qwen 会插控制字符）。
    // 与其整页失败，不如带原输出再要一次纯 JSON。
    if (opts.retry === false) return null;
    const again = await this.chat(
      [
        { role: 'user', content },
        { role: 'assistant', content: String(out).slice(0, 4000) },
        {
          role: 'user',
          content: '上面的输出不是合法 JSON（可能含控制字符或多余的逗号）。'
            + '请只输出一个合法的 JSON 对象，不要任何解释、不要代码块围栏、不要注释。',
        },
      ],
      { model: provider.model, json: true, provider, temperature: 0 }
    );
    return extractJSON(again);
  }

  /** 图片 → 结构化题目（不含答案）。vision 配置独立于推理模型。 */
  async extractQuestionsFromImage(imageBase64, mime = 'image/png', hint = '') {
    const provider = this.visionProvider();
    const model = provider.model;
    const sys = [
      '你是一个精确的试卷转录器。请把图片中的选择题、填空题和解答题（大题）逐题转录为 JSON，不要作答。',
      '要求：',
      '1. 保留题干完整文字，数学公式用 LaTeX 行内写法（$...$）；',
      '2. 选项按原顺序，label 用 A/B/C/D…；若图片中是 ①②③ 或 1/2/3，请映射为 A/B/C/D；',
      '3. 若选项文字在图片里缺失但题号存在，text 留空字符串；',
      '4. 题干或选项前的“（多选）”“多选题”“可多选”“不定项”等标记必须原样保留在 stem 里，并额外输出 "multi": true；单选输出 "multi": false；',
      '5. 填空题（题干里有下划线/括号空、没有选项）输出 "type":"blank"、options 为空数组；不要臆造选项；',
      '6. 解答题/大题（计算题、证明题、简答题、论述题等：没有选项、题干里没有下划线空、要求写出解题过程或文字解答）输出 "type":"essay"、options 为空数组；',
      '7. 只输出 JSON，形如：{"questions":[{"stem":"...","type":"choice","multi":false,"options":[{"label":"A","text":"..."}]}]}；填空题形如 {"stem":"...","type":"blank","options":[]}；解答题形如 {"stem":"...","type":"essay","options":[]}；',
      '8. 图片顶部或底部被截断的题目（题干开头在画面外、或选项只露出一部分）不要转录——它会在相邻截图里完整出现；绝不臆造看不到的文字或选项。',
      '9. 只转录属于同一道题的选项；图片边缘露出的上一题/下一题的残片（例如只有几个选项、没有题干）直接忽略。',
    ].join('\n');
    const content = [
      { type: 'text', text: (hint ? hint + '\n' : '') + '请转录这张图片中的所有选择题。' },
      { type: 'image_url', image_url: { url: `data:${mime};base64,${imageBase64}` } },
    ];
    const out = await this.chat(
      [{ role: 'system', content: sys }, { role: 'user', content }],
      { model, json: true, provider, kind: 'vision' }
    );
    return normalizeQuestions(extractJSON(out));
  }

  /** 网页文本 → 结构化题目（不含答案）。长文本分片识别再合并，避免 12000 字截断漏题。 */
  async extractQuestionsFromText(pageText) {
    const sys = [
      '你是一个试卷结构化助手。输入是一段网页文本（可能含导航、广告等噪声），请提取其中的选择题、填空题和解答题（大题）。',
      '要求：',
      '1. 忽略与题目无关的内容；',
      '2. 题干保留完整，公式用 LaTeX 行内写法；',
      '3. 选项 label 统一为 A/B/C/D…；',
      '4. 多选题必须标记出来：题干含“多选/可多选/不定项/选出所有”等字样时保留原字样，并输出 "multi": true；单选输出 "multi": false；',
      '5. 填空题（题干里有下划线/括号空、没有选项）输出 "type":"blank"、options 为空数组；不要臆造选项；',
      '6. 解答题/大题（计算题、证明题、简答题、论述题等：没有选项、题干里没有下划线空、要求写出解题过程或文字解答）输出 "type":"essay"、options 为空数组；',
      '7. 只输出 JSON：{"questions":[{"stem":"...","type":"choice","multi":false,"options":[{"label":"A","text":"..."}]}]}；填空题形如 {"stem":"...","type":"blank","options":[]}；解答题形如 {"stem":"...","type":"essay","options":[]}；',
      '8. 若没有任何题目，输出 {"questions":[]}。',
      '9. 输入可能只是整段文本的一小段，不要因为某道题被截断到只剩题干或选项而臆造缺失部分；只输出完整的题目。',
    ].join('\n');
    const provider = this.cfg.solver || undefined;
    const chunks = chunkPageText(pageText);
    const all = [];
    for (const chunk of chunks) {
      const out = await this.chat(
        [
          { role: 'system', content: sys },
          { role: 'user', content: '网页文本如下：\n\n' + chunk },
        ],
        { json: true, provider, kind: 'extract' }
      );
      all.push(...normalizeQuestions(extractJSON(out)));
    }
    return all;
  }

  /** 文本题目 → 答案 + 推理。分片 + 有限并发求解，避免单次塞太多题导致输出截断。 */
  async solveQuestions(questions, opts = {}) {
    const SOLVE_BATCH = 5; // 每片最多几道题：推理模型逐题写 reasoning，太多会超 maxTokens 被截断
    const SOLVE_CONCURRENCY = 2; // 同时跑几片：太多会打满模型服务触发 429

    const sys = [
      '你是一位严谨的解题专家，需要解答选择题（含单选与多选）、填空题与解答题（大题）。',
      '对每一题：先在心里逐步推理（可写要点），再给出答案。',
      '输出 JSON：{"answers":[{"index":1,"answer":"B","reasoning":"简明推理过程（2-5 句）","confidence":0.0-1.0}]}',
      'index 与输入题号一一对应。',
      '【关键】answer 字段的格式取决于题型：',
      '  · 单选题（multi=false）：answer 是一个大写字母，例如 "B"；',
      '  · 多选题（multi=true）：answer 必须是所有正确选项的字母连写，按字母升序，例如 "AC" 或 "ABD"。',
      '    绝不能只写第一个正确选项，也不要加逗号、顿号、空格或"和"字。',
      '多选题即使只有两个正确答案也要全部列出；把所有正确项都选上才算答对。',
      '  · 填空题（type="blank"）：answer 只填**最终答案**（数值或结论），不要写推导式子、表达式或计算过程；多个空用顿号或分号隔开，例如 "5" 或 "牛顿；kg"。',
      '    除非题目明确要求「写出表达式/式子/计算过程」，否则一律只给结果。',
      '    数值题未说明保留位数时，默认保留两位小数（如 0.33、2.50、-1.20），不要保留过多小数位。',
      '  · 解答题（type="essay"）：answer 是**完整的解题过程 + 最终答案**。分步骤写、步骤之间用换行分隔；可包含已知条件、公式、代入计算、结论；数学公式用 LaTeX（$...$）。不要只给最终答案，也不要只给空泛思路。',
      '【数学题（尤其线性代数）的解题要求】',
      '· 涉及矩阵、向量、方程组时，先在推理里把具体数值算出来，再对照选项，不要凭印象选。',
      '· 常用判据：Ax=β 有解 ⟺ β 可由 A 的列向量组线性表示；向量组线性相关 ⟺ 存在不全为零的系数使其线性组合为零（n 维空间里 n+1 个向量必相关，含零向量的向量组必相关）；两个向量组等价 ⟺ 能互相线性表示（同空间内秩相等）。',
      '· 算出结果后代回原式/定义验证一遍，确认与所选选项完全一致。',
      '· 若题干或选项疑似识别错误，按最合理的理解作答，并在 reasoning 里说明。',
      '若无法确定，取最可能的选项并把 confidence 调低。',
      '【confidence 标定】请按真实把握打分，不要习惯性写 1.0：确定无误且已验算/查证 → 0.95-1.0；基本确定但有轻微不确定（如记忆中的知识点、题干有歧义）→ 0.6-0.85；在两个选项间犹豫 → 0.3-0.6；不确定或纯猜测 → ≤0.3。',
      this.cfg.extraSystemPrompt || '',
      this.cfg.essayPrompt ? ('【大题（解答题）回答风格要求（请严格遵守）】' + this.cfg.essayPrompt) : '',
    ].join('\n');

    const provider = this.cfg.solver || undefined;

    // 分片：每片一道次请求，片间并发，片内题号连续
    const batches = [];
    for (let i = 0; i < questions.length; i += SOLVE_BATCH) {
      batches.push({ start: i, qs: questions.slice(i, i + SOLVE_BATCH) });
    }

    const solveBatch = async ({ start, qs }) => {
      const payload = qs.map((q, i) => {
        const blank = q.type === 'blank';
        const essay = q.type === 'essay';
        return {
          index: start + i + 1,
          stem: q.stem,
          type: blank ? 'blank' : essay ? 'essay' : q.multi ? 'multi' : 'single',
          options: (blank || essay) ? undefined : q.options.map((o) => `${o.label}. ${o.text}`),
        };
      });
      const out = await this.chat(
        [{ role: 'system', content: sys }, { role: 'user', content: '题目：\n' + JSON.stringify(payload, null, 2) }],
        { json: true, provider, kind: 'solve' }
      );
      const parsed = extractJSON(out) || {};
      let answers = Array.isArray(parsed.answers) ? parsed.answers : [];

      // 找出本片里没给出有效答案的题（缺 index / answer 为空 / 字母不在选项里），
      // 单独补问一次；仍没有就留空，绝不猜 A。
      const missing = qs
        .map((q, i) => ({ q, i }))
        .filter(({ q, i }) => {
          const a = answers.find((x) => Number(x.index) === start + i + 1) || answers[i] || {};
          if (q.type === 'blank' || q.type === 'essay') return !String(a.answer == null ? '' : a.answer).trim();
          return !toLabelList(a.answer, q.options).length;
        });
      if (missing.length && missing.length < qs.length) {
        try {
          const retryPayload = missing.map(({ q, i }) => ({
            index: start + i + 1,
            stem: q.stem,
            type: q.type === 'blank' ? 'blank' : q.type === 'essay' ? 'essay' : q.multi ? 'multi' : 'single',
            options: (q.type === 'blank' || q.type === 'essay') ? undefined : q.options.map((o) => `${o.label}. ${o.text}`),
          }));
          const out2 = await this.chat(
            [
              { role: 'system', content: sys },
              { role: 'user', content: '题目：\n' + JSON.stringify(retryPayload, null, 2) },
            ],
            { json: true, provider, kind: 'solve' }
          );
          const p2 = extractJSON(out2) || {};
          const a2 = Array.isArray(p2.answers) ? p2.answers : [];
          answers = answers.filter((x) => !missing.some(({ i }) => Number(x.index) === start + i + 1));
          answers.push(...a2);
        } catch (_) { /* 补问失败就留空，下面统一处理 */ }
      }

      return qs.map((q, i) => {
        const a = answers.find((x) => Number(x.index) === start + i + 1) || answers[i] || {};
        if (q.type === 'blank' || q.type === 'essay') {
          const txt = String(a.answer == null ? '' : a.answer).trim();
          return {
            ...q,
            answer: txt,
            answerText: txt,
            reasoning: txt ? String(a.reasoning || '').trim() : '模型未返回有效答案',
            confidence: txt ? Math.max(0, Math.min(1, Number(a.confidence) || 0.6)) : 0,
          };
        }
        let labels = toLabelList(a.answer, q.options);
        // 多选题至少要能选两个；若模型只给了一个，保持原样（可能是确实只有一个正确项）
        if (!q.multi && labels.length > 1) labels = [labels[0]];
        const answer = labels.join('');
        return {
          ...q,
          answer,
          answerText: labels.map((L) => q.options.find((o) => o.label === L)?.text || '').filter(Boolean).join(' / '),
          reasoning: labels.length
            ? String(a.reasoning || '').trim()
            : '模型未返回有效答案（不会自动点选，请重试或换更强的模型）。',
          confidence: labels.length ? Math.max(0, Math.min(1, Number(a.confidence) || 0.6)) : 0,
        };
      });
    };

    // 有限并发跑各片，结果按原顺序拼接
    const results = new Array(batches.length);
    let next = 0;
    const worker = async () => {
      while (true) {
        const k = next++;
        if (k >= batches.length) return;
        results[k] = await solveBatch(batches[k]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(SOLVE_CONCURRENCY, batches.length || 1) }, () => worker()));

    const solved = results.flat();
    // 低置信度复核：默认关闭；开启后把 confidence 低于阈值的题交给多个模型独立重答，
    // 按多数一致修改答案 / 提升置信度。复核失败不影响已得到的主答案。
    if (this.cfg.review && this.cfg.review.enabled && !this.isMock) {
      try {
        return await this.reviewQuestions(solved, opts);
      } catch (e) {
        opts.onEvent?.({ stage: 'warn', message: '复核失败（已保留原答案）：' + e.message });
        return solved;
      }
    }
    return solved;
  }

  /** 复核用的 provider：字符串 = 模型名（复用 solver 配置），对象可独立指定 baseURL/apiKey/model */
  reviewProvider(entry) {
    const base = this.cfg.solver || {};
    const o = typeof entry === 'string' ? { model: entry } : (entry || {});
    return {
      baseURL: o.baseURL || base.baseURL || this.cfg.baseURL,
      apiKey: o.apiKey || base.apiKey || this.cfg.apiKey,
      model: o.model || base.model || this.cfg.model,
    };
  }

  /**
   * 低置信度复核（多模型独立作答 + 多数表决）。
   *
   * - 只处理 confidence < review.threshold（或没有答案）的题，默认跳过解答题（essay）；
   * - 每个复核模型独立作答，不把主答案给它看，避免被锚定；与主模型同名/重复的条目不重复计票；
   * - 主模型答案 + 各复核模型答案一起投票：
   *     · 严格多数（> total/2）→ 采用多数答案；
   *     · 没有严格多数 → 让裁判模型裁决（默认第一个复核模型，避免主模型自判）；
   *     · 裁判失败 → 保留主答案（若并列）或置信度最高的候选，并把置信度降到 ≤0.5；
   * - 单次复核调用有独立超时 review.timeoutMs（默认 45s），慢模型不会拖垮整轮；
   * - 早停：某题得票已超过「可能总票数」的一半时，不再等剩余慢模型（结果已锁定）。
   * - 结果写到 q.review（changed / consensus / viaJudge / agree / total / votes / skipped / 原答案）。
   */
  async reviewQuestions(questions, opts = {}) {
    const cfg = this.cfg.review || {};
    const onEvent = opts.onEvent;
    if (!cfg.enabled) return questions;

    const primaryName = (this.cfg.solver && this.cfg.solver.model) || this.cfg.model || '主模型';
    // 复核模型去重：同一个模型（尤其是和主模型同名）不能算两票。
    const seenModels = new Set([primaryName]);
    const models = [];
    for (const entry of (Array.isArray(cfg.models) ? cfg.models : [])) {
      if (!entry) continue;
      const name = typeof entry === 'string' ? entry : String(entry.model || '');
      if (!name || seenModels.has(name)) continue;
      seenModels.add(name);
      models.push(entry);
    }
    if (!models.length) return questions;

    const threshold = Number.isFinite(Number(cfg.threshold)) ? Number(cfg.threshold) : 0.75;
    const maxQ = Math.max(1, Number(cfg.maxQuestions) || 20);
    const includeEssay = !!cfg.includeEssay;
    const timeoutMs = Number(cfg.timeoutMs) > 0 ? Number(cfg.timeoutMs) : 45000;
    const candidates = questions.filter(
      (q) => (includeEssay || q.type !== 'essay') && (!q.answer || Number(q.confidence || 0) < threshold)
    );
    if (!candidates.length) return questions;
    const picked = candidates.slice(0, maxQ);

    onEvent?.({
      stage: 'solve',
      message: `复核 ${picked.length} 道低置信度题（${models.length} 个模型独立作答）…`,
      progress: 0.68,
    });

    const normKey = (q, raw) => {
      if (q.type === 'blank' || q.type === 'essay') {
        return String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim().toLowerCase();
      }
      let labels = toLabelList(raw, q.options || []);
      if (!q.multi && labels.length > 1) labels = [labels[0]];
      return labels.join('');
    };
    const displayOf = (q, raw) => {
      if (q.type === 'blank' || q.type === 'essay') return String(raw == null ? '' : raw).trim();
      let labels = toLabelList(raw, q.options || []);
      if (!q.multi && labels.length > 1) labels = [labels[0]];
      return labels.join('');
    };

    const sys = [
      '你是一位独立的复核老师。请独立解答每道题，不要参考任何已有答案（也不会给你）。',
      '先自己完整推导一遍再给答案；重点检查题干里的否定词、单位、边界条件，以及多选题是否漏选。',
      '输出 JSON：{"answers":[{"index":1,"answer":"B","reasoning":"简明推理过程（2-5 句）","confidence":0.0-1.0}]}',
      'index 与输入题号一一对应。',
      '单选题（type="single"）：answer 是一个大写字母，例如 "B"；',
      '多选题（type="multi"）：answer 是所有正确选项的字母连写，按字母升序，例如 "AC" 或 "ABD"，不要加分隔符；',
      '填空题（type="blank"）：answer 只填最终答案（数值或结论），不要写推导过程；',
      '解答题（type="essay"）：answer 是完整的解题过程 + 最终答案。',
      '若无法确定，取最可能的答案并把 confidence 调低。',
      this.cfg.extraSystemPrompt || '',
    ].join('\n');

    const payloadOf = (q, index) => ({
      index,
      stem: q.stem,
      type: q.type === 'blank' ? 'blank' : q.type === 'essay' ? 'essay' : q.multi ? 'multi' : 'single',
      options: (q.type === 'blank' || q.type === 'essay')
        ? undefined
        : (q.options || []).map((o) => `${o.label}. ${o.text}`),
    });

    // 每个模型按 5 题一批独立作答；模型之间并发，模型内部最多 2 批并发，避免打满限流。
    const BATCH = 5;
    const BATCH_CONCURRENCY = 2;
    const callModel = async (entry) => {
      const provider = this.reviewProvider(entry);
      const map = new Map(); // picked 下标 → 原始 answer 对象
      const starts = [];
      for (let i = 0; i < picked.length; i += BATCH) starts.push(i);
      let next = 0;
      const worker = async () => {
        while (true) {
          const k = next++;
          if (k >= starts.length) return;
          const start = starts[k];
          const batch = picked.slice(start, start + BATCH);
          const payload = batch.map((q, j) => payloadOf(q, start + j + 1));
          const txt = await this.chat(
            [{ role: 'system', content: sys }, { role: 'user', content: '题目：\n' + JSON.stringify(payload, null, 2) }],
            { json: true, provider, temperature: cfg.temperature != null ? cfg.temperature : 0.3, timeoutMs, kind: 'review' }
          );
          const parsed = extractJSON(txt) || {};
          const arr = Array.isArray(parsed.answers) ? parsed.answers : [];
          batch.forEach((q, j) => {
            const idx = start + j + 1;
            const a = arr.find((x) => Number(x.index) === idx) || arr[j] || {};
            map.set(start + j, a);
          });
        }
      };
      await Promise.all(Array.from({ length: Math.min(BATCH_CONCURRENCY, starts.length || 1) }, () => worker()));
      return map;
    };

    const perQ = picked.map(() => ({ votes: [], errors: [] }));
    const nameOf = (entry, i) => (typeof entry === 'string' ? entry : (entry.model || `reviewer-${i + 1}`));
    const pending = models.map((m, mi) => {
      const name = nameOf(m, mi);
      return callModel(m).then(
        (map) => ({ name, ok: true, map }),
        (reason) => ({ name, ok: false, reason })
      );
    });
    pending.forEach((p, i) => { p.__name = nameOf(models[i], i); });
    const applyResult = (r) => {
      if (!r.ok) {
        perQ.forEach((p) => p.errors.push(`${r.name}: ${String(r.reason?.message || r.reason).slice(0, 160)}`));
        return;
      }
      perQ.forEach((p, qi) => {
        const a = r.map.get(qi) || {};
        const raw = String(a.answer == null ? '' : a.answer).trim();
        if (!raw) {
          p.errors.push(`${r.name}: 未返回有效答案`);
          return;
        }
        p.votes.push({
          model: r.name,
          raw,
          confidence: Math.max(0, Math.min(1, Number(a.confidence) || 0.6)),
          reasoning: String(a.reasoning || '').trim(),
        });
      });
    };

    // 早停判定：某题「已到票数」是否已经超过「可能的总票数」的一半。
    // 超过后剩余模型无论怎么投都改变不了赢家，不必再等（慢模型常要 20-40 秒）。
    const locked = () =>
      picked.every((q, qi) => {
        const bucket = perQ[qi];
        const total = (q.answer ? 1 : 0) + bucket.votes.length + remaining.length;
        if (!total) return true;
        const counts = new Map();
        if (q.answer) counts.set(normKey(q, q.answer), 1);
        for (const v of bucket.votes) {
          const k = normKey(q, v.raw);
          if (k) counts.set(k, (counts.get(k) || 0) + 1);
        }
        return Math.max(0, ...counts.values()) > total / 2;
      });

    let remaining = pending.slice();
    let skipped = [];
    while (remaining.length) {
      const winner = await Promise.race(remaining.map((p) => p.then((x) => ({ x, p }))));
      remaining = remaining.filter((p) => p !== winner.p);
      applyResult(winner.x);
      if (!remaining.length) break;
      if (!locked()) continue;
      // 已锁定（某题领先票数超过可能总票数的一半）：再给一个很短的宽限期，
      // 让几乎同时返回的快模型也计票（避免白白丢掉投票明细/错误），但不无限等慢模型。
      const deadline = Date.now() + 350;
      while (remaining.length) {
        const left = deadline - Date.now();
        if (left <= 0) break;
        const g = await Promise.race([
          Promise.race(remaining.map((p) => p.then((x) => ({ x, p })))),
          new Promise((r) => setTimeout(() => r(null), left)),
        ]);
        if (!g) break;
        remaining = remaining.filter((p) => p !== g.p);
        applyResult(g.x);
        if (!locked()) break;
      }
      if (remaining.length && locked()) {
        skipped = remaining.map((p) => p.__name || '');
        break;
      }
    }

    const primaryKeyOf = (q) => normKey(q, q.answer);

    // 裁决：只在没有严格多数时调用一次。默认交给第一个复核模型（而不是出主答案的主模型），
    // 避免「自己出题自己判」；输入是各候选答案以及每个模型各自的理由，供裁判重新独立推导。
    const judge = async (q, votes, distinctKeys) => {
      const cands = distinctKeys.map((k) => {
        const vs = votes.filter((x) => x.key === k);
        const top = vs.find((x) => x.primary) || vs[0];
        return {
          answer: top.display,
          reasoning: top.reasoning || '',
          confidence: top.confidence,
          model: top.model,
          votes: vs.map((x) => ({ model: x.model, reasoning: x.reasoning || '', confidence: x.confidence })),
        };
      });
      const sysJ = [
        '你是裁决老师。同一道题有几个模型的独立答案，它们可能不一致。',
        '不要只数票数：请重新独立推导，逐一比较每个候选的推理是否成立，再判断最可能的正确答案。',
        '输出 JSON：{"answers":[{"index":1,"answer":"B","reasoning":"简短说明为什么选它"}]}',
        '单选题 answer 是一个大写字母；多选题是所有正确选项字母升序连写（如 AC）；填空题只填最终答案。',
      ].join('\n');
      const payload = [{
        index: 1,
        stem: q.stem,
        type: q.type === 'blank' ? 'blank' : q.type === 'essay' ? 'essay' : q.multi ? 'multi' : 'single',
        options: (q.type === 'blank' || q.type === 'essay')
          ? undefined
          : (q.options || []).map((o) => `${o.label}. ${o.text}`),
        candidates: cands,
      }];
      const judgeEntry = cfg.judgeModel != null ? cfg.judgeModel : models[0];
      const txt = await this.chat(
        [{ role: 'system', content: sysJ }, { role: 'user', content: JSON.stringify(payload, null, 2) }],
        { json: true, provider: this.reviewProvider(judgeEntry), temperature: 0.2, timeoutMs, kind: 'judge' }
      );
      const parsed = extractJSON(txt) || {};
      const a = (Array.isArray(parsed.answers) ? parsed.answers[0] : null) || parsed;
      const key = normKey(q, a.answer);
      return { key, answer: String(a.answer == null ? '' : a.answer).trim(), reasoning: String(a.reasoning || '').trim() };
    };

    for (let qi = 0; qi < picked.length; qi++) {
      const q = picked[qi];
      const bucket = perQ[qi];
      const c0 = Number(q.confidence) || 0;
      const originalAnswer = q.answer;
      const primaryKey = primaryKeyOf(q);
      const votes = [];
      if (q.answer) {
        votes.push({
          model: primaryName,
          key: primaryKey,
          display: displayOf(q, q.answer),
          answer: q.answer,
          confidence: c0,
          reasoning: q.reasoning || '',
          primary: true,
        });
      }
      for (const v of bucket.votes) {
        const key = normKey(q, v.raw);
        if (!key) continue;
        votes.push({
          model: v.model,
          key,
          display: displayOf(q, v.raw),
          answer: q.type === 'blank' || q.type === 'essay' ? v.raw : key,
          confidence: v.confidence,
          reasoning: v.reasoning,
        });
      }
      if (!votes.length) continue;
      // 没有任何复核模型给出有效答案：不做表决，保留原答案与置信度（错误已记在 bucket.errors）
      if (votes.length === 1) {
        q.review = {
          changed: false,
          consensus: false,
          viaJudge: false,
          agree: 0,
          total: 1,
          originalAnswer: q.review?.originalAnswer || originalAnswer,
          originalConfidence: c0,
          votes: [{ model: primaryName, answer: q.answer, confidence: c0, primary: true }],
          errors: bucket.errors.length ? bucket.errors : undefined,
        };
        continue;
      }

      const counts = new Map();
      for (const v of votes) counts.set(v.key, (counts.get(v.key) || 0) + 1);
      const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
      const topCount = ranked[0][1];
      const total = votes.length;
      let chosenKey = ranked[0][0];
      let viaJudge = false;
      let judgeReasoning = '';
      let consensus = topCount > total / 2;

      if (!consensus) {
        if (cfg.judge !== false) {
          try {
            const j = await judge(q, votes, ranked.map((x) => x[0]));
            if (j.key && counts.has(j.key)) {
              chosenKey = j.key;
              viaJudge = true;
              judgeReasoning = j.reasoning;
            } else {
              bucket.errors.push(`裁判返回了不在候选中的答案：${String(j.answer).slice(0, 60)}`);
            }
          } catch (e) {
            bucket.errors.push(`裁判失败: ${String(e.message || e).slice(0, 160)}`);
          }
        }
        if (!viaJudge) {
          // 没有裁判 / 裁判失败：保留主答案（如果它在并列里），否则取置信度最高的候选
          if (primaryKey && counts.get(primaryKey) === topCount) chosenKey = primaryKey;
          else {
            const tie = votes.filter((v) => v.key === ranked[0][0]);
            chosenKey = tie.sort((a, b) => b.confidence - a.confidence)[0].key;
          }
        }
      }

      const agree = counts.get(chosenKey) || 0;
      const chosenVote = votes.find((v) => v.key === chosenKey);
      const changed = chosenKey !== primaryKey;
      const ratio = agree / total;

      // 置信度分级：
      //   · 全票一致且至少 3 票 → ≥0.95（证据充分）
      //   · 全票一致但只有 2 票（主模型 + 1 个复核模型，其余复核失败）→ ≥0.85（证据不足，不给 0.95）
      //   · ≥3/4 同意 → ≥0.9；简单多数 → 0.4 + 0.5×比例；裁判单独决定 → 0.6；僵持 → ≤0.5
      let newConf;
      if (viaJudge) newConf = changed ? 0.6 : Math.max(c0, 0.6);
      else if (consensus) {
        if (agree === total && total >= 3) newConf = Math.max(c0, 0.95);
        else if (agree === total) newConf = Math.max(c0, 0.85);
        else if (ratio >= 0.75) newConf = Math.max(c0, 0.9);
        else newConf = Math.max(c0, Math.min(0.9, 0.4 + 0.5 * ratio));
      } else newConf = Math.min(c0, 0.5);

      if (changed) {
        q.answer = chosenVote.answer;
        q.answerText = (q.type === 'blank' || q.type === 'essay')
          ? chosenVote.answer
          : chosenKey.split('').map((L) => (q.options || []).find((o) => o.label === L)?.text || '').filter(Boolean).join(' / ');
        q.reasoning = chosenVote.reasoning || judgeReasoning || q.reasoning;
      } else if (viaJudge && judgeReasoning) {
        q.reasoning = q.reasoning || judgeReasoning;
      }
      q.confidence = Math.max(0, Math.min(1, newConf));
      q.review = {
        changed,
        consensus,
        viaJudge,
        agree,
        total,
        originalAnswer: q.review?.originalAnswer || originalAnswer,
        originalConfidence: c0,
        votes: votes.map((v) => ({
          model: v.model,
          answer: v.display,
          confidence: v.confidence,
          primary: !!v.primary,
        })),
        skipped: skipped.length ? skipped : undefined,
        errors: bucket.errors.length ? bucket.errors : undefined,
      };
    }

    const changedCount = picked.filter((q) => q.review?.changed).length;
    const liftedCount = picked.filter(
      (q) => q.review && !q.review.changed && (Number(q.confidence) || 0) > (Number(q.review.originalConfidence) || 0)
    ).length;
    if (changedCount || liftedCount) {
      onEvent?.({
        stage: 'solve',
        message: `复核完成：${picked.length} 道题` + (changedCount ? `，改答 ${changedCount} 道` : '') + (liftedCount ? `，置信度提升 ${liftedCount} 道` : ''),
        progress: 0.78,
      });
    }

    return questions;
  }
}

/**
 * 离线 Mock：无网络 / 无密钥时也能端到端跑通，用于自测与演示。
 * 规则：识别阶段返回固定题库；推理阶段按题库里的标准答案回答。
 */
function mockChat(messages) {
  const sys = String(messages.find((m) => m.role === 'system')?.content || '');
  const user = messages.find((m) => m.role === 'user');
  const userText = typeof user?.content === 'string'
    ? user.content
    : (Array.isArray(user?.content) ? user.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n') : '');

  if (/转录|结构化助手/.test(sys)) {
    const bank = MOCK_BANK;
    const picked = /网页文本/.test(userText)
      ? bank
      : bank.slice(0, 2); // 图片只返回前两题，模拟分片识别
    return JSON.stringify({
      questions: picked.map((q) => ({ stem: q.stem, multi: !!q.multi, options: q.options })),
    });
  }

  if (/解题专家/.test(sys)) {
    let payload = [];
    try {
      const m = userText.match(/\[[\s\S]*\]/);
      payload = JSON.parse(m[0]);
    } catch (_) {}
    const answers = payload.map((p) => {
      const hit = MOCK_BANK.find((b) => b.stem.replace(/\s+/g, '') === String(p.stem || '').replace(/\s+/g, ''));
      return {
        index: p.index,
        answer: hit ? hit.answer : 'A',
        reasoning: hit ? hit.reasoning : '（离线演示）未命中题库，默认选择 A。',
        confidence: hit ? 0.93 : 0.3,
      };
    });
    return JSON.stringify({ answers });
  }

  return JSON.stringify({ questions: [] });
}

const MOCK_BANK = [
  {
    stem: '下列哪一项是 HTTP 协议默认使用的端口号？',
    options: [
      { label: 'A', text: '21' },
      { label: 'B', text: '80' },
      { label: 'C', text: '443' },
      { label: 'D', text: '3306' },
    ],
    answer: 'B',
    reasoning: 'HTTP 默认端口为 80；21 是 FTP，443 是 HTTPS，3306 是 MySQL。',
  },
  {
    stem: '若 x + 3 = 10，则 x 的值为？',
    options: [
      { label: 'A', text: '5' },
      { label: 'B', text: '6' },
      { label: 'C', text: '7' },
      { label: 'D', text: '8' },
    ],
    answer: 'C',
    reasoning: '两边同时减 3：x = 10 − 3 = 7。',
  },
  {
    stem: '光合作用主要发生在植物细胞的哪个结构中？',
    options: [
      { label: 'A', text: '线粒体' },
      { label: 'B', text: '叶绿体' },
      { label: 'C', text: '细胞核' },
      { label: 'D', text: '液泡' },
    ],
    answer: 'B',
    reasoning: '叶绿体含叶绿素，是光合作用的场所；线粒体负责呼吸作用。',
  },
];

function normalizeQuestions(obj) {
  const list = Array.isArray(obj) ? obj : (obj && obj.questions) || [];
  return list
    .map((q, qi) => {
      const stem = String(q.stem || q.question || q.title || '').trim();
      let options = Array.isArray(q.options) ? q.options : [];
      options = options.map((o, oi) => {
        if (typeof o === 'string') {
          const m = o.match(/^\s*([A-Ha-h])[.、:：)）]\s*(.*)$/);
          return m
            ? { label: m[1].toUpperCase(), text: m[2].trim() }
            : { label: String.fromCharCode(65 + oi), text: o.trim() };
        }
        const label = String(o.label || o.key || String.fromCharCode(65 + oi)).trim().toUpperCase();
        return { label: label.replace(/[^A-H]/g, '') || String.fromCharCode(65 + oi), text: String(o.text ?? o.value ?? '').trim() };
      });
      // 题型判定：blank=填空题（无选项）；essay=解答题/大题（无选项）；multi=多选
      const typeStr = String(q.type || '').toLowerCase();
      const isBlank = typeStr === 'blank' || typeStr === 'fill' || /blank|fill|填空/i.test(typeStr);
      const isEssay = typeStr === 'essay' || typeStr === 'answer' || typeStr === 'solution' || /essay|answer|solution|解答|大题|简答|计算|证明|论述|主观/i.test(typeStr);
      const multi = q.multi === true || q.type === 'multi' || /multi/i.test(typeStr) || MULTI_HINT.test(stem);
      const type = isBlank ? 'blank' : isEssay ? 'essay' : 'choice';
      const noOpts = isBlank || isEssay;
      return { index: qi + 1, stem, multi: noOpts ? false : multi, type, options: noOpts ? [] : options };
    })
    .filter((q) => q.stem && (q.options.length >= 2 || q.type === 'blank' || q.type === 'essay'));
}

module.exports = { LLM, extractJSON, repairJSON, normalizeQuestions, toLabelList, MOCK_BANK };
