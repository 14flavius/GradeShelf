"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type SubmitEvent } from "react";
import { useLanguage } from "@/components/i18n/provider";
import { MutationError } from "@/components/grades/form-parts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { MessageKey } from "@/lib/i18n/messages";
import { settingsSections } from "@/lib/settings-sections";

const importErrors: Record<string, MessageKey> = {
  UNAUTHENTICATED: "gradeSignIn",
  PASSWORD_CHANGE_REQUIRED: "passwordRequired",
  FORBIDDEN: "gradeForbidden",
  INVALID_ARCHIVE: "importInvalidArchive",
  UNSUPPORTED_VERSION: "importUnsupportedVersion",
  INVALID_DATA: "importInvalidData",
  EMPTY: "importEmpty",
  TOO_LARGE: "importTooLarge",
  ATTACHMENT_INVALID: "importAttachmentInvalid",
  ATTACHMENT_LIMIT: "importAttachmentLimit",
  QUOTA_EXCEEDED: "importQuota",
  IMPORT_BUSY: "importBusy",
};

type Summary = { lists: number; entries: number; attachments: number };

function isSummary(value: unknown): value is Summary {
  return (
    typeof value === "object" &&
    value !== null &&
    ["lists", "entries", "attachments"].every(
      (key) => typeof (value as Record<string, unknown>)[key] === "number",
    )
  );
}

export function DataImport() {
  const { t, locale } = useLanguage();
  const router = useRouter();
  const request = useRef<AbortController | null>(null);
  const [pending, setPending] = useState(false);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [error, setError] = useState<MessageKey | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request.current) {
      return;
    }
    const form = event.currentTarget;
    const file = new FormData(form).get("archive");
    setSummary(null);
    if (!(file instanceof File) || file.size === 0) {
      setError("importChooseFile");
      return;
    }
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    setError(null);
    try {
      const response = await fetch("/api/account/import", {
        method: "POST",
        headers: { "Content-Type": "application/zip" },
        body: file,
        signal: controller.signal,
      });
      const result: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        const code = result && typeof result === "object" && "code" in result ? result.code : null;
        setError(
          typeof code === "string" && Object.hasOwn(importErrors, code)
            ? importErrors[code]
            : "importFailed",
        );
        return;
      }
      if (!isSummary(result)) {
        setError("importFailed");
        return;
      }
      setSummary(result);
      form.reset();
      router.refresh();
    } catch {
      if (!controller.signal.aborted) {
        setError("connectionFailed");
      }
    } finally {
      request.current = null;
      setPending(false);
    }
  }

  const number = new Intl.NumberFormat(locale);
  return (
    <section
      id={settingsSections.dataImport}
      className="space-y-5 rounded-2xl bg-card p-5 shadow-surface sm:p-6"
      aria-labelledby="import-heading"
      aria-busy={pending}
    >
      <div>
        <h2 id="import-heading" className="text-xl font-semibold">
          {t.dataImport}
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">{t.dataImportHelp}</p>
      </div>
      <form onSubmit={submit} className="flex flex-col gap-4 sm:flex-row sm:items-end">
        <label className="grid min-w-0 flex-1 gap-2 text-sm font-medium">
          {t.importFile}
          <Input
            type="file"
            name="archive"
            accept=".zip,application/zip"
            disabled={pending}
            required
          />
        </label>
        <Button type="submit" disabled={pending} className="min-h-11 w-full sm:w-auto">
          {pending ? t.importRunning : t.importStart}
        </Button>
      </form>
      <p className="text-xs text-muted-foreground">{t.importNotes}</p>
      <MutationError message={error ? t[error] : null} />
      <p role="status" className="text-sm text-muted-foreground empty:hidden">
        {pending
          ? t.importWait
          : summary
            ? t.importDone
                .replace("{lists}", number.format(summary.lists))
                .replace("{entries}", number.format(summary.entries))
                .replace("{attachments}", number.format(summary.attachments))
            : null}
      </p>
    </section>
  );
}
