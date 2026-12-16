import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";

const revision = "21457c6f51ed54a7c16e988c0844db973815c137";
const url = "https://huggingface.co/Qwen/Qwen3-1.7B-MLX-4bit/resolve/" + revision + "/";
const root = path.join(os.homedir(), ".codex-desk");
const model = path.join(root, "tide-qwen3-1.7b");
const files = [
  ["LICENSE", 11343, "6634c8cc3133b3848ec74b9f275acaaa1ea618ab"],
  ["config.json", 988, "1fc405c0365e0dcd2b1fb972507c223cac658731"],
  ["merges.txt", 1671853, "31349551d90c7606f325fe0f11bbb8bd5fa0d7c7"],
  ["model.safetensors.index.json", 49731, "3ad5aa3283b4972e2a17a279e9b6624662105c62"],
  ["tokenizer.json", 11422654, "aeb13307a71acd8fe81861d94ad54ab689df773318809eed3cbe794b4492dae4"],
  ["tokenizer_config.json", 8311, "e4e4f1f9934095ae20cefe91f092950e60d6fd06"],
  ["vocab.json", 2776833, "4783fe10ac3adce15ac8f358ef5462739852c569"],
  ["model.safetensors", 914316100, "42e688d626b3e144bf721af7517a82f3ea7e97bb5764fef1c89942bf9165072a"],
];

async function download(name, size, file) {
  const address = new URL(name, url);
  let request = address;
  const signal = AbortSignal.timeout(10 * 60_000);
  for (let redirects = 0; redirects <= 4; ++redirects) {
    const response = await fetch(request, { signal, redirect: "manual" });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      request = new URL(response.headers.get("location"), request);
      if (request.protocol !== "https:" || request.port || request.username || request.password ||
          !(request.hostname === "huggingface.co" || request.hostname.endsWith(".hf.co"))) break;
      continue;
    }
    if (response.status !== 200) {
      await response.body?.cancel();
      break;
    }
    let bytes = 0;
    const bound = new Transform({
      transform(chunk, _, callback) {
        bytes += chunk.length;
        callback(bytes > size ? new Error("size") : null, chunk);
      },
    });
    await pipeline(response.body, bound, createWriteStream(file, { flags: "wx", mode: 0o600 }), { signal });
    return;
  }
  throw new Error("download");
}

async function verify(directory, install) {
  for (const [name, size, digest] of files) {
    const file = path.join(directory, name);
    if (install) await download(name, size, file);
    const info = await lstat(file);
    if (!info.isFile() || info.size !== size) throw new Error("size");
    // Non-LFS entries use Git blob IDs. Large weights/tokenizer use LFS SHA-256.
    const hash = digest.length === 64 ? createHash("sha256") : createHash("sha1").update("blob " + size + "\0");
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    if (hash.digest("hex") !== digest) throw new Error("digest");
    console.log(name, size, "OK");
  }
}

async function setup() {
  const exists = await lstat(model).catch((e) => {
    if (e.code !== "ENOENT") throw e;
    return null;
  });
  if (exists && !exists.isDirectory()) throw new Error("type");
  if (exists || process.argv.includes("--check")) return verify(model, false);
  await mkdir(root, { mode: 0o700, recursive: true });
  const stage = await mkdtemp(path.join(root, ".tide-install-"));
  try {
    await verify(stage, true);
    await rename(stage, model);
  } finally {
    await rm(stage, { force: true, recursive: true });
  }
}

try {
  await setup();
} catch {
  console.error("模型未就绪。请检查固定版本能否下载、文件大小和校验值。不会覆盖已有模型。");
  process.exitCode = 1;
}
