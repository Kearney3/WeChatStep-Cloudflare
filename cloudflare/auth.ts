import loginPage from "./login.html?raw";

const cookieName = "__Host-wechatstep_session";
const lifetime = 12 * 60 * 60;
const passwordPattern = /^[A-Za-z0-9_-]{43}$/;
const hashPattern = /^[a-f0-9]{64}$/;
const encoder = new TextEncoder();

interface AuthEnv {
  DB: D1Database;
  ADMIN_PASSWORD_HASH?: string;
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

async function digest(value: string) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}

async function sessionVerifier(request: Request, passwordHash: string) {
  const token = request.headers.get("Cookie")?.match(/(?:^|;\s*)__Host-wechatstep_session=([A-Za-z0-9_-]{43})(?:;|$)/)?.[1];
  // Deriving the lookup key from the current password also revokes sessions on password rotation.
  return token ? (await digest(`${passwordHash}:${token}`)).toHex() : null;
}

export function passwordConfigured(env: AuthEnv) {
  return hashPattern.test(env.ADMIN_PASSWORD_HASH ?? "") && Boolean(env.LOGIN_LIMIT);
}

export async function sessionAuthorized(request: Request, env: AuthEnv) {
  if (!passwordConfigured(env)) return false;
  const verifier = await sessionVerifier(request, env.ADMIN_PASSWORD_HASH!);
  if (!verifier) return false;
  return Boolean(await env.DB.prepare("SELECT 1 FROM admin_sessions WHERE verifier = ? AND expires_at > ?")
    .bind(verifier, Date.now()).first());
}

async function readPassword(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const bytes = new Uint8Array(512);
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (length + value.length > bytes.length) {
      await reader.cancel();
      return "";
    }
    bytes.set(value, length);
    length += value.length;
  }
  return new URLSearchParams(new TextDecoder().decode(bytes.subarray(0, length))).get("password") ?? "";
}

export function loginRedirect() {
  return new Response(null, { status: 303, headers: { ...noStore, Location: "/login" } });
}

export async function login(request: Request, env: AuthEnv, url: URL) {
  if (!passwordConfigured(env)) return page("管理员登录尚未配置。请设置 Worker Secret ADMIN_PASSWORD_HASH。", 503);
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
  const { success } = await env.LOGIN_LIMIT!.limit({ key: `${url.hostname}:${address}` });
  if (!success) return page("尝试次数过多，请稍后重试。", 429, { "Retry-After": "60" });

  const password = await readPassword(request);
  const passwordHash = env.ADMIN_PASSWORD_HASH!;
  if (!passwordPattern.test(password) ||
      !crypto.subtle.timingSafeEqual(await digest(password), Uint8Array.fromHex(passwordHash))) {
    return page("密码错误，请重试。", 401);
  }

  const token = crypto.getRandomValues(new Uint8Array(32)).toBase64({ alphabet: "base64url", omitPadding: true });
  const verifier = (await digest(`${passwordHash}:${token}`)).toHex();
  const previous = await sessionVerifier(request, passwordHash);
  const writes = [env.DB.prepare("INSERT INTO admin_sessions (verifier, expires_at) VALUES (?, ?)")
    .bind(verifier, Date.now() + lifetime * 1000)];
  if (previous) writes.push(env.DB.prepare("DELETE FROM admin_sessions WHERE verifier = ?").bind(previous));
  await env.DB.batch(writes);

  return new Response(null, {
    status: 303,
    headers: { ...noStore, Location: "/", "Set-Cookie": cookie(token, lifetime) },
  });
}

export async function logout(request: Request, env: AuthEnv, url: URL) {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { ...noStore, Allow: "POST" } });
  if (request.headers.get("Origin") !== url.origin) return new Response(null, { status: 403, headers: noStore });
  const verifier = await sessionVerifier(request, env.ADMIN_PASSWORD_HASH ?? "");
  if (verifier) await env.DB.prepare("DELETE FROM admin_sessions WHERE verifier = ?").bind(verifier).run();
  return new Response(null, {
    status: 303,
    headers: { ...noStore, Location: "/login", "Set-Cookie": cookie("", 0) },
  });
}
