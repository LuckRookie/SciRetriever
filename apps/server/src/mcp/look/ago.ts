const minutesSince = (time: string) =>
  Math.floor((Date.now() - new Date(time).getTime()) / 60_000);
export function ago(time: string): string {
  const minutes = minutesSince(time);
  return minutes < 1
    ? "刚刚"
    : minutes < 60
      ? `${minutes} 分钟前`
      : minutes < 48 * 60
        ? `${Math.floor(minutes / 60)} 小时前`
        : `${Math.floor(minutes / 1_440)} 天前`;
}
/** When it was, in the server's time zone, and how long ago. */
export function when(time: string): string {
  const at = new Date(time),
    clock = at.toLocaleString("sv", { dateStyle: "short", timeStyle: "short" });
  return `最后操作：${clock}（${ago(time)}${minutesSince(time) > 30 ? "，可能不在电脑前" : ""}）。`;
}
/** A time to come, in the server's time zone, and how far off it is. */
export function until(time: string): string {
  const at = new Date(time),
    minutes = Math.max(1, -minutesSince(time)),
    clock = at.toLocaleString("sv", { dateStyle: "short", timeStyle: "short" });
  return `${clock}（约 ${minutes < 90 ? `${minutes} 分钟` : `${Math.round(minutes / 60)} 小时`}后）`;
}
