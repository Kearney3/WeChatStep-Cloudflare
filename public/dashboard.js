const $ = id => document.getElementById(id);
const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[char]);
const statusLabels = {
  pending: "待执行", retrying: "等待重试", running: "执行中", success: "成功",
  failed: "失败", unknown: "结果未知", cancelled: "已取消",
};
const formatNumber = new Intl.NumberFormat("zh-CN");
const dialog = $("account-dialog");
const accountForm = $("account-form");
const verifyButton = $("verify-account");
const verification = $("verification");

let state;
let refreshPending;
let accountRows;
let historyRows;
let toastTimer;
let verificationVersion = 0;
let originalUser;

async function api(path, body) {
  const response = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "error",
  }).catch(() => {
    throw new Error("无法连接管理端。请检查网络或刷新页面重新登录。");
  });
  if (response.status === 401) location.replace("/login");
  const data = await response.json().catch(() => null);
  if (!response.ok || data?.ok === false || !data) {
    throw new Error(data?.msg ?? "请求失败，请稍后重试。");
  }
  return data;
}

function notify(message) {
  const toast = $("toast");
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 4500);
}

function showModeHelp() {
  const gradual = $("mode").value === "gradual";
  $("account-time").hidden = gradual;
  $("mode-help").textContent = gradual
    ? "北京时间每天 08、11、14、17、20、22 点逐次提交。"
    : "单独时间留空时使用默认时间。";
}

function clearVerification() {
  verificationVersion++;
  verification.textContent = "";
  delete verification.dataset.state;
  verifyButton.disabled = false;
}

function openAccount(account) {
  clearVerification();
  accountForm.reset();
  $("dialog-title").textContent = account ? "编辑账号" : "添加账号";
  $("user").value = account?.user ?? "";
  originalUser = account?.user;
  $("password").placeholder = account ? "留空保留原密码" : "";
  $("password").required = !account;
  $("min").value = account?.min ?? 18000;
  $("max").value = account?.max ?? 25000;
  $("mode").value = account?.mode ?? "immediate";
  $("schedule").value = account?.custom_schedule ?? "";
  $("form-error").hidden = true;
  showModeHelp();
  dialog.showModal();
  if (account) $("user").select();
}

function drawAccounts(accounts) {
  const serialized = JSON.stringify(accounts);
  if (serialized === accountRows) return;
  accountRows = serialized;
  const list = $("account-list");
  if (!accounts.length) {
    list.innerHTML = '<p class="empty">还没有账号。添加 Zepp Life 账号后即可设置同步计划。</p>';
    return;
  }
  list.innerHTML = '<ol class="account-grid">' + accounts.map((account, index) => {
    const mode = account.mode === "gradual" ? "全天逐步" : `定时 ${escapeHtml(account.schedule)}`;
    const steps = [account.min, account.max].map(step => formatNumber.format(step)).join("–");
    const enabled = account.enabled ? "已启用" : "已停用";
    return `<li class="account-row" data-index="${index}">
      <div class="account-label"><strong>${escapeHtml(account.user)}</strong><span class="pill ${account.enabled ? "pill-on" : "pill-off"}">${enabled}</span></div>
      <div class="account-meta"><span>${mode}</span><span>${steps} 步</span></div>
      <div class="account-actions">
        <button type="button" class="text-button" data-action="run">执行</button>
        <button type="button" class="text-button" data-action="verify">验证登录</button>
        <button type="button" class="text-button" data-action="edit">编辑</button>
        <button type="button" class="text-button" data-action="toggle">${account.enabled ? "停用" : "启用"}</button>
        <button type="button" class="text-button danger" data-action="delete">删除</button>
      </div>
    </li>`;
  }).join("") + "</ol>";
}

function drawHistory(results) {
  const serialized = JSON.stringify(results);
  if (serialized === historyRows) return;
  historyRows = serialized;
  $("history-list").innerHTML = results.length ? results.map(result => {
    const status = Object.hasOwn(statusLabels, result.status) ? result.status : "unknown";
    const details = [result.mode, result.msg];
    if (result.attempts > 1) details.push(`已尝试 ${result.attempts} 次`);
    if (result.next_retry) details.push(`${result.next_retry} 后重试`);
    return `<li class="history-item">
      <time>${escapeHtml(result.time)}</time>
      <div class="history-info"><b>${escapeHtml(result.user)}</b><span>${escapeHtml(details.join(" · "))}</span></div>
      <span class="pill ${status}">${statusLabels[status]}</span>
    </li>`;
  }).join("") : '<li class="empty">账号开始执行后，状态和结果会显示在这里。</li>';
}

function refresh(explicit = false) {
  if (refreshPending) return refreshPending;
  refreshPending = (async () => {
    try {
      const next = await api("/api/state");
      if (!state || $("default-schedule").value === state.settings.default_schedule) {
        $("default-schedule").value = next.settings.default_schedule;
      }
      state = next;
      $("logout").hidden = state.auth_mode !== "password";
      const enabled = state.accounts.filter(account => account.enabled).length;
      $("total-count").textContent = formatNumber.format(state.accounts.length);
      $("enabled-count").textContent = formatNumber.format(enabled);
      $("schedule-summary").textContent = state.settings.default_schedule;
      $("run-all").disabled = enabled === 0;
      drawAccounts(state.accounts);
      drawHistory(state.results);
      $("service-error").hidden = true;
    } catch (error) {
      if (!state || explicit) {
        $("service-error").textContent = error.message;
        $("service-error").hidden = false;
      }
    } finally {
      $("account-list").setAttribute("aria-busy", "false");
      $("history-list").setAttribute("aria-busy", "false");
    }
  })().finally(() => { refreshPending = undefined; });
  return refreshPending;
}

async function mutate(control, run, onSuccess, onError = notify) {
  control.disabled = true;
  try {
    const result = await run();
    onSuccess?.(result);
    notify(result.msg);
    if (refreshPending) await refreshPending;
    await refresh();
  } catch (error) {
    onError(error.message);
  } finally {
    control.disabled = control.id === "run-all" && !state?.accounts.some(account => account.enabled);
  }
}

$("add-account").addEventListener("click", () => openAccount());
$("cancel").addEventListener("click", () => dialog.close());
$("dismiss").addEventListener("click", () => dialog.close());
dialog.addEventListener("close", () => {
  $("password").value = "";
  clearVerification();
});
$("user").addEventListener("input", clearVerification);
$("password").addEventListener("input", clearVerification);
verifyButton.addEventListener("click", async () => {
  if (!$("user").reportValidity() || !$("password").reportValidity()) return;
  const version = ++verificationVersion;
  const credentials = { user: $("user").value.trim(), pwd: $("password").value, original_user: originalUser };
  verifyButton.disabled = true;
  verification.dataset.state = "pending";
  verification.textContent = "正在验证 Zepp Life 登录…";
  try {
    const result = await api("/api/account/verify", credentials);
    if (version !== verificationVersion) return;
    verification.dataset.state = "success";
    verification.textContent = result.msg;
  } catch (error) {
    if (version !== verificationVersion) return;
    verification.dataset.state = "failed";
    verification.textContent = error.message;
  } finally {
    if (version === verificationVersion) verifyButton.disabled = false;
  }
});
$("mode").addEventListener("change", showModeHelp);
$("refresh").addEventListener("click", event => {
  event.preventDefault();
  refresh(true);
});
$("run-all").addEventListener("click", event => mutate(event.currentTarget, () => api("/api/run_all", {})));
$("account-list").addEventListener("click", event => {
  const button = event.target.closest("button[data-action]");
  const account = state?.accounts[button?.closest("[data-index]")?.dataset.index];
  if (!account) return;
  const action = button.dataset.action;
  if (action === "edit") return openAccount(account);
  if (action === "verify") notify("正在验证 Zepp Life 登录…");
  if (action === "delete" && !confirm(`删除 ${account.user}？`)) return;
  mutate(button, () => api(`/api/account/${action}`, { user: account.user }));
});

accountForm.addEventListener("submit", event => {
  event.preventDefault();
  const message = $("form-error");
  message.hidden = true;
  mutate(event.submitter, () => api("/api/account", {
    user: $("user").value.trim(),
    original_user: originalUser,
    pwd: $("password").value,
    min: $("min").valueAsNumber,
    max: $("max").valueAsNumber,
    mode: $("mode").value,
    schedule: $("schedule").value,
  }), () => dialog.close(), error => {
    message.textContent = error;
    message.hidden = false;
  });
});
$("schedule-form").addEventListener("submit", event => {
  event.preventDefault();
  mutate(event.submitter, () => api("/api/settings", { default_schedule: $("default-schedule").value }));
});
$("import-form").addEventListener("submit", event => {
  event.preventDefault();
  const field = $("import-file");
  const file = field.files[0];
  if (!file) return;
  if (file.size > 160000) return notify("文件太大，请拆分后再导入。");
  mutate(event.submitter, async () => {
    let data;
    try { data = JSON.parse(await file.text()); }
    catch { throw new Error("无法读取 accounts.json，请检查文件格式。"); }
    return api("/api/import", data);
  }, () => { field.value = ""; });
});

refresh(true);
setInterval(() => { if (document.visibilityState === "visible") refresh(); }, 30_000);
