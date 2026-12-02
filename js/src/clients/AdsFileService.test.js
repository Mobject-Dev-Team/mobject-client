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

    await files.writeFile("%TC_BOOTPRJPATH%mobject\\resources\\text\\abc", data);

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
    expect(client.calls.map((c) => c.indexGroup)).toEqual([C.ADSIGRP_SYSSERV_FOPEN, C.ADSIGRP_SYSSERV_FCLOSE]);
  });

  test("deleting a file which is not there reports false, not an error", async () => {
    const files = new AdsFileService(fakeClient());
    await expect(files.deleteFile("nope")).resolves.toBe(false);
  });
});
