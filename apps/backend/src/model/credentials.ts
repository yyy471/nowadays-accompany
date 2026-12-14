import fs from "node:fs";
import path from "node:path";
import { ModelCredentialUnavailableError } from "../domain/errors.js";

function allowedPath(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  const parts = relative.toLowerCase().split(path.sep);
  return !!relative && !path.isAbsolute(relative) && parts[0] !== ".." && parts[0] !== "data" &&
    !parts.some(part => /^(secrets|runtime|master\.key|session\.token)$/u.test(part) ||
      /[:]|[. ]$|\.sqlite(?:-wal|-shm|-journal)?$/u.test(part));
}

export function resolveCredential(
  appRoot: string,
  reference: string | undefined,
): string | undefined {
  if (reference === undefined) {
    return undefined;
  }
  const separator = reference.indexOf(":");
  const kind = reference.slice(0, separator);
  const target = reference.slice(separator + 1);
  if (kind === "env") {
    const value = process.env[target];
    if (value === undefined || value.length === 0) {
      throw new ModelCredentialUnavailableError(reference);
    }
    return value;
  }
  if (kind === "file") {
    const root = path.resolve(appRoot);
    const filePath = path.resolve(root, target);
    try {
      if (!allowedPath(root, filePath)) throw new ModelCredentialUnavailableError(reference);
      const real = fs.realpathSync.native(filePath);
      if (!allowedPath(fs.realpathSync.native(root), real)) throw new ModelCredentialUnavailableError(reference);
      const stat = fs.lstatSync(real, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n) throw new ModelCredentialUnavailableError(reference);
      const fd = fs.openSync(real, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      try {
        const opened = fs.fstatSync(fd, { bigint: true });
        if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.nlink !== 1n) {
          throw new ModelCredentialUnavailableError(reference);
        }
        const value = fs.readFileSync(fd, "utf8").replace(/\r?\n$/, "");
        if (!value) throw new ModelCredentialUnavailableError(reference);
        return value;
      } finally {
        fs.closeSync(fd);
      }
    } catch (error) {
      if (error instanceof ModelCredentialUnavailableError) {
        throw error;
      }
      throw new ModelCredentialUnavailableError(reference);
    }
  }
  throw new ModelCredentialUnavailableError(reference);
}
