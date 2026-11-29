import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PrismaClient } from "@/generated/prisma/client";
import type { Auth } from "../auth/core.ts";
import { readCurrentUser } from "../auth/access.ts";
import { getAuthEnvironment } from "../auth/environment.ts";
import { logEvent } from "../logger.mjs";
import { ImportError } from "./errors.ts";
import { importArchive } from "./service.ts";

// Exports carry attachments, so the archive is streamed to a private temporary
// file instead of memory. The bound protects disk space on the server.
const maxImportSize = 4 * 1024 ** 3;
const json = (body: object, status: number) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
// One import at a time per process keeps disk and transaction load bounded.
let importRunning = false;

const statuses = {
  INVALID_ARCHIVE: 400,
  UNSUPPORTED_VERSION: 422,
  INVALID_DATA: 422,
  EMPTY: 422,
  TOO_LARGE: 413,
  ATTACHMENT_INVALID: 422,
  ATTACHMENT_LIMIT: 422,
  QUOTA_EXCEEDED: 409,
  UNAUTHENTICATED: 401,
  PASSWORD_CHANGE_REQUIRED: 403,
} as const;

export function importErrorResponse() {
  logEvent("import.failed", "error");
  return json({ code: "IMPORT_FAILED" }, 503);
}

async function saveBody(request: Request, file: string) {
  const reader = request.body?.getReader();
  if (!reader) {
    throw new ImportError("INVALID_ARCHIVE");
  }
  const handle = await open(file, "wx", 0o600);
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      size += value.byteLength;
      if (size > maxImportSize) {
        await reader.cancel();
        throw new ImportError("TOO_LARGE");
      }
      await handle.write(value);
    }
  } finally {
    reader.releaseLock();
    await handle.close();
  }
}

export async function handleImport(db: PrismaClient, auth: Auth, request: Request) {
  if (request.headers.get("origin") !== getAuthEnvironment().baseURL) {
    return json({ code: "FORBIDDEN" }, 403);
  }
  const user = await readCurrentUser(db, auth, request.headers);
  if (!user) {
    return json({ code: "UNAUTHENTICATED" }, 401);
  }
  if (user.mustChangePassword) {
    return json({ code: "PASSWORD_CHANGE_REQUIRED" }, 403);
  }
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/zip") {
    return json({ code: "INVALID_ARCHIVE" }, 415);
  }
  if (Number(request.headers.get("content-length") ?? 0) > maxImportSize) {
    return json({ code: "TOO_LARGE" }, 413);
  }
  if (importRunning) {
    return json({ code: "IMPORT_BUSY" }, 429);
  }
  importRunning = true;
  const directory = await mkdtemp(path.join(tmpdir(), "gradeshelf-import-")).catch(() => null);
  try {
    if (!directory) {
      return importErrorResponse();
    }
    const file = path.join(directory, "import.zip");
    await saveBody(request, file);
    const summary = await importArchive(db, user.id, file);
    logEvent("import.completed");
    return json(summary, 200);
  } catch (error) {
    if (error instanceof ImportError) {
      logEvent("import.rejected");
      return json({ code: error.code }, statuses[error.code]);
    }
    return importErrorResponse();
  } finally {
    importRunning = false;
    if (directory) {
      await rm(directory, { recursive: true, force: true }).catch(() =>
        logEvent("import.cleanup_failed", "error"),
      );
    }
  }
}
