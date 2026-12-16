import dns from "node:dns/promises";
import https from "node:https";
import { isIP } from "node:net";

const MAX_REDIRECTS = 2;

function publicIpv4(address) {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false;
  }
  const [a, b, c] = parts;
  if (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  ) {
    return false;
  }
  return true;
}

export function isPublicNetworkAddress(address) {
  const family = isIP(address);
  if (family === 4) return publicIpv4(address);
  if (family !== 6) return false;
  const normalized = address.toLowerCase();
  const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)?.[1];
  if (mapped) return publicIpv4(mapped);
  return !(
    normalized === "::" || normalized === "::1" ||
    normalized.startsWith("fc") || normalized.startsWith("fd") ||
    /^fe[89ab]/.test(normalized) ||
    normalized.startsWith("ff") || normalized.startsWith("2001:db8:")
  );
}

function validateUrl(value) {
  const url = value instanceof URL ? new URL(value) : new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.port) {
    throw new TypeError("只允许标准端口、无凭据的 HTTPS URL");
  }
  url.hash = "";
  return url;
}

async function resolvePublicAddress(hostname, signal) {
  const query = dns.lookup(hostname, { all: true, verbatim: true });
  let addresses;
  if (signal) {
    // The OS lookup itself isn't cancellable. Release the caller on revocation
    // and discard a late answer before it can ever start an HTTPS request.
    const aborted = Promise.withResolvers();
    const cancel = () => aborted.reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    try {
      signal.throwIfAborted();
      addresses = await Promise.race([query, aborted.promise]);
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  } else addresses = await query;
  if (addresses.length === 0 || addresses.some(({ address }) => !isPublicNetworkAddress(address))) {
    throw new Error("目标主机解析到了非公网地址");
  }
  return addresses[0];
}

function requestOnce(url, address, { timeoutMs, maximumBytes, accept, signal, range, userAgent }) {
  return new Promise((resolve, reject) => {
    const request = https.request({
      protocol: "https:",
      hostname: address.address,
      family: address.family,
      port: 443,
      servername: url.hostname,
      method: "GET",
      signal,
      path: `${url.pathname}${url.search}`,
      headers: {
        Accept: accept,
        Host: url.hostname,
        ...(range ? { Range: "bytes=" + range.start + "-" + range.end } : {}),
        "User-Agent": userAgent,
      },
      rejectUnauthorized: true,
    }, (response) => {
      const status = response.statusCode ?? 0;
      const location = response.headers.location;
      if (status >= 300 && status < 400 && location) {
        response.destroy();
        resolve({ redirect: location });
        return;
      }
      if (status < 200 || status >= 300) {
        response.destroy();
        reject(new Error(`远端返回 HTTP ${status}`));
        return;
      }
      const declared = Number(response.headers["content-length"] ?? 0);
      if (Number.isFinite(declared) && declared > maximumBytes) {
        response.destroy();
        reject(new Error("远端响应超过大小限制"));
        return;
      }
      const chunks = [];
      let bytes = 0;
      response.on("data", (chunk) => {
        bytes += chunk.length;
        if (bytes > maximumBytes) {
          response.destroy(new Error("远端响应超过大小限制"));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => resolve({
        body: Buffer.concat(chunks, bytes),
        ...(range ? { contentRange: response.headers["content-range"], status } : {}),
        contentType: String(response.headers["content-type"] ?? "").toLowerCase(),
      }));
      response.on("error", reject);
    });
    request.setTimeout(timeoutMs, () => request.destroy(new Error("远端请求超时")));
    request.on("error", reject);
    request.end();
  });
}

export async function fetchBoundedHttps(value, {
  timeoutMs = 5_000,
  maximumBytes = 256 * 1024,
  accept = "application/xml, application/rss+xml, application/atom+xml, text/xml;q=0.9",
  signal,
  range,
  followRedirects = true,
  userAgent = "Codex-Desk-Buddy/0.5.0 (https://github.com/1122414/codex_desk_pet)",
} = {}) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30_000) {
    throw new RangeError("HTTPS 超时时间无效");
  }
  if (!Number.isInteger(maximumBytes) || maximumBytes < 1_024 || maximumBytes > 1024 * 1024) {
    throw new RangeError("HTTPS 响应大小限制无效");
  }
  if (range && (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) ||
      range.start < 0 || range.end < range.start || range.end - range.start >= maximumBytes)) {
    throw new RangeError("HTTPS 分段大小无效");
  }
  let url = validateUrl(value);
  for (let redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount += 1) {
    signal?.throwIfAborted();
    const address = await resolvePublicAddress(url.hostname, signal);
    signal?.throwIfAborted();
    const result = await requestOnce(url, address, { timeoutMs, maximumBytes, accept, signal, range, userAgent });
    if (!result.redirect) return { ...result, url: url.toString() };
    if (!followRedirects) throw new Error("该请求不接受重定向");
    url = validateUrl(new URL(result.redirect, url));
  }
  throw new Error("远端重定向次数过多");
}

export async function fetchBoundedJson(value, options = {}) {
  const result = await fetchBoundedHttps(value, {
    ...options,
    accept: "application/json",
  });
  if (result.contentType && !result.contentType.includes("json")) {
    throw new Error("远端没有返回 JSON");
  }
  try {
    return JSON.parse(result.body.toString("utf8"));
  } catch {
    throw new Error("远端 JSON 无法解析");
  }
}
