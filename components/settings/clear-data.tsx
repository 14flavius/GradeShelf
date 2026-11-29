"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { useLanguage } from "@/components/i18n/provider";
import { controlClass, FormField, MutationError } from "@/components/grades/form-parts";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { deleteConfirmationSchema } from "@/lib/grades/commands";
import type { MessageKey } from "@/lib/i18n/messages";

const clearErrors: Record<string, MessageKey> = {
  UNAUTHENTICATED: "gradeSignIn",
  PASSWORD_CHANGE_REQUIRED: "passwordRequired",
  FORBIDDEN: "gradeForbidden",
  CONFIRMATION_REQUIRED: "deleteConfirmation",
};

export function ClearData() {
  const { t } = useLanguage();
  const [open, setOpen] = useState(false);
  const [cleared, setCleared] = useState(false);
  return (
    <section
      className="flex flex-wrap items-center justify-between gap-4 rounded-2xl bg-card px-6 py-5 shadow-surface"
      aria-labelledby="clear-data-heading"
    >
      <div className="min-w-0 flex-1 basis-72">
        <h2 id="clear-data-heading" className="font-semibold text-destructive">
          {t.clearData}
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">{t.clearDataHelp}</p>
        <p role="status" className="mt-2 text-sm font-medium empty:hidden">
          {cleared ? t.clearDataDone : null}
        </p>
      </div>
      <Button
        variant="destructive"
        className="min-h-11 w-full sm:w-auto"
        onClick={() => {
          setCleared(false);
          setOpen(true);
        }}
      >
        {t.clearDataButton}
      </Button>
      {open && (
        <ClearDialog
          onClose={() => setOpen(false)}
          onCleared={() => {
            setOpen(false);
            setCleared(true);
          }}
        />
      )}
    </section>
  );
}

function ClearDialog({ onClose, onCleared }: { onClose: () => void; onCleared: () => void }) {
  const { t } = useLanguage();
  const router = useRouter();
  const [confirmation, setConfirmation] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const confirmed = deleteConfirmationSchema.safeParse(confirmation).success;

  async function clear() {
    if (!confirmed || pending) {
      return;
    }
    setPending(true);
    setError(null);
    try {
      const response = await fetch("/api/account/clear", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmation }),
      });
      if (!response.ok) {
        const result: unknown = await response.json().catch(() => null);
        const code = result && typeof result === "object" && "code" in result ? result.code : null;
        setError(
          typeof code === "string" && Object.hasOwn(clearErrors, code)
            ? clearErrors[code]
            : "clearDataFailed",
        );
        return;
      }
      onCleared();
      router.refresh();
    } catch {
      setError("connectionFailed");
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog title={t.clearData} onClose={onClose} busy={pending}>
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          void clear();
        }}
      >
        <p className="text-sm text-muted-foreground">{t.clearDataConfirm}</p>
        <FormField label={t.deleteConfirmation}>
          <input
            name="confirmation"
            className={controlClass}
            value={confirmation}
            onChange={(event) => setConfirmation(event.target.value)}
            maxLength={32}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            disabled={pending}
          />
        </FormField>
        <MutationError message={error ? t[error] : null} />
        <div className="flex flex-wrap justify-end gap-2">
          <Button
            type="button"
            variant="secondary"
            data-autofocus
            disabled={pending}
            onClick={onClose}
          >
            {t.cancel}
          </Button>
          <Button type="submit" variant="destructive" disabled={pending || !confirmed}>
            {pending ? t.clearDataRunning : t.clearDataSubmit}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
