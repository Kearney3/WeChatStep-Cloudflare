# 在 Cloudflare 上部署 WeChatStep

Cloudflare 版使用 Workers、Static Assets、D1 和 Cron Triggers。管理页支持多账号、单次或批量执行、每日定时和逐步模式，时间按北京时间显示和判断。

## 一键部署

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https%3A%2F%2Fgithub.com%2FKearney3%2FWeChatStep-Cloudflare)

1. 登录 GitHub 和 Cloudflare，确认新仓库及 Worker 名称。保留自动填入的 `npx cf build` 和 `npx cf deploy --prebuilt`。首次构建部署 Worker 并配置 D1 绑定。
2. 在 **Workers & Pages → 你的 Worker → Bindings** 确认 `DB` 指向的数据库。在 D1 详情复制数据库 ID。克隆按钮创建的 GitHub 仓库，用 Node.js 24 LTS 从仓库根目录执行：

   ```sh
   npm ci
   npx cf auth login
   export WECHATSTEP_D1_ID='填入绑定的 D1 数据库 ID'
   npx cf d1 migrations apply "$WECHATSTEP_D1_ID"
   ```

   登录身份可访问多个 Cloudflare 账户时，通过 `npx cf auth whoami` 确认目标账户，再设置 `CLOUDFLARE_ACCOUNT_ID`。

3. 在 **Workers & Pages → 你的 Worker → Settings → Variables and Secrets** 添加以下三个 **Secret**。管理员用户名和密码可直接填写原值。

   | Secret | 如何生成和使用 |
   | --- | --- |
   | `CREDENTIAL_KEY` | 运行 `openssl rand -base64 32`，复制输出。它用于加密 Zepp Life 密码，恢复 D1 时需要同一份密钥。 |
   | `ADMIN_USERNAME` | 管理页登录用户名。 |
   | `ADMIN_PASSWORD` | 管理页登录密码。 |

4. 打开 Worker 地址，用设置的管理员用户名和密码登录，添加账号并点「验证登录」。部署按钮会创建 Worker 和 D1 绑定，数据库迁移和 Secret 需要按上述步骤完成。首次构建遇到 D1 自动创建失败时，可改用命令行部署。

建议在 **Settings → Build → Build variables and secrets** 填入当前 `WECHATSTEP_D1_ID` 及 `WECHATSTEP_WORKER_NAME`，以便后续构建明确使用同一个数据库和 Worker。运行时 Secret 继续通过 **Variables and Secrets** 管理。

## 命令行部署

使用 Node.js 24 LTS 安装依赖并登录 Cloudflare。新建 D1 后，从返回数据复制数据库 ID。

```sh
npm ci
npx cf auth login
npx cf d1 create --name wechat-step-cloudflare
export WECHATSTEP_D1_ID='填入 D1 数据库 ID'
npx cf d1 migrations apply "$WECHATSTEP_D1_ID"
```

运行 `openssl rand -base64 32` 生成 Zepp Life 凭据加密密钥。将加密密钥、管理员用户名和密码写入仅自己可读的本地 `.env.worker-secrets.json` 文件，再部署。

```json
{
  "CREDENTIAL_KEY": "填入加密密钥",
  "ADMIN_USERNAME": "填入管理员用户名",
  "ADMIN_PASSWORD": "填入管理员密码"
}
```

```sh
export WECHATSTEP_AUTH_MODE=password
npm run deploy -- --no-provision --secrets-file .env.worker-secrets.json
```

自定义 Worker 名称时设置 `WECHATSTEP_WORKER_NAME`。后续部署前先应用 D1 迁移，已有 Secret 可通过 Worker 设置管理。

### 管理员会话

管理员用户名和密码直接配置为 Worker Secret。会话最长 12 小时，点击右上角「退出登录」会撤销当前会话。修改用户名或密码后，旧会话会失效。更改管理员登录信息时继续使用原来的 `CREDENTIAL_KEY`。

已使用旧版密码哈希的实例，请在升级前配置 `ADMIN_USERNAME` 和 `ADMIN_PASSWORD`。新版只读取这两个 Secret，升级后需要重新登录；旧的 `ADMIN_PASSWORD_HASH` 可从该 Worker 移除。

### Cloudflare Access 模式

需要沿用 Cloudflare Access 时，在 Worker 的 **Access** 页签开启保护并限制管理员邮箱。从 Zero Trust 的应用详情取得 **Application Audience (AUD) Tag**，配合团队域名设置以下构建变量，或者在命令行部署前导出同名环境变量。

| 变量 | 值 |
| --- | --- |
| `WECHATSTEP_AUTH_MODE` | `access` |
| `WECHATSTEP_ACCESS_TEAM` | 团队域名，例如 `your-team.cloudflareaccess.com`，不加 `https://` |
| `WECHATSTEP_ACCESS_AUD` | Access 应用的 Audience Tag |

已配置 Access 变量的旧实例会自动沿用 Access 模式。新实例默认使用内置密码模式。两种模式都需要 `CREDENTIAL_KEY`。点击「退出登录」会交由 Cloudflare Access 结束会话，同一团队的其他 Access 应用可能也会要求重新登录。 [Cloudflare Access 配置](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)

## 导入旧版数据

在管理页的「调度设置」选取旧版 `data/accounts.json`。每次最多 25 个账号，同名账号跳过。文件包含旧版明文密码，请从本机经过 Access 保护的 HTTPS 页面上传。导入会保留账号启停状态、默认时间和旧版保存的运行日期或时段。切换时先停掉旧版的调度，避免两个实例在同一时间提交。

## GitHub 自动部署

把 fork 接到 [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/)。构建根目录用仓库根目录，部署命令用 `npm run deploy -- --no-provision`。在构建变量中配置 `WECHATSTEP_D1_ID`，自定义名称时同时设置 `WECHATSTEP_WORKER_NAME`。使用 Access 时添加对应的构建变量。首次部署和以后拉取新迁移时，从 CLI 应用 D1 迁移。按所选登录方式设置 Worker 的运行时 Secret。

## 执行与验证

- 一个每分钟触发的 Cron 处理到期任务和手动队列。每次最多执行三个不同账号，其余顺延。近期记录每 30 秒刷新。
- 登录或取令牌时遇到网络故障、上游 5xx 或限流，或者提交接口明确返回 HTTP 429 时，任务会自动重试最多两次，分别等待至少 1 分钟和 5 分钟，并遵守上游的 `Retry-After`。执行记录会显示下次可重试的北京时间。
- 账号密码错误、提交结果不确定等情况不会自动重试。定时任务的执行窗口为 15 分钟，重试不会跨北京时间的日期。
- 标记为「结果未知」的任务可能已被上游接收。系统保留记录，请在再次手动提交前查看 Zepp Life。完成的记录保留 30 天。
- `npm run check` 做静态类型检查。 `npm test` 构建 Worker 后，用本地 Workers 运行时、D1 和模拟的 Access、Zepp 接口测试主流程。 `npm run deploy -- --dry-run` 校验部署打包。
