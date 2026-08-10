import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  FIRMWARE_FLASH_LAYOUT,
  createFirmwareManifest,
  createFirmwareWritePlan,
  sha256,
  verifyFirmwareRelease,
} from "../src/server/firmware-release.js";

test("firmware release manifest verifies every component and detects tampering", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-desk-release-"));
  await mkdir(root, { recursive: true });
  const components = [];
  for (const [index, layout] of FIRMWARE_FLASH_LAYOUT.entries()) {
    const data = Buffer.alloc(index + 2, index + 1);
    await writeFile(path.join(root, layout.file), data);
    components.push({
      name: layout.name,
      file: layout.file,
      offset: layout.offset,
      bytes: data.length,
      sha256: sha256(data),
    });
  }
  const factory = Buffer.from("factory-image");
  const factoryImage = {
    file: "codex-desk-buddy-tab5-factory.bin",
    bytes: factory.length,
    sha256: sha256(factory),
  };
  await writeFile(path.join(root, factoryImage.file), factory);
  const manifest = createFirmwareManifest({ components, factoryImage });
  await writeFile(path.join(root, "manifest.json"), JSON.stringify(manifest));
  assert.deepEqual(await verifyFirmwareRelease(root), manifest);

  await writeFile(path.join(root, "voice_data.bin"), Buffer.from("tampered"));
  await assert.rejects(() => verifyFirmwareRelease(root), /failed verification/);
});

test("firmware manifest rejects a component that crosses its assigned partition", () => {
  const components = FIRMWARE_FLASH_LAYOUT.map((layout) => ({
    name: layout.name,
    file: layout.file,
    offset: layout.offset,
    bytes: 1,
    sha256: "a".repeat(64),
  }));
  components[3].bytes = FIRMWARE_FLASH_LAYOUT[3].maximumBytes + 1;
  assert.throws(() => createFirmwareManifest({
    components,
    factoryImage: {
      file: "factory.bin",
      bytes: 1,
      sha256: "b".repeat(64),
    },
  }), /application/);
});

test("Tab5 release places the ESP32-P4 bootloader at its ROM boot offset", () => {
  const bootloader = FIRMWARE_FLASH_LAYOUT[0];
  const application = FIRMWARE_FLASH_LAYOUT[3];
  const voiceData = FIRMWARE_FLASH_LAYOUT[4];
  const bundledPet = FIRMWARE_FLASH_LAYOUT[5];
  assert.equal(bootloader.name, "bootloader");
  assert.equal(bootloader.offset, 0x2000);
  assert.equal(bootloader.maximumBytes, 0x6000);
  assert.deepEqual(
    { offset: application.offset, maximumBytes: application.maximumBytes },
    { offset: 0x10000, maximumBytes: 0x640000 },
  );
  assert.deepEqual(
    { offset: voiceData.offset, maximumBytes: voiceData.maximumBytes },
    { offset: 0xc90000, maximumBytes: 0x2d0000 },
  );
  assert.deepEqual(
    { offset: bundledPet.offset, maximumBytes: bundledPet.maximumBytes },
    { offset: 0xf60000, maximumBytes: 0x090000 },
  );
});

test("normal firmware updates preserve NVS while explicit erase uses the factory image", () => {
  const components = FIRMWARE_FLASH_LAYOUT.map((layout) => ({
    name: layout.name,
    file: layout.file,
    offset: layout.offset,
    bytes: 1,
    sha256: "a".repeat(64),
  }));
  const manifest = createFirmwareManifest({
    components,
    factoryImage: {
      file: "factory.bin",
      bytes: 1,
      sha256: "b".repeat(64),
    },
  });
  const updatePlan = createFirmwareWritePlan(manifest);
  assert.deepEqual(
    updatePlan.map(({ name, offset }) => ({ name, offset })),
    FIRMWARE_FLASH_LAYOUT.map(({ name, offset }) => ({ name, offset })),
  );
  assert.ok(updatePlan.every(({ offset }) => offset < 0x9000 || offset >= 0xe000));
  assert.deepEqual(
    createFirmwareWritePlan(manifest, { erase: true }),
    [{ name: "factory", file: "factory.bin", offset: 0 }],
  );
});

test("an archived v0.3 recovery image is accepted only with its explicit version", () => {
  const components = FIRMWARE_FLASH_LAYOUT.map((layout) => ({
    name: layout.name,
    file: layout.file,
    offset: layout.offset,
    bytes: 1,
    sha256: "a".repeat(64),
  }));
  const manifest = createFirmwareManifest({
    releaseVersion: "0.3.0",
    firmwareVersion: "0.3.0",
    components,
    factoryImage: {
      file: "factory.bin",
      bytes: 1,
      sha256: "b".repeat(64),
    },
  });
  assert.throws(() => createFirmwareWritePlan(manifest, { erase: true }), /incompatible/);
  assert.deepEqual(
    createFirmwareWritePlan(manifest, {
      erase: true,
      expectedFirmwareVersion: "0.3.0",
    }),
    [{ name: "factory", file: "factory.bin", offset: 0 }],
  );
});
