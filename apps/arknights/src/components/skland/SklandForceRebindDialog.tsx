"use client";

import { useEffect, useState } from "react";
import { LoaderCircle } from "lucide-react";
import { useLocale as useRawLocale } from "use-intl";
import type { AppLocale } from "@riic/arknights-domain/i18n/config";
import { createLocalizer as createRawLocalizer } from "@riic/arknights-domain/i18n/localize";
import type { DisplayError } from "@riic/arknights-domain/types";
import type RawMessages from "../../../messages/zh-CN/AK_Raw_skland_components.json";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

const rawText = createRawLocalizer<typeof RawMessages>("AK_Raw_skland_components");

export function sklandConflictMessage(locale: AppLocale, error?: DisplayError) {
  if (error?.code !== "AIC-AUTH-2006") return;
  const reason = error.details && !error.details.canForceRebind ? error.details.blockedReason : null;
  if (reason === "cooldown") return rawText.text(locale, "forceRebindCooldown");
  if (reason === "source_account_restricted") return rawText.text(locale, "forceRebindRestricted");
  if (reason === "binding_changed") return rawText.text(locale, "forceRebindChanged");
  return rawText.text(locale, "forceRebindBound");
}

export function SklandForceRebindDialog({
  open,
  busy,
  expiresAt,
  error,
  layer = "base",
  onCancel,
  onConfirm,
}: {
  open: boolean;
  busy: boolean;
  expiresAt?: number | null;
  error: DisplayError | null;
  layer?: "base" | "nested";
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const rawLocale = useRawLocale();
  const [expiredAt, setExpiredAt] = useState<number | null>(null);
  const [releasedLimit, setReleasedLimit] = useState<DisplayError | null>(null);

  useEffect(() => {
    if (!open || !expiresAt) return;
    const delay = Math.max(0, expiresAt - Date.now());
    const timer = window.setTimeout(() => setExpiredAt(expiresAt), delay);
    return () => window.clearTimeout(timer);
  }, [open, expiresAt]);

  useEffect(() => {
    if (!open || !expiresAt || error?.code !== "AIC-RATE-6001" || !error.retryAfterSeconds) return;
    const delay = error.retryAfterSeconds * 1000;
    if (Date.now() + delay >= expiresAt) return;
    const release = window.setTimeout(() => setReleasedLimit(error), delay);
    return () => window.clearTimeout(release);
  }, [open, expiresAt, error]);

  const expired = error?.code === "AIC-AUTH-2001" || Boolean(open && !busy && expiresAt && expiredAt === expiresAt);
  const conflict = error?.code === "AIC-AUTH-2006";
  const limited = error?.code === "AIC-RATE-6001" && error !== releasedLimit;
  const blocked = conflict || limited;
  let displayError: string | undefined;
  if (conflict) {
    displayError = sklandConflictMessage(rawLocale, error);
  } else if (expired) {
    displayError = rawText.text(rawLocale, "forceRebindExpired");
  } else if (limited) {
    displayError = rawText.text(rawLocale, "forceRebindRateLimited");
  } else if (error && error !== releasedLimit) {
    displayError = `${error.message || rawText.text(rawLocale, "pollFailed")}（${error.code}${error.requestId ? ` · ${error.requestId}` : ""}）`;
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !busy) onCancel(); }}>
      <DialogContent layer={layer} className="max-w-[min(460px,calc(100vw-2rem))]" data-skland-force-rebind-dialog>
        <DialogHeader>
          <DialogTitle>{rawText.text(rawLocale, "forceRebindTitle")}</DialogTitle>
          <DialogDescription>{rawText.text(rawLocale, "forceRebindDescription")}</DialogDescription>
        </DialogHeader>
        {displayError ? (
          <DialogBody className="py-1">
            <Alert variant="destructive">
              <AlertDescription>{displayError}</AlertDescription>
            </Alert>
          </DialogBody>
        ) : null}
        <DialogFooter className="gap-2">
          <Button type="button" variant="outline" disabled={busy} onClick={onCancel} data-skland-force-rebind-cancel>
            {rawText.text(rawLocale, "forceRebindCancel")}
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={busy || expired || blocked}
            onClick={() => {
              if (blocked) return;
              if (expiresAt && Date.now() >= expiresAt) {
                setExpiredAt(expiresAt);
                return;
              }
              onConfirm();
            }}
            data-skland-force-rebind-confirm
          >
            {busy ? <LoaderCircle className="animate-spin motion-reduce:animate-none" /> : null}
            {busy ? rawText.text(rawLocale, "forceRebindConfirming") : rawText.text(rawLocale, "forceRebindConfirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
