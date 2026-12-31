'use strict';
/**
 * 读取配置：config.json（可选）+ 环境变量覆盖。
 * 环境变量优先，便于临时切换模型 / 密钥。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const CONFIG_PATH = path.join(__dirname, '..', 'config.json');
const DSH_CREDENTIALS = path.join(os.homedir(), '.dsh', '.credentials.yaml');

/**
 * 从 DeepSeek Harness 的凭据文件里取一个密钥。
 * 文件形如：
 *   refs:
 *     TONGJI_API_KEY: sk-xxx
 * 只做最小解析，不引入 YAML 依赖。
 */
function readDshCredential(name) {
  try {
    if (!fs.existsSync(DSH_CREDENTIALS)) return '';
    const lines = fs.readFileSync(DSH_CREDENTIALS, 'utf8').split(/\r?\n/);
    let inRefs = false;
    for (const line of lines) {
      if (/^refs:\s*$/.test(line)) { inRefs = true; continue; }
      if (inRefs) {
        if (/^\S/.test(line)) { inRefs = false; continue; } // 离开 refs 段
        const m = line.match(/^\s+([A-Za-z0-9_]+)\s*:\s*(.+?)\s*$/);
        if (m && m[1] === name) return m[2].replace(/^["']|["']$/g, '');
      }
    }
  } catch (_) { /* 读不到就当没配置 */ }
  return '';
}

/**
 * 密钥写法：
 *   "sk-xxx"                 直接写
 *   "dsh:TONGJI_API_KEY"     从 Harness 凭据文件读（不落盘明文）
 *   "env:TONGJI_API_KEY"     从环境变量读
 */
function resolveSecret(value) {
  const s = String(value || '').trim();
  if (!s) return '';
  let m = s.match(/^dsh:([A-Za-z0-9_]+)$/);
  if (m) return readDshCredential(m[1]);
  m = s.match(/^env:([A-Za-z0-9_]+)$/);
  if (m) return process.env[m[1]] || '';
  return s;
}

const DEFAULTS = {
  // 任意 OpenAI 兼容服务：DeepSeek / 通义千问 / 智谱 / Moonshot / OpenAI / 本地 vLLM 等
  baseURL: 'https://api.deepseek.com/v1',
  apiKey: '',
  model: 'deepseek-chat',
  // 视觉模型（识图用）。留空则回退到 model；若服务不支持图片则只会走 DOM 文本识别。
  visionModel: '',
  // 视觉模型可独立配置服务商（识图与解题分离，例如识图用通义千问 VL、解题用 DeepSeek）
  // { "baseURL": "...", "apiKey": "sk-xxx", "model": "qwen-vl-max" }
  vision: null,
  // 解题模型可独立配置（默认复用上面的 baseURL/apiKey/model）
  solver: null,
  // 低置信度复核（多模型独立作答 + 多数表决，默认关闭）
  // { "enabled": true, "threshold": 0.75, "models": ["GLM-5.4", "Kimi-K3.1-Pro", "Qwen3.8-Flash-Next"], "judge": true, "judgeModel": null }
  review: null,
  // 推理温度：选择题要稳定，默认低温
  temperature: 0.2,
  // 推理模型（DeepSeek-V4.1-Flash 等）的思考 token 也计入 max_tokens；
  // 1600 时 2 题以上就会 finish_reason=length、content 为空 → 整页答错。
  // 6000 实测 14 题（分 3 批）与单题都够用；不够时 chat() 还会自动翻倍重试。
  maxTokens: 6000,
  timeoutMs: 90000,
  // 浏览器
  headless: true,
  browserChannel: 'chrome', // chrome | msedge | ''（用 playwright 自带 chromium，需先 npx playwright install chromium）
  userDataDir: '',          // 登录态目录；留空则用临时目录（每次全新）
  attachURL: 'http://127.0.0.1:9222', // 附加模式下浏览器的调试端口
  // 监测模式：只识别推理、把答案推给用户看，绝不点击页面
  watchIntervalMs: 2500,    // 每隔多久看一眼页面
  maxWatchMs: 30 * 60 * 1000, // 单次监测最长时长（30 分钟）
  watchOnce: false,         // 识别一次就停：成功识别出一页后结束，不再继续轮询/翻页
  slowMo: 0,
  // 自动化行为
  autoClick: true,          // 识别后自动点击选项
  autoSubmit: false,        // 自动提交（默认关闭，避免误提交）
  // 逐题推进：做完当前页 → 点「下一题」→ 继续，直到没有下一题（或点了提交）
  autoAdvance: false,       // 默认关闭，需显式开启（--loop / 界面勾选）
  maxPages: 60,             // 最多翻多少页，防止死循环
  pageDelayMs: 1200,        // 每次翻页后等待渲染的时间
  // 点击方式：'dom' 读结构后点元素；'visual' 截图定位后按坐标点（MAA 式）
  clickMode: 'dom',
  // 识别方式：'auto' 截图 + 网页文本互相补全；'image' 只认截图（等同图片模式，
  // 适合 Canvas / iframe / DOM 读不到题的站点，代价是纯文本页面也走视觉模型）
  recognizeMode: 'auto',
  viewportWidth: 1280,      // 视觉模式下的视口尺寸（固定住，坐标才稳定）
  viewportHeight: 900,
  visualJitter: 6,          // 视觉点击失败时的偏移重试距离（px）
  waitAfterLoadMs: 1500,    // 页面加载后额外等待（应对异步渲染）
  maxScreenshotHeight: 6000,
  // 服务
  port: 7788,
  // 自定义提示词追加（可选）
  extraSystemPrompt: '',
  // 大题（解答题）回答风格提示词：注入到解题提示词，主动控制大题的作答风格/详略/格式
  essayPrompt: '',
  // Token 计费单价（可选）：每百万 token 的价格，用于把累计 token 折算成花费。
  // { "currency": "CNY", "models": { "deepseek-chat": { "input": 2, "output": 8 } } }
  // 不填时只统计 token，界面显示「未配置单价」。
  pricing: null,
  // 模型余额（可选）：服务商没有余额接口时手填，界面直接显示。
  // 数字（默认人民币），或 { "amount": 12.5, "currency": "CNY", "note": "月结" }
  balance: null,
};

function loadConfig() {
  let fileCfg = {};
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      fileCfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    } catch (e) {
      throw new Error('config.json 解析失败: ' + e.message);
    }
  }
  const env = process.env;
  const cfg = { ...DEFAULTS, ...fileCfg };
  if (env.QUIZ_BASE_URL) cfg.baseURL = env.QUIZ_BASE_URL;
  if (env.QUIZ_API_KEY) cfg.apiKey = env.QUIZ_API_KEY;
  if (env.QUIZ_MODEL) cfg.model = env.QUIZ_MODEL;
  if (env.QUIZ_VISION_MODEL) cfg.visionModel = env.QUIZ_VISION_MODEL;
  if (env.QUIZ_PORT) cfg.port = Number(env.QUIZ_PORT);
  if (env.QUIZ_HEADLESS != null && env.QUIZ_HEADLESS !== '') cfg.headless = env.QUIZ_HEADLESS !== '0';
  if (env.QUIZ_USER_DATA_DIR) cfg.userDataDir = env.QUIZ_USER_DATA_DIR;
  if (env.QUIZ_ATTACH_URL) cfg.attachURL = env.QUIZ_ATTACH_URL;
  if (env.QUIZ_AUTO_ADVANCE != null && env.QUIZ_AUTO_ADVANCE !== '') cfg.autoAdvance = env.QUIZ_AUTO_ADVANCE !== '0';
  if (env.QUIZ_MAX_PAGES) cfg.maxPages = Number(env.QUIZ_MAX_PAGES);
  if (env.QUIZ_CLICK_MODE) cfg.clickMode = String(env.QUIZ_CLICK_MODE).toLowerCase();
  if (env.QUIZ_RECOGNIZE_MODE) cfg.recognizeMode = String(env.QUIZ_RECOGNIZE_MODE).toLowerCase();
  if (env.QUIZ_WATCH_INTERVAL) cfg.watchIntervalMs = Number(env.QUIZ_WATCH_INTERVAL);
  if (env.QUIZ_WATCH_ONCE != null && env.QUIZ_WATCH_ONCE !== '') cfg.watchOnce = env.QUIZ_WATCH_ONCE !== '0';
  if (env.QUIZ_REVIEW != null && env.QUIZ_REVIEW !== '') {
    cfg.review = { ...(cfg.review || {}), enabled: env.QUIZ_REVIEW !== '0' };
  }
  cfg.baseURL = String(cfg.baseURL || '').replace(/\/+$/, '');
  if (cfg.vision && cfg.vision.baseURL) cfg.vision.baseURL = String(cfg.vision.baseURL).replace(/\/+$/, '');
  if (cfg.solver && cfg.solver.baseURL) cfg.solver.baseURL = String(cfg.solver.baseURL).replace(/\/+$/, '');

  // 解析密钥引用（dsh: / env: / 明文）
  cfg.apiKey = resolveSecret(cfg.apiKey);
  if (cfg.vision && cfg.vision.apiKey) cfg.vision.apiKey = resolveSecret(cfg.vision.apiKey);
  if (cfg.solver && cfg.solver.apiKey) cfg.solver.apiKey = resolveSecret(cfg.solver.apiKey);
  return cfg;
}

module.exports = { loadConfig, resolveSecret, readDshCredential, DEFAULTS, CONFIG_PATH, DSH_CREDENTIALS };
