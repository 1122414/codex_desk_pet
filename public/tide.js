const $ = (id) => document.getElementById(id);
const labels = { chat: "大肥鱼", trails: "共同足迹", settings: "权限与活动" };
const icons = {
  talk: '<path d="M8 3h8a7 7 0 1 1 0 14H10l-6 4 1-5A7 7 0 0 1 8 3Z"/><path d="M8 10h.1m3.9 0h.1m3.9 0h.1" stroke-width="2.2"/>',
  steps: '<path d="M6 22c-1.4-.2-1.3-3.3-2.7-6C1 12.3 3 7.7 6.8 7.5c3.4-.2 5.1 3.7 3.5 6-1.7 2.8 1 6.8-.9 8.2-.5.4-2.3.5-3.4.3Zm11-6c1.9.2 2.2-2.8 3.6-5.2C23 7 21.7 2.2 18 1.5c-3.4-.7-5.3 3.1-4.3 5.6 1.2 3.1-1.8 6.5-.2 8.2.7.6 2.5.6 3.5.7Z"/>',
  settings: '<path d="M2 5h4m4 0h12M2 12h12m4 0h4M2 19h8m4 0h8"/><circle cx="8" cy="5" r="2"/><circle cx="16" cy="12" r="2"/><circle cx="12" cy="19" r="2"/>',
  pause: '<circle cx="12" cy="12" r="10"/><path d="M9.6 8v8m4.8-8v8"/>',
  resume: '<circle cx="12" cy="12" r="10"/><path d="M10 8v8l6-4Z" fill="currentColor"/>',
  back: '<path d="M18 18 6 6m0 8V6h8"/>',
  more: '<g stroke="none" fill="currentColor"><circle r="2" cx="4" cy="12"/><circle r="2" cx="12" cy="12"/><circle r="2" cx="20" cy="12"/></g>',
  send: '<path stroke="none" d="M3 2.7a.7.7 0 0 0-1 1L5.6 11l9.7 1-9.7 1L2 20.3a.7.7 0 0 0 1 1l18-8.5a.9.9 0 0 0 0-1.6Z"/>',
  open: '<path d="M6 18 18 6H8m10 0v10"/>',
  heart: '<path d="M12 21 3 12C-2 5 6-1 12 6 18-1 26 5 21 12Z"/>',
  less: '<circle cx="12" cy="12" r="10"/><path d="m5 5 14 14"/>',
  down: '<path d="M12 3v18l-7-7m7 7 7-7"/>',
  compass: '<circle cx="12" cy="12" r="10"/><path d="m16 7-6 3-3 7 7-3Z"/>',
  moon: '<path d="M20 14A9 9 0 0 1 10 3a9 9 0 1 0 10 11Z"/>',
  close: '<path d="m6 6 12 12M6 18 18 6"/>',
  fish: '<path d="M2 12c6-7 12-7 16 0-4 7-10 7-16 0Zm16 0 4-4v8Z"/><circle cx="7" cy="11" r=".5"/>',
  still: '<circle cx="10" cy="10" r="7"/><path d="m15 15 6 6M7 10h6m-3-3v6"/>',
};

function el(tag, className = "", text = "") {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function icon(name, span = el("span")) {
  span.setAttribute("aria-hidden", "true");
  span.dataset.icon = name;
  // Only static, local icon paths reach this sink.
  span.innerHTML = '<svg viewBox="0 0 24 24">' + icons[name] + "</svg>";
  return span;
}
for (const span of document.querySelectorAll("[data-icon]")) icon(span.dataset.icon, span);

function button(text, click, symbol, cls = "") {
  const b = el("button", cls, text);
  b.type = "button";
  if (symbol) b.prepend(icon(symbol));
  b.addEventListener("click", click);
  return b;
}

const hint = (text) => el("p", "hint", text);
const date = (at) => new Date(at).toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
const time = (at) => new Date(at).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
const stamp = (at) => (new Date(at).toDateString() === new Date().toDateString() ? "今天" : date(at)) + "  " + time(at);
const duration = (n) => n < 60 ? n + " 秒" : (n >= 3600 ? Math.floor(n / 3600) + " 小时 " : "") +
  (Math.floor(n / 60 % 60) ? Math.floor(n / 60 % 60) + " 分钟" : "");
const siteNames = { blender: "Blender", nasa: "NASA", bili: "哔哩哔哩" };
const statusLabel = {
  paused: "陪伴已暂停", failed: "存档不可用，已停止", night: "安静时段", focus: "专注陪伴中",
  busy: "安静地陪着你", snooze: "稍后再聊", unread: "有消息等你读", working: "安静地陪着你",
};
const doingLabel = { chat: "正在输入…", thinking: "在想一件事", exploring: "在外面逛逛", sharing: "正在分享" };
const receipts = {
  waiting: "已留言，下一次聊天时一起读",
  asleep: "留言时她在睡觉，这条只存在本机",
  quiet: "已设为安静一小时",
  off: "私聊模型已关闭，这条只存在本机",
  unknown: "小屋暂未连接，这条未送达",
  unanswered: "这次没收到回复，未自动重试",
};
let state, token, revision, portrait, panel = "chat", busy = false, online = false;
let requestNumber = 0, alertTimer, refreshTimer, readPending = false, renderedThread = "", renderedPolicy = "";
let hasScrolled = false;

function notice(text) {
  $("alert").textContent = text;
  $("alert").hidden = false;
  clearTimeout(alertTimer);
  alertTimer = setTimeout(() => { $("alert").hidden = true; }, 4500);
}

async function api(url, body, retry = true) {
  if (!token) {
    const session = await fetch("/api/session", { cache: "no-store" });
    token = (await session.json()).csrfToken;
  }
  const headers = { "X-Codex-Desk-CSRF": token };
  if (body) headers["Content-Type"] = "application/json";
  else if (revision && url === "/api/tide") headers["X-Tide-Revision"] = revision;
  const r = await fetch(url, {
    headers, method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
    cache: "no-store", signal: AbortSignal.timeout(10_000),
  });
  if (r.status === 403 && retry) {
    token = null;
    return api(url, body, false);
  }
  if (r.status === 204) return null;
  const result = await r.json();
  if (!r.ok) throw new Error(result.error || "操作没有完成");
  return { result, key: r.headers.get("X-Tide-Revision") };
}

async function refresh() {
  clearTimeout(refreshTimer);
  const request = ++requestNumber;
  try {
    const response = await api("/api/tide");
    if (request !== requestNumber) return;
    online = true;
    if (response) {
      state = response.result;
      revision = response.key;
      render();
    } else updateHeader();
  } catch {
    if (request !== requestNumber) return;
    online = false;
    updateHeader();
    if (!state) $("thread").replaceChildren(hint("暂时连不上本机信箱，正在重连。"));
  } finally {
    if (request === requestNumber) {
      refreshTimer = setTimeout(refresh, document.hidden ? 12000 : state?.doing ? 800 : 4000);
    }
  }
}

async function command(action, fields = {}) {
  try {
    await api("/api/tide", { action, commandId: crypto.randomUUID(), ...fields });
    return true;
  } catch (err) {
    notice(err.message);
    return false;
  } finally {
    revision = null;
    await refresh();
  }
}

const policy = (patch) => command("policy", { patch, version: state.policyVersion });

function switchPanel(name) {
  panel = name;
  for (const item of document.querySelectorAll("nav button")) {
    const current = item.dataset.panel === panel;
    if (current) item.setAttribute("aria-current", "page");
    else item.removeAttribute("aria-current");
    $(item.dataset.panel).hidden = !current;
  }
  $("page-title").textContent = labels[name];
  if (state) render();
  if (name === "chat") {
    if (!hasScrolled) toBottom();
    markRead();
  }
}

function face(container = el("div", "face")) {
  const img = el("img");
  img.alt = "";
  if (portrait) img.src = portrait;
  if (container.tagName !== "BUTTON") container.setAttribute("aria-hidden", "true");
  container.replaceChildren(portrait ? img : icon("fish"));
  return container;
}

function dialog(title, ...children) {
  $("sheet-title").textContent = title;
  $("content").replaceChildren(...children);
  $("sheet").showModal();
}

function details(video) {
  const items = [hint(video.author + " · " + stamp(video.at))];
  if (video.cover) {
    const image = el("img");
    image.alt = video.seconds && !video.poster ? "播放片段中的一帧" : "公开封面";
    image.src = video.cover;
    items.push(image);
  }
  const link = el("input");
  link.readOnly = true;
  link.setAttribute("aria-label", "公开视频链接");
  link.value = video.url;
  link.onclick = () => link.select();
  const copy = button("复制链接", async () => {
    try {
      await navigator.clipboard.writeText(video.url);
      copy.textContent = "已复制";
    } catch {
      link.select();
      copy.textContent = "已选中，可按 ⌘C 复制";
    }
  }, null, "outline");
  const caption = video.seconds ? "静音看了开头 " + video.seconds + " 秒。" : "只浏览了标题，没有确认播放。";
  items.push(hint(caption + (video.cover ? (video.poster || !video.seconds ? "图为公开封面。" : "图为片段中的一帧。") : "")),
    hint("复制后，你可以自己决定在哪里打开。"), link, copy);
  dialog(video.title, ...items);
}

function card(video) {
  const b = button("", () => details(video), null, "video");
  if (video.cover) {
    const shot = el("span", "shot");
    const image = el("img");
    image.src = video.cover;
    image.alt = "";
    shot.append(image, icon("still"));
    b.append(shot);
  }
  const info = el("span", "video-info");
  const text = el("span");
  text.append(el("strong", "", video.title), el("small", "", siteNames[video.source] +
    (video.seconds ? " · 静音看了 " + video.seconds + " 秒" : " · 浏览了标题")));
  info.append(text, icon("open"));
  b.append(info);
  return b;
}

function renderThread() {
  const key = JSON.stringify([state.messages.map((m) => [m.id, m.vote, m.delivery]), state.finds.map((v) => v.key),
    state.policyVersion, state.doing === "chat", !state.messages.length && state.presence?.state,
    state.messages.some((m) => m.context) && state.journal.updatedAt]);
  if (renderedThread === key) return;
  renderedThread = key;
  const thread = $("thread");
  const nearEnd = thread.scrollHeight - thread.clientHeight - thread.scrollTop < 70;
  if (!state.messages.length) {
    const blank = el("div", "blank");
    blank.append(face(), el("h3", "", "大肥鱼"),
      el("p", "", state.policy.paused ? "陪伴已暂停" : state.presence?.state === "asleep" ? "她睡着了，可以给她留句话。" :
        state.presence?.state === "unknown" ? "还没连上桌上的小屋。" : "在这里和她聊聊。"));
    if (!state.policy.proactive && !state.policy.paused) {
      blank.append(button("管理陪伴方式", () => switchPanel("settings"), "settings", "plain"));
    }
    thread.replaceChildren(blank);
    return;
  }
  const nodes = [];
  let lastAt = 0;
  for (const item of state.messages) {
    if (item.at - lastAt > 900000 || date(item.at) !== date(lastAt)) nodes.push(el("time", "stamp", stamp(item.at)));
    lastAt = item.at;
    const row = el("div", "message " + item.role);
    row.title = stamp(item.at);
    if (item.role === "fish") {
      const why = face(el("button", "face"));
      why.title = "这句怎么来的？";
      why.setAttribute("aria-label", why.title);
      why.onclick = () => dialog(why.title, hint(stamp(item.at)), el("p", "", item.explanation));
      row.append(why);
    }
    const stack = el("div", "stack");
    stack.append(el("div", "bubble", item.text));
    if (receipts[item.delivery] && !(item === state.messages.at(-1) && state.doing === "chat")) {
      stack.append(el("p", "receipt", receipts[item.delivery]));
    }
    if (item.context) {
      const day = state.journal;
      const available = day.updatedAt && new Date(day.updatedAt).toDateString() === new Date(item.at).toDateString();
      const entries = available ? day[item.context].slice(0, 3) : [];
      stack.append(hint(entries.length ? "当天摘要 · " + time(day.updatedAt) + " 更新" : "摘要已关闭或过期"));
      for (const entry of entries) {
        stack.append(hint((entry.name || entry.host) + " · " + duration(entry.seconds)));
      }
      if (entries.length) stack.append(button("查看共同足迹", () => switchPanel("trails"), "steps", "plain"));
    }
    const found = state.finds.find((v) => v.key === item.video);
    if (found) stack.append(card(found));
    if (item.topic && item.role === "fish" && (item.proactive || found)) {
      const reactions = el("div", "reactions");
      for (const [vote, name, image] of [["like", "喜欢", "heart"], ["less", "少看这类", "less"]]) {
        const b = button(name, () => command("feedback", { messageId: item.id, vote: item.vote === vote ? "" : vote }), image);
        b.setAttribute("aria-pressed", String(item.vote === vote));
        reactions.append(b);
      }
      stack.append(reactions);
    }
    row.append(stack);
    nodes.push(row);
  }
  thread.replaceChildren(...nodes);
  if (nearEnd || state.messages.at(-1)?.role === "me" || !hasScrolled) toBottom();
  else $("latest").hidden = false;
}

function toBottom() {
  if (panel !== "chat") return;
  $("thread").scrollTop = $("thread").scrollHeight;
  hasScrolled = true;
  $("latest").hidden = true;
}

function markRead() {
  const thread = $("thread");
  if (readPending || !state?.unread || panel !== "chat" || !document.hasFocus() || document.hidden || $("sheet").open ||
      thread.scrollHeight - thread.scrollTop - thread.clientHeight > 50) return;
  const message = state.messages.at(-1);
  if (!message) return;
  readPending = true;
  command("read", { messageId: message.id }).finally(() => { readPending = false; });
}

function updateHeader() {
  const paused = state?.policy.paused;
  const body = state?.presence;
  const sleeping = body?.state === "asleep";
  const disconnected = body?.state === "unknown";
  const activity = body?.activity && "正在" + body.activity;
  const direct = state?.direct;
  $("status").textContent = !online ? "本机信箱离线" : state.status === "failed" ? statusLabel.failed :
    paused ? "陪伴已暂停" : disconnected ? "小屋暂未连接" : sleeping ? activity :
      doingLabel[state.doing] ?? activity ?? statusLabel[state.status] ?? "在这里";
  $("light").classList.toggle("on", online && !paused && !sleeping && !disconnected && state.status !== "failed");
  $("light").classList.toggle("asleep", online && sleeping && !paused);
  $("channel").hidden = !direct || !online || paused;
  $("channel").textContent = disconnected ? "连接恢复后再发送，草稿会留在这里" : direct === "off" ?
    "私聊模型已关闭，仅本机指令可用" : sleeping ?
      "醒后再聊时，WorkBuddy 会带上 24 小时内最近四句" : "普通私聊通过 WorkBuddy · DeepSeek V4.1 Flash";
  const p = paused ? "恢复陪伴" : "暂停陪伴";
  for (const id of ["pause", "mobile-pause"]) $(id).replaceChildren(icon(paused ? "resume" : "pause"), el("span", "", p));
  $("pause-inline").textContent = p;
  $("quiet").lastElementChild.textContent = state?.snoozeUntil > Date.now() ? "取消安静" : "安静一小时";
  $("quiet").disabled = !online || paused;
  $("explore").disabled = !online || paused || sleeping || disconnected || Boolean(state?.doing);
  $("draft").disabled = !online || paused;
  $("draft").placeholder = paused ? "恢复陪伴后可以继续聊天" : sleeping ? "给大肥鱼留句话…" : "和大肥鱼说点什么…";
  $("send").disabled = busy || !online || paused || disconnected || state?.doing === "chat" || !$("draft").value.trim();
}

function setting(group, key, name, description, option, blocked = false) {
  const row = el("label", "row");
  const text = el("div");
  text.append(el("strong", "", name), hint(description));
  const toggle = el("input", "switch");
  toggle.type = "checkbox";
  toggle.setAttribute("role", "switch");
  toggle.setAttribute("aria-label", name);
  toggle.disabled = blocked;
  const p = state.policy;
  toggle.checked = option ? p[key].includes(option) : p[key];
  if (blocked && toggle.checked) text.append(hint("已保留选择，当前未运行。"));
  toggle.onchange = async () => {
    toggle.disabled = true;
    const next = option ? (toggle.checked ? [...p[key], option] : p[key].filter((v) => v !== option)) : toggle.checked;
    renderedPolicy = "";
    await policy({ [key]: next });
  };
  row.append(text, toggle);
  $(group).append(row);
}

function renderSettings() {
  const p = state.policy;
  const key = [state.policyVersion, state.attempts, state.capabilities.model, state.capabilities.browser, state.direct].join("/");
  if (key !== renderedPolicy) {
    renderedPolicy = key;
    for (const group of ["presence", "sources", "permissions", "hidden-items"]) $(group).replaceChildren();
    setting("presence", "proactive", "主动给我发私信", "有想问的事或有趣的发现时，留在这个信箱里。");
    if (state.direct) {
      $("presence").append(hint(state.direct === "workbuddy" ?
        "普通聊天使用 WorkBuddy 的 DeepSeek V4.1 Flash。会带上 24 小时内最近四条同渠道对话或留言、板上活动和她自己的相处片段。旧本机对话、QQ 聊天和桌面摘要不随信箱消息发送。" :
        "WorkBuddy 私聊已关闭。权限设置、摘要和近况指令在本机处理。"));
    } else setting("presence", "model", "本机中文模型", state.capabilities.model
      ? "用本机 Qwen3 聊天、想问题和选片。不会调用云端模型。" : "本机 MLX 模型尚未就绪，当前使用简短回应。", null, !state.capabilities.model);
    setting("presence", "notifications", "Mac 通知", "仅提示有新消息，不展示私信正文。");
    setting("sources", "apps", "应用使用时长", "应用名称与累计时长，不读取按键、窗口、剪贴板或屏幕。");
    setting("sources", "sites", "访问的网站", "只看域名与累计时长，不读链接参数和完整浏览历史。");
    setting("sources", "titles", "网站标题", "每个网站最近保留的标题。敏感内容会尽量过滤。", null, !p.sites);
    setting("permissions", "browser", "Chrome · 后台浏览", state.capabilities.browser ?
      "独立、静音、无登录。每 24 小时自动最多 4 次，含手动最多 8 次。已用 " + state.attempts + " 次。关闭会一并取消以下来源和应用授权。" :
      "这台 Mac 没有找到可用的 Google Chrome。", null, !state.capabilities.browser);
    for (const [id, name] of Object.entries(siteNames)) {
      setting("permissions", "sources", name, id === "bili" ? "仅公开列表与封面。" : "只看公开目录、封面与允许的片段。", id, !p.browser);
    }
    setting("permissions", "clips", "播放短片段", "每次最多取 3 MiB 开头，在隔离播放器里静音预览约 5 秒。", null, !p.browser);
    setting("permissions", "programs", "文本编辑 · 收藏摘记", "用文本编辑在后台打开她写的新摘记。", "text", !p.browser);
    setting("permissions", "programs", "预览 · 收藏画面", "用预览在后台打开她收藏的新画面。有图片时优先。", "preview", !p.browser);
    for (const field of ["hiddenApps", "hiddenSites"]) {
      for (const value of p[field]) {
        const row = el("div", "row");
        row.append(el("div", "", "已隐藏 · " + value),
          button("恢复", () => policy({ [field]: p[field].filter((v) => v !== value) })));
        $("hidden-items").append(row);
      }
    }
    for (const field of ["quietStart", "quietEnd", "cooldown", "dailyLimit", "shareLimit"]) {
      const select = $(field);
      const options = field === "dailyLimit" ? [1, 2, 3, 4, 5, 6] : field === "shareLimit" ? [0, 1, 2, 3, 4, 5, 6] : field === "cooldown"
        ? [...new Set([30, 60, 90, 120, 180, 240, 360, p[field]])].sort((a, b) => a - b) : Array.from({ length: 24 }, (_, i) => i);
      select.replaceChildren(...options.map((v) => new Option(field.startsWith("quiet") ?
        String(v).padStart(2, "0") + ":00" : v + (field === "cooldown" ? " 分钟" : " 条"), v)));
      select.value = String(p[field]);
      select.onchange = () => { renderedPolicy = ""; policy({ [field]: Number(select.value) }); };
    }
  }
  const events = state.audit.slice(-30).reverse().map((event) => {
    const row = el("div", "row");
    row.append(el("div", "", event.text), el("time", "", stamp(event.at)));
    return row;
  });
  $("audit").replaceChildren(...(events.length ? events : [hint("还没有活动。")]));
}

function renderTrails() {
  const p = state.policy, day = state.journal;
  $("interests").replaceChildren(el("h3", "", "她在好奇什么"));
  for (const interest of state.interests) {
    const row = el("div", "row");
    row.append(el("div", "", interest.name), hint(interest.signals.join(" · ")));
    $("interests").append(row);
  }
  if (!state.interests.length) $("interests").append(hint("聊到喜欢的事，或分享一些日常，都会影响她之后的选择。"));
  const labels = {
    missing: "今天还没有 Lobuddy 摘要。", invalid: "今天的摘要暂时无法读取。",
    off: "摘要已关闭。你可以在权限页管理内容，也可以继续私聊。",
    stale: "这份摘要已有一段时间没更新，只代表此前的累计时长。",
    ready: "只代表今天累计的时长。每个网站最多保留一个标题。",
  };
  $("today").replaceChildren(el("h3", "", "今天的桌面"),
    hint((day.updatedAt ? time(day.updatedAt) + " 更新 · " : "") + labels[day.status]));
  for (const [field, list, heading] of [["hiddenApps", day.apps, "应用"], ["hiddenSites", day.sites, "网站"]]) {
    if (list.length) $("today").append(el("h3", "", heading));
    for (const entry of list) {
      const label = entry.host || entry.name;
      const row = el("div", "row");
      const text = el("div");
      text.append(el("strong", "", label));
      if (entry.title) text.append(hint(entry.title));
      const hide = button("隐藏", () => policy({ [field]: [...p[field], label] }));
      hide.setAttribute("aria-label", "隐藏 " + label);
      row.append(text, el("span", "amount", duration(entry.seconds)), hide);
      $("today").append(row);
    }
  }
  $("finds").replaceChildren(el("h3", "", "她自己找到的"));
  for (const v of [...state.finds].reverse()) $("finds").append(card(v));
  if (!state.finds.length) $("finds").append(hint("还没有收藏。允许后台浏览后，她会在这里放下自己的发现。"));
}

function render() {
  updateHeader();
  $("count").textContent = String(state.unread);
  $("count").hidden = !state.unread;
  document.title = (state.unread ? "(" + state.unread + ") " : "") + "潮汐信箱";
  if (panel === "chat") renderThread();
  else if (renderedThread) {
    $("thread").replaceChildren();
    renderedThread = "";
    hasScrolled = false;
  }
  if (panel === "settings") renderSettings();
  if (panel === "trails") renderTrails();
  else if ($("today").childElementCount) {
    for (const id of ["today", "finds", "interests"]) $(id).replaceChildren();
  }
  markRead();
}

function menu(open) {
  $("menu").hidden = !open;
  $("more").setAttribute("aria-expanded", String(open));
}

for (const b of document.querySelectorAll("nav button")) b.onclick = () => switchPanel(b.dataset.panel);
$("more").onclick = () => menu($("menu").hidden);
document.addEventListener("click", (e) => { if (!e.target.closest("#more")) menu(false); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") menu(false); });
$("close").onclick = () => $("sheet").close();
$("sheet").onclose = markRead;
$("quiet").onclick = () => command("snooze");
$("explore").onclick = () => {
  if (!state.policy.browser || !state.policy.sources.length) {
    switchPanel("settings");
    notice("先允许后台浏览并选择一个视频来源。");
  } else command("explore");
};
for (const id of ["pause", "mobile-pause", "pause-inline"]) {
  $(id).onclick = () => { if (state) policy({ paused: !state.policy.paused }); };
}
$("forget").onclick = () => dialog("清空信箱与兴趣？", hint("将暂停陪伴，清空私信、足迹、发现和活动记录。保留权限与用量限制，不影响 Lobuddy、开发板或已保存的本机收藏。"),
  button("确认清空并暂停", () => { $("sheet").close(); command("forget", { version: state.policyVersion }); }, null, "outline danger"));
$("draft").oninput = () => {
  $("draft").style.height = "auto";
  $("draft").style.height = $("draft").scrollHeight + "px";
  updateHeader();
};
$("draft").onkeydown = (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    if (!$("send").disabled) $("composer").requestSubmit();
  }
};
$("composer").onsubmit = async (e) => {
  e.preventDefault();
  const text = $("draft").value.trim();
  if (busy || !text || $("send").disabled) return;
  busy = true;
  updateHeader();
  if (await command("chat", { text, engine: state.direct }) && $("draft").value.trim() === text) {
    $("draft").value = "";
    $("draft").oninput();
    toBottom();
  }
  busy = false;
  updateHeader();
};
$("thread").onscroll = () => {
  if ($("thread").scrollHeight - $("thread").scrollTop - $("thread").clientHeight < 50) {
    $("latest").hidden = true;
    markRead();
  }
};
$("latest").onclick = () => { toBottom(); markRead(); };
window.addEventListener("focus", () => { if (state) refresh(); markRead(); });
document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });
face(document.querySelector("header .face"));
updateHeader();
await refresh();
api("/api/tide/portrait").then(({ result }) => {
  if (result.portrait?.startsWith("data:image/png;base64,")) {
    portrait = result.portrait;
    for (const avatar of document.querySelectorAll(".face")) face(avatar);
  }
}).catch(() => {});
