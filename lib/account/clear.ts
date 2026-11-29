import { z } from "zod";
import type { PrismaClient } from "@/generated/prisma/client";
import { queueEntryFiles } from "../attachments/service.ts";
import { cleanupFiles, ensureStorageReady } from "../attachments/storage.ts";
import type { Auth } from "../auth/core.ts";
import { readCurrentUser } from "../auth/access.ts";
import { getAuthEnvironment } from "../auth/environment.ts";
import { deleteConfirmationSchema } from "../grades/commands.ts";
import { logEvent } from "../logger.mjs";
import { readRequestBody } from "../request-body.ts";

const clearInput = z.strictObject({ confirmation: deleteConfirmationSchema });
const json = (body: object, status: number) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

class ClearError extends Error {}

// Deletes all grade data of one account in a single transaction, using the same
// order as list deletion. The account, sign-in, 2FA, language and calendar
// subscription settings stay. Files are removed only after the metadata commits.
export async function clearAccountData(db: PrismaClient, userId: string) {
  await ensureStorageReady(db);
  const result = await db.$transaction(
    async (tx) => {
      const user = await tx.user.findFirst({
        where: { id: userId, isActive: true, mustChangePassword: false },
        select: { id: true },
      });
      if (!user) {
        throw new ClearError();
      }
      const lists = await tx.gradeList.findMany({ where: { userId }, select: { id: true } });
      const entries = await tx.gradeEntry.count({ where: { userId } });
      for (const list of lists) {
        const where = { gradeListId: list.id, userId };
        await queueEntryFiles(tx, userId, { gradeListId: list.id });
        await tx.gradeEntry.deleteMany({ where });
        await tx.subject.deleteMany({ where });
        await tx.gradeList.delete({ where: { id: list.id, userId } });
      }
      await tx.gradeType.deleteMany({ where: { userId } });
      return { lists: lists.length, entries };
    },
    { maxWait: 10_000, timeout: 120_000 },
  );
  await cleanupFiles(db);
  return result;
}

export function clearErrorResponse() {
  logEvent("account.clear_failed", "error");
  return json({ code: "CLEAR_FAILED" }, 503);
}

export async function handleClear(db: PrismaClient, auth: Auth, request: Request) {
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
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") {
    return json({ code: "INVALID_INPUT" }, 415);
  }
  const body = await readRequestBody(request, 1024);
  let input;
  try {
    input = body === null ? null : clearInput.safeParse(JSON.parse(body.toString("utf8")));
  } catch {
    input = null;
  }
  if (!input?.success) {
    return json({ code: "CONFIRMATION_REQUIRED" }, 400);
  }
  try {
    const result = await clearAccountData(db, user.id);
    logEvent("account.data_cleared");
    return json(result, 200);
  } catch (error) {
    if (error instanceof ClearError) {
      return json({ code: "UNAUTHENTICATED" }, 401);
    }
    return clearErrorResponse();
  }
}
