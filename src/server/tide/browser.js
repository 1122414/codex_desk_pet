import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { clipPrefix, videoLink } from "./videos.js";

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

export async function hasBrowser() {
  if (process.platform !== "darwin") return false;
  try {
    await access(CHROME, constants.X_OK);
    return true;
  } catch { return false; }
}

export function browserOptions() {
  return {
    headless: true,
    executablePath: CHROME,
    chromiumSandbox: true,
    args: [
      "--mute-audio", "--disable-background-networking", "--disable-sync", "--disable-extensions",
      "--disable-component-update", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND",
    ],
    env: { HOME: homedir(), TMPDIR: tmpdir(), PATH: "/usr/bin:/bin" },
    timeout: 12_000,
  };
}

function allowedThumbnail(item) {
  if (typeof item.thumbnail !== "string") return false;
  if (item.source === "nasa") return item.thumbnail === "https://images-assets.nasa.gov/video/" + item.id + "/" + item.id + "~medium.jpg";
  if (item.source === "blender") return /^https:\/\/video\.blender\.org\/lazy-static\/thumbnails\/[a-f0-9-]{36}\.(png|jpg|webp)$/.test(item.thumbnail);
  return item.source === "bili" && /^https:\/\/i[012]\.hdslb\.com\/bfs\/archive\/[a-f0-9]{32,64}\.(png|jpg|webp)$/.test(item.thumbnail);
}

// Keep the browser offline. Only a vetted connection in the Bridge can obtain
// bytes; third-party HTML, JS, cookies, user profiles and downloads never enter.
export async function visitVideo(item, { get, signal, clips }, launch) {
  const link = videoLink(item.source, item.id);
  if (!link) throw new TypeError("无效的视频编号");
  signal.throwIfAborted();
  let prefix = null;
  if (clips) {
    try { prefix = await clipPrefix(item, signal, get); } catch { signal.throwIfAborted(); }
  }
  let poster = null;
  if (allowedThumbnail(item)) {
    try {
      const r = await get(item.thumbnail, signal, { maximumBytes: 512 * 1024, accept: "image/png, image/jpeg, image/webp" });
      if (/^image\/(?:jpeg|png|webp)\b/.test(r.contentType)) poster = r;
    } catch { signal.throwIfAborted(); }
  }
  signal.throwIfAborted();
  const start = launch ?? ((options) => import("playwright-core").then(({ chromium }) => chromium.launch(options)));
  const browser = await start(browserOptions());
  const stop = () => browser.close().catch(() => {});
  signal.addEventListener("abort", stop, { once: true });
  try {
    signal.throwIfAborted();
    const context = await browser.newContext({
      offline: true, permissions: [], serviceWorkers: "block", acceptDownloads: false,
      viewport: { width: 640, height: 360 },
    });
    await context.route("**/*", (route) => route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(4_000);
    await page.setContent('<meta http-equiv="Content-Security-Policy" content="default-src ' +
      "'none'; img-src blob:; media-src blob:" +
      '"><title>潮汐放映室</title><h1></h1><img><video muted playsinline></video>');
    await page.evaluate(({ title, url }) => {
      document.querySelector("h1").textContent = title;
      document.title = title;
      document.querySelector("h1").dataset.origin = url;
    }, { title: item.title, url: link });
    let shot;
    if (prefix) {
      shot = await page.evaluate(async (body) => {
        const video = document.querySelector("video");
        video.muted = true;
        const bytes = Uint8Array.from(atob(body), (v) => v.charCodeAt(0));
        video.src = URL.createObjectURL(new Blob([bytes], { type: "video/mp4" }));
        const until = performance.now() + 7500;
        const canvas = document.createElement("canvas");
        canvas.width = 480;
        canvas.height = 270;
        const paint = canvas.getContext("2d", { willReadFrequently: true });
        let seconds = 0, best = 0, tint = "", cover = "";
        video.play().catch(() => {});
        while (performance.now() < until && !video.error && !video.ended) {
          await new Promise((resolve) => setTimeout(resolve, 80));
          if (video.readyState >= 2 && video.currentTime >= seconds + 1 && video.videoWidth && video.videoHeight) {
            seconds = Math.min(5, Math.floor(video.currentTime));
            paint.drawImage(video, 0, 0, 480, 270);
            const pixels = paint.getImageData(0, 0, 480, 270).data;
            let r = 0, g = 0, b = 0, squared = 0;
            for (let i = 0; i < pixels.length; i += 64) {
              r += pixels[i]; g += pixels[i + 1]; b += pixels[i + 2];
              squared += ((pixels[i] + pixels[i + 1] + pixels[i + 2]) / 3) ** 2;
            }
            // Keep the most legible sampled frame. A fade to black at t=5
            // is common even in videos with a good first frame.
            const count = pixels.length / 64;
            const mean = (r + g + b) / (3 * count);
            const contrast = squared / count - mean ** 2;
            if (mean > 12 && contrast > Math.max(120, best)) {
              best = contrast;
              tint = b > 1.12 * Math.max(r, g) ? "blue" : g > 1.08 * Math.max(r, b) ? "green" :
                r > 1.12 * Math.max(g, b) ? "red" : "";
              cover = canvas.toDataURL("image/webp", 0.7);
            }
            if (seconds >= 5) break;
          }
        }
        video.pause();
        return { seconds, tint, cover };
      }, prefix.toString("base64"));
    }
    if (!shot?.cover && poster) {
      const cover = await page.evaluate(async ({ bytes, mime }) => {
        const image = document.querySelector("img");
        image.src = URL.createObjectURL(new Blob([Uint8Array.from(atob(bytes), (v) => v.charCodeAt(0))], { type: mime }));
        try {
          await image.decode();
          if (!image.naturalWidth || image.naturalWidth * image.naturalHeight > 8_000_000) return "";
          const canvas = document.createElement("canvas");
          canvas.width = 480;
          canvas.height = 270;
          canvas.getContext("2d").drawImage(image, 0, 0, 480, 270);
          return canvas.toDataURL("image/webp", 0.65);
        } catch { return ""; }
      }, { mime: poster.contentType.split(";")[0], bytes: poster.body.toString("base64") });
      shot = { seconds: shot?.seconds ?? 0, cover, tint: "", poster: true };
    }
    signal.throwIfAborted();
    if (!shot) return { seconds: 0, tint: "", cover: "" };
    if (shot.cover.length > 56_000) shot.cover = "";
    return shot;
  } finally {
    signal.removeEventListener("abort", stop);
    await stop();
  }
}
