function normalizeText(value: unknown): string {
  return String(value || "").trim();
}

export function parseClockToSeconds(raw: unknown): number | undefined {
  const value = normalizeText(raw);
  if (!value) return undefined;
  const compact = value.replace(/\s+/g, "");
  const hhmmss = compact.match(/^(\d{1,3}):([0-5]\d):([0-5]\d)$/);
  if (hhmmss) {
    const h = Number(hhmmss[1] || 0);
    const m = Number(hhmmss[2] || 0);
    const s = Number(hhmmss[3] || 0);
    if (!Number.isFinite(h) || !Number.isFinite(m) || !Number.isFinite(s)) return undefined;
    return Math.max(0, Math.floor(h * 3600 + m * 60 + s));
  }
  const mmss = compact.match(/^(\d{1,4}):([0-5]\d)$/);
  if (!mmss) return undefined;
  const m = Number(mmss[1] || 0);
  const s = Number(mmss[2] || 0);
  if (!Number.isFinite(m) || !Number.isFinite(s)) return undefined;
  return Math.max(0, Math.floor(m * 60 + s));
}

export function formatClock(secondsInput: unknown): string | undefined {
  const n = Number(secondsInput);
  if (!Number.isFinite(n)) return undefined;
  const totalSeconds = Math.max(0, Math.floor(n));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const hh = String(hours).padStart(2, "0");
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  if (hours < 1) return `${mm}:${ss}`;
  return `${hh}:${mm}:${ss}`;
}

export function normalizeClockText(raw: unknown, fallbackSeconds?: unknown): string | undefined {
  const parsed = parseClockToSeconds(raw);
  if (Number.isFinite(parsed as number)) {
    return formatClock(parsed);
  }
  return formatClock(fallbackSeconds);
}
