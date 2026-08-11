import assert from "node:assert/strict";
import test from "node:test";
import {
  MacosLocationProvider,
  parseLocationOutput,
} from "../src/server/macos-location-provider.js";

test("macOS location provider returns bounded coordinates from the signed helper", async () => {
  const provider = new MacosLocationProvider({
    enabled: true,
    buildHelper: async () => "/tmp/CodexDeskBridge",
    readLocation: async (binary) => {
      assert.equal(binary, "/tmp/CodexDeskBridge");
      return { stdout: '{"type":"location","locationLabel":"上海市·浦东新区","latitude":31.230416,"longitude":121.473701}\n' };
    },
  });
  assert.deepEqual(await provider.current(), {
    locationLabel: "上海市·浦东新区",
    latitude: 31.23042,
    longitude: 121.4737,
  });
});

test("macOS location provider falls back when reverse geocoding has no city", () => {
  assert.deepEqual(
    parseLocationOutput('{"type":"location","latitude":31.230416,"longitude":121.473701}\n'),
    {
      locationLabel: "当前位置",
      latitude: 31.23042,
      longitude: 121.4737,
    },
  );
});

test("macOS location provider fails closed for denied or malformed results", async () => {
  assert.throws(
    () => parseLocationOutput('{"type":"location-error","message":"定位未授权"}\n'),
    /定位未授权/,
  );
  assert.throws(
    () => parseLocationOutput('{"type":"location","latitude":95,"longitude":121}\n'),
    /无效坐标/,
  );
  await assert.rejects(
    new MacosLocationProvider({ enabled: false }).current(),
    /仅支持 macOS/,
  );
});
