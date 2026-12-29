import { connect } from "node:net";
import { join, dirname } from "node:path";
import { JOURNAL } from "../tide/journal.js";
import { privateFile } from "./private-files.js";

export const LINK_HOME = join(dirname(JOURNAL), "desk-link");

export function permit(dir = LINK_HOME) {
  try {
    const value = JSON.parse(privateFile(dir, "permit"));
    return typeof value?.key === "string" && /^[a-f0-9]{64}$/.test(value.key) &&
      ["social", "direct"].includes(value.mode) ? value : null;
  } catch { return null; }
}

// One bounded exchange. Nothing is queued while the desktop peer is asleep.
export class Lobuddy {
  constructor(dir = LINK_HOME) { this.dir = dir; }
  mode() { return permit(this.dir)?.mode ?? "off"; }
  async request(request, signal) {
    const access = permit(this.dir);
    if (!access || signal?.aborted || (["meet", "idea"].includes(request.op) && access.mode !== "social")) return null;
    const frame = JSON.stringify({ key: access.key, request }) + "\n";
    if (Buffer.byteLength(frame) > 12_288) return null;
    const ms = { pulse: 2500, direct: 49_000, meet: 98_000, idea: 49_000 }[request.op];
    if (!ms) return null;
    return new Promise((resolve) => {
      const socket = connect({ path: join(this.dir, "peer.sock"), signal });
      let data = "";
      const stop = () => { clearTimeout(timer); socket.destroy(); resolve(null); };
      const timer = setTimeout(stop, ms);
      socket.once("error", stop);
      socket.once("close", stop);
      socket.once("connect", () => socket.write(frame));
      socket.setEncoding("utf8");
      socket.on("data", (part) => {
        data += part;
        if (Buffer.byteLength(data) > 4096) return stop();
        if (!data.includes("\n")) return;
        const now = permit(this.dir);
        try {
          if (now?.key === access.key && access.mode === now.mode) resolve(JSON.parse(data));
        } catch { /* Never treat a malformed reply as another request. */ }
        stop();
      });
    });
  }
}
