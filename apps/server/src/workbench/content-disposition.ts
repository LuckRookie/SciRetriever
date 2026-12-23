/** Sanitize `label` for Content-Disposition: strip path separators, controls and quotes. */
function sanitizeDownloadFilename(label: string): string {
  const cleaned = label
    .replace(/[/\\]+/gu, "_")
    .replace(/[\p{Cc}\p{Cf}"\r\n]/gu, "")
    .trim();
  return cleaned.length > 0 ? cleaned.slice(0, 200) : "attachment";
}

export function contentDisposition(
  disposition: "inline" | "attachment",
  label: string,
): string {
  const safe = sanitizeDownloadFilename(label);
  const ascii =
    safe.replace(/[^\x20-\x7e]/gu, "_").replace(/["\\]/gu, "_") || "attachment";
  const encoded = encodeURIComponent(safe).replace(
    /[!'()*]/gu,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
