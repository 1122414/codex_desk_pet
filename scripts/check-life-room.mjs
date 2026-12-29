import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";

// Optional local check. Use exactly the M5GFX checkout selected by PlatformIO.
// Compile only its software canvas, decoders and Chinese fonts. No window or USB.
const deps = await readFile("firmware/.pio/build/m5stack-tab5/src/life_room.cpp.d", "utf8");
const match = deps.match(/\.pio\/libdeps\/m5stack-tab5\/M5GFX[\w@.-]*\/src(?=\/M5GFX\.h)/);
if (!match || !deps.includes("room/room.hpp")) throw new Error("请先生成本地房间素材并编译 Tab5 固件");
const gfx = path.join("firmware", match[0]);
const lib = path.join(gfx, "lgfx");
const native = "firmware/test_native/room";
const core = "firmware/lib/codex_core/src";
const cxx = process.env.CXX || "c++";
const sdl = flag => execFileSync("sdl2-config", [flag], { encoding: "utf8" }).trim().split(/\s+/);
const temp = await mkdtemp(path.join(os.tmpdir(), "codex-desk-room-"));
const output = "output/life/previews";

try {
  const files = async (dir, extension) => (await readdir(path.join(lib, dir)))
    .filter(name => name.endsWith(extension)).map(name => path.join(dir, name));
  const objects = [];
  for (const name of [...await files("utility", ".c"), "Fonts/efont/lgfx_efont_cn.c"]) {
    const object = path.join(temp, path.basename(name) + ".o");
    execFileSync(process.env.CC || "cc", ["-O1", "-I" + lib, "-c", path.join(lib, name), "-o", object],
      { stdio: "inherit" });
    objects.push(object);
  }
  const sources = [
    "v1/LGFXBase.cpp", "v1/LGFX_Sprite.cpp", "v1/lgfx_fonts.cpp", ...await files("v1/misc", ".cpp"),
    "v1/platforms/sdl/common.cpp", "v1/panel/Panel_Device.cpp", "v1/panel/Panel_HasBuffer.cpp",
    "v1/panel/Panel_FrameBufferBase.cpp",
  ];
  const application = (await readdir(core)).filter(name =>
    /^(life.*|resource|animation|input)\.cpp$/.test(name));
  const exe = path.join(temp, "room");
  execFileSync(cxx, [
    "-std=c++17", "-O1", "-Wno-deprecated-declarations", "-Wno-vla", ...sdl("--cflags"),
    "-I" + native, "-Ifirmware/test_native/fakes", "-Ifirmware/src", "-I" + core,
    "-Ifirmware/.pio/libdeps/m5stack-tab5/ArduinoJson/src", "-I" + gfx,
    native + "/main.cpp", "firmware/src/life_room.cpp", "firmware/src/life_store.cpp",
    ...application.map(name => path.join(core, name)), ...sources.map(name => path.join(lib, name)),
    ...objects, ...sdl("--libs"), ...(process.platform === "darwin" ? ["-Wl,-dead_strip"] : []), "-o", exe,
  ], { stdio: "inherit" });
  if (process.argv.includes("--journey")) {
    const { runJourney } = await import("./life-journey.mjs");
    await runJourney(exe);
  }
  execFileSync(exe, [], { cwd: temp, stdio: "inherit" });
  await mkdir(output, { recursive: true });
  for (const file of (await readdir(temp)).filter(name => name.endsWith(".rgb"))) {
    await sharp(await readFile(path.join(temp, file)), { raw: { width: 1280, height: 720, channels: 3 } })
      .png().toFile(path.join(output, file.replace(".rgb", ".png")));
  }
  console.log("已保存本地固件预览", output);
} finally {
  await rm(temp, { recursive: true, force: true });
}
