"use client";

import { useEffect, useState } from "react";
import { LoaderCircle } from "lucide-react";
import { useLocale as useRawLocale } from "use-intl";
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

  useEffect(() => {
    if (!open || !expiresAt) return;
    const delay = Math.max(0, expiresAt - Date.now());
    const timer = window.setTimeout(() => setExpiredAt(expiresAt), delay);
    return () => window.clearTimeout(timer);
  }, [open, expiresAt]);

  const expired = error?.code === "AIC-AUTH-2001" || Boolean(open && !busy && expiresAt && expiredAt === expiresAt);
  const changed = error?.code === "AIC-AUTH-2006" && error.details?.canForceRebind;
  const displayError = expired ? rawText.text(rawLocale, "forceRebindExpired")
    : changed ? rawText.text(rawLocale, "forceRebindChanged")
    : error ? `${error.message || rawText.text(rawLocale, "pollFailed")}（${error.code}${error.requestId ? ` · ${error.requestId}` : ""}）` : null;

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
            disabled={busy || expired}
            onClick={() => {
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
