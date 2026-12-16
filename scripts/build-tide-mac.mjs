import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";

if (process.platform !== "darwin") throw new Error("需要 macOS");
const temp = await mkdtemp(path.join(tmpdir(), "tide-icon-"));
const bundle = path.resolve("dist/tide/潮汐信箱.app");
const bin = path.join(bundle, "Contents/MacOS");
const resources = path.join(bundle, "Contents/Resources");
const icons = path.join(temp, "Tide.iconset");
const run = (command, args) => execFileSync(command, args, { stdio: "inherit" });

try {
  await mkdir(bin, { recursive: true });
  await mkdir(resources, { recursive: true });
  await mkdir(icons);
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const name = "icon_" + size + "x" + size + (scale === 2 ? "@2x" : "") + ".png";
      await sharp("public/cove.webp").resize(size * scale).png().toFile(path.join(icons, name));
    }
  }
  run("/usr/bin/iconutil", ["-c", "icns", "-o", path.join(resources, "Tide.icns"), icons]);
  await writeFile(path.join(bundle, "Contents/Info.plist"), [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    "<key>CFBundleExecutable</key><string>Tide</string>",
    "<key>CFBundleIdentifier</key><string>com.codex-desk.tide</string>",
    "<key>CFBundleDisplayName</key><string>潮汐信箱</string>",
    "<key>CFBundleName</key><string>潮汐信箱</string>",
    "<key>CFBundleDevelopmentRegion</key><string>zh_CN</string>",
    "<key>CFBundlePackageType</key><string>APPL</string>",
    "<key>CFBundleIconFile</key><string>Tide</string>",
    "<key>CFBundleShortVersionString</key><string>1.0</string>",
    "<key>CFBundleVersion</key><string>1</string>",
    "<key>NSHighResolutionCapable</key><true/>",
    "<key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>",
    "</dict></plist>", "",
  ].join("\n"));
  run("/usr/bin/swiftc", ["-O", "-module-cache-path", path.join(tmpdir(), "tide-swift-cache"),
    "scripts/tide-window.swift", "-o", path.join(bin, "Tide")]);
  run("/usr/bin/codesign", ["--force", "--sign", "-", bundle]);
  run("/usr/bin/codesign", ["--verify", "--strict", bundle]);
  console.log(bundle);
} finally {
  await rm(temp, { recursive: true, force: true });
}
