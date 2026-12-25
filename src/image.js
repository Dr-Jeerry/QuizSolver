'use strict';
/**
 * 极简 PNG 解码 + 图像处理（纯 Node，无依赖）。
 *
 * 为什么需要它：视觉模型能认出「这是第几个选项、文字是什么」，但它给的
 * 坐标是估计值，实测会系统性偏移 200px 以上。MAA 的做法是模板匹配——
 * 坐标必须由像素算出来，不能靠模型猜。
 *
 * 这里实现 PNG 解码（IHDR + IDAT + 反 filter），以及找圆形单选框、
 * 找矩形色块按钮所需的连通域分析。
 */

const zlib = require('zlib');

/** 解码 PNG → {width, height, data: RGBA Buffer} */
function decodePNG(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('不是 PNG');
  let off = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 6;
  let interlace = 0;
  const idat = [];

  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.slice(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') break;
    off += 12 + len;
  }

  if (bitDepth !== 8) throw new Error(`暂不支持 bitDepth=${bitDepth}`);
  if (interlace !== 0) throw new Error('暂不支持隔行扫描 PNG');

  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels) throw new Error(`不支持 colorType=${colorType}`);

  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = Buffer.alloc(width * height * 4);

  let prev = Buffer.alloc(stride);
  let pos = 0;

  for (let y = 0; y < height; y++) {
    const filter = raw[pos++];
    const line = raw.slice(pos, pos + stride);
    pos += stride;
    const cur = Buffer.alloc(stride);

    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? cur[i - channels] : 0;
      const b = prev[i];
      const c = i >= channels ? prev[i - channels] : 0;
      let v = line[i];
      switch (filter) {
        case 0: break;
        case 1: v = (v + a) & 0xff; break;
        case 2: v = (v + b) & 0xff; break;
        case 3: v = (v + ((a + b) >> 1)) & 0xff; break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          v = (v + pr) & 0xff;
          break;
        }
        default: throw new Error(`未知 filter=${filter}`);
      }
      cur[i] = v;
    }

    for (let x = 0; x < width; x++) {
      const s = x * channels;
      const d = (y * width + x) * 4;
      if (channels === 1) {
        out[d] = out[d + 1] = out[d + 2] = cur[s];
        out[d + 3] = 255;
      } else if (channels === 2) {
        out[d] = out[d + 1] = out[d + 2] = cur[s];
        out[d + 3] = cur[s + 1];
      } else if (channels === 3) {
        out[d] = cur[s]; out[d + 1] = cur[s + 1]; out[d + 2] = cur[s + 2]; out[d + 3] = 255;
      } else {
        out[d] = cur[s]; out[d + 1] = cur[s + 1]; out[d + 2] = cur[s + 2]; out[d + 3] = cur[s + 3];
      }
    }
    prev = cur;
  }

  return { width, height, data: out };
}

/** 转灰度（0~255） */
function toGray(img) {
  const { width, height, data } = img;
  const g = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < g.length; i++, p += 4) {
    g[i] = (data[p] * 0.299 + data[p + 1] * 0.587 + data[p + 2] * 0.114) | 0;
  }
  return { width, height, data: g };
}

/** 3x3 均值模糊（降噪，避免文字笔画产生碎边缘） */
function blur3(gray) {
  const { width, height, data } = gray;
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sum = 0;
      let n = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= height) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= width) continue;
          sum += data[yy * width + xx];
          n++;
        }
      }
      out[y * width + x] = (sum / n) | 0;
    }
  }
  return { width, height, data: out };
}

/**
 * 找「单选框圆圈」。
 *
 * 单选框的特征：一个近似圆形的闭合描边，内部可能是空的或有一个实心点。
 * 做法：在灰度图上做边缘检测（Sobel 简化为梯度），二值化后做连通域，
 * 筛选「外接框接近正方形 + 填充率落在圆环区间」的连通域。
 */
function findCircles(gray, opts = {}) {
  const { width, height, data } = gray;
  const minR = opts.minR ?? 5;
  const maxR = opts.maxR ?? 22;

  // 梯度幅值
  const edge = new Uint8Array(width * height);
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      const gx = -data[i - width - 1] - 2 * data[i - 1] - data[i + width - 1]
        + data[i - width + 1] + 2 * data[i + 1] + data[i + width + 1];
      const gy = -data[i - width - 1] - 2 * data[i - width] - data[i - width + 1]
        + data[i + width - 1] + 2 * data[i + width] + data[i + width + 1];
      edge[i] = Math.min(255, Math.abs(gx) + Math.abs(gy));
    }
  }

  const thr = opts.edgeThreshold ?? 90;
  const bin = new Uint8Array(width * height);
  for (let i = 0; i < bin.length; i++) bin[i] = edge[i] > thr ? 1 : 0;

  // 连通域（4 邻域，栈式，避免递归爆栈）
  const label = new Int32Array(width * height).fill(-1);
  const boxes = [];
  const stack = new Int32Array(width * height);

  for (let start = 0; start < bin.length; start++) {
    if (!bin[start] || label[start] >= 0) continue;
    const id = boxes.length;
    let sp = 0;
    stack[sp++] = start;
    label[start] = id;
    let minX = width; let maxX = 0; let minY = height; let maxY = 0; let count = 0;

    while (sp > 0) {
      const p = stack[--sp];
      const x = p % width;
      const y = (p / width) | 0;
      count++;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;

      if (x > 0 && bin[p - 1] && label[p - 1] < 0) { label[p - 1] = id; stack[sp++] = p - 1; }
      if (x < width - 1 && bin[p + 1] && label[p + 1] < 0) { label[p + 1] = id; stack[sp++] = p + 1; }
      if (y > 0 && bin[p - width] && label[p - width] < 0) { label[p - width] = id; stack[sp++] = p - width; }
      if (y < height - 1 && bin[p + width] && label[p + width] < 0) { label[p + width] = id; stack[sp++] = p + width; }
    }

    const w = maxX - minX + 1;
    const h = maxY - minY + 1;
    boxes.push({ id, minX, minY, maxX, maxY, w, h, count });
  }

  const circles = [];
  for (const b of boxes) {
    const w = b.w;
    const h = b.h;
    if (w < minR * 2 || h < minR * 2 || w > maxR * 2 || h > maxR * 2) continue;
    const ratio = w / h;
    if (ratio < 0.6 || ratio > 1.65) continue;
    // 圆环的填充率：外接框内边缘像素占比，圆环约 0.15~0.6
    const fill = b.count / (w * h);
    if (fill < 0.08 || fill > 0.75) continue;
    circles.push({
      x: (b.minX + b.maxX) / 2,
      y: (b.minY + b.maxY) / 2,
      r: (w + h) / 4,
      w,
      h,
      fill,
    });
  }

  // 去重：同一个圆的内圈和外圈会被各检出一个，中心几乎重合时只留大的
  const merged = [];
  for (const c of circles.sort((a, b) => b.r - a.r)) {
    const dup = merged.find((m) => Math.hypot(m.x - c.x, m.y - c.y) < Math.max(m.r, c.r) * 1.2);
    if (!dup) merged.push(c);
  }
  return merged;
}

/**
 * 把圆圈聚成「选项组」。
 *
 * 关键观察：同一题的选项圆圈 x 坐标几乎完全相同、y 间距均匀。
 * 而文字笔画被误检出的「假圆圈」x 各不相同、间距也不规则。
 * 所以：先按 x 聚簇，再在簇内找等间距的连续段。
 */
function groupCircles(circles, opts = {}) {
  if (!circles.length) return [];
  const xTol = opts.xTol ?? 12;
  const minGap = opts.minGap ?? 30;
  const maxGap = opts.maxGap ?? 300;
  const minMembers = opts.minMembers ?? 2;

  // 1) 按 x 聚簇
  const sorted = [...circles].sort((a, b) => a.x - b.x || a.y - b.y);
  const clusters = [];
  for (const c of sorted) {
    const last = clusters[clusters.length - 1];
    if (last && Math.abs(c.x - last[0].x) <= xTol) last.push(c);
    else clusters.push([c]);
  }

  // 2) 簇内按 y 排序，找等间距的连续段
  const runs = [];
  for (const cl of clusters) {
    const col = [...cl].sort((a, b) => a.y - b.y);
    let cur = [col[0]];
    for (let i = 1; i < col.length; i++) {
      const gap = col[i].y - col[i - 1].y;
      if (gap >= minGap && gap <= maxGap) {
        // 与当前段的平均间距比较，偏差过大就断开
        if (cur.length >= 2) {
          const avg = (cur[cur.length - 1].y - cur[0].y) / (cur.length - 1);
          if (Math.abs(gap - avg) > Math.max(18, avg * 0.35)) {
            if (cur.length >= minMembers) runs.push(cur);
            cur = [col[i - 1], col[i]];
            continue;
          }
        }
        cur.push(col[i]);
      } else {
        if (cur.length >= minMembers) runs.push(cur);
        cur = [col[i]];
      }
    }
    if (cur.length >= minMembers) runs.push(cur);
  }

  // 3) 按 y 排序返回（选项组通常自上而下）
  return runs.sort((a, b) => a[0].y - b[0].y);
}

module.exports = { decodePNG, toGray, blur3, findCircles, groupCircles };
