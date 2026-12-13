import { credentialKey, decryptPassword } from "./credentials";
import { beijingTime, gradualHours } from "./model";
import { submitSteps, type Submission } from "./zepp";

const retryDelays = [60_000, 5 * 60_000];
const jobWindow = 15 * 60_000;

function beijingDayStart(timestamp: number) {
  const offset = 8 * 3_600_000;
  return Math.floor((timestamp + offset) / 86_400_000) * 86_400_000 - offset;
}

interface ExecutionAccount {
  user: string;
  credential: string;
  device_id: string;
  enabled: number;
}

interface Job {
  id: number;
  account_user: string;
  slot: string | null;
  min_steps: number;
  max_steps: number;
  created_at: number;
  attempt_count: number;
}

export async function enqueueManual(db: D1Database, user?: string): Promise<number> {
  const now = Date.now();
  const { hour, minute } = beijingTime(now);
  const rate = Math.min((hour * 60 + minute) / (22 * 60), 1);
  const result = await db.prepare(`
    INSERT OR IGNORE INTO jobs (account_user, display_user, mode_label, min_steps, max_steps, created_at)
    SELECT user, user,
      CASE WHEN mode = 'gradual' THEN '逐步' || CAST(?1 * 100 AS INTEGER) || '%' ELSE '手动' END,
      CASE WHEN mode = 'gradual' THEN CAST(min_steps * ?1 AS INTEGER) ELSE min_steps END,
      CASE WHEN mode = 'gradual' THEN MAX(CAST(max_steps * ?1 AS INTEGER), CAST(min_steps * ?1 AS INTEGER) + 1)
           ELSE max_steps END,
      ?2
    FROM accounts AS a
    WHERE ((?3 IS NULL AND enabled = 1) OR user = ?3)
      AND NOT EXISTS (
        SELECT 1 FROM jobs WHERE account_user = a.user
          AND (status = 'running' OR (status = 'pending' AND attempt_count > 0))
      )
  `).bind(rate, now, user ?? null).run();
  return result.meta.changes;
}

async function enqueueScheduled(db: D1Database, timestamp: number) {
  const { date, time, hour, minute } = beijingTime(timestamp);
  const gradualSlot = minute === 0 && gradualHours.includes(hour) ? `${date}:${hour}` : null;
  const rate = Math.min(hour / 22, 1);

  await db.prepare(`
    INSERT OR IGNORE INTO jobs (account_user, display_user, slot, mode_label, min_steps, max_steps, created_at)
    SELECT user, user, CASE WHEN mode = 'gradual' THEN ?1 ELSE ?2 END,
      CASE WHEN mode = 'gradual' THEN '逐步' || CAST(?3 * 100 AS INTEGER) || '%' ELSE '定时' END,
      CASE WHEN mode = 'gradual' THEN CAST(min_steps * ?3 AS INTEGER) ELSE min_steps END,
      CASE WHEN mode = 'gradual' THEN MAX(CAST(max_steps * ?3 AS INTEGER), CAST(min_steps * ?3 AS INTEGER) + 1)
           ELSE max_steps END,
      ?4
    FROM accounts CROSS JOIN settings
    WHERE enabled = 1 AND (
      (mode = 'gradual' AND ?1 IS NOT NULL AND last_slot <> ?1)
      OR (mode = 'immediate' AND COALESCE(NULLIF(schedule, ''), default_schedule) = ?5 AND last_run_date <> ?2)
    )
  `).bind(gradualSlot, date, rate, timestamp, time).run();
}

async function executeJob(db: D1Database, id: number, key: CryptoKey) {
  const job = await db.prepare(`
    UPDATE OR IGNORE jobs SET status = 'running', started_at = ?1,
      attempt_count = attempt_count + 1, next_attempt_at = 0, message = NULL
    WHERE id = ?2 AND status = 'pending' AND account_user IS NOT NULL AND next_attempt_at <= ?1
    RETURNING id, account_user, slot, min_steps, max_steps, created_at, attempt_count
  `).bind(Date.now(), id).first<Job>();
  if (!job) return;

  const account = await db.prepare("SELECT user, credential, device_id, enabled FROM accounts WHERE user = ?")
    .bind(job.account_user).first<ExecutionAccount>();
  let result: Submission;
  const cancelled = !account || (job.slot !== null && account.enabled !== 1);
  if (cancelled) {
    result = { ok: false, msg: "账号已删除或定时任务已停用" };
  } else {
    let password: string | undefined;
    try {
      password = await decryptPassword(key, account.user, account.credential);
    } catch {
      // A missing or rotated credential key must surface without leaking the credential.
    }
    result = password === undefined
      ? { ok: false, msg: "账号密码解密失败，请检查密钥或重新保存账号" }
      : await submitSteps(account.user, password, account.device_id, job.min_steps, job.max_steps);
  }

  const now = Date.now();
  let message = result.msg;
  if (!result.ok && !result.unknown && result.retryAt !== undefined) {
    const delay = retryDelays[job.attempt_count - 1];
    if (delay === undefined) {
      message += "，已达重试次数上限";
    } else {
      const next = Math.max(now + delay, result.retryAt);
      const sameDay = beijingDayStart(next) === beijingDayStart(job.created_at);
      if (sameDay && (job.slot === null || next <= job.created_at + jobWindow)) {
        await db.prepare(`
          UPDATE jobs SET status = 'pending', next_attempt_at = ?, message = ?
          WHERE id = ? AND status = 'running'
        `).bind(next, message, job.id).run();
        return;
      }
      message += "，已超出重试时段";
    }
  }

  const status = cancelled ? "cancelled" : result.unknown ? "unknown" : result.ok ? "success" : "failed";
  const writes = [db.prepare(`
    UPDATE jobs SET status = ?, message = ?, finished_at = ?
    WHERE id = ? AND status = 'running'
  `).bind(status, message, now, job.id)];
  if (job.slot && !cancelled) {
    const column = job.slot.includes(":") ? "last_slot" : "last_run_date";
    writes.push(db.prepare(`UPDATE accounts SET ${column} = ? WHERE user = ?
      AND EXISTS (SELECT 1 FROM jobs WHERE id = ? AND account_user = accounts.user)`)
      .bind(job.slot, job.account_user, job.id));
  }
  await db.batch(writes);
}

export async function runScheduled(db: D1Database, secret: string, timestamp: number) {
  const now = Date.now();
  const cutoff = now - jobWindow;
  await db.batch([
    db.prepare(`
      UPDATE jobs SET status = 'unknown', finished_at = ?, message = '执行中断，请核对 Zepp 记录'
      WHERE status = 'running' AND started_at < ?
    `).bind(now, cutoff),
    db.prepare(`
      UPDATE jobs SET status = 'cancelled', finished_at = ?, message = '账号已删除或定时任务已过期'
      WHERE status = 'pending' AND (
        account_user IS NULL OR (slot IS NOT NULL AND created_at < ?)
        OR (attempt_count > 0 AND created_at < ?)
      )
    `).bind(now, cutoff, beijingDayStart(now)),
    db.prepare("DELETE FROM jobs WHERE finished_at < ?").bind(now - 30 * 86_400_000),
  ]);
  if (timestamp >= cutoff) await enqueueScheduled(db, timestamp);
  const { results } = await db.prepare(`
    SELECT j.id FROM jobs AS j
    WHERE j.status = 'pending' AND j.account_user IS NOT NULL AND j.next_attempt_at <= ?1
      AND NOT EXISTS (SELECT 1 FROM jobs WHERE account_user = j.account_user AND status = 'running')
      AND NOT EXISTS (SELECT 1 FROM jobs WHERE account_user = j.account_user AND status = 'pending' AND id < j.id)
    ORDER BY j.id LIMIT 3
  `).bind(now).all<{ id: number }>();
  if (!results.length) return;
  const key = await credentialKey(secret);
  const executions = await Promise.allSettled(results.map(({ id }) => executeJob(db, id, key)));
  if (executions.some(execution => execution.status === "rejected")) {
    throw new Error("One or more scheduled jobs could not be recorded");
  }
}
