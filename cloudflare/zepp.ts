import template from "./report-template.txt?raw";
import { beijingTime } from "./model";

const appName = "com.xiaomi.hm.health";
const contentType = "application/x-www-form-urlencoded; charset=UTF-8";
const encoder = new TextEncoder();

export interface Submission {
  ok: boolean;
  msg: string;
  unknown?: boolean;
  retryAt?: number;
}

function form(fields: Record<string, string>): string {
  // Match Python's urllib.parse.urlencode, including its treatment of * and ~.
  return new URLSearchParams(fields).toString().replaceAll("*", "%2A").replaceAll("%7E", "~");
}

export async function loginPayload(user: string, password: string): Promise<ArrayBuffer> {
  const payload = form({
    emailOrPhone: user,
    password,
    state: "REDIRECTION",
    client_id: "HuaMi",
    country_code: "CN",
    token: "access",
    redirect_uri: "https://s3-us-west-2.amazonaws.com/hm-registration/successsignin.html",
  });
  const key = await crypto.subtle.importKey("raw", encoder.encode("xeNtBVqzDc6tuNTh"), "AES-CBC", false, ["encrypt"]);
  return crypto.subtle.encrypt({ name: "AES-CBC", iv: encoder.encode("MAAAYAAAAAAAAABg") }, key, encoder.encode(payload));
}

function retryAfter(value: string | null): number {
  if (!value) return 0;
  const time = /^\d+$/.test(value) ? Date.now() + Number(value) * 1000 : Date.parse(value);
  return Number.isSafeInteger(time) ? Math.max(0, time) : 0;
}

class UpstreamFailure extends Error {
  constructor(readonly status?: number, readonly retryAt = 0) {
    super(status === undefined ? "Upstream request failed" : `HTTP ${status}`);
  }

  get retryable() {
    return this.status === undefined || this.status === 429 || this.status >= 500;
  }

  static response(response: Response) {
    return new UpstreamFailure(response.status, retryAfter(response.headers.get("Retry-After")));
  }
}

async function upstream(url: string | URL, init: RequestInit, milliseconds = 20_000) {
  try {
    return await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(milliseconds) });
  } catch {
    throw new UpstreamFailure();
  }
}

async function responseJson<T>(response: Response): Promise<T> {
  if (!response.ok) {
    await response.body?.cancel();
    throw UpstreamFailure.response(response);
  }
  try {
    return await response.json<T>();
  } catch (error) {
    if (error instanceof TypeError || error instanceof DOMException) throw new UpstreamFailure();
    throw error;
  }
}

const templateDate = template.match(/date%22%3A%22(.*?)%22%2C%22data/)?.[1];
const templateSteps = template.match(/ttl%5C%22%3A(.*?)%2C%5C%22dis/)?.[1];

function makeReport(date: string, steps: number): string {
  if (!templateDate || !templateSteps) throw new Error("Invalid step report template");
  return template.replaceAll(templateDate, date).replaceAll(templateSteps, String(steps));
}

async function requestAccessCode(user: string, password: string): Promise<string | null> {
  const body = await loginPayload(user, password);
  const headers = {
    "content-type": contentType,
    "user-agent": "MiFit6.14.0 (M2007J1SC; Android 12; Density/2.75)",
    app_name: appName,
    appname: appName,
    appplatform: "android_phone",
    "x-hm-ekv": "1",
    "hm-privacy-ceip": "false",
  };
  const response = await upstream("https://api-user.zepp.com/v2/registrations/tokens", {
    method: "POST", headers, body,
  }, 15_000);
  const location = response.headers.get("Location") ?? "";
  await response.body?.cancel();
  if (response.status === 303) return location.match(/(?<=[?&]access=)[^&]+/)?.[0] ?? null;
  if (response.status === 429 || response.status >= 500) throw UpstreamFailure.response(response);
  return null;
}

async function login(user: string, password: string, deviceId: string) {
  const normalizedUser = user.includes("+86") || user.includes("@") ? user : `+86${user}`;
  const isPhone = normalizedUser.includes("+86");
  const accessCode = await requestAccessCode(normalizedUser, password);
  if (!accessCode) return null;
  const accountFields = isPhone
    ? { device_model: "phone", third_name: "huami_phone" }
    : {
        "allow_registration=": "false",
        device_model: "android_phone",
        dn: "account.zepp.com%2Capi-user.zepp.com%2Capi-mifit.zepp.com%2Capi-watch.zepp.com%2Capp-analytics.zepp.com%2Capi-analytics.huami.com%2Cauth.zepp.com",
        lang: "zh_CN",
        os_version: "1.5.0",
        source: "com.xiaomi.hm.health:6.14.0:50818",
        third_name: "email",
      };
  const response = await upstream("https://account.huami.com/v2/client/login", {
    method: "POST",
    headers: {
      app_name: appName,
      "x-request-id": crypto.randomUUID(),
      "accept-language": "zh-CN",
      appname: appName,
      cv: "50818_6.14.0",
      v: "2.0",
      appplatform: "android_phone",
      "content-type": contentType,
    },
    body: form({
      app_name: appName, app_version: "6.14.0", code: accessCode, country_code: "CN",
      device_id: deviceId, grant_type: "access_token", ...accountFields,
    } as Record<string, string>),
  });
  const { token_info } = await responseJson<{ token_info?: { login_token?: string; user_id?: string | number } }>(response);
  return token_info?.login_token && token_info.user_id != null
    ? { loginToken: token_info.login_token, userId: token_info.user_id }
    : null;
}

async function appToken(loginToken: string) {
  const url = new URL("https://account-cn.huami.com/v1/client/app_tokens");
  url.searchParams.set("app_name", appName);
  url.searchParams.set("dn", "api-user.huami.com,api-mifit.huami.com,app-analytics.huami.com");
  url.searchParams.set("login_token", loginToken);
  const response = await upstream(url, { headers: { "User-Agent": "MiFit/5.3.0 (iPhone; iOS 14.7.1; Scale/3.00)" } });
  const { token_info } = await responseJson<{ token_info?: { app_token?: string } }>(response);
  return token_info?.app_token;
}

type Authentication =
  | { ok: true; token: string; userId: string | number }
  | { ok: false; status: 422 | 429 | 502; msg: string; retryAt?: number };

function authenticationError(error: unknown, stage: "login" | "token"): Authentication {
  if (error instanceof UpstreamFailure && error.retryable) {
    const limited = error.status === 429;
    return {
      ok: false, status: limited ? 429 : 502, retryAt: error.retryAt,
      msg: limited ? "Zepp 请求过于频繁" : "Zepp 登录或令牌服务暂不可用",
    };
  }
  return stage === "login"
    ? { ok: false, status: 422, msg: "Zepp 登录未成功，请检查账号、密码及账号状态" }
    : { ok: false, status: 502, msg: "Zepp 登录成功，但获取应用令牌失败" };
}

export async function authenticateZepp(user: string, password: string, deviceId: string): Promise<Authentication> {
  let session: Awaited<ReturnType<typeof login>>;
  try {
    session = await login(user, password, deviceId);
  } catch (error) {
    return authenticationError(error, "login");
  }
  if (!session) return { ok: false, status: 422, msg: "Zepp 登录未成功，请检查账号、密码及账号状态" };

  let token: string | undefined;
  try {
    token = await appToken(session.loginToken);
  } catch (error) {
    return authenticationError(error, "token");
  }
  if (!token) return { ok: false, status: 502, msg: "Zepp 登录成功，但未返回应用令牌" };
  return { ok: true, token, userId: session.userId };
}

export async function submitSteps(
  user: string, password: string, deviceId: string, min: number, max: number,
): Promise<Submission> {
  const step = Math.floor(Math.random() * (max - min + 1)) + min;
  const auth = await authenticateZepp(user, password, deviceId);
  if (!auth.ok) return { ok: false, msg: auth.msg, retryAt: auth.retryAt };

  const now = Date.now();
  const report = makeReport(beijingTime(now).date, step);
  const body = `userid=${encodeURIComponent(auth.userId)}&last_sync_data_time=1597306380&device_type=0&last_deviceid=DA932FFFFE8816E7&data_json=${report}`;
  try {
    const response = await upstream(`https://api-mifit-cn.huami.com/v1/data/band_data.json?&t=${now}`, {
      method: "POST", body,
      headers: { apptoken: auth.token, "content-type": "application/x-www-form-urlencoded" },
    });
    if (response.status >= 400 && response.status < 500) {
      await response.body?.cancel();
      return {
        ok: false, msg: `Zepp 拒绝提交（HTTP ${response.status}）`,
        retryAt: response.status === 429 ? retryAfter(response.headers.get("Retry-After")) : undefined,
      };
    }
    const { message } = await responseJson<{ message?: string }>(response);
    return message === "success"
      ? { ok: true, msg: `已向 Zepp 提交 ${step} 步` }
      : { ok: false, msg: "Zepp 未确认提交成功", unknown: message == null };
  } catch {
    return { ok: false, msg: "提交结果未知，请先核对 Zepp 记录", unknown: true };
  }
}
