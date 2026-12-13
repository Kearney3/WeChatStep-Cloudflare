# 在 Cloudflare 上部署 WeChatStep

Cloudflare 版使用 Workers、Static Assets、D1 和 Cron Triggers。管理页支持多账号、单次或批量执行、每日定时和逐步模式，时间按北京时间显示和判断。

## 一键部署

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https%3A%2F%2Fgithub.com%2FKearney3%2FWeChatStep-Cloudflare)

1. 登录 GitHub 和 Cloudflare，选择用于托管项目的 Cloudflare 账户，确认新仓库及 Worker 名称，然后点部署。保留 Cloudflare 自动填入的 `npx cf build` 和 `npx cf deploy --prebuilt`。首次构建会部署 Worker 并自动创建或绑定 D1。
2. 在 **Workers & Pages → 你的 Worker → Bindings** 确认 `DB` 绑定指向哪个数据库，在 D1 数据库详情复制 ID。克隆按钮创建的 GitHub 仓库，在仓库根目录应用迁移。使用 Node.js 24 LTS。

   ```sh
   npm ci
   npx cf auth login
   export WECHATSTEP_D1_ID='填入绑定的 D1 数据库 ID'
   npx cf d1 migrations apply "$WECHATSTEP_D1_ID"
   ```

   登录身份可访问多个 Cloudflare 账户时，先用 `npx cf auth whoami` 确认账户，再设置 `CLOUDFLARE_ACCOUNT_ID`。

3. 在终端运行 `openssl rand -base64 32` 生成密钥。在 **Workers & Pages → 你的 Worker → Settings → Variables and Secrets** 新增名为 `CREDENTIAL_KEY` 的 **Secret**。保留密钥备份，恢复数据库时仍需使用同一把密钥。
4. 在 Worker 的 **Access** 页签开启 Cloudflare Access，保护全部流量。通过 Zero Trust 的 Access 应用策略，只允许指定管理员邮箱登录。在该应用的设置中复制 **Application Audience (AUD) Tag**，并记下团队域名，例如 `your-team.cloudflareaccess.com`。
5. 在 **Workers & Pages → 你的 Worker → Settings → Build → Build variables and secrets** 添加以下构建变量，并推送一次提交触发重新部署。首次部署后入口可能返回 403，直到 Access 应用和构建变量都配置完毕。

   | 构建变量 | 填写内容 |
   | --- | --- |
   | `WECHATSTEP_D1_ID` | 步骤 2 的 D1 数据库 ID |
   | `WECHATSTEP_ACCESS_TEAM` | 团队域名，只填域名，不加 `https://` |
   | `WECHATSTEP_ACCESS_AUD` | 步骤 4 的 Application Audience Tag |
   | `WECHATSTEP_WORKER_NAME` | 按钮部署时实际创建的 Worker 名称 |

   ```sh
   git commit --allow-empty -m "Configure Cloudflare deployment"
   git push
   ```

6. 新构建成功后，从 Worker 的地址经 Access 登录。添加已绑定微信的 Zepp Life 账号，先点「验证登录」，保存后点账号行中的「执行」。在「最近执行」及微信运动中确认结果。

部署按钮的首次构建负责创建资源。D1 迁移、运行时 Secret 和 Access 需完成上面的初始化步骤。若首次构建无法自动创建 D1，可使用下面的命令行流程手动创建并绑定。

## 命令行部署

1. 用 Node.js 24 LTS 安装依赖并登录 Cloudflare。创建 D1 后，从返回数据复制数据库 ID。

   ```sh
   npm ci
   npx cf auth login
   npx cf d1 create --name wechat-step-cloudflare
   export WECHATSTEP_D1_ID='填入 D1 数据库 ID'
   npx cf d1 migrations apply "$WECHATSTEP_D1_ID"
   ```

2. 创建覆盖整个 Worker 地址的 [Cloudflare Access 应用](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)，把访问策略限制到管理员。默认 Worker 名为 `wechat-step-cloudflare`。如需先创建 Worker 再从该 Worker 的 Access 面板开启保护，可以暂时省略下面两个 Access 变量完成首次部署，此时 Worker 会拒绝网页和 API 请求。取得 Access 应用的 Audience Tag 后设置变量并重新部署。

   ```sh
   export WECHATSTEP_ACCESS_TEAM='你的团队.cloudflareaccess.com'
   export WECHATSTEP_ACCESS_AUD='填入 Access Application Audience Tag'
   ```

   `WECHATSTEP_ACCESS_TEAM` 只填团队域名。使用自定义 Worker 名时，另设 `WECHATSTEP_WORKER_NAME`，并在 Access 和 Workers Builds 中使用同一个名字。启用自定义域名后，也应确保 Access 覆盖整个域名。

3. 生成 32 字节加密密钥，随第一次部署写入 Worker Secret。保管同一份密钥，恢复 D1 后也需要用它解密。下面的命令会拒绝覆盖已有密钥文件。

   ```sh
   (set -C; umask 077; printf 'CREDENTIAL_KEY=%s\n' "$(openssl rand -base64 32)" > .env.worker-secrets)
   npm run deploy -- --no-provision --secrets-file .env.worker-secrets
   ```

   后续部署使用 `npm run deploy -- --no-provision`。如果要补设密钥，可在 Cloudflare 控制台给 Worker 添加名为 `CREDENTIAL_KEY` 的 Secret。密钥变化后，已存账号需要重新保存密码。

4. 从 Access 登录后打开管理页，添加一个已绑定微信的测试账号。点击「执行」后在「最近执行记录」查看处理结果，并在 Zepp Life 和微信运动分别确认同步。

## 导入旧版数据

在管理页的「调度设置」选取旧版 `data/accounts.json`。每次最多 25 个账号，同名账号跳过。文件包含旧版明文密码，请从本机经过 Access 保护的 HTTPS 页面上传。导入会保留账号启停状态、默认时间和旧版保存的运行日期或时段。切换时先停掉旧版的调度，避免两个实例在同一时间提交。

## GitHub 自动部署

把 fork 接到 [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/)。构建根目录用仓库根目录，部署命令用 `npm run deploy -- --no-provision`。在构建变量中配置 `WECHATSTEP_D1_ID`、`WECHATSTEP_ACCESS_TEAM`、`WECHATSTEP_ACCESS_AUD`，自定义名称时同时设置 `WECHATSTEP_WORKER_NAME`。D1 迁移在首次部署前从 CLI 应用，`CREDENTIAL_KEY` 配置在 Worker 的运行时 Secret 中。

## 执行与验证

- 一个每分钟触发的 Cron 处理到期任务和手动队列。每次最多执行三个不同账号，其余顺延。近期记录每 30 秒刷新。
- 登录或取令牌时遇到网络故障、上游 5xx 或限流，或者提交接口明确返回 HTTP 429 时，任务会自动重试最多两次，分别等待至少 1 分钟和 5 分钟，并遵守上游的 `Retry-After`。执行记录会显示下次可重试的北京时间。
- 账号密码错误、提交结果不确定等情况不会自动重试。定时任务的执行窗口为 15 分钟，重试不会跨北京时间的日期。
- 标记为「结果未知」的任务可能已被上游接收。系统保留记录，请在再次手动提交前查看 Zepp Life。完成的记录保留 30 天。
- `npm run check` 做静态类型检查。 `npm test` 构建 Worker 后，用本地 Workers 运行时、D1 和模拟的 Access、Zepp 接口测试主流程。 `npm run deploy -- --dry-run` 校验部署打包。
