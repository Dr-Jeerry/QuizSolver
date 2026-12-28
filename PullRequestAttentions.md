Pull Request 须知

1. 提交前请删除全部测试文件，配置项中涉及个人的信息（APIKey等）
2. 提交须更新README.md中的相关说明以及更新历史。更新历史格式：

### v版本号（yyyy.mm.dd）

Pull Requests from 提交者
(修改内容 ...)

3. 以上内容一并加入修改说明内，这是commit标题：

v版本号 from 提交者

这是commit说明：

更新内容：...

改动文件：...

4. 版本规则：每次改动版本号 +0.1（如 2.3.1 → 2.3.2），除非明确要求大版本更新；版本号需同步改 `package.json`、`extension/manifest.json`、`extension/background.js` 的 `BUILD_VERSION`.