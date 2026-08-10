import {
  LOOK_DIRECTIONS,
  PET_CELL,
  STANDARD_ANIMATIONS,
  getLookDirection,
} from "/shared/pet-spec.js";

const STATE_LABELS = {
  ready: "待命",
  running: "运行中",
  "needs-input": "等待确认",
  reviewing: "审查中",
  completed: "已完成",
  blocked: "遇到问题",
};

const ANIMATION_LABELS = {
  idle: "待命",
  "running-right": "向右移动",
  "running-left": "向左移动",
  waving: "挥手",
  jumping: "跳跃",
  failed: "失败",
  waiting: "等待输入",
  running: "执行任务",
  review: "审查",
};

const LOOK_ARROWS = ["↑", "↗", "↗", "↗", "→", "↘", "↘", "↘", "↓", "↙", "↙", "↙", "←", "↖", "↖", "↖"];

const elements = Object.fromEntries([
  "screen-connection", "screen-time", "screen-battery", "pet-canvas", "device-prev",
  "device-next", "screen-pet-name", "screen-state", "screen-task", "screen-tokens",
  "level-progress", "screen-level", "screen-transport", "approval-card", "approval-title",
  "approval-detail", "approval-reason", "approval-decline", "approval-accept", "approval-dialog",
  "approval-dialog-title", "approval-dialog-detail", "approval-dialog-reason", "approval-dialog-accept",
  "bridge-status", "pet-select", "pet-version", "animation-grid", "restore-sync", "look-grid",
  "look-support", "battery-slider", "battery-value", "refresh-diagnostics", "diagnostics-output",
  "mock-tools", "mock-approval", "toast",
].map((id) => [id, document.getElementById(id)]));

let csrfToken = "";
let snapshot = null;
let pets = [];
let localLookDegree = null;
let toastTimer = null;
let dialogApprovalId = null;

function commandId() {
  return crypto.randomUUID();
}

async function fetchJson(url, options = {}) {
  const response = await fetch(url, options);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `请求失败 (${response.status})`);
  return body;
}

function mutate(url, body = {}) {
  return fetchJson(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Codex-Desk-CSRF": csrfToken,
    },
    body: JSON.stringify({ ...body, commandId: commandId() }),
  });
}

function showToast(message) {
  elements.toast.textContent = String(message);
  elements.toast.classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => elements.toast.classList.remove("visible"), 2_600);
}

class PetAnimator {
  constructor(canvas) {
    this.canvas = canvas;
    this.context = canvas.getContext("2d");
    this.pet = null;
    this.image = null;
    this.animation = "idle";
    this.lookDegree = null;
    this.frame = 0;
    this.timer = null;
    this.reducedMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
  }

  async setPet(pet) {
    if (this.pet?.id === pet?.id) return;
    this.pet = pet;
    this.image = null;
    if (pet?.assetUrl) {
      try {
        this.image = await new Promise((resolve, reject) => {
          const image = new Image();
          image.onload = () => resolve(image);
          image.onerror = reject;
          image.src = pet.assetUrl;
        });
      } catch {
        showToast(`${pet.displayName} 图集加载失败，改用内置预览`);
      }
    }
    this.restart();
  }

  setAnimation(animation, lookDegree = null) {
    if (this.animation === animation && this.lookDegree === lookDegree) return;
    this.animation = animation;
    this.lookDegree = lookDegree;
    this.restart();
  }

  restart() {
    clearTimeout(this.timer);
    this.frame = 0;
    this.draw();
    this.schedule();
  }

  schedule() {
    clearTimeout(this.timer);
    if (this.lookDegree !== null) return;
    const spec = STANDARD_ANIMATIONS[this.animation] ?? STANDARD_ANIMATIONS.idle;
    const delay = this.reducedMotion ? 900 : spec.durations[this.frame % spec.durations.length];
    this.timer = setTimeout(() => {
      this.frame = (this.frame + 1) % spec.durations.length;
      this.draw();
      this.schedule();
    }, delay);
  }

  draw() {
    this.context.clearRect(0, 0, this.canvas.width, this.canvas.height);
    if (this.image) this.drawAtlasFrame();
    else this.drawBuiltin();
  }

  drawAtlasFrame() {
    const supportsLook = this.pet.spriteVersionNumber === 2 && this.image.naturalHeight >= 2288;
    const spec = STANDARD_ANIMATIONS[this.animation] ?? STANDARD_ANIMATIONS.idle;
    const direction = this.lookDegree !== null && supportsLook ? getLookDirection(this.lookDegree) : null;
    const row = direction?.row ?? spec.row;
    const column = direction?.column ?? this.frame % spec.durations.length;
    this.context.drawImage(
      this.image,
      column * PET_CELL.width,
      row * PET_CELL.height,
      PET_CELL.width,
      PET_CELL.height,
      0,
      0,
      PET_CELL.width,
      PET_CELL.height,
    );
  }

  drawBuiltin() {
    const ctx = this.context;
    const spec = STANDARD_ANIMATIONS[this.animation] ?? STANDARD_ANIMATIONS.idle;
    const phase = this.frame / Math.max(1, spec.durations.length - 1);
    const cycle = Math.sin(phase * Math.PI * 2);
    const look = this.lookDegree === null ? null : getLookDirection(this.lookDegree).degree * Math.PI / 180;
    let x = 96;
    let y = 112;
    let tilt = 0;
    let squash = 1;
    let accent = "#56f59d";
    if (this.animation === "jumping") y -= Math.sin(phase * Math.PI) * 34;
    if (this.animation === "running-right") { x += cycle * 7; tilt = .12; }
    if (this.animation === "running-left") { x -= cycle * 7; tilt = -.12; }
    if (this.animation === "failed") { y += 15; squash = .84; accent = "#ff6b6b"; }
    if (this.animation === "waiting") { tilt = cycle * .06; accent = "#ffbd66"; }
    if (this.animation === "running") squash = 1 + cycle * .035;
    if (this.animation === "review") { tilt = -.04 + cycle * .02; accent = "#92b7ff"; }
    if (this.animation === "idle") y += cycle * 2;

    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(tilt);
    ctx.scale(1, squash);
    ctx.lineCap = "round";
    ctx.strokeStyle = "#23302b";
    ctx.lineWidth = 13;
    ctx.beginPath();
    ctx.moveTo(-47, -12);
    ctx.lineTo(-68, this.animation === "waving" ? -49 - Math.abs(cycle) * 9 : -10);
    ctx.moveTo(47, -12);
    ctx.lineTo(67, this.animation === "review" ? -26 : -7);
    ctx.stroke();
    ctx.fillStyle = "#101715";
    ctx.strokeStyle = "#3c5149";
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.roundRect(-53, -65, 106, 120, 45);
    ctx.fill();
    ctx.stroke();
    ctx.strokeStyle = accent;
    ctx.lineWidth = 5;
    ctx.beginPath();
    ctx.arc(0, 13, 19, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = accent;
    ctx.beginPath();
    ctx.arc(0, 13, 7, 0, Math.PI * 2);
    ctx.fill();
    const eyeOffsetX = look === null ? 0 : Math.sin(look) * 5;
    const eyeOffsetY = look === null ? 0 : -Math.cos(look) * 4;
    ctx.fillStyle = "#e8fff2";
    ctx.beginPath();
    ctx.ellipse(-20 + eyeOffsetX, -27 + eyeOffsetY, 7, 8, 0, 0, Math.PI * 2);
    ctx.ellipse(20 + eyeOffsetX, -27 + eyeOffsetY, 7, 8, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = "#27322e";
    ctx.lineWidth = 12;
    ctx.beginPath();
    ctx.moveTo(-26, 53);
    ctx.lineTo(-31, 72);
    ctx.moveTo(26, 53);
    ctx.lineTo(31, 72);
    ctx.stroke();
    ctx.restore();
  }
}

const animator = new PetAnimator(elements["pet-canvas"]);

function currentPet() {
  return pets.find((pet) => pet.id === snapshot?.pet?.selectedId) ?? pets[0] ?? null;
}

function updateClock() {
  elements["screen-time"].textContent = new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date());
}

function formatTokens(value) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}m tk`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 10_000 ? 0 : 1)}k tk`;
  return `${value || 0} tk`;
}

async function render(nextSnapshot) {
  snapshot = nextSnapshot;
  const connected = snapshot.connection.status === "connected";
  elements["screen-connection"].classList.toggle("connected", connected);
  elements["screen-connection"].lastChild.textContent = connected ? "已连接" : "离线";
  elements["bridge-status"].classList.toggle("connected", connected);
  elements["bridge-status"].querySelector("span").textContent = connected
    ? `${snapshot.connection.mode.toUpperCase()} · 已连接`
    : "未连接";

  const pet = currentPet();
  if (pet) {
    elements["pet-select"].value = pet.id;
    elements["pet-version"].textContent = pet.spriteVersionNumber === 2 ? "V2" : "V1";
    elements["look-support"].textContent = pet.spriteVersionNumber === 2 ? "V2 可用" : "V1 不支持";
    elements["screen-pet-name"].textContent = pet.displayName;
    await animator.setPet(pet);
  }
  const animation = snapshot.presentation?.animation || "idle";
  animator.setAnimation(animation, localLookDegree);
  elements["screen-state"].textContent = localLookDegree === null
    ? snapshot.presentation?.previewing
      ? `预览·${ANIMATION_LABELS[animation] || animation}`
      : STATE_LABELS[snapshot.presentation?.state] || snapshot.presentation?.state
    : `看向 ${getLookDirection(localLookDegree).degree}°`;
  elements["screen-task"].textContent = snapshot.task?.title || "暂无 Codex 任务";
  elements["screen-tokens"].textContent = formatTokens(snapshot.tokens?.total);
  elements["screen-level"].textContent = `Lv.${snapshot.tokens?.level?.level || 1}`;
  elements["level-progress"].style.width = `${(snapshot.tokens?.level?.progress || 0) * 100}%`;
  const battery = snapshot.telemetry?.batteryPercent ?? 100;
  elements["screen-battery"].querySelector("i").style.width = `${battery}%`;
  elements["battery-slider"].value = battery;
  elements["battery-value"].textContent = `${battery}%`;
  elements["screen-transport"].textContent = {
    simulator: "SIM",
    usb: "USB",
    wifi: "WIFI",
    ble: "BLE",
  }[snapshot.telemetry?.transport] || "—";
  document.querySelectorAll("[data-transport]").forEach((button) => {
    button.classList.toggle("active", button.dataset.transport === snapshot.telemetry?.transport);
  });
  document.querySelectorAll(".animation-button").forEach((button) => {
    button.classList.toggle("active", button.dataset.animation === animation && localLookDegree === null);
  });
  renderApproval(snapshot.approval);
  elements["mock-tools"].hidden = snapshot.connection.mode !== "mock";
}

function renderApproval(approval) {
  elements["approval-card"].hidden = !approval;
  if (!approval) {
    if (elements["approval-dialog"].open) elements["approval-dialog"].close();
    dialogApprovalId = null;
    return;
  }
  elements["approval-title"].textContent = approval.title;
  elements["approval-detail"].textContent = approval.displayDetail || approval.deviceDetail || "详情请在 Mac 查看";
  elements["approval-reason"].textContent = approval.reason || "请确认是否允许本次操作";
  elements["approval-accept"].disabled = !approval.safeToApprove || !approval.availableDecisions.includes("accept");
}

function populateControls() {
  elements["animation-grid"].replaceChildren(...Object.keys(STANDARD_ANIMATIONS).map((animation) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "animation-button";
    button.dataset.animation = animation;
    button.textContent = ANIMATION_LABELS[animation];
    button.addEventListener("click", () => previewAnimation(animation));
    return button;
  }));
  elements["look-grid"].replaceChildren(...LOOK_DIRECTIONS.map((direction, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "look-button";
    button.title = `${direction.degree}°`;
    button.textContent = LOOK_ARROWS[index];
    button.addEventListener("click", () => previewLook(direction.degree));
    return button;
  }));
}

async function loadPets() {
  pets = (await fetchJson("/api/pets")).pets;
  elements["pet-select"].replaceChildren(...pets.map((pet) => {
    const option = document.createElement("option");
    option.value = pet.id;
    option.textContent = `${pet.displayName} · ${pet.kind === "builtin" ? "内置" : `V${pet.spriteVersionNumber}`}`;
    return option;
  }));
}

async function loadDiagnostics() {
  elements["diagnostics-output"].textContent = "正在读取本机诊断…";
  try {
    const diagnostics = await fetchJson("/api/diagnostics");
    elements["diagnostics-output"].textContent = JSON.stringify(diagnostics, null, 2);
  } catch (error) {
    elements["diagnostics-output"].textContent = `诊断读取失败：${error.message}`;
  }
}

async function selectPet(petId) {
  try {
    await mutate("/api/pet/select", { petId });
  } catch (error) {
    showToast(error.message);
  }
}

async function selectPetOffset(offset) {
  if (!snapshot || pets.length < 2) return;
  const current = Math.max(0, pets.findIndex((pet) => pet.id === snapshot.pet.selectedId));
  const next = (current + offset + pets.length) % pets.length;
  await selectPet(pets[next].id);
}

async function previewAnimation(animation) {
  localLookDegree = null;
  try {
    await mutate("/api/state/preview", { animation });
  } catch (error) {
    showToast(error.message);
  }
}

function previewLook(degree) {
  const pet = currentPet();
  if (!pet || (pet.spriteVersionNumber !== 2 && pet.kind !== "builtin")) return;
  localLookDegree = degree;
  animator.setAnimation(snapshot?.presentation?.animation || "idle", degree);
  elements["screen-state"].textContent = `看向 ${getLookDirection(degree).degree}°`;
}

async function updateTelemetry(overrides = {}) {
  if (!snapshot) return;
  try {
    await mutate("/api/telemetry", {
      batteryPercent: overrides.batteryPercent ?? snapshot.telemetry.batteryPercent,
      charging: snapshot.telemetry.charging,
      transport: overrides.transport ?? snapshot.telemetry.transport,
      wifiRssi: snapshot.telemetry.wifiRssi,
      temperatureC: snapshot.telemetry.temperatureC,
    });
  } catch (error) {
    showToast(error.message);
  }
}

async function decideApproval(decision, detailConfirmed = false) {
  const approval = snapshot?.approval;
  if (!approval) return;
  if (decision === "accept" && (!approval.safeToApprove || !approval.availableDecisions.includes("accept"))) {
    showToast("详情不完整，只能拒绝或回 Mac 处理");
    return;
  }
  if (decision === "accept" && !detailConfirmed) {
    dialogApprovalId = approval.id;
    elements["approval-dialog-title"].textContent = approval.title;
    elements["approval-dialog-detail"].textContent = approval.displayDetail || approval.deviceDetail || "";
    elements["approval-dialog-reason"].textContent = approval.reason || "";
    elements["approval-dialog"].showModal();
    return;
  }
  try {
    await mutate("/api/approval/decide", { requestId: approval.id, decision });
  } catch (error) {
    showToast(error.message);
  }
}

function bindInteractions() {
  elements["device-prev"].addEventListener("click", () => selectPetOffset(-1));
  elements["device-next"].addEventListener("click", () => selectPetOffset(1));
  elements["pet-select"].addEventListener("change", (event) => selectPet(event.target.value));
  elements["restore-sync"].addEventListener("click", () => previewAnimation(null));
  elements["approval-decline"].addEventListener("click", () => decideApproval("decline"));
  elements["approval-accept"].addEventListener("click", () => decideApproval("accept"));
  elements["approval-dialog-accept"].addEventListener("click", () => {
    if (dialogApprovalId !== snapshot?.approval?.id) return;
    elements["approval-dialog"].close();
    decideApproval("accept", true);
  });
  elements["battery-slider"].addEventListener("input", (event) => {
    elements["battery-value"].textContent = `${event.target.value}%`;
  });
  elements["battery-slider"].addEventListener("change", (event) => {
    updateTelemetry({ batteryPercent: Number(event.target.value) });
  });
  document.querySelectorAll("[data-transport]").forEach((button) => {
    button.addEventListener("click", () => updateTelemetry({ transport: button.dataset.transport }));
  });
  elements["refresh-diagnostics"].addEventListener("click", loadDiagnostics);
  elements["mock-approval"].addEventListener("click", async () => {
    try {
      await mutate("/api/mock/approval");
    } catch (error) {
      showToast(error.message);
    }
  });
}

function connectEvents() {
  const events = new EventSource("/api/events");
  events.addEventListener("snapshot", (event) => render(JSON.parse(event.data)).catch((error) => showToast(error.message)));
  events.addEventListener("error", () => {
    elements["screen-connection"].classList.remove("connected");
    elements["bridge-status"].classList.remove("connected");
    elements["bridge-status"].querySelector("span").textContent = "正在重连";
  });
}

async function init() {
  populateControls();
  bindInteractions();
  updateClock();
  setInterval(updateClock, 10_000);
  try {
    csrfToken = (await fetchJson("/api/session")).csrfToken;
    await Promise.all([loadPets(), loadDiagnostics()]);
    await render(await fetchJson("/api/snapshot"));
    connectEvents();
  } catch (error) {
    showToast(`初始化失败：${error.message}`);
  }
}

init();
