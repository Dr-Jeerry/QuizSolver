# QuizSolver

> **版本规则**：当前版本 **2.2.4**。之后每次改动版本号 +0.1（如 2.2.4 → 2.2.5），除非明确要求大版本更新；版本号需同步改 `package.json`、`extension/manifest.json`、`extension/background.js` 的 `BUILD_VERSION`，并在下方「版本更新日志」补一条对应条目。

输入一个**网址**、**已打开的网页**或**题目图片**，自动识别其中的选择题、推理出答案，并可直接在网页上点选选项。

- **已打开的网页**（推荐）：直接读取你当前浏览器里的标签页，不用重新登录、不用重新打开
- **网址模式**：用本机 Chrome 打开页面 → 整页截图（长页自动分段）→ 视觉模型识图 → 推理作答 → 自动点选
- **图片模式**：上传/拖拽题目截图 → 识别 → 推理 → 输出答案与解析
- **双重保险**：识图之外还会解析网页文本，两者交叉校验，识图漏题时自动用文本补全
- **识图与解题可分离**：`vision` 用一个支持图片的模型，`solver` 用一个擅长推理的模型

> 给 AI Agent 用的操作手册在 [AI_GUIDE.md](AI_GUIDE.md)（速查表、全部 CLI 参数 / HTTP 路由 / JSON 字段、排错表）。人看本文档就够了。

## 版本更新日志

### v2.2.4（2026.12.25）
- 修复好课平台**大题「不填入」**：该站大题用 Vditor 富文本编辑器（内容存在 JS 实例里，不认 `innerHTML` + 合成 `input`）。`fillTextInput` 的 contenteditable 分支改用 `document.execCommand('insertText')` 走原生输入管线，Vditor 能正确同步。
- 修复好课平台**「不翻页」**：该站没有「下一题」按钮，翻页靠右侧答题卡题号方块。新增 `findAnswerSheetNext()`（`.answer-sheet-item` 定位当前题 → 点下一题号），接入点击翻页与 CDP 真实鼠标两条路径。

### v2.2.3（2026.12.25）
- 修复逐题作答**「一次跳两题」**：单选选中后部分平台会自动翻页，扩展再手动点「下一题」就跳两题。新增 `questionSignature()`（剔除作答区后计算页面指纹）检测「平台已自动翻页」，命中即跳过手动翻页；同时去掉自绘选项点选里多余的 `el.click()`（`fireSequence` 已派发过 click，补一次等于连点）。

### v2.2.2（2026.12.25）
- 修复好课平台（Vue3 + Element Plus）**自绘选项点选失败**：选项是纯 `div`（无原生 `radio`/`checkbox`），原逻辑只认原生输入控件。新增 `PSEUDO_SEL` 收集 `[role=radio/option]`、`.quiz-select-item` 等伪选项，按容器分组后点选。

### v2.2.1（2026.12.25）
- 修复 Canvas RCE（TinyMCE 富文本）**大题/填空「空题错位」**：`collectDocs` 先收顶层文档、再递归 iframe，导致顶层 `input` 排在 iframe 编辑器之前，答案填错题。填入元素收集后按顶层视口 Y/X 排序，与题目顺序对齐。

### v2.2.0（2026.12.25）
- 新增**大题（解答题/计算题）识别与自动作答**：输出完整解题过程 + 最终答案，支持 LaTeX；选择题 / 填空题 / 大题混排自动区分。
- 新增 `essayPrompt` 配置项：可注入自定义提示词，主动选择大题的作答风格（字数、格式、是否写步骤等）。

### v2.1.0（2026.12.25）
- 修复**「仅作答 10 题」漏题**：页面文本识别上限从 15000 字大幅提高，分块读取不再截断后半段题目。
- 填空题格式：默认**只填最终答案、不写式子**；未说明保留位数时默认两位小数。

### v2.0.0（2026.12.25）
- 建立版本系统：标题改为「QuizSolver + 版本号」；弹窗底部显示 `v版本号 · 发布日期 · 作者（Jeerry v1.0、HaneDaniko v2.0）`。
- 修复填空题自动作答在 Canvas 页面（多空、混排、不同题型环境）的填入 bug。

> v2.0.0 之前（1.6.x，未建立版本系统前）主要改动：KaTeX 公式渲染（识别结果里的 `$...$` 正确显示为公式）、多选题/多问题目识别、长页截图分段、填空题自动作答系统、API 配置（自填 apikey + baseurl，预设 DeepSeek Platform / TongJi，适配 OpenAI 与 Anthropic 接口）、「仅答案模式」。

## 快速开始

```bash
cd quiz-solver
npm install                      # 只装 playwright-core，无需下载 Chromium

cp config.example.json config.json   # Windows: copy config.example.json config.json
# 编辑 config.json，至少填写 apiKey（以及 vision.apiKey，如果你要用图片模式）
```

启动网页界面：

```bash
npm start          # 打开 http://127.0.0.1:7788
```

## 读取已打开的网页（三种方式，按省事程度排序）

### 方式一：浏览器扩展（最省事）

1. 打开扩展管理页（Chrome：`chrome://extensions`；Edge：`edge://extensions`），开启「开发者模式」
2. 点「加载已解压的扩展程序」（Edge 叫「加载解压缩的扩展」），选择本项目的 `extension/` 目录
3. 点工具栏的扩展图标 → 「识别并作答」

Edge 默认不把新扩展固定到工具栏，需要先点「扩展」（拼图）按钮，在弹出的面板里点「选择题识别与推理」。
也可以右键菜单「识别并作答本页选择题」，或按 `Alt+Shift+S`（若与其他软件的热键冲突，去 `chrome://extensions/shortcuts` 改键）。

> 已在 Chrome 158 与 Edge 159 上实测通过：点「识别并作答」后弹窗显示「完成：N 道题，用时 x.xs」，页面选项自动选中。
> 扩展只把**当前标签页的文本 + 可见区截图**发给本机 `127.0.0.1:7788`，点选动作在你自己的页面里执行。

> **题目在 iframe 里也读得到。** 超星、学习通等考试站常把题目放在 iframe 中，而且往往是**跨域** iframe。
> 页面内脚本受同源策略限制读不到（`contentDocument` 为 `null`），扩展则用
> `chrome.scripting.executeScript({ allFrames: true })` 注入到每个 frame（扩展有 `<all_urls>` 权限，不受同源限制），
> 所以顶层读不到题干时照样能识别。实测典型考试页：顶层只有 37 字的顶栏和倒计时、0 个输入框；
> iframe 里才是 12 个选项 + 「下一题」按钮。逻辑在 `extension/frame-reader.js`。
>
> **注意：扩展必须手工安装才能长期使用。** 命令行开关 `--load-extension` 在两个浏览器上命运不同：
>
> | 浏览器 | 实测版本 | `--load-extension` |
> |---|---|---|
> | Edge | 159.0.4402.55 | ✅ 仍可用（headless / 有头都能加载） |
> | Chrome | 158.0.8127.109 | ❌ 已失效（静默失败，只剩内置扩展） |
>
> 所以自动化测试会**优先用 Edge** 来验证「扩展真的被加载」；只有 Chrome 时这一步会如实标为跳过。
> 但命令行加载只适合测试——日常使用还是手工「加载解压缩的扩展」，否则改代码后不会生效。

> **改了扩展代码必须去扩展页点「重新加载」。** 这是最容易踩的坑：扩展是「加载已解压的扩展程序」
> 装的，磁盘上的文件换了**不会**自动生效，浏览器会一直跑你第一次加载进去的那份代码。
> 症状极具迷惑性——功能明明写了却没反应，看起来像程序 bug。
>
> 实测就撞上过：代码已经到 v1.5.0（含实时监测、iframe 逐帧读取、真实鼠标），
> 但 Edge 和 Chrome 里注册的都还是 v1.1.0，于是「实时监测经常识别不到题目」。
>
> 检查方法（不用打开浏览器就能看）：
>
> ```bash
> npm run check-ext
> ```
>
> 输出会直接告诉你每个浏览器里装的是哪一版、缺哪些权限和命令：
>
> ```
> Edge / Default
>   扩展 ID   : ckgfkofhemmgngienfplhneenmddcoei（与本地一致）
>   已授权    : activeTab, contextMenus, debugger, storage, tabs, scripting
>   已注册命令: _execute_action, solve-page
>   状态      : ? 无法确定（Edge 正在运行，快照缺少 命令 watch-page）
>               → 以扩展弹窗底部显示的版本号为准
>   调试权限  : 有（真实鼠标可用）
>   缓存版本  : v1.1.0（陈旧缓存，重新加载后不会更新，仅供参考）
> ```
>
> **这个工具会误报，别全信它。** 它读的是磁盘上的 `Secure Preferences`，而浏览器**运行期间
> 不会把新加载的 manifest 写回这个文件**——所以浏览器开着的时候，读到的可能是几小时前的旧快照。
> 实测就踩过：Edge 里其实已经是 v1.5.0（弹窗底部显示 `v1.5.0`、无黄色警告），
> 但工具报「旧版本（缺少命令 watch-page）」，因为它看到的是启动时留下的快照。
>
> 所以工具现在会在检测到浏览器正在运行时，把结论降级为「? 无法确定」，并提示你去看弹窗版本号。
> 想要准确结果：**先完全退出该浏览器**再运行 `npm run check-ext`。
>
> 判断依据是**权限 + 命令**，不是版本号——`service_worker_registration_info.version`
> 和 `manifest.version` 在注册表里都是陈旧缓存，重新加载扩展后也不会更新（实测 Edge 重启后
> 仍显示 1.1.0）。`active_permissions` 和 `commands` 才会跟着实际加载的 manifest 变。
>
> 扩展弹窗底部也会显示版本号；如果磁盘上的代码比浏览器里新，会变黄并提示
> 「磁盘上的扩展已是 vX，请到扩展页点「重新加载」」。**这是最可信的判断方式**，
> 因为它比的是「浏览器里加载的版本」和「磁盘上的真实版本」。
>
> 实现上有个坑值得记一笔：这个功能第一版是**错的**。原实现拿 `background.js` 里写死的
> `BUILD_VERSION` 当「磁盘版本」，但浏览器把脚本也一起缓存了 —— 实测把磁盘改成 9.9.9
> 并重启 service worker 后，返回的仍是旧值 1.5.0，两个版本永远相等，警告永远不会出现。
> 现在改由本机服务读磁盘（`GET /api/ext-version`），才真正有效。
> **改扩展代码时 `manifest.json`、`background.js` 的 `BUILD_VERSION`、`package.json`
> 三个版本号要一起改**（`npm test` 里有一项专门检查前两者是否一致）。

### 方式二：一键启动可附加的浏览器

```bash
npm run open-browser                        # 启动 Chrome，开放调试端口 9222
npm run open-browser https://xxx/quiz       # 顺便打开题目页
npm run open-browser -- --channel msedge    # 用 Edge
```

然后回到 http://127.0.0.1:7788 → 「已打开的网页」→ 点「刷新标签页」→ 选中页面 → 开始。

> **为什么不能直接读你正在用的那个浏览器？**
> Chromium 从 136 版起禁止用**默认用户目录**开启远程调试端口（`--remote-debugging-port` 会被静默忽略，端口不监听）。
> 所以必须给一个独立的 `user-data-dir`。这个目录是新的，第一次需要重新登录站点，之后就一直复用。
> 默认位置：`C:\Users\<你>\.quiz-solver-profile`，可用 `--profile` 指定。

### 方式三：附加到任意已开调试端口的浏览器

只要浏览器是带 `--remote-debugging-port=9222` 启动的（不管你怎么启动的），在界面里填上 `http://127.0.0.1:9222` 点「刷新标签页」即可。

实测确认：附加模式下关闭连接**不会**关掉你的浏览器，只会断开。

### Edge 专用说明（踩过的坑）

Edge 完全可以替代 Chrome（`Edg/159` 实测通过 CDP 附加、截图、扩展、监测全流程），但有四处不一样：

1. **Edge 的新标签页不是 `edge://newtab`，而是 `https://ntp.msn.cn/edge/ntp?...`**——地址栏看着像个正常网站。
   早先的实现「没指定 match 就取第一个 http 页面」，于是在 Edge 上直接选中了这个资讯页，截图里全是新闻和 Cookie 弹窗，报「没有识别到选择题」。
   现在 `src/browser.js` 的 `isJunkPage()` 会把它（以及 `ntp.msn.com`、Bing/Google 空白页、`edge://`、`data:text/html`）判为「浏览器自带页」跳过；
   界面的标签页列表也会把它标灰并注明「浏览器页」，不可选。
2. **Chrome 和 Edge 不能共用同一个 `--user-data-dir`**。第二个启动的浏览器会把命令行转交给已有实例然后自己退出，调试端口根本不监听。
   所以 `open-browser.js` 按渠道分目录：`~/.quiz-solver-profile-chrome` 与 `~/.quiz-solver-profile-msedge`，默认端口也分开（9222 / 9223）。
3. **`--match` 匹配不到时不再静默兜底**。以前会退回第一个页面（在 Edge 上就是那个新闻页），现在直接报错并列出当前所有标签页，让你看清是哪一步错了。
4. **Edge 的后台标签页截图是准的**。曾怀疑「截后台页会拍到前台内容」，实测对比 `fromSurface: true/false` 与 `bringToFront` 前后的 sha1：同一页面 `fromSurface:true` 两次结果完全一致（`18ede2bb…`），拍的就是目标页本身。

所以 Edge 上的推荐用法：

```bash
npm run open-browser -- --channel msedge     # 端口 9223，配置目录自动分开
# 然后在弹出的 Edge 里打开题目页
node cli.js --attach http://127.0.0.1:9223 --match 题目页网址里的片段
```

> 如果你想用**自己日常那个 Edge 窗口**（带登录态），它必须带调试端口启动；而 Chromium 136+ 禁止默认用户目录开调试端口。
> 这种情况下用「方式一：浏览器扩展」最省事——扩展跑在你自己那个窗口里，不需要调试端口。

> **附加模式的截图为什么不用 `page.screenshot()`**
> Playwright 的截图在「附加到别人正在用的浏览器」时会去调整视口尺寸，这一步在用户窗口不在最前时会一直等下去——实测 `page.screenshot()`、`fullPage`、`clip` 全部卡到 30 秒超时，整条「读取已打开网页」的链路就断在这里。
> 现在统一走 CDP 的 `Page.captureScreenshot`（`captureBeyondViewport: true` 在附加模式下会直接卡死，已禁用），顺序是：
> 1. `fromSurface: true` 短超时（2 秒）——画面最完整，自建浏览器和前台标签页走这条；
> 2. 超时或画面透明 → `Page.bringToFront` 再拍，并记住这个页面「需要先抢前台」，后续不再多等 2 秒；
> 3. 仍不行才退到 `fromSurface: false`——它不需要前台、200ms 返回，**但会丢掉 canvas / video 这类合成层内容**（实测 canvas 页面 30% 像素 alpha=0，等于一张白图）。
>
> 因为 CDP 只能拍可见区，长页面改为「滚动分段拍」，每段重叠 80px。相关实现见 `src/browser.js` 的 `grabPng` / `captureScreenshots`，回归测试是 `test/attach.js` 的「附加模式截图 5 秒内返回」和 `test/pixels.js`。

## 命令行

```bash
node cli.js --url "https://example.com/quiz"          # 网址模式（无头，自动点选）
node cli.js --url "https://example.com/quiz" --show   # 显示浏览器窗口，便于观察
node cli.js --attach "http://127.0.0.1:9222"          # 附加到已打开的浏览器
node cli.js --img q1.png q2.jpg                       # 图片模式
node cli.js --url "..." --no-click                    # 只出答案，不动页面
node cli.js --url "..." --visual --loop               # 视觉坐标模式（题目在 canvas 里时用）
node cli.js --attach "http://127.0.0.1:9222" --watch  # 监测模式：只看答案，你自己点
```

## 监测模式（只看答案，你自己操作）

如果你不想让程序动页面——比如在正式考试、或者页面上有别的操作要自己做——用监测模式。

程序会：

- 每隔一会儿（默认 2.5 秒）看一眼页面；
- 题目一变（你翻页了、或者换了标签页）就重新识别推理；
- 把答案和解析推到界面上，**绝不点击页面上的任何东西**；
- 同一页只调一次模型（结果缓存），来回翻页不重复花钱。

三种用法：

```bash
# 1) 命令行：持续打印，Ctrl+C 结束
node cli.js --attach "http://127.0.0.1:9222" --watch
node cli.js --url "https://..." --watch --show

# 2) 网页界面：点「开始实时监测」
#    打开 http://127.0.0.1:7788 → 选标签页 → 开始实时监测

# 3) 浏览器扩展：点扩展图标 → 「开始实时监测」
#    或者右键菜单「开始/停止监测本页」、快捷键 Alt+Shift+W
#    答案浮在页面右下角的小面板里，可以拖动、收起；关掉弹窗也继续跑
```

扩展的浮层不挡题目（右下角、可拖动），点「停」就结束。它不点选项、不翻页、不提交，你按自己的节奏来。

参数：

| 参数 | 说明 |
| --- | --- |
| `--watch` | 开启监测模式 |
| `--watch-interval <ms>` | 刷新间隔，默认 2500 |
| `--watch-once` | 识别一次就停：识别出当前页题目后结束，不再等翻页（`watchOnce: true`） |
| `watchIntervalMs`（config） | 同上 |
| `watchOnce`（config） | 识别一次就停，默认 false（环境变量 `QUIZ_WATCH_ONCE=1`） |
| `maxWatchMs`（config） | 单次监测最长时长，默认 30 分钟 |

> 监测模式与「自动点选 / 逐题作答」互斥——开启监测时这两个会被强制关掉。

**如果扩展面板显示「连不上本地服务（…）：Failed to fetch」（v1.5.4 已修）**：先看 `http://127.0.0.1:7788/api/config` 能不能打开——打不开就是本地服务没在跑（在 `quiz-solver` 目录执行 `node server.js`）。如果服务明明在跑、浏览器也能打开，那是 **Chrome/Edge 的本地网络访问（Local Network Access）策略**：content script 里的 `fetch` 用的是**页面自己的源**，公网页面（如 `mphylab.tongji.edu.cn`）→ `127.0.0.1` 会被浏览器直接拦掉（报 `Failed to fetch`，服务端日志一条都没有），而扩展页面（popup）fetch 同一个地址是 200。

现在的做法：`watcher.js` 不再自己 fetch，而是 `chrome.runtime.sendMessage({type:'watch-post'})` 交给 background（扩展自己的源，manifest 里声明了 `host_permissions: http://127.0.0.1/*`）代发。实测在非回环地址页面上：content script 直连 → `Failed to fetch`，经 background 转发 → 200，浮层正常显示答案（`test/watch-lna.js` 锁定了这条链路）。**改完记得去 `edge://extensions` 点一下「重新加载」**，否则浏览器里跑的还是旧代码。

### 慕课（icourse163）这类页面的优化（v1.5.7）

慕课 / 考试站的页面有几个让识别变笨的特点，1.5.7 逐条处理了：

**1. 公式是一堆乱码**：MathJax 3 / KaTeX 把公式渲染成 `mjx-*` 自定义元素或一堆 `span`，直接读 `innerText` 得到的是乱码或空白，模型看不懂。
现在 `extension/frame-reader.js` 在删 script/svg **之前**先把公式换回 LaTeX 源码：
`mjx-container` / `.katex` / `.MathJax` 取 `<annotation encoding="application/x-tex">`（没有就用 `aria-label`），MathJax 2 取 `<script type="math/tex">`，原生 `<math>` 取 `annotation` 或 `alttext`，统一写成 `$tex$`（块级 `$$tex$$`）。
扩展的 `grabPage`、后台读帧、Playwright 的 `extractPageText` 用的是同一份函数，所以三种入口都能拿到 `$A=\begin{pmatrix}...\end{pmatrix}$` 这样的文本。

**2. 页面上全是导航、课程公告、版权页脚**：整页抽文本会把无关内容一起喂给模型（还容易误判题数）。
扩展弹窗里新增了 **「当前网页配置（按网站保存）」**：填一个 CSS 选择器（例如慕课的 `.u-questionItem`），只抽这块内容。
- 按域名保存到 `chrome.storage.local.siteRules[host]`（最长子域匹配，`www.icourse163.org` 和 `icourse163.org` 各自独立），换页面自动套用；
- 同时可以按站点覆盖「识别方式」「附带截图」「刷新间隔」；
- 「清除本站配置」删掉当前域名的规则；
- 选择器写错时 `querySelector` 会抛错，代码里已 try/catch，回退为整页/自动选择，不会白屏。

**3. 服务端 429 太容易失败**：模型并发限制返回 429/503 时以前直接报错，监测面板就会闪「识别失败」。
`src/llm.js` 的 `chat()` 现在对 429 / 503 / 5xx / 网络错误 / 「并发限制|请稍后再试|rate limit|too many requests|concurrent」自动指数退避重试，**最多 3 次**（间隔 800ms × 尝试次数），持续失败才抛错。对应 `test/protocol.js` 的第 7、8 项。

**4. 监测浮层自己会进截图**（这也是这轮修的）：`captureVisibleTab` 拍的是整个可见区，我们右下角的答案面板也在里面——面板上的「识别中…」和时间每轮都变 → 截图哈希每轮都变 → 缓存永不命中 → 每 2.5 秒重识别一次（一次 10~30 秒）。
现在 `watcher.js` 的 `askShotHidden()` 在截图前把浮层 `visibility:hidden`、样式表 `display:none`，等两帧 `requestAnimationFrame` 再截图，`finally` 里还原。实测：**4 轮后截图哈希不变**，命中缓存；手动隐藏浮层后单独截图，哈希与监测轮次完全一致。

**5. 版本号**：`package.json`、`extension/manifest.json`、`extension/background.js` 的 `BUILD_VERSION` 同步为 **1.6.3**。改完扩展记得去 `edge://extensions` 点「重新加载」。

对应测试：`node test/mathjax.js`（30 项：公式还原、rootSel 排除公告/页脚、画面指纹、浮层不进模型截图、站点配置存读清除）。

### 长页（同页多题、需要向下滚动）（v1.6.0 → 性能优化 v1.6.1 → 分屏对齐 v1.6.2）

以前监测模式只截**当前视口**一张图：如果所有题排在同一页、要向下滚动才能看到下面的题，屏幕外的题永远识别不到（「只能选到屏幕上的，不能下滑」）。

现在 `watcher.js` 在**确定要识别**时（不是每一轮）会：

1. `pickScroller()` 找真正的滚动容器：一般是 `window`；有些考试站把题目放在 `overflow:auto` 的大容器里，也能找到（太小的滚动盒子如侧栏、答题卡会被跳过）；
2. 从顶到底逐屏滚动。**v1.6.2 起分屏对齐到题目边界**：下一屏从「第一道被切断的题」的开头开始（扣掉 sticky 顶栏高度），不再按固定步长切。旧做法（步长 = 视口高度 − 160px）实测 9 屏里每屏上下都在切题——模型拿到半道题只能瞎猜（选项缺失、答案错、同一题被当成两题，15 题被合并成 14 题）。只有「比视口还高」的大题才退回固定步长。每屏等两帧 + 140ms 让布局稳定；
3. `captureVisibleTab` 每秒最多 2 次，所以每屏之间至少隔 **600ms**（失败会再等 450ms 重试一次）；
4. 最多拍 **30 屏**（v1.6.6 由 12 提到 30），防止超长页面无限识别；
5. 拍完 **滚回用户原来的位置**（try/finally，出错也会滚回）；
6. 把每一屏都涂白浮层区域后一起发给 `/api/watch`，服务端 `recognizeFromScreenshots` 逐张识别，再用 `mergeQuestions` 按题干去重合并；
7. 浮层右下角标注「整页 N 屏」，让你知道这次读了几屏；
8. 长页用「整页多段画面哈希」做去重指纹（`lastLongKey`），画面没变时不会重复滚动/重复花钱。

**v1.6.1 的提速点**（长页 5 屏以上明显变快）：

- **单屏缓存**：服务端 `SHOT_CACHE`（30 分钟 / 120 屏，LRU）按「视觉模型 + 图片内容」缓存每一屏的识图结果。长页里只滚了一屏、其余没变的，只对变了的那屏调模型；没变的直接复用上次的题目。测试 `node test/shot-cache.js`（12 项）。
- **有限并发**：一屏一屏串行识别太慢（每屏 3~8 秒），现在最多 3 张并发，结果仍按原来的屏幕顺序合并；并发上限避免触发 429。
- **watcher 复用遮罩图**：扩展端记住上一轮各屏「涂掉浮层后」的图片与灰度指纹，没变的屏直接复用，不再重新 canvas 编码/上传（省掉多余的 1~2 秒和几十 MB base64）。
- **单屏页面不再白滚一遍**：以前不管页面多高都会先滚动拍一遍再判断，现在只有 `isLongPage()` 为真才分段拍。

全程**只滚动、不点击**——选项、翻页、提交仍然由你自己操作。单屏页面完全不受影响（还是原来的单图路径）。

**v1.6.2 的准确率修复**（长页被切断导致识别错误）：

- **分屏对齐题目边界**：`watcher.js` 新增 `questionBoxes()`（按 radio/checkbox 向上找题目卡片）与 `topInset()`（扣掉 sticky 顶栏）。下一屏的滚动位置 = 第一道没完整露出的题的题头 − 顶栏高度，保证每道题至少在一屏里完整可见；所有题都完整入镜后提前停，不再多拍留白。
- **滚动生效校验**：设了 scrollTop 后读回实际位置，没滚到位重试一次；连续两张截图哈希相同（滚动被页面吞掉）立即停，不会把同一屏重复送 12 遍。实测真实站点出现过 9 张一模一样的图（q=4，73 秒）就是这个问题。
- **提示词**：`extractQuestionsFromImage` 新增两条——顶部/底部被截断的题不要转录、不臆造看不到的选项，只转录属于同一题的选项。相邻屏重叠露出的残片会被忽略。
- **`questionKey` 修两处**：① 剥掉题干前的「11 单选 (3分)」这类题型+分值标签（以前剥不掉，同一题被当成两题）；② 截断长度从 40 字改为 160 字——两道矩阵题前 40 个字符完全一样（只差后面的列数），旧实现把它们误合并（14 题被吞成 13 题）。**不做相似度去重**：实测两道相邻题 Dice=0.871 却是不同的题，相似度合并会误伤。
- 版本号 **1.6.2**（`package.json` / `extension/manifest.json` / `extension/background.js` 的 `BUILD_VERSION`），改完扩展记得去 `edge://extensions` 点「重新加载」。

对应测试：`node test/longpage.js`（14 项：长页确实滚动、多屏截图、拍完滚回原位、浮层标注、不点击、画面没变不重复请求）、`node test/longpage-align.js`（9 项：题目高度不规则的 fixture，每道题至少有一屏完整可见、每屏从某道题的题头开始、没有题被切断）和 `node test/longpage-srv.js`（6 项：真实服务端把多张图逐张识别并合并成多题）。

**v1.6.3 的省钱 / 准确率小修**：

- **同一次识别里重复的截图只调一次模型**：`recognizeFromScreenshots` 先按「视觉模型 + 图片内容」分组，内容完全相同的截图只送一张给视觉模型，结果复用到同组每一屏。事故现场：长页滚动失效拍出 9 张 MD5 相同的图，旧代码 9 张全送 → 73.5 秒只识别出 4 题；现在只花 1 次模型调用的钱。与 v1.6.1 的单屏缓存（跨轮复用）互补：缓存管「上一轮看过」，分组管「这一轮自己重复」。
- **「只认截图」模式识别为 0 题时的报错不再自相矛盾**：以前会提示「请把页面截图改用图片模式」——可用户本来就是 image 模式。现在 image 模式下提示可能是截图不清晰/题目不在当前画面/模型没认出来，可重试或换回「截图 + 网页文本」；auto 模式保留原提示。
- **长页超过上限时明确告知**：`captureLongPage()` 的 `state._long` 新增 `truncated`，拍满 `LONG_MAX_SEGMENTS`（v1.6.6 起为 30）仍未到页底时，浮层时间栏显示「· 已到 30 屏上限，后面还有题没拍」，不再静默漏题。
- 版本号 **1.6.3**（`package.json` / `extension/manifest.json` / `extension/background.js` 的 `BUILD_VERSION`），改完扩展记得去 `edge://extensions` 点「重新加载」。

对应测试：`node test/shot-dedupe.js`（16 项：9 张同图只调 1 次、混合图按内容去重且顺序不变、带缓存时第二次 0 次调用、同组失败每张都报错、image/auto 两种模式的 0 题文案）。

**v1.6.4 的正确率修复（推理模型输出被截断 → 整页全答 A）**：

- **现象**：14 道线性代数题整批作答，12 秒返回，**全部答 A**、置信度 0.6、解析为空——看起来像「模型不会做线代」。
- **根因**：`DeepSeek-V4.1-Flash` 是推理模型，**思考 token 也算进 `max_tokens`**。`config.json` 里 `maxTokens: 1600` 时一次发 14 题，API 返回 `finish_reason: "length"`、`completion_tokens: 1600` 全是 reasoning，`message.content` 是空串。旧代码只取 `content`、不看 `finish_reason`，`extractJSON("")` 得 `null`，`solveQuestions` 又对每道题兜底「取第一个选项」→ 整页 A。
- **修复（`src/llm.js`）**：
  1. 默认 `maxTokens` 从 1600 提到 **6000**（`src/config.js` 的 DEFAULTS、`config.json`、`config.example.json` 同步）。
  2. `chat()` 检查 `finish_reason === 'length'`：内容解析不出来就**自动把 max_tokens 翻倍重试**（最多两次，上限 16000）；仍不行就抛可读错误 `OUTPUT_TRUNCATED`（提示「模型输出被截断…请在 config.json 把 maxTokens 调大（如 6000）」），**不再静默返回空串**。内容虽然截断但已能解析 JSON 的，直接采用不重试。
  3. **删掉「没有答案就默认选第一个选项」的兜底**。模型漏答某题时只对漏的题补问一次（按原题号合并）；补问后仍没有答案的题 `answer` 留空、`confidence: 0`、解析写明「模型未返回有效答案（不会自动点选，请重试或换更强的模型）」。
  4. 解题提示词新增「数学题（尤其线性代数）的解题要求」：先算具体数值再对照选项；判据 `Ax=β 有解 ⟺ β 可由 A 的列向量组线性表示`、`向量组线性相关 ⟺ 存在不全为零的系数使其线性组合为零`（n 维空间里 n+1 个向量必相关，含零向量的向量组必相关）、`两个向量组等价 ⟺ 能互相线性表示（同空间内秩相等）`；算出后代回原式验证。
- **修复（`extension/page-actions.js`）**：点选层遇到空答案返回 `how: 'no-answer'`、`clicked: false`，**绝不默认点 A**（以前 `wantLabels` 为空会兜底成 `['A']`）。
- **实测**：同一批 14 道线代题，旧配置 12.1s 全 A → 新配置 24.5s，答案 `B D B B D D B B C B D A B C`，全部置信度 0.95~1、解析完整。
- 版本号 **1.6.4**（`package.json` / `extension/manifest.json` / `extension/background.js` 的 `BUILD_VERSION`），改完扩展记得去 `edge://extensions` 点「重新加载」。
- 对应测试：`node test/truncation.js`（8 项：截断自动翻倍重试成功、一直截断抛 `OUTPUT_TRUNCATED`、截断但可解析直接用、漏题只补问漏的题、补问后仍无答案留空且置信度 0、空答案点选返回 `no-answer` 且 DOM 无选中、提示词含线代判据、14 题不再退化为全 A）。
- 配置建议：如果一次要解很多题或题很复杂，可把 `config.json` 的 `maxTokens` 再调大（如 8000~12000）；不确定时保持 6000 即可。

**v1.6.6 的两个小功能（「识别一次就停」+ 提高拍照上限）**：

- **识别一次就停**：扩展弹窗新增勾选框「识别一次就停」（存在 `chrome.storage.local.watchOnce`），也可以给 `start()` 传 `once: true`。开启后，只要成功识别出本页题目，watcher 立即停止定时轮询、`MutationObserver` 和 URL 监听（`halt(true)`），**浮层保留答案**，状态显示「已识别一次 · 已停止」，时间栏加「· 识别一次就停」；后台的 `WATCHING` 记录同步清掉，整页跳转后也不会自动续监测。识别失败时仍按退避重试，不会因为「一次」而停在失败态。手动点「停」仍会移除浮层。命令行/网页界面同样支持：`--watch-once`、`watchOnce: true`、`QUIZ_WATCH_ONCE=1`、界面勾选框「识别一次就停」；服务端 `runWatch` 在推完这一页的 `questions` 事件后 `break`。
- **提高拍照上限**：长页分屏上限 `LONG_MAX_SEGMENTS` 从 12 提到 **30**（30 屏大约可覆盖 30 个视口高度的长页），截断提示改为按上限动态显示；扩展调用 `/api/watch` 的等待超时从 120 秒放宽到 **300 秒**（30 屏要更久）。服务端 `MAX_BODY` 40MB 足够。
- 版本号 **1.6.6**（`package.json` / `extension/manifest.json` / `extension/background.js` 的 `BUILD_VERSION`），改完扩展记得去 `edge://extensions` 点「重新加载」。
- 对应测试：`node test/watch-once.js`（20 项：watcher `once:true` 只请求 1 次、状态/浮层/时间栏、停止后翻页不再识别、不点选、手动 stop 移除浮层；服务端 `runWatch` 的 `watchOnce` 只推理 1 次后退出、无点击无提交）。

### 画面指纹带容差（v1.5.9，修「还是闪」）

v1.5.8 解决了「每轮隐藏浮层」造成的闪，但真实站点日志里 `shotHash` 仍然每次都不一样（15~20 秒重识别一次）。原因是 tick 里用 **精确哈希** 判断画面变没变：`shotHash = hash64(72px 灰度图)`，只要有一格差 1 个灰度值哈希就全变。实测慕课同一道题的两帧有 102~252 格差 1~17 个灰度值（抗锯齿、光标、字体微调），但 **>24 的格子是 0** → 被误判成「新画面」→ 每轮重识别 → 面板在「识别中…」和答案之间闪。

现在 tick 用已经实现的 `visualDiff(lastVis, vis) >= 6`（至少 6 格差 >24）判断画面有没有变：
- 画面没变 → 沿用上一次被接受的 `lastShotHash`，`sig` / 缓存 `key` 都不变 → 直接 return，完全不碰面板；
- 只有确认换了画面才更新 `lastVis` / `lastShotHash` 并把新画面送去识别（基准只在「被接受」时更新，噪声帧不会把基准带跑）；
- `start()` 和 URL 变化时清掉 `lastVis` / `lastShotHash`。

实测数据：噪声帧 >24 的格子为 0；3px 滚动 0 格；真换题 26~102 格。`test/mathjax.js` 新增两项断言（噪声帧 <6 格不算变化、真换题 ≥6 格仍能识别）。

### 监测浮层「闪」的修复（v1.5.8）

上一版为了不让浮层进截图，每轮截图前把浮层 `visibility:hidden`、等两帧再恢复——**每 2.5 秒闪一下**，正是用户看到的「监测会闪」。另外 `hash64(整张截图 base64)` 太敏感：实测真实页面两张截图只差 8 个像素（题号旁的抗锯齿，最大色差 7），base64 变一个字节哈希就全变 → 每轮都被当成「新画面」重识别 → 浮层在「识别中…」和答案之间来回跳。

1. **不再隐藏浮层**：`askShot()` 直接截（浮层一直显示）。浮层的位置/文字在画面指纹里用「最大可能区域」涂白屏蔽（默认右下角 372×0.62vh，并上当前面板位置，用户拖过也认）；**送模型的截图**改用 `maskShot()` 在 canvas 上把该矩形涂白再编码，不碰页面 DOM。
2. **画面指纹改成缩略灰度图**：`shotVisual()` 把截图缩到 72px 宽、灰度量化、屏蔽浮层区；`visualDiff()` 比较时 ≥6 格且单格灰度差 >24 才算变。实测：渲染噪声帧差 0 格，真换题差 56~111 格。`hash64` 仍用于文本指纹和缓存 key。
3. **DOM 不重复重写**：`render()` 先比对生成的 HTML，一样就不动 `innerHTML`；去掉答案区的「· 缓存」标签（以前每轮在「缓存/非缓存」间跳）。
4. **状态点后移**：只有真要发模型请求时才把绿点切成黄色「识别中…」，且已有答案时不再先把答案区清成「识别中…」（只在第一轮或上一次失败时清空）。空闲轮次完全不碰面板。

对应测试：`test/mathjax.js` 新增断言「4 轮后指纹不变」「监测轮次不再隐藏浮层」「画面指纹忽略浮层（显示/隐藏差 0 格）」「maskShot 把浮层涂白且浮层仍可见」。

### 整页跳转后自动接着监测（v1.5.5）

有些考试站是「一题一页」：点「下一题」不是页面内换题，而是**整页跳转**（地址变了、整个页面重新加载）。整页跳转会销毁 content script —— 浮层和定时器一起没了。以前翻到第 2 题后监测就静默消失，得重新点一次「开始监测」。

现在：开启监测后，background 会记住监测参数；页面整页跳转时保留记录、等新页面加载完自动重新注入 watcher 继续监测。点「停止」后不会再被自动拉起。对应测试 `test/watch-nav.js`（14 项）。

同版本还有几处小优化：

- **指纹不再截断**：页面文本以前只取前 6000 字、截图只取 base64 前 20000 字符、缓存 key 只取文本前 4000 字。题目排在页面后半段、或者前面有一大段固定公告时，后面换了题也可能看不出来。现在文本和截图都哈希**整段/整张**。
- **忙时补扫**：模型识别期间（几秒）如果用户又翻了页，以前这次变化会被丢掉、要等下一轮定时器。现在忙完会立刻补一次。
- 缓存 key 的文本部分同样改成整段哈希。

扩展每 2.5 秒会自动重试，服务恢复后不用重新点「开始监测」。为了让服务不随终端关闭而消失，建议用独立窗口启动：

```powershell
Start-Process node -ArgumentList 'server.js' -WorkingDirectory "D:\文档\deepseek-harness\default-workspace\quiz-solver" -WindowStyle Hidden
```

另外，监测的请求带 120 秒超时、失败自动重试一次；页面上的倒计时（如 `25:36`）不会算进「页面有没有变」的指纹，所以倒计时走秒不会让模型被重复调用。

**「一会识别失败、一会在识别」是怎么回事（v1.5.3 已修）**：旧代码把失败那次的页面指纹也记成了「已看过」，于是下一轮同样指纹直接跳过 → 面板停在「识别失败」不动；等页面文字一变又开始识别，再失败再卡住，就成了来回闪。现在：

- 失败后**不记指纹**，4 秒后自动重试，连续失败按 4→8→16→30 秒退避；面板会从「识别失败」自己恢复成「监测中」。
- 倒计时不只认 `25:36`，`26分54秒`、带空格的、数字被拆开的都算同一个指纹。
- 监测浮层本身的文字不再被读进页面文本（否则浮层一显示「识别中…」页面就变了，指纹自己抖）。
- 服务端把每次 `/api/watch` 记到 `out/watch.log`（JSON 行：时间 / 是否命中缓存 / 耗时 / 题数 / 错误 / 页面变化提示），下次再遇到可以拿它对着看。

如果面板仍显示「识别失败」，打开 `out/watch.log` 看最后几行的 `error` 字段；常见是模型服务 429/超时（等几秒会自动重试）或页面恰好没渲染完。

### 逐题作答（自动点「下一题」）

如果试卷是「一页一题」，加 `--loop` 就会循环：识别 → 推理 → 点选 → 点「下一题」→ 等页面变化 → 继续，
直到没有「下一题」按钮、按钮被禁用、或页面内容不再变化为止。

```bash
node cli.js --attach "http://127.0.0.1:9222" --match exam --loop
node cli.js --url "https://example.com/exam" --loop --max-pages 50 --page-delay 2000
node cli.js --url "https://example.com/exam" --loop --submit   # 最后一题顺手提交
```

| 参数 | 含义 |
| --- | --- |
| `--loop` | 开启逐题推进（等价于 config 里 `autoAdvance: true`） |
| `--max-pages N` | 最多翻 N 页，默认 60，防止死循环 |
| `--page-delay MS` | 每次翻页后等待渲染的毫秒数，默认 1200，慢站点可调大 |
| `--submit` | 逐题模式下表示「到最后一页时点提交」 |

停止条件（任一满足就停，并在结果里说明原因）：

- 找不到「下一题」按钮（`not-found`）——正常做完
- 「下一题」按钮被禁用（`next-disabled`）——最后一题
- 只有「提交」按钮且没开 `--submit`（`only-submit`）——最后一题
- 点了「下一题」但页面内容没变化（会等最多 8 秒）——翻页无效或已到末尾
- 达到 `maxPages` 上限

**翻页判定**：比较点击前后的「页面指纹」（URL + 输入框数量 + 去掉倒计时后的正文前 500 字），
所以倒计时、光标闪烁这类每帧都在变的东西不会误判成「已翻页」。

**安全**：`--loop` 默认**不会**点提交按钮，只是把每道题答完；要提交必须显式加 `--submit`。

## 配置说明

`config.json` 里所有字段都有默认值，只需填密钥。环境变量优先，便于临时切换：

| 环境变量 | 含义 |
| --- | --- |
| `QUIZ_API_KEY` | 解题模型密钥 |
| `QUIZ_BASE_URL` | 解题模型接口地址 |
| `QUIZ_MODEL` | 解题模型名 |
| `QUIZ_VISION_MODEL` | 视觉模型名 |
| `QUIZ_PORT` | 服务端口 |
| `QUIZ_HEADLESS=0` | 显示浏览器窗口 |
| `QUIZ_USER_DATA_DIR` | 登录态目录 |
| `QUIZ_ATTACH_URL` | 附加模式的调试端口 |
| `QUIZ_AUTO_ADVANCE=1` | 开启逐题作答（自动点下一题） |
| `QUIZ_MAX_PAGES` | 逐题模式最多翻多少页 |
| `QUIZ_RECOGNIZE_MODE=image` | 识别只认截图（等同图片模式） |
| `QUIZ_CLICK_MODE=visual` | 用视觉坐标模式点击 |
| `QUIZ_WATCH_INTERVAL` | 监测模式刷新间隔（ms） |

### 识别方式：截图 + 文本 / 只认截图

`recognizeMode` 控制「题目从哪来」：

| 值 | 行为 | 什么时候用 |
| --- | --- | --- |
| `auto`（默认） | 先用截图让视觉模型转录，再用网页文本交叉校验；截图漏题时用文本补全 | 普通网页，识别最准 |
| `image` | **只认截图**，完全不用网页文本，等同「图片模式」 | Canvas 画出来的题、iframe 里的题、DOM 读不到内容的站点 |

为什么需要 `image`：`auto` 会拿网页文本去补全，但如果页面 DOM 里根本没有题目（题目是画在 canvas 上的图），文本里就只有一堆无关内容，交叉校验反而会误判「识别不全」。这时切到 `image` 只信眼睛看到的。

```bash
node cli.js --url "https://example.com/quiz" --image-only --loop
```

网页界面里有「识别方式」下拉框，扩展弹窗里有「识别只认截图（等同图片模式）」勾选框。

**代价**：`image` 模式每页都要调一次视觉模型，比纯文本识别慢一些、贵一些。如果这一页其实有正常 DOM，`auto` 更划算。

实测差异（`test/fixture-canvas-decoy.html`：真题目画在 canvas 上，DOM 里藏了 2 道无关的干扰题）：

| 模式 | 识别结果 | 对不对 |
| --- | --- | --- |
| `image` | 1 题（HTTP 默认端口 → B） | ✅ 正好是眼前这道 |
| `auto` | 3 题（多了「CSS 定位属性」「img 标签」两题） | ❌ 把隐藏 DOM 的题也算进来了 |

用 `node test/recognize-mode-real.js` 可以复现这个对比。

**配合监测模式用时注意**：监测模式判断「页面有没有变」靠指纹。`auto` 模式下指纹是 `URL + 网页文本`，而 `image` 模式面对的正是「DOM 文本不变、只有画面在变」的页面，所以开启 `image` 时指纹会自动改成 `URL + 截图哈希`——否则你翻页后程序毫无反应。这一条有专门的测试 `test/watch-image.js` 锁住。

### 复用 DeepSeek Harness 的密钥（推荐）

如果这台机器已经登录了 DSH，就不必再抄一遍密钥——`apiKey` 支持三种写法：

| 写法 | 含义 |
| --- | --- |
| `"sk-xxxx"` | 直接写明文 |
| `"dsh:TONGJI_API_KEY"` | 从 `~/.dsh/.credentials.yaml` 的 `refs` 段读取，**不落盘明文** |
| `"env:TONGJI_API_KEY"` | 从环境变量读取 |

默认配置用的就是 `dsh:TONGJI_API_KEY`，指向 DSH 当前接入的 `https://agi.tongji.edu.cn/v1`。已实测可用的模型：

- **识图**：`Qwen3.8-Flash-Next`、`MiniMax-M3.1-Flash`、`MiMo-V2.6-Pro`、`DeepSeek-V4.1-Flash` 均可读图
- **解题**：`DeepSeek-V4.1-Flash`
- `GLM-5.3` 不支持图片（返回 `not a multimodal model`）

要换成别的供应商，把 `baseURL` / `apiKey` / `model` 改掉即可，格式仍照旧。

### 识图 / 解题分离（推荐）

识图与解题可以用不同的模型、甚至不同的服务商。识图走 `vision`，解题走 `solver`（不填则复用顶层配置）：

```json
{
  "baseURL": "https://api.deepseek.com/v1",
  "apiKey": "sk-deepseek-xxx",
  "model": "deepseek-chat",

  "vision": {
    "baseURL": "https://dashscope.aliyuncs.com/compatible-mode/v1",
    "apiKey": "sk-dashscope-xxx",
    "model": "qwen-vl-max"
  }
}
```

> 网址/网页模式在视觉模型不可用时仍有兜底：只要页面是真实 DOM（不是 Canvas 画出来的），会退回解析网页文本，照样能识别并作答。

### 需要登录的站点

`headless: true` 时每次都是全新浏览器，无法带上登录态。用 `npm run open-browser` 启动的浏览器登录一次即可长期复用；
或者手动启动：

```bash
chrome.exe --user-data-dir="D:\\chrome-profile-quiz"
```

再在 `config.json` 里设置：

```json
{ "userDataDir": "D:\\\\chrome-profile-quiz", "headless": false }
```

## 工作原理

```
已打开网页 ──► 扩展读取标签页文本 + 可见区截图
网址 ───────► Chrome(Playwright) ──► 整页截图（长页分段）
                  │                     │
                  └──► 页面文本 ────────┤
                                        ▼
                              视觉模型转录为结构化题目
                                        │
                          文本解析结果交叉补全（防漏题）
                                        ▼
                             解题模型逐题推理 → 答案+解析
                                        ▼
                       按 A/B/C/D 定位选项并点击（radio/label/role）
```

题目抽取与作答都强制 JSON 输出，并做了容错：模型返回夹带解释、代码块、`选项B`、选项原文时都能纠正。

**同一道题只算一次**：题目会同时从「截图」和「网页文本」两条路来，两边的题干写法常有细微差别（全角括号 `（多选）` vs 半角 `(多选)`、全角问号 `？` vs `?`、题号前缀 `1. ` / `第4题`、LaTeX 的 `\(x\)` vs `$x$`）。去重时先把这些差异归一化再比对（`src/pipeline.js` 的 `questionKey`），否则 4 道题会被算成 7 道，多出来的题在页面上找不到输入框，于是报「N 道题未能自动点选」。回归测试见 `node test/dedupe.js`。

## 多选题

单选与多选都支持，判定依据有三条（任一命中即按多选处理）：

1. 模型在转录时输出 `"multi": true`；
2. 题干里出现「多选 / 多项选择 / 可多选 / 不定项 / 选出所有 / 不止一个 / 至少两项」等字样；
3. 页面上的选项是 `input[type=checkbox]`（点选阶段自动按复选框组处理）。

答案格式：单选题是单个字母（`B`），多选题是所有正确项字母连写、按字母升序（`AC`、`ABD`）。

点选时会先清掉同组里不该选的复选框，再逐个点上正确项——所以反复点「识别并作答」不会残留上一次的选择。
页面上如果多选题的每个选项 `name` 都不同（如 `q3a`/`q3b`/`q3c`），会按题目容器把它们归成一组，不会当成三道题。

## 自动点选支持的结构

- `input[type=radio]` / `input[type=checkbox]`，按 `name` 或题目容器分组
- 选项文本前缀匹配：`A.` `A、` `（A）` `A)` 等
- 兜底：按组内序号取第 N 个
- 点选后会回读 `input.checked` 确认真实生效，结果里标注 `已点选 / 未点选`

点选逻辑只有一份实现（`extension/page-actions.js`），Playwright 与浏览器扩展共用，避免两处行为不一致。

### 自绘选项（Element UI 的 el-radio / el-checkbox，v1.5.6）

不少考试系统（如同济的答题页）用 Vue + Element UI，选项渲染成：

```html
<div class="option-item" @click="questionID = option.optionId">
  <label class="el-radio">
    <span class="el-radio__input">
      <span class="el-radio__inner"></span>
      <input type="radio" class="el-radio__original" style="opacity:0;z-index:-1">
    </span>
    <span class="el-radio__label">80</span>
  </label>
</div>
```

**原生 `input` 被 CSS 藏起来了**：Element UI 的 `.el-radio__original` 是 `opacity:0; z-index:-1`，`.el-checkbox__original` 更是 `width:0; height:0`。
旧逻辑收集选项时按 `input` 自身的可见性过滤（`visible(input)`），结果一个都收不到 → `all = []` → 每题返回 `no-option-input` → 答案识别对了但**点不了**。

现在 `clickInPage` 的判定改成 `usable(input)`：

> `input` 自身可见 **或** 它的外层 `label` / `.el-radio` / `.el-checkbox` / `.option-item` 可见

这样隐藏的 input 也能进候选，点选仍然落在可见的外层标签上（浏览器会正常触发 `change`）。选项文字没有 `A.` 前缀也没关系——按组内序号（ordinal）或答案文本匹配即可，实测 3 题全部命中。
回归测试：`node test/elradio.js`（20 项）。

### 题目在 iframe 里

在线考试系统（超星、学习通、雨课堂等）普遍把题目区放在 `<iframe>` 里，而且常常是**跨域** iframe（`mooc2-ans.chaoxing.com` 嵌在 `mooc1.chaoxing.com` 里这种）。

- **Playwright / 命令行**：`src/browser.js` 的 `extractPageText` 遍历 `page.frames()` 逐个读，`pageSignature` 把每个 frame 的正文都算进指纹，`findNavInFrames` 能在 frame 里找到「下一题」。跨域与否都能读。
- **浏览器扩展**：content script 受同源策略限制，`contentDocument` 是 `null`，读不到。改用 `chrome.scripting.executeScript({ allFrames: true })` 注入到每个 frame（扩展有 `<all_urls>` 权限），由 `extension/frame-reader.js` 逐 frame 读取再合并去重。
- **点选**：iframe 内的元素坐标要沿 `win.frameElement` 累加偏移才能换算成顶层视口坐标，`page-actions.js` 的 `frameOffset`/`centerOf` 负责同源的情况。**跨域 iframe 里 `clickInPage` 进不去**（`contentDocument` 是 `null`），此时 `src/browser.js` 的 `clickAnswers` 会转到 `clickInFrames`：逐个 `page.frames()` 注入后点选，再用 `frameElement().boundingBox()` 把 frame 内坐标加上偏移换算成顶层坐标（不换算真实鼠标会点偏几百像素），回读 `input:checked` 也是逐 frame 统计的。

实测一个典型考试页：顶层 `grabPage` 只有 37 字（顶栏 + 倒计时）、0 个输入框；iframe 里才是 12 个选项和「下一题」按钮。不做逐 frame 读取就会报「没有识别到选择题」。

## 视觉坐标模式（题目画在 canvas 里、DOM 读不到时用）

MAA 处理游戏的核心思路是：**不读内存、不读控件树，直接看屏幕像素**。本项目移植了同样的思路。

```bash
node cli.js --url "https://example.com/exam" --visual --loop
node cli.js --attach http://127.0.0.1:9222 --match exam --visual
```

界面上把「点击方式」选成「视觉坐标」，扩展里勾「视觉坐标模式」。

### 为什么需要它

有些考试系统把题目整个画在 `<canvas>` 上，或者用 CSS 把真实 `input` 藏到屏幕外，或者题目在 `iframe` / shadow DOM 里。这时 DOM 里什么都没有，`document.querySelector` 返回 null，DOM 模式必然失败。

### 关键设计：坐标必须由像素算，不能由模型猜

**这是踩过的坑。** 第一版让视觉模型直接给出每个选项的框坐标（归一化 0~1000），结果：

| | 真实位置 | 模型给出 |
| --- | --- | --- |
| 「下一题」按钮 | (234,777)~(352,835) | (415,645)~(520,685) |
| 选项 A 圆圈 | x=152 | x=232 |

**偏了 200px 以上**，点下去必然落空。视觉模型擅长「看懂内容」，不擅长「精确数像素」。

所以最终方案是两步：

1. **模型只负责看懂**：题干文字、选项文字、哪题是多选、按钮上写的是什么；
2. **坐标由图像算法算**：PNG 解码 → 灰度 → 模糊降噪 → Sobel 边缘 → 连通域 → 筛圆形（单选框圆圈）→ 按 x 聚簇 + 等间距分组 → 换算成 CSS 坐标。

实测这套算法在 2560×1800 的截图上，圆圈坐标误差 **< 1px**，全部命中。

**缩放比例别用 `devicePixelRatio`。** 高 DPI 屏上 `dpr=2`，但 CDP 的 `Page.captureScreenshot` 返回的图仍是 **CSS 像素尺寸**（1280×900，不是 2560×1800）。第一版按 `dpr` 去除，所有坐标都缩到一半——第一个选项圆圈算出来 x=76，真实是 152。现在统一用 `scaleX = 图片宽 / CSS 宽`（`src/visual.js` 的 `viewportShot` 返回 `scaleX` / `scaleY`），`test/pixels.js` 专门锁这条。

### 具体做法

- **找单选框**：圆圈的特征是「外接框近似正方形 + 填充率 0.08~0.75」。文字笔画会被误检出碎边缘，但它们的 x 坐标杂乱、y 间距不规则，所以再用「按 x 聚簇（±12px）+ 簇内等间距（间距偏差 < 35%）」把真正的选项列挑出来。
- **找按钮**：按钮是「横长条 + 纯色填充 + 饱和度 > 0.25」，用洪水填充找连通色块，筛 `宽≥60 高≥24 宽高比≥1.4 填充率≥0.55`。
- **坐标换算**：截图是设备像素，要除以 `devicePixelRatio` 才是 CSS 像素。视口固定成 1280×900，保证每次截图的坐标空间一致。
- **翻页确认**：视觉模式下页面指纹改用**截图哈希**（`md5(png)`）。DOM 指纹（URL + 输入框数 + 正文）对 canvas 页面完全失效——画布内容在 DOM 里一个字都没有，翻页前后指纹一模一样。

### 代价与限制

- 视觉模式每次读页要多一次模型调用（8 秒左右），比 DOM 模式慢。
- 需要配置支持图片输入的模型（`vision` 段）。
- 单选框/按钮的识别依赖视觉特征，如果站点用了非常规样式（无边框圆圈、纯图标按钮），可能识别不到，会退回到模型给的坐标（`src: 'model'`）。
- 页面滚动后坐标会变，所以每次都是重新截图重新定位，不复用上一页的坐标。

---

## 鼠标点击（页面点不动、翻页没反应时看这里）

### MAA 的五套输入实现（设计参考）

参考 `MaaWin32ControlUnit.dll` 的实现，MAA 把鼠标输入拆成五种，按「侵入性 / 可靠性」权衡：

| 实现 | 原理 | 代价 | 适用 |
| --- | --- | --- | --- |
| `SeizeInput` | 抢占前台 + `SendInput` | 会抢焦点，用户不能动鼠标 | 普通窗口 |
| `MessageInput` | `PostMessage/SendMessage` 发 `WM_LBUTTONDOWN`，甚至移动窗口对齐光标 | 不抢焦点，但要伪造 `lParam` | 后台点击 |
| `InterceptionInput` | 内核驱动级输入 | 需装驱动 | 反作弊强的场景 |
| `AnchoredTouchInput` | `InjectSyntheticPointerInput` 注入合成指针 | 需 Win10 1809+ | 触摸类目标 |
| `LegacyEventInput` | 老的 `mouse_event` | 已废弃 | 兼容 |

对本项目（网页自动化）真正有用的是其中**两个可靠性机制**，已移植：

- **`ensure_hittable`**——点之前先确认这个坐标上最上层就是目标元素；不是的话临时放行遮罩。网页上大量「点了没反应」都是这个原因。
- **`wait_for_contact_active`**——点完不是固定 `sleep`，而是轮询确认状态真的变了。

详见下文。

### 为什么网页会「点了没反应」

很多考试系统（超星、雨课堂、各类网校）的「下一题」不是一个真正的按钮，而是：

- `<div class="arrow">` / `<span>下一页</span>` 这类普通元素
- 画在 `<canvas>` 上的热区
- 用 React 合成事件、或监听在 `document` 上

对这类页面，`el.click()` 派发的事件 `isTrusted` 恒为 `false`，站点会直接忽略——表现就是**答案选中了，但「下一题」怎么点都不动**。

程序对此做了三级降级，从最可靠的一级开始尝试：

| 级别 | 做法 | 事件可信 | 何时使用 |
| --- | --- | --- | --- |
| 1 | **真实鼠标**：Playwright 的 `page.mouse`（CDP `Input.dispatchMouseEvent`） | ✅ `isTrusted=true` | 默认先试这个 |
| 2 | 页面内派发完整序列：`pointerover → pointerdown → mousedown → mouseup → click` | ❌ | 鼠标坐标点不到（元素被遮挡）时 |
| 3 | 回读页面指纹确认是否真的翻页了 | — | 每次都做，失败会如实报告 |

> 真实鼠标优先是有原因的：先点真实鼠标，就不会出现「DOM 点击已经翻页了、又补一次鼠标」导致**跳过一题**的情况。

**扩展端**：勾选「真实鼠标点击」后，扩展会通过 `chrome.debugger` 调用 CDP 发真实鼠标事件。首次使用浏览器会弹一次「正在调试此浏览器」的提示条，属于正常现象，用完自动断开。

**翻页按钮识别**：除了 `button/[class*=btn]` 这类显式选择器，还会扫描「短文本（≤16 字）+ `cursor:pointer`」的普通元素，所以 `<div>下一题</div>` 也能认出来。内置词表见 `extension/page-actions.js` 的 `NEXT_TEXT_RE`，站点用词特殊时可以自己加。

### 参考 MAA 加的两个可靠性机制

点击这块参考了 [MAA](https://github.com/MaaAssistantArknights/MaaAssistantArknights) 的 `MaaWin32ControlUnit`。它把鼠标输入拆成 `SeizeInput` / `MessageInput` / `InterceptionInput` / `AnchoredTouchInput` / `LegacyEventInput` 五套实现，其中两个细节对网页同样适用，已经移植过来：

**1. `ensure_hittable`——先确认点得到，再点**

页面上常见的情况是按钮本身没问题，但上面盖着一层东西：

- loading 蒙层（转圈时全屏半透明）
- 固定的顶栏 / 底栏 / 悬浮客服球
- cookie 提示条、公告横幅
- 更隐蔽的：`position:fixed` 的**透明**遮罩

此时 `elementFromPoint` 返回的不是按钮，真实鼠标点下去落在遮罩上，事件被吃掉——**表现就是「点了完全没反应」，而且没有任何报错**。

现在 `locateNext()` 会返回 `hittable` 和 `coveredBy`（遮挡者标签+类名）。发现被遮挡时，`clickNext()` 会先给遮罩临时加 `pointer-events:none`，点完立刻还原（不会永久改动页面样式）。

**2. `wait_for_contact_active`——点完确认生效，而不是固定等 500ms**

固定等待在快站点上白等、在慢站点上不够。改成轮询页面指纹（URL + 输入框数 + 正文前 500 字，且去掉倒计时数字），最多等 1.2 秒，一变化立刻继续。

### 还是点不动？用诊断功能

```bash
node cli.js --attach http://127.0.0.1:9222 --match 你的网址片段 --diagnose
```

或者界面上点「诊断页面」。它会列出：

- 页面上所有被识别为「下一题 / 提交」的元素（标签、文字、坐标、尺寸、是否禁用）
- 页面有几个 `canvas`（内容画在画布上，DOM 里读不到）
- 页面有几个 `iframe`（题目可能在里面，主文档读不到）

对着输出就能判断是「按钮词表没覆盖」还是「内容在 canvas/iframe 里」。后两种情况需要额外适配，不是鼠标点击能解决的。

## 逐题作答（自动下一题）

一页一题的试卷，勾上「逐题作答」或加 `--loop`，程序会：识别 → 推理 → 点选 → 点「下一题」→ 等页面变化 → 继续，直到做完。

**怎么判断翻页成功**：比较点击前后的「页面指纹」——URL + 输入框数量 + 去掉倒计时后的正文前 500 字。
倒计时、光标闪烁这类每帧都在变的内容会被过滤掉，不会误判。点了「下一题」后最多等 8 秒，指纹变了才继续。

**什么时候停**：

| 原因 | 含义 |
| --- | --- |
| `not-found` | 页面上没有「下一题」按钮，通常就是最后一题 |
| `next-disabled` | 按钮存在但被禁用，最后一题 |
| `only-submit` | 只剩「提交」按钮，且没勾「最后一题自动提交」 |
| `no-change` | 点了但页面 8 秒没变化，可能是翻页动画卡住或已到末尾 |
| `max-pages` | 达到页数上限（默认 60） |

**安全**：默认不点提交按钮，只把题答完。要提交必须显式勾选或加 `--submit`。

未匹配到选项时不会乱点，而是在结果里提示"未点选"，由你手动选择。

## 测试

```bash
npm test                 # 全部 509 项（离线 15 + 协议 8 + 截断兜底 8 + 题干去重 20 + 多选 18 + 逐题 17 + 真实鼠标 13 + 遮罩 12 + 像素 14 + 视觉 22 + 识别方式 15 + 选页 21 + iframe 23 + 跨域 iframe 16 + 跨域读取 16 + Element UI 自绘 20 + 监测 13 + 识别一次就停 20 + 监测截图 14 + 扩展监测 11 + Edge 监测 11 + watch-retry 14 + watch-lna 11 + 整页跳转 14 + 慕课优化 30 + 长页 14 + 长页真实链路 6 + 长页分屏对齐 9 + 单屏缓存 12 + 截图去重 16 + 版本自检 11 + 附加 11 + 扩展 34）
npm run check-ext        # 检查浏览器里装的扩展是不是最新的（浏览器运行时结果仅供参考）
npm run test:watch       # 只跑监测模式相关的四套（13 + 11 + 11 + 9）
npm run test:edge        # 只跑 Edge 相关：选页判定 21 + Edge 监测 11 + 界面标签页标注 9
npm run test:ext         # 只跑扩展相关：Chrome 监测 11 + Edge 监测 11 + 版本自检 11 + 扩展 34
node test/e2e.js         # 离线端到端：LLM 层 + 浏览器层 + 服务层
node test/protocol.js    # 协议层：请求格式、图片 payload、重试、超时
node test/truncation.js  # 输出截断兜底：finish_reason=length 自动翻倍重试、不再默认选 A、漏题补问
node test/dedupe.js      # 题干去重：全角/半角、题号前缀、LaTeX 写法差异不重复计题
node test/multi.js       # 多选题：单选/多选混合页、ABC 全选、改答案不残留
node test/multi-real.js  # 用真实模型跑多选页（需配置密钥）
node test/advance.js     # 逐题推进：4 页测验，验证翻页、停止条件、maxPages、真实 DOM 停留位置
node test/pick.js        # 选页：Edge 新标签页(ntp.msn.cn)算自带页、match 未命中不静默兜底
node test/iframe.js      # iframe（同源）：grabPage 穿透、点选坐标换算、逐题翻页
node test/iframe-cross.js # 跨域 iframe：页面内读不到，Playwright 逐 frame 读 + 翻页 + 点选（坐标换算到顶层）
node test/iframe-ext.js  # 跨域读取：直接用扩展的 frame-reader.js 验证逐 frame 读取与合并
node test/elradio.js     # Element UI 自绘选项：原生 input 被 opacity:0 隐藏时仍能点选（单选/多选/改答案）
node test/attach.js      # 附加模式：起真实浏览器、列标签页、附加作答、验证浏览器没被关掉
node test/extension.js   # 扩展：manifest 合法性、ID 推导、版本一致性、真实加载（用 Edge）、注入生产脚本、CORS
node test/trusted.js     # 真实鼠标：页面只认 isTrusted 事件时，能否翻页成功
node test/overlay.js     # 遮罩：按钮被透明蒙层盖住时，能否识别并穿透点击
node test/pixels.js      # 纯算法：PNG 解码、灰度、模糊、圆圈检测与分组精度
node test/visual.js      # 视觉坐标模式：canvas 页面（DOM 读不到）能否看图作答
node test/recognize-mode.js  # 识别方式：auto 会用文本补全，image 只认截图、完全不碰文本
node test/recognize-mode-real.js  # 真实模型对比：canvas + 隐藏干扰文本，image 只答眼前那题
node test/watch.js       # 监测模式：测试脚本扮演用户翻页，验证程序只识别不点击、缓存生效
node test/watch-image.js # 监测 + 只认截图：canvas 翻页时 DOM 文本不变，靠画面哈希发现变化
node test/watch-ext.js   # 扩展监测：真实加载扩展、浮层出现/更新/消失、checked 恒为 0
node test/watch-edge.js  # Edge 监测：同一份扩展在 Edge 里也能起浮层、跟翻页、不点页面
node test/watch-retry.js # 监测失败后自动重试/退避、倒计时归一化、成功后不重复请求
node test/watch-once.js  # 识别一次就停：扩展浮层停轮询留答案、服务端 runWatch 退出
node test/watch-lna.js   # 本地网络访问：非回环页面上 content script 直连被拦，经 background 转发成功
node test/watch-nav.js   # 整页跳转自动续监测：一题一页、点下一题整页跳转后浮层自动回来，停止后不再拉起
node test/mathjax.js     # 慕课优化：MathJax/KaTeX 公式还原、rootSel 排除公告页脚、浮层不进截图、站点配置存读
node test/longpage.js    # 长页监测：同页多题需向下滚时逐屏截图、滚回原位、不点击
node test/longpage-srv.js # 长页 + 真实服务端：多张截图逐张识别后合并成多题
node test/shot-cache.js  # 长页单屏缓存 + 有限并发：只重识变化的那一屏，结果仍按屏幕顺序合并
node test/version.js     # 版本自检：磁盘上的扩展更新后，popup 能否发现并提示重新加载
node test/ui-smoke.js    # 界面冒烟（需先启动服务，默认端口 7799）
node test/ui-attach.js   # 界面冒烟：标签页列表 + 全流程作答
node test/ui-advance.js  # 界面冒烟：逐题作答的分页渲染（需服务在 7788 运行）
node test/ui-visual.js   # 界面冒烟：视觉坐标模式跑 canvas 页面
node test/ui-watch.js    # 界面冒烟：监测模式按钮、答案渲染、停止恢复
node test/ui-recognize-mode.js  # 界面冒烟：识别方式下拉框存在、能切 image、请求体带 recognizeMode
node test/ui-watch-image.js     # 界面冒烟：监测 + 只认截图跑 canvas 页面，能出答案
node test/ui-edge.js            # 界面冒烟：Edge 标签页列表把自带页标灰、点它不被选中
```

测试全程离线：用 `apiKey: "mock"` 触发内置模拟模型，用本地 HTML 题库页做真实浏览器点击，并回读 DOM 校验。

## 目录结构

```
quiz-solver/
├── server.js             # HTTP 服务 + SSE 进度 + 静态资源 + /api/tabs + /api/solve-page + /api/watch
├── cli.js                # 命令行入口
├── open-browser.js       # 一键启动可附加（带调试端口）的浏览器
├── config.example.json   # 配置模板
├── AI_GUIDE.md           # 给 AI Agent 的操作手册（速查 / 全部接口与字段 / 排错表）
├── src/
│   ├── config.js         # 配置加载（文件 + 环境变量 + DSH 凭据引用）
│   ├── llm.js            # OpenAI 兼容客户端 / 提示词 / JSON 容错 / mock
│   ├── browser.js        # 启动/附加浏览器、选页、截图、文本抽取、真实鼠标点选/翻页、诊断
│   ├── image.js          # PNG 解码 / 灰度 / 模糊 / 圆圈检测 / 分组（视觉定位）
│   ├── visual.js         # 视觉坐标模式：截图 → 模型看懂 → 像素算坐标 → 点击
│   ├── shots.js          # 截图落盘
│   └── pipeline.js       # 主流程编排（单页 / 逐题推进 / 视觉模式 / 监测模式）
├── extension/            # 浏览器扩展（MV3）
│   ├── manifest.json
│   ├── popup.html/js/css # 点图标即用
│   ├── background.js     # 右键菜单 + Alt+Shift+S / Alt+Shift+W
│   ├── watcher.js        # 监测模式：页面变化就重新识别，答案浮在右下角
│   ├── frame-reader.js   # 逐 frame 读取（跨域 iframe 里的题目靠它）
│   └── page-actions.js   # 页面内点选/取文本/找按钮（与 Playwright 共用）
├── public/               # 网页界面
├── test/                 # 测试
├── tools/                # 辅助工具
│   ├── check-ext.js      # 检查浏览器里装的扩展版本/权限/命令
│   ├── focus2.ps1        # 强制把某个窗口切到前台（SetForegroundWindow 被系统拒绝时用）
│   ├── shot-edge.ps1     # DPI 感知地截浏览器窗口
│   └── printwin.ps1      # 用 PrintWindow 抓窗口（被别的窗口挡住时也能截）
└── out/                  # 截图输出
```

## 注意事项

- **请仅用于学习、自测、无障碍辅助等正当场景**；遵守目标网站的服务条款，不要用于考试作弊或大规模刷题。
- 自动提交默认关闭（`autoSubmit: false`），避免误提交；确认页面结构后再开启。
- 识图质量取决于模型与图片清晰度；数学公式建议使用支持公式的视觉模型。
- 页面若是 Canvas 绘制（如部分在线考试系统），用 `--visual` 视觉坐标模式，坐标由图像算法算，不依赖 DOM。题目在 iframe 里（含跨域）则不需要特殊处理——程序会逐 frame 读取，扩展也支持。
- 监测模式不会点击页面，但**每次页面变化都会调用一次模型**；同一页有缓存（30 分钟），来回翻页不会重复花钱。间隔调小（如 1000ms）响应更快，但也更容易触发识别。
- Edge 用户注意：Edge 的新标签页地址是 `https://ntp.msn.cn/edge/ntp?...`，程序会把它当「浏览器自带页」跳过。如果界面提示「没有可用的题目页面」，说明那个题目标签页已经关掉了，重新打开即可。
