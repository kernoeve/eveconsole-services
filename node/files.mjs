// The pictures, as the server's code asks for them: the few calls of Cloudflare's R2 it uses, on a
// folder. Beside each picture is a small file with its type and when it expires.
//
// ⚠️ The small file comes last when storing and goes first when deleting, and a picture without one
// is not there: whatever stops half way, nothing is served that should not be.

import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export class Files {
  #folder;

  constructor(folder) {
    this.#folder = folder;
    mkdirSync(folder, { recursive: true });
  }

  /** Keys are the server's own, never somebody's; still, only the form it uses is a file's name. */
  #path(key) {
    if (!/^[ci]\/[0-9a-f]{32}$/.test(key)) throw new Error("Not the name of a picture.");
    return join(this.#folder, key.startsWith("c/") ? `chat-${key.slice(2)}` : key.slice(2));
  }

  async #write(path, data) {
    const half = `${path}.${randomUUID()}.half`;
    await writeFile(half, data);
    await rename(half, path);
  }

  async put(key, bytes, { httpMetadata = {}, customMetadata = {} } = {}) {
    const path = this.#path(key);
    const kept = { httpMetadata, customMetadata, size: bytes.length, httpEtag: `"${createHash("sha256").update(bytes).digest("hex").slice(0, 32)}"` };
    await this.#write(path, bytes);
    await this.#write(`${path}.json`, JSON.stringify(kept));
  }

  async head(key) {
    try {
      return JSON.parse(await readFile(`${this.#path(key)}.json`, "utf8"));
    } catch (e) {
      if (e.code === "ENOENT") return null;
      throw e;
    }
  }

  async get(key) {
    const kept = await this.head(key);
    if (!kept) return null;
    try {
      return { ...kept, body: await readFile(this.#path(key)) };
    } catch (e) {
      if (e.code === "ENOENT") return null;   // Deleted in between.
      throw e;
    }
  }

  async delete(keys) {
    for (const key of [keys].flat()) {
      const path = this.#path(key);
      await rm(`${path}.json`, { force: true });
      await rm(path, { force: true });
    }
  }
}
