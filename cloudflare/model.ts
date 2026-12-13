export const gradualHours = [8, 11, 14, 17, 20, 22];
export const defaultSchedule = "22:30";

export function beijingTime(timestamp: number) {
  const [date, time] = new Date(timestamp + 8 * 3_600_000).toISOString().split("T");
  const [hour, minute] = time.split(":").map(Number);
  return { date, time: time.slice(0, 5), hour, minute, display: `${date.slice(5)} ${time.slice(0, 8)}` };
}

export function maskUser(user: string): string {
  const chars = Array.from(user);
  if (chars.length > 8) return `${chars.slice(0, 3).join("")}****${chars.slice(-4).join("")}`;
  const length = Math.max(Math.floor(chars.length / 3), 1);
  return `${chars.slice(0, length).join("")}***${chars.slice(-length).join("")}`;
}

export function validSchedule(value: unknown): value is string {
  return typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

export function validUser(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 254 && !/[\p{C}\s]/u.test(value);
}
