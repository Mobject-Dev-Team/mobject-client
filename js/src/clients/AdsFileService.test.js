const AdsFileService = require("./AdsFileService");
const C = AdsFileService.constants;

function fakeClient({ failMkdir = false } = {}) {
  const calls = [];
  return {
    calls,
    async readWriteRaw(indexGroup, indexOffset, readLength, data, port) {
      calls.push({ indexGroup, indexOffset, readLength, data: Buffer.from(data), port });
      if (indexGroup === C.ADSIGRP_SYSSERV_MKDIR && failMkdir) throw new Error("exists");
      if (indexGroup === C.ADSIGRP_SYSSERV_FDELETE) throw new Error("not found");
      if (indexGroup === C.ADSIGRP_SYSSERV_FOPEN) {
        const handle = Buffer.alloc(4);
        handle.writeUInt32LE(7);
        return handle;
      }
      return Buffer.alloc(readLength);
    },
  };
}

const text = (buffer) => buffer.toString("latin1");

describe("AdsFileService", () => {
  test("writes to a temp file on the system service port, then renames it", async () => {
    const client = fakeClient({ failMkdir: true });
    const files = new AdsFileService(client);
    const data = Buffer.alloc(70 * 1024, 1);

    await files.writeFile("%TC_BOOTPRJPATH%mobject\\resources\\text\\abc", data, { chunkBytes: 32 * 1024 });

    expect(client.calls.every((c) => c.port === C.SYSTEM_SERVICE_PORT)).toBe(true);
    const groups = client.calls.map((c) => c.indexGroup);
    // folders level by level (existing ones are not a failure), then open, three chunks, close, delete, rename
    expect(groups).toEqual([
      C.ADSIGRP_SYSSERV_MKDIR, C.ADSIGRP_SYSSERV_MKDIR, C.ADSIGRP_SYSSERV_MKDIR,
      C.ADSIGRP_SYSSERV_FOPEN,
      C.ADSIGRP_SYSSERV_FWRITE, C.ADSIGRP_SYSSERV_FWRITE, C.ADSIGRP_SYSSERV_FWRITE,
      C.ADSIGRP_SYSSERV_FCLOSE,
      C.ADSIGRP_SYSSERV_FDELETE,
      C.ADSIGRP_SYSSERV_FRENAME,
    ]);
    expect(text(client.calls[2].data)).toBe("%TC_BOOTPRJPATH%mobject\\resources\\text\0");
    const open = client.calls[3];
    expect(text(open.data)).toBe("%TC_BOOTPRJPATH%mobject\\resources\\text\\abc.tmp\0");
    expect(open.readLength).toBe(4);
    // write + binary (not append), with PATH_GENERIC in the high word, as FB_FileOpen sends
    expect(open.indexOffset).toBe(0x2 | 0x10 | (1 << 16));
    const writes = client.calls.filter((c) => c.indexGroup === C.ADSIGRP_SYSSERV_FWRITE);
    expect(writes.every((c) => c.indexOffset === 7)).toBe(true);
    expect(writes.reduce((n, c) => n + c.data.length, 0)).toBe(data.length);
    expect(text(client.calls.at(-1).data)).toBe(
      "%TC_BOOTPRJPATH%mobject\\resources\\text\\abc.tmp\0%TC_BOOTPRJPATH%mobject\\resources\\text\\abc\0",
    );
  });

  test("closes the file when a write fails", async () => {
    const client = fakeClient();
    const original = client.readWriteRaw;
    client.readWriteRaw = async (group, ...rest) => {
      if (group === C.ADSIGRP_SYSSERV_FWRITE) throw new Error("disk full");
      return original.call(client, group, ...rest);
    };
    const files = new AdsFileService(client);
    await expect(files.writeFile("x\\y", Buffer.from("hi"), { createFolders: false })).rejects.toThrow("disk full");
    expect(client.calls.map((c) => c.indexGroup)).toEqual([
      C.ADSIGRP_SYSSERV_FOPEN,
      C.ADSIGRP_SYSSERV_FCLOSE,
      C.ADSIGRP_SYSSERV_FDELETE, // the half-written temp file
    ]);
    expect(text(client.calls.at(-1).data)).toBe("x\\y.tmp\0");
  });

  test("streams a file from disk in 1 MB chunks by default, reporting progress", async () => {
    const fs = require("fs");
    const os = require("os");
    const path = require("path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adsfile-"));
    const local = path.join(dir, "model.onnx");
    const data = Buffer.alloc(2.5 * 1024 * 1024);
    for (let i = 0; i < data.length; i++) data[i] = i % 251;
    fs.writeFileSync(local, data);
    const client = fakeClient();
    const files = new AdsFileService(client);
    const progress = [];

    await files.writeFile("x\\m", { file: local }, { createFolders: false, onProgress: (w, t) => progress.push([w, t]) });

    const writes = client.calls.filter((c) => c.indexGroup === C.ADSIGRP_SYSSERV_FWRITE);
    expect(writes.map((c) => c.data.length)).toEqual([1048576, 1048576, 524288]);
    expect(Buffer.concat(writes.map((c) => c.data)).equals(data)).toBe(true);
    expect(progress).toEqual([[1048576, data.length], [2097152, data.length], [data.length, data.length]]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("an aborted write stops between chunks and leaves no temp file", async () => {
    const client = fakeClient();
    const files = new AdsFileService(client);
    const controller = new AbortController();
    const onProgress = () => controller.abort("server stopping");
    await expect(
      files.writeFile("x\\y", Buffer.alloc(3000), { createFolders: false, chunkBytes: 1000, onProgress, signal: controller.signal }),
    ).rejects.toThrow("Write aborted: server stopping");
    const groups = client.calls.map((c) => c.indexGroup);
    expect(groups.filter((g) => g === C.ADSIGRP_SYSSERV_FWRITE)).toHaveLength(1);
    expect(groups.at(-1)).toBe(C.ADSIGRP_SYSSERV_FDELETE);
    expect(groups).not.toContain(C.ADSIGRP_SYSSERV_FRENAME);
  });

  test("a file sent in slices: each slice appended, then renamed into place", async () => {
    const fs = require("fs");
    const os = require("os");
    const path = require("path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adsfile-"));
    const local = path.join(dir, "m");
    fs.writeFileSync(local, Buffer.from("0123456789"));
    const client = fakeClient();
    const files = new AdsFileService(client);

    await files.appendFile("x\\m.tmp", { file: local, start: 0, length: 6 }, { chunkBytes: 4 });
    await files.appendFile("x\\m.tmp", { file: local, start: 6, length: 6 }, { chunkBytes: 4 });
    await files.renameFile("x\\m.tmp", "x\\m");

    const open = client.calls.filter((c) => c.indexGroup === C.ADSIGRP_SYSSERV_FOPEN);
    expect(open.every((c) => c.indexOffset === (0x4 | 0x10 | (1 << 16)))).toBe(true);
    const writes = client.calls.filter((c) => c.indexGroup === C.ADSIGRP_SYSSERV_FWRITE).map((c) => text(c.data));
    expect(writes).toEqual(["0123", "45", "6789"]);
    expect(client.calls.slice(-2).map((c) => c.indexGroup)).toEqual([C.ADSIGRP_SYSSERV_FDELETE, C.ADSIGRP_SYSSERV_FRENAME]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("deleting a file which is not there reports false, not an error", async () => {
    const files = new AdsFileService(fakeClient());
    await expect(files.deleteFile("nope")).resolves.toBe(false);
  });
});
