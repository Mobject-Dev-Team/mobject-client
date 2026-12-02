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
const FOPEN_MODEBINARY = 0x10;
const PATH_GENERIC = 1; // E_OpenPath.PATH_GENERIC: the path as given
const PATH_FLAGS = PATH_GENERIC << 16;

const WRITE_CHUNK = 32 * 1024;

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
  async writeFile(path, data, { createFolders = true } = {}) {
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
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
    try {
      for (let offset = 0; offset < bytes.length; offset += WRITE_CHUNK) {
        await this.#call(ADSIGRP_SYSSERV_FWRITE, handle, 4, bytes.subarray(offset, offset + WRITE_CHUNK));
      }
    } finally {
      await this.#call(ADSIGRP_SYSSERV_FCLOSE, handle, 0, Buffer.alloc(0));
    }

    await this.deleteFile(path);
    await this.#call(ADSIGRP_SYSSERV_FRENAME, PATH_FLAGS, 0, pathBuffer(tempPath, path));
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
  FOPEN_MODEWRITE,
  FOPEN_MODEBINARY,
};
