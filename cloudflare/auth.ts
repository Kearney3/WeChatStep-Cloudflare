import loginPage from "./login.html?raw";

const cookieName = "__Host-wechatstep_session";
const lifetime = 12 * 60 * 60;
const usernameLimit = 128;
const passwordLimit = 256;
const encoder = new TextEncoder();

interface AuthEnv {
  DB: D1Database;
  ADMIN_USERNAME?: string;
  ADMIN_PASSWORD?: string;
  LOGIN_LIMIT?: RateLimit;
}

const noStore = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

function page(message = "", status = 200, headers?: HeadersInit) {
  return new Response(
    loginPage.replace("<!-- status -->", message ? `<p class="notice" role="alert">${message}</p>` : ""),
    {
      status,
      headers: {
        ...noStore,
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": "default-src 'none'; style-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
        ...headers,
      },
    },
  );
}

function cookie(token: string, maxAge: number) {
  return `${cookieName}=${token}; Max-Age=${maxAge}; Path=/; Secure; HttpOnly; SameSite=Strict`;
}

function credentials(env: AuthEnv) {
  const username = env.ADMIN_USERNAME;
  const password = env.ADMIN_PASSWORD;
  if (!username || !password || username.length > usernameLimit || password.length > passwordLimit ||
      /[\r\n]/.test(username) || /[\r\n]/.test(password)) return null;
  return { username, password };
}

function fixedWidth(value: string, limit: number) {
  const bytes = new Uint8Array(limit * 3 + 2);
  const data = encoder.encode(value);
  bytes.set(data);
  new DataView(bytes.buffer).setUint16(bytes.length - 2, data.length);
  return bytes;
}

function matches(form: URLSearchParams, configured: NonNullable<ReturnType<typeof credentials>>) {
  const username = form.get("username") ?? "";
  const password = form.get("password") ?? "";
  if (username.length > usernameLimit || password.length > passwordLimit) return false;
  const validUser = crypto.subtle.timingSafeEqual(fixedWidth(username, usernameLimit), fixedWidth(configured.username, usernameLimit));
  const validPassword = crypto.subtle.timingSafeEqual(fixedWidth(password, passwordLimit), fixedWidth(configured.password, passwordLimit));
  return validUser && validPassword;
}

async function tokenVerifier(token: string, configured: NonNullable<ReturnType<typeof credentials>>) {
  // Only a keyed verifier of the random session token is stored in D1.
  const key = await crypto.subtle.importKey("raw", encoder.encode(JSON.stringify(configured.password)),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(JSON.stringify([configured.username, token])));
  return new Uint8Array(signature).toHex();
}

function sessionToken(request: Request) {
  return request.headers.get("Cookie")?.match(/(?:^|;\s*)__Host-wechatstep_session=([A-Za-z0-9_-]{43})(?:;|$)/)?.[1];
}

export async function sessionAuthorized(request: Request, env: AuthEnv) {
  const configured = credentials(env);
  const token = sessionToken(request);
  if (!configured || !env.LOGIN_LIMIT || !token) return false;
  const verifier = await tokenVerifier(token, configured);
  return Boolean(await env.DB.prepare("SELECT 1 FROM admin_sessions WHERE verifier = ? AND expires_at > ?")
    .bind(verifier, Date.now()).first());
}

async function readForm(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) return new URLSearchParams();
  const bytes = new Uint8Array(4096);
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (length + value.length > bytes.length) {
      await reader.cancel();
      return new URLSearchParams();
    }
    bytes.set(value, length);
    length += value.length;
  }
  return new URLSearchParams(new TextDecoder().decode(bytes.subarray(0, length)));
}

export function loginRedirect() {
  return new Response(null, { status: 303, headers: { ...noStore, Location: "/login" } });
}

export async function login(request: Request, env: AuthEnv, url: URL) {
  const configured = credentials(env);
  if (!configured || !env.LOGIN_LIMIT) {
    return page("管理员登录尚未配置。请设置 Worker Secrets ADMIN_USERNAME 和 ADMIN_PASSWORD。", 503);
  }
  if (request.method === "GET") {
    if (await sessionAuthorized(request, env)) {
      return new Response(null, { status: 303, headers: { ...noStore, Location: "/" } });
    }
    return page();
  }
  if (request.method !== "POST") return page("请求方式不受支持。", 405, { Allow: "GET, POST" });
  if (request.headers.get("Origin") !== url.origin) return page("请求来源不匹配。", 403);
  if (request.headers.get("Content-Type")?.split(";")[0] !== "application/x-www-form-urlencoded") {
    return page("表单格式不受支持。", 415);
  }

  const address = request.headers.get("CF-Connecting-IP") ?? "unknown";
  const { success } = await env.LOGIN_LIMIT.limit({ key: `${url.hostname}:${address}` });
  if (!success) return page("尝试次数过多，请稍后重试。", 429, { "Retry-After": "60" });

  if (!matches(await readForm(request), configured)) {
    return page("用户名或密码错误，请重试。", 401);
  }

  const token = crypto.getRandomValues(new Uint8Array(32)).toBase64({ alphabet: "base64url", omitPadding: true });
  const verifier = await tokenVerifier(token, configured);
  const previous = sessionToken(request);
  const writes = [env.DB.prepare("INSERT INTO admin_sessions (verifier, expires_at) VALUES (?, ?)")
    .bind(verifier, Date.now() + lifetime * 1000)];
  if (previous) {
    writes.push(env.DB.prepare("DELETE FROM admin_sessions WHERE verifier = ?")
      .bind(await tokenVerifier(previous, configured)));
  }
  await env.DB.batch(writes);

  return new Response(null, {
    status: 303,
    headers: { ...noStore, Location: "/", "Set-Cookie": cookie(token, lifetime) },
  });
}

export async function logout(request: Request, env: AuthEnv, url: URL, mode: "password" | "access") {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { ...noStore, Allow: "POST" } });
  if (request.headers.get("Origin") !== url.origin) return new Response(null, { status: 403, headers: noStore });
  if (mode === "access") {
    return new Response(null, { status: 303, headers: { ...noStore, Location: "/cdn-cgi/access/logout" } });
  }
  const configured = credentials(env);
  const token = sessionToken(request);
  if (configured && token) {
    await env.DB.prepare("DELETE FROM admin_sessions WHERE verifier = ?").bind(await tokenVerifier(token, configured)).run();
  }
  return new Response(null, {
    status: 303,
    headers: { ...noStore, Location: "/login", "Set-Cookie": cookie("", 0) },
  });
}
