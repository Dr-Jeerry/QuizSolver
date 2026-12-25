/**
 * 像素定位测试（不依赖模型，纯算法验证）。
 *
 * 视觉模式的核心是「坐标必须由像素算出来」——模型给的坐标实测偏 200px 以上。
 * 这里直接验证解码、圆圈检测、分组、按钮检测这几个环节。
 */
const path = require('path');
const { pathToFileURL } = require('url');
const { launchBrowser, closeBrowser } = require('../src/browser');
const { viewportShot } = require('../src/visual');
const { decodePNG, toGray, blur3, findCircles, groupCircles } = require('../src/image');

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { fail++; console.log(`  \x1b[31m✗\x1b[0m ${name}${extra ? '  → ' + extra : ''}`); }
}

(async () => {
  const url = pathToFileURL(path.join(__dirname, 'fixture-canvas.html')).href;
  const handle = await launchBrowser({ headless: true, browserChannel: 'chrome', waitAfterLoadMs: 300 });
  const page = await handle.context.newPage();
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(600);

  console.log('\n[像素定位测试]');

  const shot = await viewportShot(page);
  const buf = Buffer.from(shot.base64, 'base64');

  // 1) PNG 解码
  const img = decodePNG(buf);
  check('解码成功', img.width > 0 && img.height > 0, `${img.width}x${img.height}`);
  check('尺寸与截图一致', img.width === shot.imgWidth && img.height === shot.imgHeight);
  check('RGBA 数据完整', img.data.length === img.width * img.height * 4);

  // 2) 灰度
  const gray = toGray(img);
  check('灰度图尺寸正确', gray.width === img.width && gray.height === img.height);
  check('灰度值在 0~255', gray.data.every((v) => v >= 0 && v <= 255));

  // 3) 模糊
  const blurred = blur3(gray);
  check('模糊后尺寸不变', blurred.data.length === gray.data.length);

  // 4) 圆圈检测
  const circles = findCircles(blurred, { edgeThreshold: 90, minR: 8, maxR: 26 });
  check('检测到圆圈', circles.length > 0, `n=${circles.length}`);
  check('圆圈都带半径', circles.every((c) => c.r > 0));

  // 5) 分组：fixture 有 4 个选项圆圈，x 相同、y 等距
  const groups = groupCircles(circles);
  const best = groups.slice().sort((a, b) => b.length - a.length)[0];
  check('找到 4 个选项的组', best && best.length === 4, best ? `len=${best.length}` : 'none');

  if (best) {
    const xs = best.map((c) => c.x);
    check('组内 x 坐标一致', Math.max(...xs) - Math.min(...xs) < 6, `xs=${xs.map((v) => v.toFixed(0))}`);
    const gaps = [];
    for (let i = 1; i < best.length; i++) gaps.push(best[i].y - best[i - 1].y);
    check('组内 y 间距均匀', Math.max(...gaps) - Math.min(...gaps) < 6, `gaps=${gaps.map((v) => v.toFixed(0))}`);

    // fixture 里选项圆圈的真实 CSS 位置：(152, 224/255/286/317)
    // 注意不能写死 dpr：CDP 截图返回的是 CSS 像素尺寸，高 DPI 屏上 dpr=2 但图片
    // 并没有放大，所以缩放比例要用 shot.scaleX（= 图片宽 / CSS 宽）。
    const sx = shot.scaleX || shot.dpr || 1;
    const sy = shot.scaleY || shot.dpr || 1;
    const cssX = best[0].x / sx;
    const cssY = best[0].y / sy;
    check('第一个选项 x 坐标正确（152±3）', Math.abs(cssX - 152) <= 3, `x=${cssX.toFixed(1)} scaleX=${sx}`);
    check('第一个选项 y 坐标正确（224±3）', Math.abs(cssY - 224) <= 3, `y=${cssY.toFixed(1)} scaleY=${sy}`);
  }

  // 6) 圆圈去重：同一个圆的内外圈不应重复出现
  const dupes = [];
  for (let i = 0; i < circles.length; i++) {
    for (let j = i + 1; j < circles.length; j++) {
      const d = Math.hypot(circles[i].x - circles[j].x, circles[i].y - circles[j].y);
      if (d < 8) dupes.push([i, j, d]);
    }
  }
  check('没有重复圆圈', dupes.length === 0, JSON.stringify(dupes.slice(0, 3)));

  await closeBrowser(handle);

  console.log(`\n像素定位测试：\x1b[32m${pass} 通过\x1b[0m，${fail ? `\x1b[31m${fail} 失败\x1b[0m` : '0 失败'}\n`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('测试异常：', e);
  process.exit(1);
});
