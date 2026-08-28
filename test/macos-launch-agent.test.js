import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildMacosLaunchAgent,
  installMacosLaunchAgent,
} from "../src/server/macos-launch-agent.js";

test("macOS LaunchAgent pins absolute executables and device transports", () => {
  const plist = buildMacosLaunchAgent({
    nodePath: "/opt/node/bin/node",
    codexPath: "/Applications/Codex & Tools/codex",
    launcherPath: "/Users/test/CodexDeskBluetooth.app/Contents/MacOS/CodexDeskBluetooth",
    projectDirectory: "/Users/test/Codex Desk",
    logDirectory: "/Users/test/Library/Logs/CodexDeskBuddy",
    homeDirectory: "/Users/test",
    path: "/opt/node/bin:/usr/bin:/bin",
  });
  assert.match(
    plist,
    /CodexDeskBluetooth\.app\/Contents\/MacOS\/CodexDeskBluetooth<\/string>/,
  );
  assert.match(plist, /<string>--supervise<\/string>/);
  assert.match(plist, /<string>\/opt\/node\/bin\/node<\/string>/);
  assert.match(plist, /Codex &amp; Tools/);
  assert.match(plist, /<string>com\.codex-desk\.bridge\.bluetooth<\/string>/);
  assert.match(plist, /<key>CODEX_DESK_USB_AUTO<\/key>\n    <string>1<\/string>/);
  assert.match(plist, /<key>CODEX_DESK_BLE<\/key>\n    <string>1<\/string>/);
  assert.match(plist, /<key>CODEX_DESK_DEVICE_HOST<\/key>\n    <string>0\.0\.0\.0<\/string>/);
  assert.match(plist, /<key>LANG<\/key>\n    <string>en_US\.UTF-8<\/string>/);
  assert.match(plist, /<key>LC_CTYPE<\/key>\n    <string>UTF-8<\/string>/);
  assert.match(plist, /<key>KeepAlive<\/key>\n    <true\/>/);
});

test("macOS LaunchAgent can run a USB-only bridge", () => {
  const plist = buildMacosLaunchAgent({
    nodePath: "/opt/node/bin/node",
    codexPath: "/opt/codex/bin/codex",
    launcherPath: "/Users/test/CodexDeskBluetooth.app/Contents/MacOS/CodexDeskBluetooth",
    projectDirectory: "/Users/test/Codex Desk",
    logDirectory: "/Users/test/Library/Logs/CodexDeskBuddy",
    bleEnabled: "0",
  });
  assert.match(plist, /<key>CODEX_DESK_BLE<\/key>\n    <string>0<\/string>/);
});

test("macOS LaunchAgent can run DeepSeek without a Codex executable", () => {
  const plist = buildMacosLaunchAgent({
    nodePath: "/opt/node/bin/node",
    codexPath: null,
    launcherPath: "/Users/test/CodexDeskBluetooth.app/Contents/MacOS/CodexDeskBluetooth",
    projectDirectory: "/Users/test/Codex Desk",
    logDirectory: "/Users/test/Library/Logs/CodexDeskBuddy",
    codexMode: "disabled",
    deepseekApiKey: "sk-test&private",
    deepseekModel: "deepseek-v4-flash",
  });

  assert.doesNotMatch(plist, /CODEX_DESK_CODEX_COMMAND/);
  assert.match(plist, /<key>CODEX_DESK_MODE<\/key>\n    <string>disabled<\/string>/);
  assert.match(plist, /<key>DEEPSEEK_API_KEY<\/key>\n    <string>sk-test&amp;private<\/string>/);
  assert.match(plist, /<key>DEEPSEEK_MODEL<\/key>\n    <string>deepseek-v4-flash<\/string>/);
  assert.throws(() => buildMacosLaunchAgent({
    nodePath: "/opt/node/bin/node",
    launcherPath: "/Users/test/CodexDeskBluetooth.app/Contents/MacOS/CodexDeskBluetooth",
    projectDirectory: "/Users/test/Codex Desk",
    logDirectory: "/Users/test/Library/Logs/CodexDeskBuddy",
    codexMode: "disabled",
    deepseekApiKey: "bad\nkey",
  }), /deepseekApiKey is invalid/);
});

test("macOS service installation skips Codex discovery when integration is disabled", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-desk-no-codex-"));
  const sourceNode = join(root, "node");
  await writeFile(sourceNode, "node-runtime\n");
  await chmod(sourceNode, 0o755);

  const result = await installMacosLaunchAgent({
    projectDirectory: "/Users/test/codex-desk",
    homeDirectory: join(root, "home"),
    nodePath: sourceNode,
    path: "/usr/bin:/bin",
    codexMode: "disabled",
    deepseekApiKey: "sk-test-private",
    start: false,
    copyApplicationRuntime: false,
    platform: "darwin",
    buildHelper: async () => (
      "/Users/test/CodexDeskBluetooth.app/Contents/MacOS/CodexDeskBluetooth"
    ),
  });

  assert.equal(result.codexPath, null);
  assert.match(await readFile(result.plistPath, "utf8"), /DEEPSEEK_API_KEY/);
});

test("macOS service keeps a private Node runtime when the version-manager source is removed", async () => {
  const homeDirectory = await mkdtemp(join(tmpdir(), "codex-desk-stable-node-"));
  const sourceNode = join(homeDirectory, "fnm", "v22", "bin", "node");
  await mkdir(join(sourceNode, ".."), { recursive: true });
  await writeFile(sourceNode, "node-runtime\n");
  await chmod(sourceNode, 0o755);

  const result = await installMacosLaunchAgent({
    projectDirectory: "/Users/test/codex-desk",
    homeDirectory,
    nodePath: sourceNode,
    codexPath: "/opt/codex/bin/codex",
    start: false,
    copyApplicationRuntime: false,
    platform: "darwin",
    buildHelper: async () => (
      "/Users/test/CodexDeskBluetooth.app/Contents/MacOS/CodexDeskBluetooth"
    ),
  });
  await unlink(sourceNode);

  assert.equal(result.nodePath, join(homeDirectory, ".codex-desk", "bin", "node"));
  assert.equal(await readFile(result.nodePath, "utf8"), "node-runtime\n");
  assert.match(
    await readFile(result.plistPath, "utf8"),
    new RegExp(`<string>${result.nodePath}<\\/string>`),
  );
});

test("macOS LaunchAgent installation is atomic and idempotently reloads the service", async () => {
  const homeDirectory = await mkdtemp(join(tmpdir(), "codex-desk-launch-agent-"));
  const sourceNode = join(homeDirectory, "node");
  await writeFile(sourceNode, "node-runtime\n");
  await chmod(sourceNode, 0o755);
  const calls = [];
  const launchctl = (_command, args) => {
    calls.push(args);
    return { status: args[0] === "bootout" ? 3 : 0, stdout: "", stderr: "" };
  };
  const options = {
    projectDirectory: "/Users/test/codex-desk",
    homeDirectory,
    nodePath: sourceNode,
    codexPath: "/opt/codex/bin/codex",
    path: "/opt/node/bin:/opt/codex/bin:/usr/bin:/bin",
    uid: 501,
    launchctl,
    copyApplicationRuntime: false,
    platform: "darwin",
    buildHelper: async () => (
      "/Users/test/CodexDeskBluetooth.app/Contents/MacOS/CodexDeskBluetooth"
    ),
  };
  const first = await installMacosLaunchAgent(options);
  const second = await installMacosLaunchAgent(options);
  assert.equal(first.plistPath, second.plistPath);
  const plist = await readFile(first.plistPath, "utf8");
  assert.match(plist, /<string>\/Users\/test\/codex-desk\/src\/server\/index.js<\/string>/);
  assert.deepEqual(calls.slice(0, 3).map((args) => args[0]), [
    "bootout",
    "bootstrap",
    "enable",
  ]);
  assert.equal(calls.length, 6);
});

test("macOS service runs from Application Support instead of a protected project directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-desk-launch-runtime-"));
  const projectDirectory = join(root, "Documents", "codex-desk");
  const homeDirectory = join(root, "home");
  await mkdir(join(projectDirectory, "src", "server"), { recursive: true });
  await mkdir(join(projectDirectory, "public"), { recursive: true });
  await mkdir(join(projectDirectory, "node_modules"), { recursive: true });
  await mkdir(join(projectDirectory, "scripts"), { recursive: true });
  await mkdir(join(projectDirectory, ".codex-desk"), { recursive: true });
  await writeFile(join(projectDirectory, "src", "server", "index.js"), "export {};\n");
  await writeFile(join(projectDirectory, "public", "index.html"), "<!doctype html>\n");
  await writeFile(join(projectDirectory, "scripts", "neural-tts-service.py"), "print('ok')\n");
  await writeFile(join(projectDirectory, "package.json"), '{"type":"module"}\n');
  const sourceNode = join(root, "node");
  await writeFile(sourceNode, "node-runtime\n");
  await chmod(sourceNode, 0o755);
  await writeFile(
    join(projectDirectory, ".codex-desk", "settings.json"),
    '{"selectedPetId":"chibi-skadi"}\n',
  );

  const result = await installMacosLaunchAgent({
    projectDirectory,
    homeDirectory,
    nodePath: sourceNode,
    codexPath: "/opt/codex/bin/codex",
    uid: 501,
    start: false,
    platform: "darwin",
    buildHelper: async () => (
      "/Users/test/CodexDeskBluetooth.app/Contents/MacOS/CodexDeskBluetooth"
    ),
  });
  assert.equal(
    result.runtimeDirectory,
    join(homeDirectory, "Library", "Application Support", "CodexDeskBuddy", "app"),
  );
  assert.equal(
    await readFile(join(result.runtimeDirectory, "src", "server", "index.js"), "utf8"),
    "export {};\n",
  );
  assert.equal(
    await readFile(join(result.runtimeDirectory, "scripts", "neural-tts-service.py"), "utf8"),
    "print('ok')\n",
  );
  assert.match(
    await readFile(result.plistPath, "utf8"),
    /Application Support\/CodexDeskBuddy\/app\/src\/server\/index.js/,
  );
  assert.equal(
    JSON.parse(await readFile(join(homeDirectory, ".codex-desk", "settings.json"), "utf8"))
      .selectedPetId,
    "chibi-skadi",
  );
});
