import { randomBytes, randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { getAttachmentLimits } from "../attachments/config.ts";
import { AttachmentError } from "../attachments/errors.ts";
import { cleanupFiles, ensureStorageReady, writeStoredFile } from "../attachments/storage.ts";
import { attachmentUsage } from "../attachments/usage.ts";
import { validateFile } from "../attachments/validation.ts";
import { ensurePeriods } from "../grades/period-storage.ts";
import { normalizedGradeName } from "../grades/validation.ts";
import { openArchive } from "./archive.ts";
import { parseImport, type ImportData } from "./data.ts";
import { ImportError } from "./errors.ts";

const maxJsonSize = 64 * 1024 * 1024;

async function assertActiveUser(db: Prisma.TransactionClient, userId: string) {
  const user = await db.user.findFirst({
    where: { id: userId, isActive: true },
    select: { mustChangePassword: true },
  });
  if (!user) {
    throw new ImportError("UNAUTHENTICATED");
  }
  if (user.mustChangePassword) {
    throw new ImportError("PASSWORD_CHANGE_REQUIRED");
  }
}

async function assertQuota(db: Prisma.TransactionClient, userId: string, bytes: number) {
  const { maxUserStorage } = getAttachmentLimits();
  if (maxUserStorage > 0 && (await attachmentUsage(db, userId)) + bytes > maxUserStorage) {
    throw new ImportError("QUOTA_EXCEEDED");
  }
}

function chunks<T>(items: T[], size = 500) {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, index) =>
    items.slice(index * size, (index + 1) * size),
  );
}

// All records get new IDs and belong to the importing user. Existing data is never
// changed, except that grade types with the same name are reused instead of duplicated.
async function insertData(
  tx: Prisma.TransactionClient,
  userId: string,
  data: ImportData,
  files: Map<string, { storageName: string; mimeType: string }>,
) {
  const remap = (items: { id: string }[]) => new Map(items.map(({ id }) => [id, randomUUID()]));
  const lists = remap(data.gradeLists);
  const subjects = remap(data.subjects);
  const periods = remap(data.gradePeriods);
  const subjectPeriods = remap(data.subjectPeriods);
  const groups = remap(data.gradeGroups);
  const entries = remap(data.gradeEntries);
  const id = (map: Map<string, string>, key: string) => map.get(key)!;
  const optionalId = (map: Map<string, string>, key: string | null) =>
    key === null ? null : id(map, key);

  const existingTypes = await tx.gradeType.findMany({
    where: { userId },
    select: { id: true, name: true },
  });
  const types = new Map<string, string>();
  const newTypes: ImportData["gradeTypes"] = [];
  for (const type of data.gradeTypes) {
    const match = existingTypes.find(
      (item) => normalizedGradeName(item.name) === normalizedGradeName(type.name),
    );
    types.set(type.id, match?.id ?? randomUUID());
    if (!match) {
      newTypes.push(type);
    }
  }
  const hasDefault = (await tx.gradeList.count({ where: { userId, isDefault: true } })) > 0;
  const defaultList = hasDefault
    ? undefined
    : data.gradeLists.find((list) => list.isDefault && list.status === "ACTIVE")?.id;

  await tx.gradeType.createMany({
    data: newTypes.map((type) => ({ ...type, id: id(types, type.id), userId })),
  });
  await tx.gradeList.createMany({
    data: data.gradeLists.map((list) => ({
      ...list,
      id: id(lists, list.id),
      userId,
      isDefault: list.id === defaultList,
    })),
  });
  await tx.gradeListType.createMany({
    data: data.gradeListTypes.map((item) => ({
      gradeListId: id(lists, item.gradeListId),
      gradeTypeId: id(types, item.gradeTypeId),
      userId,
    })),
  });
  await tx.subject.createMany({
    data: data.subjects.map((subject) => ({
      ...subject,
      id: id(subjects, subject.id),
      gradeListId: id(lists, subject.gradeListId),
      userId,
    })),
  });
  await tx.gradePeriod.createMany({
    data: data.gradePeriods.map((period) => ({
      ...period,
      id: id(periods, period.id),
      gradeListId: id(lists, period.gradeListId),
      userId,
    })),
  });
  await tx.subjectPeriod.createMany({
    data: data.subjectPeriods.map((item) => ({
      ...item,
      id: id(subjectPeriods, item.id),
      gradeListId: id(lists, item.gradeListId),
      subjectId: id(subjects, item.subjectId),
      periodId: id(periods, item.periodId),
      userId,
    })),
  });
  await tx.subjectGradeType.createMany({
    data: data.subjectGradeTypes.map((share) => ({
      share: share.share,
      subjectPeriodId: id(subjectPeriods, share.subjectPeriodId),
      gradeTypeId: id(types, share.gradeTypeId),
      userId,
    })),
  });
  await tx.gradeGroup.createMany({
    data: data.gradeGroups.map((group) => ({
      ...group,
      id: id(groups, group.id),
      subjectPeriodId: id(subjectPeriods, group.subjectPeriodId),
      gradeTypeId: id(types, group.gradeTypeId),
      userId,
    })),
  });
  for (const list of data.gradeLists) {
    await ensurePeriods(tx, { id: id(lists, list.id), userId, periodMode: list.periodMode });
  }
  await tx.gradeEntry.createMany({
    data: data.gradeEntries.map((entry) => ({
      ...entry,
      id: id(entries, entry.id),
      gradeListId: id(lists, entry.gradeListId),
      subjectId: id(subjects, entry.subjectId),
      gradeTypeId: id(types, entry.gradeTypeId),
      subjectPeriodId: optionalId(subjectPeriods, entry.subjectPeriodId),
      groupId: optionalId(groups, entry.groupId),
      userId,
    })),
  });
  await tx.attachment.createMany({
    data: data.attachments.map((file) => ({
      id: randomUUID(),
      userId,
      gradeEntryId: id(entries, file.gradeEntryId),
      originalName: file.originalName,
      size: file.size,
      createdAt: file.createdAt,
      ...files.get(file.id)!,
    })),
  });
  const preferences = new Map(data.dashboardPreferences.map((item) => [item.gradeListId, item]));
  await tx.dashboardPreference.createMany({
    data: data.gradeLists.map((list) => ({
      showOnDashboard: true,
      includeInOverall: true,
      ...preferences.get(list.id),
      gradeListId: id(lists, list.id),
      userId,
    })),
  });
  return {
    lists: data.gradeLists.length,
    subjects: data.subjects.length,
    entries: data.gradeEntries.length,
    attachments: data.attachments.length,
    gradeTypesReused: data.gradeTypes.length - newTypes.length,
  };
}

export async function importArchive(db: PrismaClient, userId: string, archivePath: string) {
  await assertActiveUser(db, userId);
  const archive = await openArchive(archivePath);
  const written: string[] = [];
  try {
    const jsonSize = archive.size("gradeshelf.json");
    if (jsonSize === undefined || jsonSize > maxJsonSize) {
      throw new ImportError("INVALID_ARCHIVE");
    }
    let json: unknown;
    try {
      json = JSON.parse((await archive.read("gradeshelf.json", jsonSize)).toString("utf8"));
    } catch (error) {
      throw error instanceof ImportError ? error : new ImportError("INVALID_ARCHIVE");
    }
    const limits = getAttachmentLimits();
    const data = parseImport(json, limits);
    // Check every file before writing anything.
    for (const file of data.attachments) {
      if (archive.size(file.archivePath) !== file.size) {
        throw new ImportError("ATTACHMENT_INVALID");
      }
    }
    const totalBytes = data.attachments.reduce((sum, file) => sum + file.size, 0);
    await assertQuota(db, userId, totalBytes);

    const files = new Map<string, { storageName: string; mimeType: string }>();
    if (data.attachments.length) {
      await ensureStorageReady(db);
      await cleanupFiles(db);
    }
    // One bounded file in memory at a time. The journal lets cleanup remove files
    // whose metadata never commits, including after a crash.
    for (const file of data.attachments) {
      const bytes = await archive.read(file.archivePath, file.size);
      let mimeType: string;
      try {
        mimeType = validateFile(file.originalName, bytes).mimeType;
      } catch (error) {
        throw new ImportError(
          error instanceof AttachmentError && error.code === "TOO_LARGE"
            ? "ATTACHMENT_LIMIT"
            : "ATTACHMENT_INVALID",
        );
      }
      const storageName = randomBytes(32).toString("hex");
      await db.fileCleanup.create({ data: { storageName, kind: "UPLOAD" } });
      written.push(storageName);
      await writeStoredFile(storageName, bytes);
      files.set(file.id, { storageName, mimeType });
    }

    return await db.$transaction(
      async (tx) => {
        await assertActiveUser(tx, userId);
        await assertQuota(tx, userId, totalBytes);
        const summary = await insertData(tx, userId, data, files);
        for (const batch of chunks(written)) {
          await tx.fileCleanup.deleteMany({
            where: { storageName: { in: batch }, kind: "UPLOAD" },
          });
        }
        return summary;
      },
      { maxWait: 10_000, timeout: 120_000 },
    );
  } catch (error) {
    if (written.length) {
      for (const batch of chunks(written)) {
        await db.fileCleanup.updateMany({
          where: { storageName: { in: batch }, kind: "UPLOAD" },
          data: { kind: "DELETE" },
        });
      }
      await cleanupFiles(db);
    }
    throw error;
  } finally {
    archive.close();
  }
}
