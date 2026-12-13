# WeChatStep Cloudflare

通过网页管理多个 Zepp Life 账号，按北京时间定时提交步数，并通过已绑定的 Zepp Life 同步通道更新微信运动。

应用由 Cloudflare Workers 托管，Static Assets 提供管理页，D1 保存账号和执行结果，Cron Triggers 处理定时和手动任务。管理页默认使用内置管理员用户名和密码登录，也支持 Cloudflare Access。Zepp Life 账号密码加密保存在 D1。

## 一键部署到 Cloudflare

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https%3A%2F%2Fgithub.com%2FKearney3%2FWeChatStep-Cloudflare)

1. 点击按钮，登录 Cloudflare 和 GitHub，选择仓库与 Worker 名称，然后部署。Cloudflare 会创建新仓库、Worker 和 D1 绑定。
2. 对绑定的 D1 数据库应用迁移，给 Worker 添加 `CREDENTIAL_KEY`、`ADMIN_USERNAME` 和 `ADMIN_PASSWORD` 三个 Secret。
3. 打开 Worker 地址，用设置的管理员用户名和密码登录，再添加已绑定微信的 Zepp Life 账号。

[查看一键部署后的完整配置步骤](docs/cloudflare.md#一键部署) · [使用命令行部署](docs/cloudflare.md#命令行部署) · [配置 Cloudflare Access](docs/cloudflare.md#cloudflare-access-模式)

## 操作说明

| 操作 | 在管理页如何使用 |
| --- | --- |
| 添加或编辑账号 | 点击「添加账号」或账号行里的「编辑」，填写邮箱或手机号、密码和步数范围。编辑时密码留空会沿用原密码。 |
| 验证登录 | 在账号表单或列表里点「验证登录」。验证只检查 Zepp Life 登录和应用令牌。 |
| 设置执行时间 | 「定时一次」使用账号的单独时间，留空则使用「调度设置」里的默认时间。「全天逐步」在北京时间 08:00、11:00、14:00、17:00、20:00、22:00 分次提交。 |
| 手动执行 | 「执行」将当前账号加入队列，「全部执行」将已启用账号加入队列。Cron 每分钟处理一次队列。 |
| 查看结果和重试 | 在「最近执行」查看结果。临时故障最多自动重试两次，记录会显示下次可重试时间。遇到「结果未知」时，先核对 Zepp Life 中的记录。 |
| 导入旧版账号 | 在「调度设置」展开「导入旧版账号」并选取 `accounts.json`，每次最多导入 25 个账号，同名账号会跳过。 |

首次设置前请在 Zepp Life 中绑定微信运动。首次执行后，可分别在 Zepp Life 和微信运动检查同步结果。

## 系统截图

以下截图使用演示账号和执行记录。

### 桌面端

![桌面管理页，显示账号列表、调度设置和等待重试记录](docs/screenshots/desktop.png)

### 手机端

<img src="docs/screenshots/mobile.png" alt="手机管理页，账号列表、执行记录和调度设置按单列排列" width="390">

登录后可点击管理页右上角的「退出登录」。

## 本地验证

使用 Node.js 24 LTS 运行 `npm ci`、`npm run check` 和 `npm test`。

本项目供个人学习和研究。使用前请确认符合相关平台规则。

源自 [ytszzp/WeChatStep](https://github.com/ytszzp/WeChatStep)，步数提交逻辑参考 [redgreat/stepwong](https://github.com/redgreat/stepwong)。许可证见 [LICENSE](LICENSE)。
