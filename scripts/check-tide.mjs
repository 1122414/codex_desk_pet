import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { chromium } from "playwright-core";
import sharp from "sharp";
import { DeskHttpServer } from "../src/server/http-server.js";
import { DeskStore } from "../src/server/desk-store.js";
import { Friendship } from "../src/server/friends/service.js";
import { TideService } from "../src/server/tide/service.js";
import { TideRepository } from "../src/server/tide/repository.js";
import { browserOptions } from "../src/server/tide/browser.js";
import { blankJournal } from "../src/server/tide/journal.js";

const out = "output/tide";
await mkdir(out, { recursive: true });
const directory = await mkdtemp(path.join(os.tmpdir(), "tide-browser-"));
const live = process.argv.includes("--live");
const serve = process.argv.includes("--serve");
const repository = new TideRepository(directory);
await copyFile("assets/gemin-local/front-192x208.png", path.join(directory, "portrait.png")).catch(() => {});
const store = new DeskStore();
const start = new Date();
start.setHours(15, 20, 0, 0);
let now = +start;
let calls = 0;
const illustration = await sharp("public/cove.webp").resize(420, 180).webp().toBuffer();
const tide = new TideService({
  store, repository, now: () => now,
  journal: async (p) => p.paused ? blankJournal("off") : {
    status: "ready", updatedAt: now,
    apps: p.apps && !p.hiddenApps.includes("Xcode") ? [{ name: "Xcode", seconds: 3648 }] : [],
    sites: p.sites && !p.hiddenSites.includes("blender.org")
      ? [{ host: "blender.org", title: p.titles ? "用几何节点做动画" : "", seconds: 145 }] : [],
  },
  keep: async () => assert.fail("must not open apps"),
  ping: async () => assert.fail("must not send notifications"),
  ...(live ? {} : {
    capabilities: async () => ({ model: true, browser: true }),
    find: async () => ({
      id: "demo-" + ++calls, source: "nasa", title: "从太空看蓝色海岸", author: "NASA",
      cover: "data:image/webp;base64," + illustration.toString("base64"), topic: "nature", seconds: 4, tint: "blue",
    }),
    ask: async () => "在做什么有意思的东西呀？",
    chat: async () => "欸，原来是动画！你想让海面也动起来吗？",
  }),
});
let browser, friends;
const http = new DeskHttpServer({ store, bridge: {}, tide });
const command = (action, args = {}) => tide.command({ action, commandId: randomUUID(), ...args });
try {
  await tide.start({ schedule: false });
  const { port } = await http.listen({ port: 0 });
  const url = "http://127.0.0.1:" + port + "/mail";
  await command("policy", { version: 0, patch: {
    apps: true, sites: true, titles: true, proactive: true, browser: true, model: true, clips: true, sources: ["nasa"],
  } });
  await tide.tick();
  if (process.argv.includes("--native")) {
    const { stdout } = await promisify(execFile)("dist/tide/潮汐信箱.app/Contents/MacOS/Tide",
      ["--check", String(port)], { timeout: 24000 });
    assert.match(stdout, /Tide WKWebView ready/);
    console.log("Native window connected in offscreen mode.");
  }
  if (serve) {
    console.log("Isolated fixture " + url);
    await new Promise((resolve) => {
      const timeout = setTimeout(resolve, 5 * 60_000);
      const end = () => { clearTimeout(timeout); resolve(); };
      process.once("SIGINT", end);
      process.once("SIGTERM", end);
    });
  } else {
    const options = browserOptions();
    browser = await chromium.launch({ ...options, args: options.args.filter((s) => !s.includes("resolver-rules")) });
    const page = await browser.newPage({ viewport: { width: 1536, height: 1024 }, serviceWorkers: "block" });
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.name));
    page.on("popup", () => errors.push("popup"));
    await page.route("**/*", (route) => {
      if (new URL(route.request().url()).origin === new URL(url).origin) return route.continue();
      errors.push("external request");
      return route.abort();
    });
    const capture = async (name) => {
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      const size = await page.evaluate(() => ({
        fits: document.body.scrollWidth <= innerWidth && document.body.scrollHeight <= innerHeight &&
          [...document.querySelectorAll("#thread, .detail:not([hidden]), #composer")].every((v) => v.scrollWidth <= v.clientWidth + 2),
        bottom: document.querySelector("#composer").getBoundingClientRect().bottom <= innerHeight,
        buttons: [...document.querySelectorAll("button:not([hidden])")].filter((b) => !b.textContent && !b.ariaLabel).length,
      }));
      assert.deepEqual(size, { fits: true, bottom: true, buttons: 0 }, name);
      await page.screenshot({ path: out + "/" + (live ? "live-" : "") + name + ".png", animations: "disabled" });
    };
    const button = (name) => page.getByRole("button", { name, exact: true });
    const toggle = (name) => page.getByRole("switch", { name, exact: true });
    page.setDefaultTimeout(18000);
    await page.goto(url);
    await page.locator(".message").first().waitFor();
    const draft = page.getByRole("textbox", { name: "私信内容" });
    now += 30_000;
    await draft.fill("我在学怎么用代码做动画。");
    await draft.press("Enter");
    await page.locator(".message.me").waitFor();
    await tide.idle();
    await page.locator(".message.fish").nth(1).waitFor();
    now += 60_000;
    await button("更多操作").click();
    await button("让她出去逛逛").click();
    await page.locator("#thread .video").waitFor({ timeout: 75_000 });
    await page.locator("#thread .video img").first().evaluate((img) => img.decode());
    assert.equal(tide.view().finds.length, 1);
    const video = tide.view().finds[0];
    console.log("Source", video.source, "decoded", video.seconds, "seconds", "model", tide.view().capabilities.model);
    await capture("mail");
    await button("这句怎么来的？").first().click();
    await page.getByRole("dialog").getByText(/获准的桌面摘要/).waitFor();
    await capture("explanation");
    await button("关闭").click();
    await button("这句怎么来的？").last().click();
    await page.getByRole("dialog").getByText(/实际浏览/).waitFor();
    await button("关闭").click();
    await page.locator("#thread .video").click();
    await page.getByRole("dialog").waitFor();
    assert.equal(await page.getByLabel("公开视频链接").inputValue(), video.url);
    if (video.cover) await page.getByAltText(video.poster || !video.seconds ? "公开封面" : "播放片段中的一帧").waitFor();
    await button("关闭").click();
    await button("少看这类").last().click();
    await page.locator('button[aria-pressed="true"]').waitFor();
    assert.equal(tide.view().messages.at(-1).vote, "less");
    await page.setViewportSize({ width: 390, height: 844 });
    await capture("phone");
    await page.setViewportSize({ width: 1060, height: 720 });
    await capture("window");
    now += 30_000;
    await draft.fill("我今天用了哪些软件？");
    await draft.press("Enter");
    await page.getByText(/Xcode · 1/).waitFor();
    await capture("summary");
    await page.setViewportSize({ width: 1536, height: 1024 });
    await button("共同足迹").click();
    await capture("trails");
    await button("隐藏 Xcode").click();
    await button("隐藏 Xcode").waitFor({ state: "hidden" });
    assert.equal(tide.view().journal.apps.length, 0);
    await button("私信").click();
    await page.getByText("摘要已关闭或过期").waitFor();
    assert.doesNotMatch(await page.locator("#thread").innerText(), /Xcode/);
    await button("权限与活动").click();
    await capture("settings");
    const updated = page.waitForResponse((r) => r.url().endsWith("/api/tide") && r.request().method() === "GET" && r.status() === 200);
    await page.getByLabel("主动分享视频上限").selectOption("0");
    await updated;
    assert.equal(tide.view().policy.shareLimit, 0);
    await toggle("访问的网站").uncheck();
    await page.waitForFunction(() => document.querySelector('[aria-label="网站标题"]').disabled);
    assert.equal(tide.view().journal.sites.length, 0);
    await toggle("Chrome · 后台浏览").uncheck();
    await page.waitForFunction(() => document.querySelector('[aria-label="播放短片段"]').disabled);
    await page.setViewportSize({ width: 1024, height: 740 });
    await capture("compact");
    await page.setViewportSize({ width: 390, height: 844 });
    await capture("phone-settings");
    await button("私信").click();
    await button("更多操作").click();
    await button("暂停陪伴").click();
    await page.getByText("陪伴已暂停", { exact: true }).first().waitFor();
    assert.equal(await draft.isDisabled(), true);
    await page.reload();
    await page.getByText("陪伴已暂停", { exact: true }).first().waitFor();
    await button("权限与活动").click();
    await button("清空信箱与兴趣").click();
    await button("确认清空并暂停").click();
    await page.getByText("还没有活动。").waitFor();
    assert.equal(tide.view().messages.length, 0);
    if (!live) {
      const board = { lifeReady: true, lifeActivity: "打盹", lifePose: 6, lifeArt: 4, lifeBoats: 1 };
      const direct = [];
      let connected = true;
      friends = tide.friendship = new Friendship({
        tide, dir: directory, now: () => now,
        hub: {
          listDevices: () => [{ connected, deviceId: "fixture", transports: ["usb"], compatibility: { compatible: true } }],
          standaloneAgentCommand: async () => board,
        },
        peer: { mode: () => "direct", request: async r => {
          direct.push(r);
          return direct.length === 1 ? { text: "我刚睡醒，想先去折一艘纸船。" } : null;
        } },
      });
      await command("policy", { version: tide.view().policyVersion, patch: { paused: false, model: false } });
      await page.setViewportSize({ width: 1060, height: 720 });
      await page.reload();
      await page.getByText("正在打盹", { exact: true }).waitFor();
      assert.equal(await page.locator("#light.on").count(), 0);
      assert.equal(await page.locator("#explore").isDisabled(), true);
      await draft.fill("等你醒了再聊");
      await draft.press("Enter");
      await page.getByText(/已留言/).waitFor();
      assert.equal(direct.length, 0);
      assert.equal(await page.locator(".message.fish").count(), 0);
      await capture("sleeping");
      await page.setViewportSize({ width: 390, height: 844 });
      await capture("sleeping-phone");
      await draft.fill("今天想做什么");
      Object.assign(board, { lifeActivity: "伸懒腰", lifePose: 7 });
      now += 5000;
      await page.getByText("正在伸懒腰", { exact: true }).waitFor();
      assert.equal(await draft.inputValue(), "今天想做什么");
      assert.equal(await page.locator("#light.on").count(), 1);
      assert.equal(direct.length, 0);
      await draft.press("Enter");
      await page.locator(".message.fish").waitFor();
      assert.deepEqual(direct[0].turns, [{ from: "you", text: "等你醒了再聊" }]);
      await button("这句怎么来的？").click();
      await page.getByRole("dialog").getByText(/WorkBuddy/).waitFor();
      await button("关闭").click();
      await draft.fill("后来呢");
      await draft.press("Enter");
      await page.getByText(/这次没收到回复/).waitFor();
      assert.equal(await page.locator(".message.fish").count(), 1);
      assert.equal((await repository.load()).messages.at(-2).origin, "workbuddy");
      assert.equal(direct.length, 2);
      await capture("awake-phone");
      connected = false;
      await draft.fill("没发出的草稿");
      await page.getByText("小屋暂未连接", { exact: true }).waitFor();
      assert.equal(await draft.inputValue(), "没发出的草稿");
      assert.equal(await button("发送").isDisabled(), true);
      await capture("disconnected");
      console.log("Tab5 sleep, message hold, wake, WorkBuddy attribution, failure and disconnect passed.");
    }
    assert.deepEqual(errors, []);
    console.log("IM browser flow passed at 1536x1024, 1024x740 and 390x844. No external page requests.");
  }
} finally {
  await browser?.close();
  await friends?.close();
  await tide.close();
  await http.close();
  await rm(directory, { force: true, recursive: true });
}
