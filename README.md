# WeChatStep Cloudflare

通过网页管理多个 Zepp Life 账号，按北京时间定时提交步数，并通过已绑定的 Zepp Life 同步通道更新微信运动。

应用由 Cloudflare Workers 托管，Static Assets 提供管理页，D1 保存账号和执行结果，Cron Triggers 负责定时和手动任务队列。管理页通过 Cloudflare Access 登录，账号密码以加密形式保存在 D1。

## 部署与验证

- [Cloudflare 部署指南](docs/cloudflare.md)
- 本地类型检查和集成测试使用 Node.js 24 LTS，执行 `npm ci`、`npm run check` 和 `npm test`。

## 使用

1. 在 Zepp Life 中将账号绑定到微信运动。
2. 登录管理页，添加账号并选择「定时一次」或「全天逐步」。定时一次支持为账号指定时间，默认时间可在调度设置中调整。添加或编辑时可先点「验证登录」，已保存账号也可直接从列表验证。验证只检查 Zepp Life 登录和应用令牌。
3. 点击「执行」或「全部执行」将任务加入队列，在「最近执行」查看进度和结果。如果已有旧版 `accounts.json`，可通过调度设置导入。

本项目供个人学习和研究。使用前请确认符合相关平台规则。

源自 [ytszzp/WeChatStep](https://github.com/ytszzp/WeChatStep)，步数提交逻辑参考 [redgreat/stepwong](https://github.com/redgreat/stepwong)。许可证见 [LICENSE](LICENSE)。
