import { createRemoteJWKSet, jwtVerify } from "jose";
import { login, loginRedirect, logout, sessionAuthorized } from "./auth";
import { credentialKey, decryptPassword, encryptPassword } from "./credentials";
import { enqueueManual, runScheduled } from "./jobs";
import { beijingTime, defaultSchedule, gradualHours, maskUser, validSchedule, validUser } from "./model";
import { authenticateZepp } from "./zepp";

interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  CREDENTIAL_KEY: string;
  AUTH_MODE: "password" | "access";
  ADMIN_USERNAME?: string;
  ADMIN_PASSWORD?: string;
  LOGIN_LIMIT?: RateLimit;
  ACCESS_TEAM: string;
  ACCESS_AUD: string;
}

let verifiers = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

async function accessAuthorized(request: Request, env: Env): Promise<boolean> {
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!token || !env.ACCESS_AUD || !/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(env.ACCESS_TEAM)) {
    return false;
  }
  const issuer = `https://${env.ACCESS_TEAM}`;
  let verifier = verifiers.get(issuer);
  if (!verifier) {
    verifier = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer));
    if (verifiers.size >= 4) verifiers = new Map();
    verifiers.set(issuer, verifier);
  }
  try {
    await jwtVerify(token, verifier, { issuer, audience: env.ACCESS_AUD, algorithms: ["RS256"], requiredClaims: ["exp"] });
    return true;
  } catch {
    return false;
  }
}

function json(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}

function error(msg: string, status: number) {
  return json({ ok: false, msg }, status);
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function accountInput(body: Record<string, unknown>) {
  const user = typeof body.user === "string" ? body.user.trim() : "";
  const min = Number(body.min ?? 18000);
  const max = Number(body.max ?? 25000);
  const schedule = body.schedule ?? "";
  const mode = body.mode ?? "immediate";
  const pwd = body.pwd ?? "";
  if (!validUser(user) || typeof pwd !== "string" || pwd.length > 1024 ||
      !Number.isSafeInteger(min) || !Number.isSafeInteger(max) ||
      Math.min(min, max) < 1 || Math.max(min, max) > 100000 ||
      (schedule !== "" && !validSchedule(schedule)) || (mode !== "immediate" && mode !== "gradual") ||
      (body.enabled !== undefined && typeof body.enabled !== "boolean")) return null;
  return { user, pwd, min: Math.min(min, max), max: Math.max(min, max), mode, schedule, enabled: body.enabled };
}

const accountColumns = "(user, credential, device_id, min_steps, max_steps, mode, schedule, enabled)";

function savedAccount(db: D1Database, user: string) {
  return db.prepare("SELECT credential, device_id FROM accounts WHERE user = ?")
    .bind(user).first<{ credential: string; device_id: string }>();
}

async function renameAccount(env: Env, originalUser: string, account: NonNullable<ReturnType<typeof accountInput>>) {
  const source = await savedAccount(env.DB, originalUser);
  if (!source) return error("原账号不存在，请刷新列表", 404);
  const { user, pwd, min, max, mode, schedule, enabled } = account;
  const key = await credentialKey(env.CREDENTIAL_KEY);
  let password = pwd;
  if (!password) {
    try {
      password = await decryptPassword(key, originalUser, source.credential);
    } catch {
      return error("无法读取已保存的密码，请填写密码后再保存", 409);
    }
  }
  const credential = await encryptPassword(key, user, password);
  const deviceId = crypto.randomUUID();

  // Gate follow-up writes on the device ID of the row created by this transaction.
  const [inserted] = await env.DB.batch([
    env.DB.prepare(`
      INSERT INTO accounts (user, credential, device_id, min_steps, max_steps, mode, schedule, enabled, last_run_date, last_slot)
      SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, COALESCE(?8, enabled), last_run_date, last_slot
      FROM accounts AS source
      WHERE user = ?9 AND credential = ?10 AND device_id = ?11
        AND NOT EXISTS (SELECT 1 FROM jobs WHERE account_user = source.user AND status = 'running')
      ON CONFLICT(user) DO NOTHING
    `).bind(user, credential, deviceId, min, max, mode, schedule, enabled == null ? null : Number(enabled),
      originalUser, source.credential, source.device_id),
    env.DB.prepare(`
      UPDATE jobs SET account_user = ?1,
        message = CASE WHEN status = 'pending' THEN '账号名称已更改，原任务已取消' ELSE message END,
        finished_at = CASE WHEN status = 'pending' THEN ?2 ELSE finished_at END,
        status = CASE WHEN status = 'pending' THEN 'cancelled' ELSE status END
      WHERE account_user = ?3 AND EXISTS (SELECT 1 FROM accounts WHERE user = ?1 AND device_id = ?4)
    `).bind(user, Date.now(), originalUser, deviceId),
    env.DB.prepare(`
      DELETE FROM accounts WHERE user = ?1
        AND EXISTS (SELECT 1 FROM accounts WHERE user = ?2 AND device_id = ?3)
    `).bind(originalUser, user, deviceId),
  ]);

  if (inserted.meta.changes) return json({ ok: true, msg: "账号已更新" });
  if (await savedAccount(env.DB, user)) return error("该账号已存在，请使用其他账号", 409);
  return error("原账号正在执行或已被更新，请稍后重试或刷新列表", 409);
}

async function saveAccount(env: Env, body: Record<string, unknown>) {
  const account = accountInput(body);
  if (!account) return error("请检查账号、步数和定时设置", 400);
  const originalUser = body.original_user;
  if (originalUser !== undefined && !validUser(originalUser)) return error("原账号格式无效", 400);
  if (typeof originalUser === "string" && originalUser !== account.user) return renameAccount(env, originalUser, account);
  const { user, pwd, min, max, mode, schedule, enabled } = account;
  const credential = pwd ? await encryptPassword(await credentialKey(env.CREDENTIAL_KEY), user, pwd) : "";
  const result = await env.DB.prepare(`
    INSERT INTO accounts ${accountColumns}
    SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, COALESCE(?8, 1)
    WHERE (?2 <> '' AND ?9 IS NULL) OR EXISTS (SELECT 1 FROM accounts WHERE user = ?1)
    ON CONFLICT(user) DO UPDATE SET
      credential = COALESCE(NULLIF(excluded.credential, ''), accounts.credential),
      min_steps = excluded.min_steps, max_steps = excluded.max_steps, mode = excluded.mode,
      schedule = excluded.schedule, enabled = COALESCE(?8, accounts.enabled)
  `).bind(user, credential, crypto.randomUUID(), min, max, mode, schedule,
    enabled == null ? null : Number(enabled), originalUser ?? null).run();
  return result.meta.changes
    ? json({ ok: true, msg: "账号已保存" })
    : originalUser === undefined
      ? error("新账号需要填写密码", 400)
      : error("原账号不存在，请刷新列表", 404);
}

async function verifyAccount(env: Env, body: Record<string, unknown>) {
  const user = typeof body.user === "string" ? body.user.trim() : "";
  const providedPassword = body.pwd ?? "";
  if (!validUser(user) || typeof providedPassword !== "string" || providedPassword.length > 1024) {
    return error("请检查 Zepp Life 账号和密码格式", 400);
  }

  const originalUser = body.original_user ?? user;
  if (!validUser(originalUser)) return error("原账号格式无效", 400);
  if (originalUser !== user && await savedAccount(env.DB, user)) {
    return error("该账号已存在，请使用其他账号", 409);
  }
  const saved = await savedAccount(env.DB, originalUser);
  let password = providedPassword;
  if (!password) {
    if (!saved) return error("新账号需要填写密码才能验证", 400);
    try {
      password = await decryptPassword(await credentialKey(env.CREDENTIAL_KEY), originalUser, saved.credential);
    } catch {
      return error("无法读取已保存的密码，请输入密码后重新验证", 409);
    }
  }

  const deviceId = originalUser === user ? saved?.device_id : undefined;
  const auth = await authenticateZepp(user, password, deviceId ?? crypto.randomUUID());
  return auth.ok ? json({ ok: true, msg: "Zepp Life 登录验证通过" }) : error(auth.msg, auth.status);
}

async function importAccounts(env: Env, body: Record<string, unknown>) {
  if (!Array.isArray(body.accounts) || body.accounts.length > 25 ||
      (body.settings !== undefined && !object(body.settings))) {
    return error("请选择有效的 accounts.json，每次最多导入 25 个账号", 400);
  }
  const accounts = body.accounts.map(value => {
    if (!object(value)) return null;
    const account = accountInput(value);
    if (!account?.pwd) return null;
    const lastDate = typeof value.last_run_date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value.last_run_date)
      ? value.last_run_date : "";
    const lastSlot = typeof value.last_slot === "string" && /^\d{4}-\d{2}-\d{2}:\d{1,2}$/.test(value.last_slot)
      ? value.last_slot : "";
    return { ...account, lastDate, lastSlot };
  });
  const schedule = (body.settings as Record<string, unknown> | undefined)?.default_schedule;
  if (accounts.some(account => !account) || (schedule !== undefined && !validSchedule(schedule))) {
    return error("导入文件含有无效的账号、密码或定时设置", 400);
  }

  const key = await credentialKey(env.CREDENTIAL_KEY);
  const writes: D1PreparedStatement[] = [];
  for (const account of accounts) {
    if (!account) continue;
    const credential = await encryptPassword(key, account.user, account.pwd);
    writes.push(env.DB.prepare(`
      INSERT INTO accounts (user, credential, device_id, min_steps, max_steps, mode, schedule, enabled, last_run_date, last_slot)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(user) DO NOTHING
    `).bind(account.user, credential, crypto.randomUUID(), account.min, account.max, account.mode,
      account.schedule, Number(account.enabled ?? true), account.lastDate, account.lastSlot));
  }
  if (schedule !== undefined) {
    writes.push(env.DB.prepare("UPDATE settings SET default_schedule = ? WHERE id = 1").bind(schedule));
  }
  const results = writes.length ? await env.DB.batch(writes) : [];
  const imported = results.slice(0, accounts.length).reduce((count, entry) => count + entry.meta.changes, 0);
  return json({ ok: true, msg: `已导入 ${imported} 个账号，跳过 ${accounts.length - imported} 个已有账号` });
}

async function state(db: D1Database, authMode: Env["AUTH_MODE"]) {
  const [settings, accounts, jobs] = await db.batch<Record<string, unknown>>([
    db.prepare("SELECT default_schedule FROM settings WHERE id = 1"),
    db.prepare(`
      SELECT user, min_steps AS min, max_steps AS max, mode,
        COALESCE(NULLIF(schedule, ''), default_schedule) AS schedule, schedule AS custom_schedule, last_run_date, enabled
      FROM accounts CROSS JOIN settings ORDER BY user
    `),
    db.prepare(`
      SELECT display_user AS user, mode_label AS mode, status, message, created_at, finished_at, attempt_count, next_attempt_at
      FROM jobs ORDER BY COALESCE(finished_at, created_at) DESC, id DESC LIMIT 30
    `),
  ]);
  return json({
    accounts: accounts.results.map(account => ({ ...account, enabled: account.enabled === 1 })),
    settings: settings.results[0] ?? { default_schedule: defaultSchedule },
    results: jobs.results.map(job => {
      const retrying = job.status === "pending" && Number(job.next_attempt_at) > 0;
      return {
        time: beijingTime(Number(job.finished_at ?? job.created_at)).display,
        user: maskUser(String(job.user)),
        mode: job.mode,
        msg: job.message ?? (job.status === "pending" ? "等待执行" : "执行中"),
        ok: job.status === "success",
        status: retrying ? "retrying" : job.status,
        attempts: job.attempt_count,
        next_retry: retrying ? beijingTime(Number(job.next_attempt_at)).display : null,
      };
    }),
    gradual_hours: gradualHours,
    queued: true,
    auth_mode: authMode,
  });
}

async function routeApi(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method === "GET" && url.pathname === "/api/state") return state(env.DB, env.AUTH_MODE);
  if (request.method !== "POST") return error("请求方式不受支持", 405);
  if (request.headers.get("Origin") !== url.origin) return error("请求来源不匹配", 403);
  if (request.headers.get("Content-Type")?.split(";")[0].trim() !== "application/json") {
    return error("需要 JSON 请求", 415);
  }
  const raw = await request.text();
  if (raw.length > 160_000) return error("请求内容超出限制", 413);
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return error("JSON 格式不正确", 400);
  }
  if (!object(body)) return error("需要 JSON 对象", 400);

  switch (url.pathname) {
    case "/api/account":
      return saveAccount(env, body);
    case "/api/account/verify":
      return verifyAccount(env, body);
    case "/api/import":
      return importAccounts(env, body);
    case "/api/settings":
      if (!validSchedule(body.default_schedule)) return error("请输入有效的北京时间", 400);
      await env.DB.prepare("UPDATE settings SET default_schedule = ? WHERE id = 1").bind(body.default_schedule).run();
      return json({ ok: true, msg: "设置已保存" });
    case "/api/run_all": {
      const count = await enqueueManual(env.DB);
      return count ? json({ ok: true, msg: `已安排 ${count} 个账号，结果见最近执行记录` })
        : error("没有可安排的账号，已有任务可在执行记录查看", 409);
    }
  }

  if (!validUser(body.user)) return error("请输入有效的账号", 400);
  switch (url.pathname) {
    case "/api/account/delete": {
      await env.DB.prepare("DELETE FROM accounts WHERE user = ?").bind(body.user).run();
      return json({ ok: true, msg: "已删除" });
    }
    case "/api/account/toggle": {
      const account = await env.DB.prepare("UPDATE accounts SET enabled = 1 - enabled WHERE user = ? RETURNING enabled")
        .bind(body.user).first<{ enabled: number }>();
      return account ? json({ ok: true, msg: account.enabled ? "已启用" : "已停用" }) : error("账号不存在", 404);
    }
    case "/api/account/run": {
      const count = await enqueueManual(env.DB, body.user);
      if (count) return json({ ok: true, msg: "已安排执行，结果见最近执行记录" });
      const present = await env.DB.prepare("SELECT 1 FROM accounts WHERE user = ?").bind(body.user).first();
      return present ? error("该账号已有手动任务、正在执行或等待重试", 409) : error("账号不存在", 404);
    }
    default:
      return error("接口不存在", 404);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const isApi = url.pathname.startsWith("/api/");
    try {
      if (env.AUTH_MODE === "password") {
        if (url.pathname === "/login") return await login(request, env, url);
        if (url.pathname === "/logout") return await logout(request, env, url, "password");
        if (url.pathname === "/styles.css" && ["GET", "HEAD"].includes(request.method)) {
          return await env.ASSETS.fetch(request);
        }
        if (!await sessionAuthorized(request, env)) {
          return isApi ? error("请先登录", 401) : loginRedirect();
        }
      } else if (env.AUTH_MODE !== "access" || !await accessAuthorized(request, env)) {
        return error("请通过 Cloudflare Access 登录", 403);
      }
      if (url.pathname === "/logout") return await logout(request, env, url, "access");
      return isApi ? await routeApi(request, env, url) : await env.ASSETS.fetch(request);
    } catch {
      console.error("WeChatStep API request failed", url.pathname);
      return error("服务处理失败，请检查 Worker 和 D1 配置", 500);
    }
  },
  async scheduled(controller, env) {
    await runScheduled(env.DB, env.CREDENTIAL_KEY, controller.scheduledTime);
    if (env.AUTH_MODE === "password" && new Date(controller.scheduledTime).getUTCMinutes() === 0) {
      await env.DB.prepare("DELETE FROM admin_sessions WHERE expires_at <= ?").bind(Date.now()).run();
    }
  },
} satisfies ExportedHandler<Env>;
