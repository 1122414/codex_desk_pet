import { mkdir, writeFile } from "node:fs/promises";
import { deflateSync, inflateSync } from "node:zlib";
import sharp from "sharp";

// Keep the user's illustrations and their derived firmware data out of Git.
const root = new URL("../assets/gemin-local/room/", import.meta.url);
const image = name => sharp(new URL(name + ".png", root).pathname);
const output = ["#pragma once", "#include <cstdint>", "namespace codex::room_art {",
  "struct Blob { const std::uint8_t* data; unsigned size; };"];
const groups = { rooms: [], poses: [] };
let total = 0;
function pack(group, data) {
  const name = group + groups[group].length;
  groups[group].push("{" + name + ",sizeof(" + name + ")}");
  output.push("constexpr std::uint8_t " + name + "[] = {");
  for (let i = 0; i < data.length; i += 48) output.push(data.subarray(i, i + 48).join(",") + ",");
  output.push("};");
  total += data.length;
}

for (const name of ["day", "night", "studio", "loft"]) {
  pack("rooms", await image(name).resize(1280, 720).jpeg({ quality: 84, progressive: false }).toBuffer());
}

const size = 256;
const previews = [];
for (const sheet of ["poses", "extra", "daily"]) {
  const { width, height, hasAlpha } = await image(sheet).metadata();
  if (!hasAlpha || width !== 1254 || height !== width) throw new Error("Expected the approved 3×3 RGBA sheet");
  for (let i = 0; i < 9; i++) {
    const cell = image(sheet).extract({ left: (i % 3) * 418, top: Math.floor(i / 3) * 418, width: 418, height: 418 });
    const rgba = await cell.resize(size, size).raw().toBuffer();
    const pixels = Buffer.alloc(size * size * 2);
    for (let j = 0; j < size * size; j++) {
      const p = j * 4;
      const color = (rgba[p] >> 3) << 11 | (rgba[p + 1] >> 2) << 5 | rgba[p + 2] >> 3;
      pixels.writeUInt16LE(rgba[p + 3] < 135 ? 0xf81f : color === 0xf81f ? 0xf81e : color, j * 2);
      rgba[p + 3] = rgba[p + 3] < 135 ? 0 : 255;
    }
    const compressed = deflateSync(pixels, { level: 9 });
    if (!inflateSync(compressed).equals(pixels)) throw new Error("Sprite verification failed");
    const index = groups.poses.length;
    previews.push({ input: rgba, raw: { width: size, height: size, channels: 4 },
      left: index % 6 * size, top: Math.floor(index / 6) * size });
    pack("poses", compressed);
  }
}
for (const [name, entries] of Object.entries(groups)) {
  output.push("constexpr Blob " + name + "[] = {" + entries.join(",") + "};");
}
output.push("}  // namespace codex::room_art");
await mkdir(new URL("../output/life/", import.meta.url), { recursive: true });
await sharp({ create: { width: size * 6, height: size * Math.ceil(previews.length / 6), channels: 3, background: "#f4c995" } })
  .composite(previews).png().toFile(new URL("../output/life/poses.png", import.meta.url).pathname);
await writeFile(new URL("room.hpp", root), output.join("\n") + "\n");
console.log("Packed 4 backgrounds and", previews.length, "verified 256×256 poses,", total, "bytes.");
