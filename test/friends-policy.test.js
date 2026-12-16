import test from "node:test";
import assert from "node:assert/strict";
import { configureActivity, permissionPatch } from "../scripts/friends-policy.mjs";
import { DeskHttpServer } from "../src/server/http-server.js";
import { DeskStore } from "../src/server/desk-store.js";
import { TideService } from "../src/server/tide/service.js";
import { defaultPolicy } from "../src/server/tide/policy.js";
import { blankJournal } from "../src/server/tide/journal.js";
import { emptyState } from "../src/server/tide/repository.js";

test("CLI grants only explicitly named capabilities and will not add an implied parent", () => {
  const p = defaultPolicy();
  for (const name of ["titles", "clips", "bili", "text", "preview", "model", "shell", "__proto__", "toString"]) {
    assert.throws(() => permissionPatch(p, "allow", [name]));
  }
  assert.throws(() => permissionPatch(p, "allow", []));
  assert.throws(() => permissionPatch(p, "pause", ["browser"]));
  assert.deepEqual(permissionPatch(p, "allow", ["text", "browser", "nasa", "text"]),
    { programs: ["text"], browser: true, sources: ["nasa"] });
  assert.equal(p.browser, false);
});

test("CLI enforces CSRF and version, verifies changes, and drops child grants without printing private fields", async t => {
  const store = new DeskStore();
  const state = emptyState();
  state.policy.hiddenApps = ["Secret"];
  const tide = new TideService({ store, repository: { load: async () => state, save: async () => {} },
    journal: async () => blankJournal("off"), capabilities: async () => ({ browser: false, model: false }) });
  await tide.start({ schedule: false });
  const server = new DeskHttpServer({ store, tide, bridge: {} });
  t.after(async () => { await server.close(); await tide.close(); });
  const { port } = await server.listen({ port: 0 });
  let stale = false;
  const transport = (url, init) => {
    assert.equal(init.redirect, "error");
    assert.equal(new URL(url).origin, "http://127.0.0.1:4317");
    const local = new URL(url);
    local.port = String(port);
    if (init.headers) init.headers = { ...init.headers, Origin: local.origin };
    if (stale && init.method === "POST") init.body = JSON.stringify({ ...JSON.parse(init.body), version: 0 });
    return fetch(local, init);
  };
  const exec = (action, ...names) => configureActivity(action, names, transport);
  assert.doesNotMatch((await exec("permissions")).join(" "), /Secret/u);
  await exec("allow", "sites", "titles", "browser", "bili", "clips", "preview");
  assert.deepEqual(tide.view().policy.programs, ["preview"]);
  assert.equal(tide.view().policy.apps, false);
  assert.equal(tide.view().policy.model, false);
  await exec("pause");
  assert.equal(tide.view().policy.paused, true);
  await exec("deny", "browser", "sites");
  await exec("resume");
  const p = tide.view().policy;
  assert.deepEqual(p.sources, []);
  assert.deepEqual(p.programs, []);
  assert.equal(p.titles || p.browser || p.clips || p.paused, false);
  assert.deepEqual(p.hiddenApps, ["Secret"]);
  stale = true;
  await assert.rejects(exec("allow", "apps"));
  assert.equal(tide.view().policy.apps, false);
});
