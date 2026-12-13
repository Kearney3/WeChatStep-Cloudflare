import assert from "node:assert/strict";
import { createDecipheriv, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { convertV4MiniflareOptions, Miniflare, Response } from "miniflare";

const production = ".cloudflare/output/v1/workers/default";
const origin = "http://localhost";
const team = "mock.cloudflareaccess.com";
const audience = "mock-wechatstep-access";

test("built Worker protects the UI, persists accounts, and processes manual and scheduled jobs", async t => {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = { ...await exportJWK(publicKey), kid: "test", alg: "RS256" };
  const token = await new SignJWT({})
    .setProtectedHeader({ alg: "RS256", kid: "test" })
    .setIssuer(`https://${team}`).setAudience(audience).setExpirationTime("5m").sign(privateKey);
  const badToken = await new SignJWT({})
    .setProtectedHeader({ alg: "RS256", kid: "test" })
    .setIssuer(`https://${team}`).setAudience("wrong-aud").setExpirationTime("5m").sign(privateKey);
  const calls = [];
  let mockError;
  let uncertain = false;
  let tokenUnavailable = false;
  let loginUnavailable = false;
  let submissionLimited = false;

  const mf = new Miniflare(convertV4MiniflareOptions({
    name: "wechat-step",
    modules: true,
    scriptPath: `${production}/bundle/index.js`,
    compatibilityDate: "2026-12-10",
    modulesRoot: `${production}/bundle`,
    d1Databases: ["DB"],
    assets: { directory: `${production}/assets`, binding: "ASSETS", run_worker_first: true, routerConfig: { has_user_worker: true } },
    cronTriggers: ["* * * * *"],
    bindings: {
      AUTH_MODE: "access",
      ACCESS_TEAM: team,
      ACCESS_AUD: audience,
      CREDENTIAL_KEY: randomBytes(32).toString("base64"),
    },
    outboundService: async request => {
      const url = new URL(request.url);
      try {
        switch (url.hostname) {
          case team:
            assert.equal(url.pathname, "/cdn-cgi/access/certs");
            return Response.json({ keys: [jwk] });
          case "api-user.zepp.com": {
            assert.equal(request.method, "POST");
            const cipher = createDecipheriv("aes-128-cbc", "xeNtBVqzDc6tuNTh", "MAAAYAAAAAAAAABg");
            const plaintext = Buffer.concat([cipher.update(Buffer.from(await request.arrayBuffer())), cipher.final()])
              .toString("utf8");
            const params = new URLSearchParams(plaintext);
            assert.ok(["sample@example.test", "second@example.test", "renamed@example.test"].includes(params.get("emailOrPhone")));
            if (params.get("password") === "wrong-password") {
              calls.push("zepp");
              return new Response(null, { status: 401 });
            }
            assert.equal(params.get("password"), "demo*~&密码");
            assert.match(plaintext, /password=demo%2A~%26/);
            calls.push("zepp");
            if (loginUnavailable) return new Response(null, { status: 503, headers: { "Retry-After": "120" } });
            return new Response(null, {
              status: 303,
              headers: { Location: "https://mock.invalid/redirect?access=sample-code&other=1" },
            });
          }
          case "account.huami.com": {
            const params = new URLSearchParams(await request.text());
            assert.equal(params.get("code"), "sample-code");
            assert.equal(params.get("third_name"), "email");
            calls.push("login");
            return Response.json({ token_info: { login_token: "fake-login", user_id: 123 } });
          }
          case "account-cn.huami.com":
            assert.equal(url.searchParams.get("login_token"), "fake-login");
            calls.push("token");
            return tokenUnavailable ? Response.json({}) : Response.json({ token_info: { app_token: "sample-app" } });
          case "api-mifit-cn.huami.com": {
            assert.equal(request.headers.get("apptoken"), "sample-app");
            const form = new URLSearchParams(await request.text());
            assert.equal(form.get("userid"), "123");
            assert.ok(form.get("data_json")?.includes("12345"));
            calls.push("submit");
            if (submissionLimited) return new Response(null, { status: 429, headers: { "Retry-After": "600" } });
            return uncertain ? new Response(null, { status: 503 }) : Response.json({ message: "success" });
          }
          default:
            assert.fail(`Unexpected outbound host ${url.hostname}`);
        }
      } catch (err) {
        mockError = err;
        return new Response(null, { status: 500 });
      }
    },
  }));
  t.after(async () => {
    await mf.dispose();
    if (mockError) throw mockError;
  });

  const db = await mf.getD1Database("DB");
  async function applyMigration(name) {
    const migration = await readFile("migrations/" + name, "utf8");
    await db.batch(migration.split(";").map(statement => statement.trim()).filter(Boolean)
      .map(statement => db.prepare(statement)));
  }
  await applyMigration("0001_initial.sql");
  await db.prepare(`
    INSERT INTO jobs (display_user, mode_label, min_steps, max_steps, status, created_at)
    VALUES ('legacy', '手动', 1, 1, 'success', 1)
  `).run();
  await applyMigration("0002_job_retries.sql");
  await applyMigration("0003_admin_sessions.sql");
  assert.deepEqual(await db.prepare("SELECT status, attempt_count, next_attempt_at FROM jobs").first(),
    { status: "success", attempt_count: 0, next_attempt_at: 0 });
  await db.prepare("DELETE FROM jobs WHERE display_user = 'legacy'").run();

  const auth = { "Cf-Access-Jwt-Assertion": token };
  const api = (path, body, headers = {}) => mf.dispatchFetch(origin + path, {
    method: body === undefined ? "GET" : "POST",
    redirect: "manual",
    headers: { ...auth, "Content-Type": "application/json", Origin: origin, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const post = async (path, body, expectedStatus = 200) => {
    const response = await api(path, body);
    const data = await response.json();
    assert.equal(response.status, expectedStatus, JSON.stringify(data));
    return data;
  };
  const getState = async () => (await api("/api/state")).json();

  const denied = await mf.dispatchFetch(origin);
  assert.equal(denied.status, 403, await denied.text());
  assert.equal((await mf.dispatchFetch(origin + "/api/state")).status, 403);
  assert.equal((await mf.dispatchFetch(origin + "/api/state", {
    headers: { "Cf-Access-Jwt-Assertion": badToken },
  })).status, 403);
  const html = await mf.dispatchFetch(origin, { headers: auth });
  assert.equal(html.status, 200);
  const markup = await html.text();
  assert.match(markup, /微信运动管理/);
  assert.match(markup, /<form action="\/logout" method="post" id="logout">/);
  const accessLogout = await api("/logout", {});
  assert.equal(accessLogout.status, 303);
  assert.equal(accessLogout.headers.get("Location"), "/cdn-cgi/access/logout");
  assert.equal((await api("/logout", {}, { Origin: "https://invalid.test" })).status, 403);

  const account = { user: "sample@example.test", pwd: "demo*~&密码", min: 12345, max: 12345 };
  assert.equal((await api("/api/account", account, { Origin: "https://invalid.test" })).status, 403);
  const verify = "/api/account/verify";
  assert.equal((await api(verify, account, { "Cf-Access-Jwt-Assertion": badToken })).status, 403);
  assert.equal((await api(verify, account, { Origin: "https://invalid.test" })).status, 403);
  await post(verify, { user: account.user }, 400);
  assert.equal(calls.length, 0);

  assert.deepEqual(await post(verify, account), { ok: true, msg: "Zepp Life 登录验证通过" });
  assert.deepEqual(calls.splice(0), ["zepp", "login", "token"]);
  assert.equal((await getState()).accounts.length, 0);
  assert.equal((await getState()).results.length, 0);

  const incorrect = await post(verify, { user: account.user, pwd: "wrong-password" }, 422);
  assert.match(incorrect.msg, /登录未成功/);
  assert.deepEqual(calls.splice(0), ["zepp"]);

  tokenUnavailable = true;
  assert.match((await post(verify, account, 502)).msg, /未返回应用令牌/);
  assert.deepEqual(calls.splice(0), ["zepp", "login", "token"]);
  tokenUnavailable = false;

  await post("/api/account", { ...account, pwd: "" }, 400);
  await post("/api/account", account);
  const stored = await db.prepare("SELECT credential, device_id FROM accounts").first();
  assert.match(stored.credential, /^v1\./);
  assert.ok(!stored.credential.includes(account.pwd));
  await post("/api/account", { ...account, pwd: "" });
  assert.deepEqual(await db.prepare("SELECT credential, device_id FROM accounts").first(), stored);
  assert.ok(!JSON.stringify(await getState()).includes(stored.credential));
  assert.equal((await post(verify, { user: account.user })).ok, true);
  assert.deepEqual(calls.splice(0), ["zepp", "login", "token"]);
  assert.equal((await post(verify, { user: account.user, pwd: "wrong-password" }, 422)).ok, false);
  assert.deepEqual(calls.splice(0), ["zepp"]);
  assert.deepEqual(await db.prepare("SELECT credential, device_id FROM accounts").first(), stored);
  assert.equal((await getState()).results.length, 0);

  const other = { ...account, user: "disabled@example.test", mode: "gradual", enabled: false };
  const imported = await post("/api/import", {
    accounts: [other, { ...account, min: 5, max: 5 }], settings: { default_schedule: "22:30" },
  });
  assert.match(imported.msg, /导入 1 个账号/);
  await post("/api/import", { accounts: [other, { ...other, user: "bad", pwd: "" }] }, 400);
  assert.equal((await getState()).accounts.length, 2);

  const tick = Date.now();
  const localTime = new Date(tick + 28_800_000).toISOString().slice(11, 16);
  const otherTime = localTime === "23:59" ? "00:00" : "23:59";
  await post("/api/settings", { default_schedule: otherTime });
  const worker = await mf.getWorker();
  const cron = () => worker.scheduled({ scheduledTime: tick, cron: "* * * * *" });
  await post("/api/run_all", {});
  await post("/api/account/run", { user: account.user }, 409);
  assert.equal((await getState()).results[0].status, "pending");
  await Promise.all([cron(), cron()]);
  assert.deepEqual(calls, ["zepp", "login", "token", "submit"]);
  assert.equal((await getState()).results[0].status, "success");

  await post("/api/settings", { default_schedule: localTime });
  uncertain = true;
  await Promise.all([cron(), cron()]);
  const after = await getState();
  assert.equal(after.results[0].status, "unknown");
  assert.equal(after.results[0].attempts, 1);
  assert.equal(after.results[0].next_retry, null);
  assert.equal(after.accounts.find(value => value.user === account.user).last_run_date,
    new Date(tick + 28_800_000).toISOString().slice(0, 10));
  await cron();
  assert.equal(calls.filter(call => call === "submit").length, 2);

  await post("/api/account/toggle", { user: account.user });
  await post("/api/run_all", {}, 409);
  await post("/api/account/run", { user: account.user });
  await post("/api/account/delete", { user: account.user });
  await cron();
  assert.equal((await getState()).results[0].status, "cancelled");
  assert.equal(calls.filter(call => call === "submit").length, 2);

  uncertain = false;
  await post("/api/settings", { default_schedule: otherTime });
  await post("/api/account", account);
  const second = { ...account, user: "second@example.test" };
  await post("/api/account", second);
  const batch = await post("/api/run_all", {});
  assert.match(batch.msg, /已安排 2 个账号/);
  await cron();
  assert.equal(calls.filter(call => call === "submit").length, 4);
  const latestJobs = await db.prepare("SELECT status FROM jobs ORDER BY id DESC LIMIT 2").all();
  assert.deepEqual(latestJobs.results, [{ status: "success" }, { status: "success" }]);

  const renamed = { ...account, original_user: account.user, user: "renamed@example.test", pwd: "", schedule: otherTime };
  await post("/api/account/toggle", { user: account.user });
  await post("/api/account/run", { user: account.user });
  const pending = await db.prepare("SELECT id FROM jobs WHERE account_user = ? AND status = 'pending'")
    .bind(account.user).first();
  assert.ok(pending);
  await db.prepare("UPDATE jobs SET status = 'running' WHERE id = ?").bind(pending.id).run();
  await post("/api/account", renamed, 409);
  await db.prepare("UPDATE jobs SET status = 'pending' WHERE id = ?").bind(pending.id).run();
  await post("/api/account", { ...renamed, user: second.user }, 409);
  await post("/api/account/verify", { user: renamed.user, original_user: account.user });
  assert.equal((await getState()).accounts.some(value => value.user === renamed.user), false);

  await post("/api/account", renamed);
  const renamedState = await getState();
  assert.equal(renamedState.accounts.some(value => value.user === account.user), false);
  assert.deepEqual(renamedState.accounts.find(value => value.user === renamed.user), {
    user: renamed.user, min: account.min, max: account.max, mode: "immediate", schedule: otherTime,
    custom_schedule: otherTime, last_run_date: "", enabled: false,
  });
  const moved = await db.prepare("SELECT status, account_user FROM jobs WHERE id = ?").bind(pending.id).first();
  assert.deepEqual(moved, { status: "cancelled", account_user: renamed.user });
  assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM jobs WHERE account_user = ? AND status = 'success'")
    .bind(renamed.user).first()).count, 1);
  await post("/api/account/verify", { user: renamed.user });
  await cron();
  assert.equal(calls.filter(call => call === "submit").length, 4);
  await post("/api/account", { ...account, original_user: account.user }, 404);

  async function latestJob(user) {
    return db.prepare("SELECT * FROM jobs WHERE account_user = ? ORDER BY id DESC LIMIT 1").bind(user).first();
  }
  async function makeDue(job, simulateSameDayAsRetry = 0) {
    // Move the test job across due times without sleeping. Pick its creation day to
    // match the next delay when the suite runs close to midnight in Beijing.
    await db.prepare("UPDATE jobs SET next_attempt_at = 0, created_at = ? WHERE id = ?")
      .bind(Date.now() + simulateSameDayAsRetry, job.id).run();
  }

  // 503 before submission, then an explicit submit 429, then one successful retry.
  loginUnavailable = true;
  await post("/api/account/run", { user: second.user });
  const firstJob = await latestJob(second.user);
  await makeDue(firstJob, 120_000);
  const firstStart = Date.now();
  await Promise.all([cron(), cron()]);
  const firstRetry = await latestJob(second.user);
  assert.equal(firstRetry.id, firstJob.id);
  assert.equal(firstRetry.status, "pending");
  assert.equal(firstRetry.attempt_count, 1);
  assert.ok(firstRetry.next_attempt_at >= firstStart + 120_000);
  assert.equal((await getState()).results.find(result => result.status === "retrying").attempts, 1);
  assert.notEqual((await getState()).results.find(result => result.status === "retrying").next_retry, null);
  assert.equal(calls.filter(call => call === "submit").length, 4);
  const callCount = calls.length;
  await post("/api/account/run", { user: second.user }, 409);
  await cron();
  assert.equal(calls.length, callCount);

  loginUnavailable = false;
  submissionLimited = true;
  await makeDue(firstRetry, 600_000);
  const secondStart = Date.now();
  await Promise.all([cron(), cron()]);
  const secondRetry = await latestJob(second.user);
  assert.equal(secondRetry.status, "pending");
  assert.equal(secondRetry.attempt_count, 2);
  assert.ok(secondRetry.next_attempt_at >= secondStart + 600_000);
  assert.equal(calls.filter(call => call === "submit").length, 5);

  submissionLimited = false;
  await makeDue(secondRetry);
  await Promise.all([cron(), cron()]);
  assert.equal((await latestJob(second.user)).status, "success");
  assert.equal((await latestJob(second.user)).attempt_count, 3);
  assert.equal(calls.filter(call => call === "submit").length, 6);

  // Limit retries to two even when the failure persists.
  loginUnavailable = true;
  await post("/api/account/run", { user: second.user });
  for (const delay of [120_000, 300_000, 0]) {
    await makeDue(await latestJob(second.user), delay);
    const started = Date.now();
    await cron();
    const job = await latestJob(second.user);
    if (delay) {
      assert.equal(job.status, "pending");
      assert.ok(job.next_attempt_at >= started + delay);
    }
  }
  const exhausted = await latestJob(second.user);
  assert.equal(exhausted.status, "failed");
  assert.equal(exhausted.attempt_count, 3);
  assert.match(exhausted.message, /已达重试次数上限/);

  loginUnavailable = false;
  await post("/api/account", { ...second, pwd: "wrong-password" });
  await post("/api/account/run", { user: second.user });
  await cron();
  const badCredentials = await latestJob(second.user);
  assert.equal(badCredentials.status, "failed");
  assert.equal(badCredentials.attempt_count, 1);
  assert.equal(badCredentials.next_attempt_at, 0);
  assert.equal(calls.filter(call => call === "submit").length, 6);
});

test("password mode uses an expiring, revocable session and rejects cross-origin requests", async t => {
  const username = "管理员+admin";
  const password = " 空格&=密码 " + randomBytes(16).toString("base64url");
  const bindings = { AUTH_MODE: "password", ADMIN_USERNAME: username, ADMIN_PASSWORD: password };
  const options = () => convertV4MiniflareOptions({
    name: "wechat-step-password",
    modules: true,
    scriptPath: `${production}/bundle/index.js`,
    compatibilityDate: "2026-12-10",
    modulesRoot: `${production}/bundle`,
    d1Databases: ["DB"],
    assets: { directory: `${production}/assets`, binding: "ASSETS", run_worker_first: true, routerConfig: { has_user_worker: true } },
    bindings,
    ratelimits: { LOGIN_LIMIT: { namespace_id: "9204103", simple: { limit: 5, period: 60 } } },
  });

  const mf = new Miniflare(options());
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("DB");
  for (const migration of ["0001_initial.sql", "0002_job_retries.sql", "0003_admin_sessions.sql"]) {
    const sql = await readFile("migrations/" + migration, "utf8");
    await db.batch(sql.split(";").map(statement => statement.trim()).filter(Boolean)
      .map(statement => db.prepare(statement)));
  }

  const get = (path, cookie) => mf.dispatchFetch(origin + path, {
    redirect: "manual", headers: cookie ? { Cookie: cookie } : undefined,
  });
  const post = (path, fields, { from = origin, address = "192.0.2.1", cookie = "" } = {}) =>
    mf.dispatchFetch(origin + path, {
      method: "POST", redirect: "manual",
      headers: { Origin: from, "CF-Connecting-IP": address, Cookie: cookie },
      body: new URLSearchParams({ username, ...fields }),
    });

  assert.equal((await get("/")).headers.get("Location"), "/login");
  assert.equal((await get("/dashboard.js")).status, 303);
  assert.equal((await get("/styles.css")).status, 200);
  assert.equal((await get("/api/state")).status, 401);
  const loginPage = await get("/login");
  assert.equal(loginPage.status, 200);
  assert.equal(loginPage.headers.get("Cache-Control"), "no-store");
  assert.match(await loginPage.text(), /管理员登录/);
  assert.equal((await post("/login", { password }, { from: "https://other.test" })).status, 403);
  assert.equal((await post("/login", { password: "x".repeat(4200) })).status, 401);
  assert.equal((await post("/login", { password: "wrong" })).status, 401);
  assert.equal((await post("/login", { username: "different-user", password })).status, 401);
  assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM admin_sessions").first()).count, 0);

  const response = await post("/login", { password });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("Location"), "/");
  const cookie = response.headers.get("Set-Cookie");
  assert.match(cookie, /^__Host-wechatstep_session=[A-Za-z0-9_-]{43}; Max-Age=43200; Path=\/; Secure; HttpOnly; SameSite=Strict$/);
  const session = cookie.split(";")[0];
  assert.equal((await get("/", session)).status, 200);
  assert.equal((await get("/dashboard.js", session)).status, 200);
  assert.equal((await get("/login", session)).headers.get("Location"), "/");
  assert.equal((await get("/api/state", session)).status, 200);
  assert.equal((await (await get("/api/state", session)).json()).auth_mode, "password");
  const stored = await db.prepare("SELECT verifier FROM admin_sessions").first();
  assert.match(stored.verifier, /^[a-f0-9]{64}$/);
  assert.ok(!session.includes(stored.verifier));

  assert.equal((await get("/logout", session)).status, 405);
  assert.equal((await post("/logout", {}, { cookie: session, from: "https://other.test" })).status, 403);
  const logout = await post("/logout", {}, { cookie: session });
  assert.equal(logout.status, 303);
  assert.match(logout.headers.get("Set-Cookie"), /Max-Age=0/);
  assert.equal((await get("/api/state", session)).status, 401);

  const expiredLogin = await post("/login", { password }, { address: "192.0.2.2" });
  const expiredSession = expiredLogin.headers.get("Set-Cookie").split(";")[0];
  await db.prepare("UPDATE admin_sessions SET expires_at = 1").run();
  assert.equal((await get("/api/state", expiredSession)).status, 401);

  const limited = { address: "192.0.2.3" };
  for (let attempt = 0; attempt < 5; attempt++) {
    assert.equal((await post("/login", { password: "wrong" }, limited)).status, 401);
  }
  assert.equal((await post("/login", { password }, limited)).status, 429);

  const rotating = await post("/login", { password }, { address: "192.0.2.4" });
  const oldSession = rotating.headers.get("Set-Cookie").split(";")[0];
  assert.equal((await get("/api/state", oldSession)).status, 200);
  bindings.ADMIN_PASSWORD = "other password";
  await mf.setOptions(options());
  assert.equal((await get("/api/state", oldSession)).status, 401);
  delete bindings.ADMIN_USERNAME;
  await mf.setOptions(options());
  assert.equal((await get("/login")).status, 503);
});
