export interface ParsedTsnotesUrl {
  isTsnotes: boolean;
  cleanUrl: string;
  canonicalUrl: string;
  playbackUrl: string;
  timestampSeconds: number | null;
  mediaIdentity: string | null;
  playbackIdentity: string | null;
}

export type PlaybackMatchLevel = "same_playback" | "same_canonical" | "ambiguous" | "different";

export interface PlaybackMatchResult {
  level: PlaybackMatchLevel;
  reason: string;
}

import { formatClock } from "./time-format.ts";

const TRACKING_PARAMS = new Set([
  "spm",
  "spm_id_from",
  "from_spmid",
  "from_source",
  "from",
  "vd_source",
  "share_source",
  "share_medium",
  "share_plat",
  "theme",
  "view_from",
  "bdstoken",
  "logid",
  "jstoken",
  "gclid",
  "fbclid",
  "msclkid",
  "igshid",
  "si"
]);

function parseTimeToken(raw: string | null): number | null {
  if (!raw) return null;
  const v = raw.trim();
  if (!v) return null;

  if (/^\d+(?:\.\d+)?$/.test(v)) return Number(v);
  if (/^\d+(?:\.\d+)?s$/i.test(v)) return Number(v.slice(0, -1));

  const m = v.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/i);
  if (m) {
    const h = Number(m[1] || 0);
    const min = Number(m[2] || 0);
    const s = Number(m[3] || 0);
    return h * 3600 + min * 60 + s;
  }

  if (v.includes(":")) {
    const parts = v.split(":").map((x) => Number(x));
    if (parts.some((n) => !Number.isFinite(n))) return null;
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  }
  return null;
}

function trimTrailingSlashes(pathname: string): string {
  if (pathname.length <= 1) return pathname;
  return pathname.replace(/\/+$/g, "") || "/";
}

function shouldDropParam(name: string): boolean {
  const lower = name.toLowerCase();
  if (lower.startsWith("utm_")) return true;
  return TRACKING_PARAMS.has(lower);
}

function buildCanonicalUrl(base: URL): string {
  const url = new URL(base.toString());
  url.hash = "";
  url.pathname = trimTrailingSlashes(url.pathname);

  const kept: Array<[string, string]> = [];
  for (const [name, value] of url.searchParams.entries()) {
    if (shouldDropParam(name)) continue;
    kept.push([name, value]);
  }
  kept.sort(([aName, aValue], [bName, bValue]) => {
    const nameCompare = aName.localeCompare(bName);
    if (nameCompare !== 0) return nameCompare;
    return aValue.localeCompare(bValue);
  });

  url.search = "";
  for (const [name, value] of kept) {
    url.searchParams.append(name, value);
  }

  return url.toString();
}

function isYoutubeHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "youtube.com"
    || host === "www.youtube.com"
    || host === "m.youtube.com"
    || host === "youtu.be";
}

function extractYoutubeVideoId(url: URL): string | null {
  const host = url.hostname.toLowerCase();
  const path = url.pathname;

  if (host === "youtu.be") {
    const id = path.split("/").filter(Boolean)[0] || "";
    return /^[A-Za-z0-9_-]{6,}$/.test(id) ? id : null;
  }

  const watchId = url.searchParams.get("v") || "";
  if (/^[A-Za-z0-9_-]{6,}$/.test(watchId)) return watchId;

  const shortsMatch = path.match(/^\/shorts\/([A-Za-z0-9_-]{6,})/i);
  if (shortsMatch) return shortsMatch[1];

  const embedMatch = path.match(/^\/(?:embed|live|v)\/([A-Za-z0-9_-]{6,})/i);
  if (embedMatch) return embedMatch[1];

  return null;
}

function isBilibiliHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host.endsWith(".bilibili.com") || host === "bilibili.com" || host === "b23.tv";
}

function extractBilibiliIdentity(url: URL): string | null {
  const path = url.pathname;
  const bvidMatch = path.match(/\/video\/(BV[0-9A-Za-z]+)/i);
  if (bvidMatch) return `bilibili:${bvidMatch[1].toUpperCase()}`;

  const aidPathMatch = path.match(/\/video\/av(\d+)/i);
  if (aidPathMatch) return `bilibili:av${aidPathMatch[1]}`;

  const bvidQuery = url.searchParams.get("bvid") || "";
  if (/^BV[0-9A-Za-z]+$/i.test(bvidQuery)) return `bilibili:${bvidQuery.toUpperCase()}`;

  const aidQuery = url.searchParams.get("aid") || "";
  if (/^\d+$/.test(aidQuery)) return `bilibili:av${aidQuery}`;

  if (url.hostname.toLowerCase() === "b23.tv") {
    const shortCode = path.split("/").filter(Boolean)[0] || "";
    if (shortCode) return `bilibili-short:${shortCode}`;
  }

  return null;
}

function extractBilibiliPlaybackIdentity(url: URL): string | null {
  const baseIdentity = extractBilibiliIdentity(url);
  if (!baseIdentity) return null;

  const cid = String(url.searchParams.get("cid") || "").trim();
  if (/^\d+$/.test(cid)) {
    return `${baseIdentity}:cid:${cid}`;
  }

  const pRaw = String(url.searchParams.get("p") || url.searchParams.get("page") || "").trim();
  const pNum = Number(pRaw);
  if (Number.isFinite(pNum) && pNum > 0) {
    return `${baseIdentity}:p:${Math.floor(pNum)}`;
  }

  return baseIdentity;
}

function parseBilibiliPlaybackKey(url: URL): { baseIdentity: string; cid: string | null; page: number | null } | null {
  const baseIdentity = extractBilibiliIdentity(url);
  if (!baseIdentity) return null;
  const cidRaw = String(url.searchParams.get("cid") || "").trim();
  const cid = /^\d+$/.test(cidRaw) ? cidRaw : null;
  const pRaw = String(url.searchParams.get("p") || url.searchParams.get("page") || "").trim();
  const pNum = Number(pRaw);
  const page = Number.isFinite(pNum) && pNum > 0 ? Math.floor(pNum) : null;
  return { baseIdentity, cid, page };
}

function extractBaiduPanIdentity(url: URL): string | null {
  const host = url.hostname.toLowerCase();
  if (host !== "pan.baidu.com" && host !== "yun.baidu.com") return null;

  if (url.pathname === "/pfile/video") {
    const path = String(url.searchParams.get("path") || "").trim();
    if (path) return `baidupan:path:${path}`;
  }

  if (url.pathname === "/pfile/playlist") {
    const parentPath = String(url.searchParams.get("parent_path") || "").trim();
    if (parentPath) return `baidupan:playlist:${parentPath}`;
  }

  const sharePathMatch = url.pathname.match(/^\/s\/([^/?#]+)/);
  if (sharePathMatch?.[1]) {
    return `baidupan:s:${sharePathMatch[1]}`;
  }

  const shareId = (url.searchParams.get("shareid") || "").trim();
  const from = (url.searchParams.get("from") || "").trim();
  const fsid = (url.searchParams.get("fsid") || url.searchParams.get("fid") || "").trim();
  if (shareId || from || fsid) {
    return `baidupan:${shareId}:${from}:${fsid}`;
  }

  return null;
}

function extractMediaIdentity(url: URL): string | null {
  if (isYoutubeHost(url.hostname)) {
    const id = extractYoutubeVideoId(url);
    if (id) return `youtube:${id}`;
  }

  if (isBilibiliHost(url.hostname)) {
    const id = extractBilibiliIdentity(url);
    if (id) return id;
  }

  const baiduIdentity = extractBaiduPanIdentity(url);
  if (baiduIdentity) return baiduIdentity;

  return null;
}

function extractPlaybackIdentity(url: URL): string | null {
  if (isYoutubeHost(url.hostname)) {
    const id = extractYoutubeVideoId(url);
    if (id) return `youtube:${id}`;
  }

  if (isBilibiliHost(url.hostname)) {
    return extractBilibiliPlaybackIdentity(url);
  }

  const baiduIdentity = extractBaiduPanIdentity(url);
  if (baiduIdentity) return baiduIdentity;

  return null;
}

export function parseTsnotesUrl(input: string): ParsedTsnotesUrl {
  try {
    const url = new URL(input);
    const isTsnotes = (url.searchParams.get("type") || "").toLowerCase() === "tsnotes";
    const timestampSeconds = parseTimeToken(url.searchParams.get("t"));
    url.searchParams.delete("type");
    url.searchParams.delete("t");
    const mediaIdentity = extractMediaIdentity(url);
    const playbackIdentity = extractPlaybackIdentity(url) || mediaIdentity;
    const canonicalUrl = buildCanonicalUrl(url);
    const playbackUrl = (() => {
      if (!timestampSeconds || timestampSeconds <= 0) return canonicalUrl;
      try {
        const target = new URL(canonicalUrl);
        target.searchParams.set("t", `${Math.max(0, Math.round(timestampSeconds))}s`);
        return target.toString();
      } catch {
        const sep = canonicalUrl.includes("?") ? "&" : "?";
        return `${canonicalUrl}${sep}t=${Math.max(0, Math.round(timestampSeconds))}s`;
      }
    })();
    return {
      isTsnotes,
      cleanUrl: canonicalUrl,
      canonicalUrl,
      playbackUrl,
      timestampSeconds,
      mediaIdentity,
      playbackIdentity
    };
  } catch {
    return {
      isTsnotes: false,
      cleanUrl: input,
      canonicalUrl: input,
      playbackUrl: input,
      timestampSeconds: null,
      mediaIdentity: null,
      playbackIdentity: null
    };
  }
}

export function comparePlaybackTargets(currentUrlInput: string, targetUrlInput: string): PlaybackMatchResult {
  const current = parseTsnotesUrl(String(currentUrlInput || ""));
  const target = parseTsnotesUrl(String(targetUrlInput || ""));

  if (
    current.playbackIdentity
    && target.playbackIdentity
    && current.playbackIdentity === target.playbackIdentity
  ) {
    return { level: "same_playback", reason: "playback_identity_equal" };
  }

  try {
    const currentUrl = new URL(String(currentUrlInput || ""));
    const targetUrl = new URL(String(targetUrlInput || ""));
    if (isBilibiliHost(currentUrl.hostname) && isBilibiliHost(targetUrl.hostname)) {
      const currentKey = parseBilibiliPlaybackKey(currentUrl);
      const targetKey = parseBilibiliPlaybackKey(targetUrl);
      if (currentKey && targetKey && currentKey.baseIdentity === targetKey.baseIdentity) {
        if (currentKey.cid || targetKey.cid) {
          if (currentKey.cid && targetKey.cid) {
            return currentKey.cid === targetKey.cid
              ? { level: "same_playback", reason: "bilibili_cid_equal" }
              : { level: "different", reason: "bilibili_cid_mismatch" };
          }
          return { level: "different", reason: "bilibili_cid_incomplete" };
        }
        const currentPage = currentKey.page ?? 1;
        const targetPage = targetKey.page ?? 1;
        return currentPage === targetPage
          ? { level: "same_playback", reason: "bilibili_page_equal" }
          : { level: "different", reason: "bilibili_page_mismatch" };
      }
    }
  } catch {
    // ignore URL parse failures and continue with generic matching.
  }

  if (current.canonicalUrl && target.canonicalUrl && current.canonicalUrl === target.canonicalUrl) {
    return { level: "same_canonical", reason: "canonical_equal" };
  }
  if (current.mediaIdentity && target.mediaIdentity && current.mediaIdentity === target.mediaIdentity) {
    return { level: "ambiguous", reason: "media_identity_equal" };
  }
  return { level: "different", reason: "target_mismatch" };
}

export function buildTsnotesUrl(raw: string, seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0 || /[\u0000-\u001f<>]/.test(raw)) throw Error("invalid_capture_link");
  const parsed = new URL(raw);
  if (!["https:", "http:"].includes(parsed.protocol)) throw Error("invalid_capture_link");
  const hashAt = raw.indexOf("#"), head = hashAt < 0 ? raw : raw.slice(0, hashAt), fragment = hashAt < 0 ? "" : raw.slice(hashAt);
  const queryAt = head.indexOf("?"), base = queryAt < 0 ? head : head.slice(0, queryAt);
  const managed = new Set(["t", "type"]);
  const kept = (queryAt < 0 ? [] : head.slice(queryAt + 1).split("&")).filter(pair => {
    if (!pair) return false;
    let name = pair.split("=", 1)[0];
    try { name = decodeURIComponent(name); } catch { /* Preserve unrelated invalid encodings. */ }
    return !managed.has(name) && !name.startsWith("__tsnotes_");
  });
  return `${base}?${[...kept, `t=${Math.floor(seconds)}s`, "type=TSNotes"].join("&")}${fragment}`;
}

export function formatTsnotesMarkdown(url: string, seconds: number): string {
  const href = buildTsnotesUrl(url, seconds), label = formatClock(seconds)!;
  return `[${label}](${/[()\s]/.test(href) ? `<${href}>` : href}) `;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&#39;");
}

export function formatTsnotesHtml(url: string, seconds: number): string {
  const label = formatClock(seconds)!;
  const href = escapeHtml(buildTsnotesUrl(url, seconds));
  const safeLabel = escapeHtml(label);
  return `<a href="${href}">${safeLabel}</a> `;
}

export function isTsnotesUrl(input: string): boolean {
  try {
    const url = new URL(input);
    return (url.searchParams.get("type") || "").toLowerCase() === "tsnotes";
  } catch {
    return false;
  }
}
