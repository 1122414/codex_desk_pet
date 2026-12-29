import { lifeFields } from "../../shared/life-actions.js";

const counter = (n) => Number.isSafeInteger(n) && n >= 0 && n <= 0xffffffff;

export function worldOf(status) {
  if (status?.lifeReady !== true || !counter(status.lifeBoats) || !counter(status.lifeArt) ||
      typeof status.lifeActivity !== "string" || !/^[\u4e00-\u9fff]{2,6}$/.test(status.lifeActivity)) return null;
  return { boats: status.lifeBoats, paintings: status.lifeArt, activity: status.lifeActivity };
}

export function asleep(status) {
  return status?.lifeActivity === "打盹" || status?.lifeActivity === "睡觉" || status?.lifePose === 6;
}

// The UI and both private channels read the same body, independently of social availability.
// The UI can give up before a turn does. Never publish a late response as a fresh one.
export class BoardLife {
  #last;
  #pending;
  #generation = 0;
  #awake = new AbortController();
  #closed = false;
  #disconnect = ({ transport }) => {
    if (transport !== "usb") return;
    ++this.#generation;
    this.#publish(null);
  };

  constructor(hub, now, onRest) {
    Object.assign(this, { hub, now, onRest });
    hub.on?.("deviceDisconnected", this.#disconnect);
  }

  close() {
    this.#closed = true;
    this.hub.off?.("deviceDisconnected", this.#disconnect);
    this.#disconnect({ transport: "usb" });
  }

  #device() {
    if (this.#closed) return null;
    const devices = this.hub.listDevices().filter(d => d.connected && d.compatibility?.compatible &&
      d.transports.includes("usb"));
    return devices.length === 1 ? devices[0].deviceId : null;
  }

  get signal() { return this.#awake.signal; }

  get presence() {
    const sample = this.#last;
    if (!sample || sample.device !== this.#device() || this.now() - sample.at > 15_000 || this.now() < sample.at) {
      return { state: "unknown" };
    }
    const { status } = sample;
    if (asleep(status)) return { state: "asleep", activity: status.lifeActivity === "打盹" ? "打盹" : "睡觉" };
    return { state: "awake", activity: status.lifeActivity };
  }

  #publish(sample) {
    if (!sample || asleep(sample.status) || (this.#last && this.#last.device !== sample.device)) {
      this.#awake.abort();
      this.#awake = new AbortController();
      this.onRest();
    }
    this.#last = sample;
    return sample;
  }

  async read(fresh = false) {
    const device = this.#device();
    if (!device) {
      this.#disconnect({ transport: "usb" });
      return null;
    }
    const at = this.now();
    if (!this.#pending) {
      if (!fresh && this.#last?.device === device && at >= this.#last.at && at - this.#last.at < 2_000) return this.#last;
      let timer;
      const limit = new Promise(resolve => {
        timer = setTimeout(() => {
          this.#last = null;
          this.onRest();
          resolve(null);
        }, 2000);
      });
      const complete = this.#sample(device, this.#generation).finally(() => {
        clearTimeout(timer);
        this.#pending = null;
      });
      this.#pending = { complete, quick: Promise.race([complete, limit]) };
    }
    return fresh ? this.#pending.complete : this.#pending.quick;
  }

  async #sample(device, generation) {
    // DeviceHub bounds each command. Only repeat a read after the first has settled,
    // never a model call or a send. A disconnect or a real sleep ends the turn.
    for (let attempt = 0; attempt < 2; attempt++) {
      const at = this.now();
      const data = await this.hub.standaloneAgentCommand(device, "agent.status").catch(() => null);
      const elapsed = this.now() - at;
      if (generation !== this.#generation || device !== this.#device() || elapsed < 0) break;
      if (data && !worldOf(data)) break;
      if (data && elapsed <= 2000) {
        const { lifeReady, lifeBoats, lifeArt, lifeGames, lifeDays, lifeRead, lifeActivity, lifeInspiration, lifePose } = data;
        return this.#publish({ device, at, status: { lifeReady, lifeBoats, lifeArt, lifeGames, lifeDays, lifeRead,
          lifeActivity, lifeInspiration, lifePose, ...lifeFields(data) } });
      }
      if (asleep(data)) break;
      this.#last = null;
      this.onRest();
    }
    return this.#publish(null);
  }
}
