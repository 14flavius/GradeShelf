import { z } from "zod";
import type { GradingSystemId } from "@/generated/prisma/enums";
import { attachmentNameSchema } from "../attachments/rules.ts";
import { parseTendency } from "../grades/grade-input.ts";
import { periodCount } from "../grades/periods.ts";
import { gradeEntryValueSchema, gradingSystemIdSchema } from "../grades/systems.ts";
import { normalizedGradeName, weightSchema } from "../grades/validation.ts";
import { hasCompleteShares } from "../grades/weighting.ts";
import { ImportError } from "./errors.ts";

// Only the export format written by lib/export/service.ts (formatVersion 2) is accepted.
// Unknown fields, the profile, preferences and the calendar feed are ignored.
const supportedVersion = 2;

const id = z.string().min(1).max(128);
const timestamp = z.iso.datetime({ offset: true }).transform((value) => new Date(value));
const name = z.string().trim().min(1).max(120);
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .transform((value) => value || null);

const exportSchema = z.object({
  gradeLists: z
    .array(
      z.object({
        id,
        name,
        description: optionalText(2000),
        status: z.enum(["ACTIVE", "ARCHIVED"]),
        gradingSystemId: gradingSystemIdSchema,
        periodMode: z.enum(["NONE", "SCHOOL_YEAR", "SEMESTERS"]),
        isDefault: z.boolean(),
        useAllGradeTypes: z.boolean(),
        gradingSystemLockedAt: timestamp.nullable(),
        createdAt: timestamp,
        updatedAt: timestamp,
      }),
    )
    .max(1000),
  subjects: z
    .array(
      z.object({
        id,
        gradeListId: id,
        name,
        color: z
          .string()
          .regex(/^#[0-9a-fA-F]{6}$/)
          .nullable()
          .transform((value) => value?.toUpperCase() ?? null),
        isAdvanced: z.boolean(),
        createdAt: timestamp,
        updatedAt: timestamp,
      }),
    )
    .max(20000),
  gradeTypes: z
    .array(z.object({ id, name, weight: weightSchema, createdAt: timestamp, updatedAt: timestamp }))
    .max(1000),
  gradeListTypes: z.array(z.object({ gradeListId: id, gradeTypeId: id })).max(100000),
  gradePeriods: z
    .array(z.object({ id, gradeListId: id, position: z.number().int().min(0).max(4) }))
    .max(5000),
  subjectPeriods: z
    .array(
      z.object({
        id,
        gradeListId: id,
        subjectId: id,
        periodId: id,
        enrolled: z.boolean(),
        weightingMode: z.enum(["ENTRIES", "PERCENTAGES"]),
        finalGrade: z.number().nullable(),
      }),
    )
    .max(100000),
  subjectGradeTypes: z
    .array(
      z.object({ subjectPeriodId: id, gradeTypeId: id, share: z.number().int().min(0).max(10000) }),
    )
    .max(200000),
  gradeGroups: z
    .array(z.object({ id, subjectPeriodId: id, gradeTypeId: id, name, weight: weightSchema }))
    .max(50000),
  gradeEntries: z
    .array(
      z.object({
        id,
        gradeListId: id,
        subjectId: id,
        gradeTypeId: id,
        subjectPeriodId: id.nullable(),
        groupId: id.nullable(),
        gradeText: z.string().max(16).nullable(),
        title: z.string().trim().min(1).max(200),
        date: z.iso.date(),
        grade: z.number().nullable(),
        gradedAt: timestamp.nullable(),
        weight: weightSchema,
        note: optionalText(20000),
        createdAt: timestamp,
        updatedAt: timestamp,
      }),
    )
    .max(200000),
  attachments: z
    .array(
      z.object({
        id,
        gradeEntryId: id,
        originalName: attachmentNameSchema,
        size: z.number().int().positive(),
        createdAt: timestamp,
        archivePath: z.string().regex(/^attachments\/[^/\\]{1,250}$/),
      }),
    )
    .max(100000),
  dashboardPreferences: z
    .array(
      z.object({
        gradeListId: id,
        showOnDashboard: z.boolean(),
        includeInOverall: z.boolean(),
        createdAt: timestamp,
        updatedAt: timestamp,
      }),
    )
    .max(1000),
});

export type ImportData = z.infer<typeof exportSchema>;

function invalid(): never {
  throw new ImportError("INVALID_DATA");
}

function indexById<T extends { id: string }>(items: T[]) {
  const map = new Map(items.map((item) => [item.id, item]));
  if (map.size !== items.length) {
    invalid();
  }
  return map;
}

function assertUnique(keys: string[]) {
  if (new Set(keys).size !== keys.length) {
    invalid();
  }
}

function validGrade(systemId: GradingSystemId, value: number) {
  // Historical values keep their stored precision; only range and precision apply.
  return gradeEntryValueSchema(systemId, value).safeParse(value).success;
}

export function parseImport(
  input: unknown,
  limits: { maxFileSize: number; maxAttachments: number },
) {
  const header = z
    .object({ format: z.literal("gradeshelf-export"), formatVersion: z.number().int() })
    .safeParse(input);
  if (!header.success) {
    throw new ImportError("INVALID_ARCHIVE");
  }
  if (header.data.formatVersion !== supportedVersion) {
    throw new ImportError("UNSUPPORTED_VERSION");
  }
  const parsed = exportSchema.safeParse(input);
  if (!parsed.success) {
    invalid();
  }
  const data = parsed.data;
  if (data.gradeLists.length === 0) {
    throw new ImportError("EMPTY");
  }

  const lists = indexById(data.gradeLists);
  const subjects = indexById(data.subjects);
  const types = indexById(data.gradeTypes);
  const periods = indexById(data.gradePeriods);
  const subjectPeriods = indexById(data.subjectPeriods);
  const groups = indexById(data.gradeGroups);
  const entries = indexById(data.gradeEntries);
  indexById(data.attachments);
  // Grade type names are unique per account in GradeShelf.
  assertUnique(data.gradeTypes.map((type) => normalizedGradeName(type.name)));

  for (const subject of data.subjects) {
    if (!lists.has(subject.gradeListId)) {
      invalid();
    }
  }
  assertUnique(data.gradeListTypes.map((item) => `${item.gradeListId}|${item.gradeTypeId}`));
  for (const item of data.gradeListTypes) {
    if (!lists.has(item.gradeListId) || !types.has(item.gradeTypeId)) {
      invalid();
    }
  }
  for (const list of data.gradeLists) {
    if (
      !list.useAllGradeTypes &&
      !data.gradeListTypes.some((item) => item.gradeListId === list.id)
    ) {
      invalid();
    }
  }

  // Periods must fit the list mode. Missing periods and subject settings are
  // completed after insertion, exactly as the application maintains them.
  assertUnique(data.gradePeriods.map((period) => `${period.gradeListId}|${period.position}`));
  for (const period of data.gradePeriods) {
    const list = lists.get(period.gradeListId);
    if (!list || period.position > periodCount(list.periodMode)) {
      invalid();
    }
  }
  assertUnique(data.subjectPeriods.map((item) => `${item.subjectId}|${item.periodId}`));
  for (const item of data.subjectPeriods) {
    const subject = subjects.get(item.subjectId);
    const period = periods.get(item.periodId);
    const list = lists.get(item.gradeListId);
    if (
      !subject ||
      !period ||
      !list ||
      subject.gradeListId !== list.id ||
      period.gradeListId !== list.id ||
      (item.finalGrade !== null && !validGrade(list.gradingSystemId, item.finalGrade))
    ) {
      invalid();
    }
  }

  assertUnique(data.subjectGradeTypes.map((item) => `${item.subjectPeriodId}|${item.gradeTypeId}`));
  for (const share of data.subjectGradeTypes) {
    if (!subjectPeriods.has(share.subjectPeriodId) || !types.has(share.gradeTypeId)) {
      invalid();
    }
  }
  for (const item of data.subjectPeriods) {
    if (
      item.weightingMode === "PERCENTAGES" &&
      !hasCompleteShares(
        data.subjectGradeTypes.filter((share) => share.subjectPeriodId === item.id),
      )
    ) {
      invalid();
    }
  }
  for (const group of data.gradeGroups) {
    if (!subjectPeriods.has(group.subjectPeriodId) || !types.has(group.gradeTypeId)) {
      invalid();
    }
  }

  for (const entry of data.gradeEntries) {
    const list = lists.get(entry.gradeListId);
    const subject = subjects.get(entry.subjectId);
    if (!list || !subject || subject.gradeListId !== list.id || !types.has(entry.gradeTypeId)) {
      invalid();
    }
    if (entry.subjectPeriodId !== null) {
      if (subjectPeriods.get(entry.subjectPeriodId)?.subjectId !== entry.subjectId) {
        invalid();
      }
    }
    if (entry.groupId !== null) {
      const group = groups.get(entry.groupId);
      if (
        !group ||
        group.subjectPeriodId !== entry.subjectPeriodId ||
        group.gradeTypeId !== entry.gradeTypeId
      ) {
        invalid();
      }
    }
    if (entry.grade !== null && !validGrade(list.gradingSystemId, entry.grade)) {
      invalid();
    }
    // gradeText only preserves a tendency that matches the numeric grade; the
    // grade itself stays authoritative, as when the application saves an entry.
    if (
      entry.gradeText !== null &&
      (list.gradingSystemId !== "de_school_extended_v1" ||
        entry.grade === null ||
        parseTendency(entry.gradeText) !== entry.grade)
    ) {
      entry.gradeText = null;
    }
    // The application keeps gradedAt only while a grade is set.
    entry.gradedAt = entry.grade === null ? null : (entry.gradedAt ?? entry.updatedAt);
  }

  assertUnique(data.attachments.map((file) => file.archivePath));
  const perEntry = new Map<string, number>();
  for (const file of data.attachments) {
    if (!entries.has(file.gradeEntryId)) {
      invalid();
    }
    if (file.size > limits.maxFileSize) {
      throw new ImportError("ATTACHMENT_LIMIT");
    }
    const count = (perEntry.get(file.gradeEntryId) ?? 0) + 1;
    if (count > limits.maxAttachments) {
      throw new ImportError("ATTACHMENT_LIMIT");
    }
    perEntry.set(file.gradeEntryId, count);
  }
  assertUnique(data.dashboardPreferences.map((item) => item.gradeListId));
  for (const item of data.dashboardPreferences) {
    if (!lists.has(item.gradeListId)) {
      invalid();
    }
  }

  // A list is locked to its scale once it holds a grade; keep that invariant.
  for (const list of data.gradeLists) {
    const graded =
      data.gradeEntries.some((entry) => entry.gradeListId === list.id && entry.grade !== null) ||
      data.subjectPeriods.some((item) => item.gradeListId === list.id && item.finalGrade !== null);
    if (graded && !list.gradingSystemLockedAt) {
      list.gradingSystemLockedAt = list.updatedAt;
    }
  }
  return data;
}
