const fs = require("fs");
// Files on the target PC, through the TwinCAT system service (AMS port 10000),
// over the ADS connection a client already holds. The same index groups the
// PLC's Tc2_System FB_FileOpen / FB_FileWrite / FB_FileClose use, so paths
// take the same forms, %TC_BOOTPRJPATH% included.
//
// Written for servers that keep one ADS connection per PLC: a second
// connection to send a file would evict the first.

const SYSTEM_SERVICE_PORT = 10000;
const ADSIGRP_SYSSERV_FOPEN = 120;
const ADSIGRP_SYSSERV_FCLOSE = 121;
const ADSIGRP_SYSSERV_FWRITE = 123;
const ADSIGRP_SYSSERV_FDELETE = 131;
const ADSIGRP_SYSSERV_FRENAME = 132;
const ADSIGRP_SYSSERV_MKDIR = 138;

// Tc2_System FOPEN_MODE* (0x4 is FOPEN_MODEAPPEND, not binary)
const FOPEN_MODEWRITE = 0x2;
const FOPEN_MODEAPPEND = 0x4;
const FOPEN_MODEBINARY = 0x10;
const PATH_GENERIC = 1; // E_OpenPath.PATH_GENERIC: the path as given
const PATH_FLAGS = PATH_GENERIC << 16;

// Bytes per FWRITE. Measured 2 Dec 2026, TwinCAT 3.1.4026 UmRT, local ADS:
// a 300 MB file took 26.9 s at 32 KB, 1.7 s at 1 MB and 1.4 s at 4 MB, and
// requests up to 256 MB were accepted. 1 MB keeps a single request short on a
// slow link while removing almost all of the round trips.
const WRITE_CHUNK = 1024 * 1024;

const STEP_NAMES = {
  [ADSIGRP_SYSSERV_FOPEN]: "FOPEN",
  [ADSIGRP_SYSSERV_FCLOSE]: "FCLOSE",
  [ADSIGRP_SYSSERV_FWRITE]: "FWRITE",
  [ADSIGRP_SYSSERV_FDELETE]: "FDELETE",
  [ADSIGRP_SYSSERV_FRENAME]: "FRENAME",
  [ADSIGRP_SYSSERV_MKDIR]: "MKDIR",
};

const pathBuffer = (...paths) =>
  Buffer.concat(paths.map((p) => Buffer.from(`${p}\0`, "latin1")));

class AdsFileService {
  #client;

  // client: an ads-client Client (or anything with readWriteRaw(indexGroup,
  // indexOffset, readLength, dataBuffer, targetAdsPort)).
  constructor(client) {
    this.#client = client;
  }

  async #call(indexGroup, indexOffset, readLength, data) {
    try {
      return await this.#client.readWriteRaw(
        indexGroup,
        indexOffset,
        readLength,
        data,
        SYSTEM_SERVICE_PORT,
      );
    } catch (err) {
      // say which command failed and what ADS said, not just "Command failed"
      const step = STEP_NAMES[indexGroup] ?? `index group ${indexGroup}`;
      const inner = typeof err?.getInnerException === "function" ? err.getInnerException() : null;
      const info = err?.adsErrorInfo ?? inner?.adsErrorInfo ?? err?.adsError ?? null;
      const code = info?.adsErrorCode ?? info?.errorCode;
      const text = info?.adsErrorStr ?? info?.errorStr;
      const wrapped = new Error(
        `${step} failed: ${err?.message ?? err}${code !== undefined ? ` (ADS ${code}${text ? ` ${text}` : ""})` : ""}`,
      );
      wrapped.adsErrorCode = code;
      wrapped.cause = err;
      throw wrapped;
    }
  }

  // Each level of a folder path, made in turn. A level that already exists
  // is not a failure.
  async createFolders(folderPath) {
    const parts = String(folderPath).split("\\").filter(Boolean);
    let level = "";
    for (const part of parts) {
      level = level ? `${level}\\${part}` : part;
      try {
        await this.#call(ADSIGRP_SYSSERV_MKDIR, PATH_FLAGS, 0, pathBuffer(level));
      } catch {
        // exists already, or a root such as %TC_BOOTPRJPATH%: carry on
      }
    }
  }

  // Writes data to path. It is written to path + ".tmp" first and renamed,
  // so a reader never opens half a file.
  //
  //   data         a Buffer (or string), or { file: "<local path>" } to stream
  //                a file from disk without reading it into memory (models of
  //                hundreds of MB); { file, start, length } sends part of it
  //   chunkBytes   bytes per FWRITE (default 1 MB)
  //   onProgress   (written, total) after each chunk
  //   signal       an AbortSignal: stops between chunks, deletes the temp file
  async writeFile(path, data, { createFolders = true, chunkBytes = WRITE_CHUNK, onProgress, signal } = {}) {
    const source = await openSource(data, chunkBytes);
    try {
      if (createFolders) {
        const folder = path.slice(0, path.lastIndexOf("\\"));
        if (folder) await this.createFolders(folder);
      }

      const tempPath = `${path}.tmp`;
      const opened = await this.#call(
        ADSIGRP_SYSSERV_FOPEN,
        FOPEN_MODEWRITE | FOPEN_MODEBINARY | PATH_FLAGS,
        4,
        pathBuffer(tempPath),
      );
      const handle = Buffer.from(opened).readUInt32LE(0);
      let written = 0;
      try {
        for await (const chunk of source.chunks()) {
          if (signal?.aborted) throw abortError(signal);
          await this.#call(ADSIGRP_SYSSERV_FWRITE, handle, 4, chunk);
          written += chunk.length;
          onProgress?.(written, source.size);
        }
      } catch (err) {
        await this.#call(ADSIGRP_SYSSERV_FCLOSE, handle, 0, Buffer.alloc(0)).catch(() => {});
        await this.deleteFile(tempPath);
        throw err;
      }
      await this.#call(ADSIGRP_SYSSERV_FCLOSE, handle, 0, Buffer.alloc(0));

      // not atomic: path is briefly missing (see renameFile)
      await this.deleteFile(path);
      await this.#call(ADSIGRP_SYSSERV_FRENAME, PATH_FLAGS, 0, pathBuffer(tempPath, path));
    } finally {
      await source.close();
    }
  }

  // Appends data to path (made if missing), with no temp file. For files sent
  // a slice at a time across several queued jobs, so other ADS work can run
  // between slices: append each slice to "<path>.tmp", then renameFile it.
  // Takes the same data and options as writeFile.
  async appendFile(path, data, { chunkBytes = WRITE_CHUNK, onProgress, signal } = {}) {
    const source = await openSource(data, chunkBytes);
    try {
      const opened = await this.#call(
        ADSIGRP_SYSSERV_FOPEN,
        FOPEN_MODEAPPEND | FOPEN_MODEBINARY | PATH_FLAGS,
        4,
        pathBuffer(path),
      );
      const handle = Buffer.from(opened).readUInt32LE(0);
      let written = 0;
      try {
        for await (const chunk of source.chunks()) {
          if (signal?.aborted) throw abortError(signal);
          await this.#call(ADSIGRP_SYSSERV_FWRITE, handle, 4, chunk);
          written += chunk.length;
          onProgress?.(written, source.size);
        }
      } finally {
        await this.#call(ADSIGRP_SYSSERV_FCLOSE, handle, 0, Buffer.alloc(0)).catch(() => {});
      }
    } finally {
      await source.close();
    }
  }

  // Renames from to to, replacing to if it exists. Not atomic: FRENAME will
  // not overwrite, so to is deleted first and for a moment does not exist.
  // A reader polling for to can see it missing, and a failed rename leaves
  // no to at all; use a fresh name (e.g. a content hash) where that matters.
  async renameFile(from, to) {
    await this.deleteFile(to);
    await this.#call(ADSIGRP_SYSSERV_FRENAME, PATH_FLAGS, 0, pathBuffer(from, to));
  }

  // Deletes path. A file which is not there is already deleted.
  async deleteFile(path) {
    try {
      await this.#call(ADSIGRP_SYSSERV_FDELETE, PATH_FLAGS, 0, pathBuffer(path));
      return true;
    } catch {
      return false;
    }
  }
}

function abortError(signal) {
  const err = new Error(`Write aborted${signal.reason ? `: ${signal.reason}` : ""}`);
  err.code = "ABORTED";
  return err;
}

// A Buffer, a string or { file } as a sequence of chunks of chunkBytes.
async function openSource(data, chunkBytes) {
  const size = Math.max(1, Math.floor(chunkBytes));
  if (data && typeof data === "object" && !Buffer.isBuffer(data) && typeof data.file === "string") {
    const handle = await fs.promises.open(data.file, "r");
    const { size: fileSize } = await handle.stat();
    const start = Math.max(0, Math.floor(data.start ?? 0));
    const end = data.length == null ? fileSize : Math.min(fileSize, start + Math.floor(data.length));
    const total = Math.max(0, end - start);
    return {
      size: total,
      async *chunks() {
        for (let position = start; position < end; position += size) {
          const chunk = Buffer.alloc(Math.min(size, end - position));
          const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
          if (bytesRead !== chunk.length) throw new Error(`${data.file} changed while it was being sent`);
          yield chunk;
        }
      },
      close: () => handle.close(),
    };
  }
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
  return {
    size: bytes.length,
    *chunks() {
      for (let offset = 0; offset < bytes.length; offset += size) yield bytes.subarray(offset, offset + size);
    },
    close: async () => {},
  };
}

module.exports = AdsFileService;
module.exports.constants = {
  SYSTEM_SERVICE_PORT,
  ADSIGRP_SYSSERV_FOPEN,
  ADSIGRP_SYSSERV_FCLOSE,
  ADSIGRP_SYSSERV_FWRITE,
  ADSIGRP_SYSSERV_FDELETE,
  ADSIGRP_SYSSERV_FRENAME,
  ADSIGRP_SYSSERV_MKDIR,
  PATH_FLAGS,
  WRITE_CHUNK,
  FOPEN_MODEWRITE,
  FOPEN_MODEAPPEND,
  FOPEN_MODEBINARY,
};
