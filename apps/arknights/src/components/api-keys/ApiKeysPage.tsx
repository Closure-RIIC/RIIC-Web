"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowUpRight, BarChart3, BookOpen, Check, ChevronDown, Copy, KeyRound, Plus, Trash2 } from "lucide-react";
import { useLocale } from "use-intl";
import { createLocalizer } from "@riic/arknights-domain/i18n/localize";
import { requestAccountSignIn } from "@riic/shell/account-sign-in";
import type Messages from "../../../messages/zh-CN/AK_components_api_keys_ApiKeysPage.json";
import { formatPoints } from "@/billing-points";
import { SetupActionButton } from "@/components/setup/SetupActionButton";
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useFeatureAccess } from "@/components/workbench/FeatureAccessProvider";
import { WorkbenchCard } from "@/components/workbench/WorkbenchCard";
import { WorkbenchPageHeading } from "@/components/workbench/WorkbenchPageHeading";
import { copyText } from "@/download";
import { useWebsiteSession } from "@/website-session";
import billing from "@/components/billing/BillingPrototype.module.css";
import {
  createUserMcpApiKeyClient,
  listUserMcpApiKeysClient,
  readUserMcpApiKeysAccess,
  revokeUserMcpApiKeyClient,
  type CreatedUserMcpApiKey,
  type UserMcpApiKeyItem,
  type UserMcpApiKeysAccess,
  type UserMcpApiKeysList,
} from "./api-keys-client";

const text = createLocalizer<typeof Messages>("AK_components_api_keys_ApiKeysPage");

function formatDateTime(iso: string | null, locale: string, fallback: string): string {
  if (!iso) return fallback;
  const parsed = new Date(iso);
  return Number.isFinite(parsed.getTime()) ? parsed.toLocaleString(locale) : fallback;
}

function isExpired(item: UserMcpApiKeyItem): boolean {
  return item.status === "active"
    && Boolean(item.expiresAt)
    && new Date(item.expiresAt!).getTime() <= Date.now();
}

export function ApiKeysPage() {
  const locale = useLocale();
  const { data: session, isPending } = useWebsiteSession();
  const features = useFeatureAccess();

  return (
    <section
      className={`${billing.page} grid min-w-0 w-full content-start gap-4 pt-2 pb-8 md:gap-6 md:pt-5`}
      data-api-keys-page
    >
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <WorkbenchPageHeading page="api-keys" accentColor="var(--billing-highlight)">
            {text.text(locale, "title")}
          </WorkbenchPageHeading>
          <p className="mt-2 text-sm text-muted-foreground">{text.text(locale, "description")}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {session && (
            <SetupActionButton
              nativeButton={false}
              variant="outline"
              className="!min-w-0"
              render={<Link to="/api-keys/usage" />}
            >
              <BarChart3 className="size-3.5" aria-hidden="true" />
              {text.text(locale, "usageLink")}
            </SetupActionButton>
          )}
          <SetupActionButton
            nativeButton={false}
            variant="outline"
            className="!min-w-0"
            render={<Link to="/api-keys/docs" />}
          >
            <BookOpen className="size-3.5" aria-hidden="true" />
            {text.text(locale, "docsLink")}
          </SetupActionButton>
          {session && features.billing ? (
            <SetupActionButton
              nativeButton={false}
              variant="outline"
              className="!min-w-0"
              render={<Link to="/billing" />}
            >
              {text.text(locale, "walletLink")}
              <ArrowUpRight className="size-3.5" />
            </SetupActionButton>
          ) : null}
        </div>
      </header>
      {isPending ? (
        <p role="status" className="py-8 text-center text-sm text-muted-foreground">
          {text.text(locale, "loading")}
        </p>
      ) : (
        <ApiKeysContent key={session?.user.id ?? "guest"} signedIn={Boolean(session)} />
      )}
    </section>
  );
}

function ApiKeysContent({ signedIn }: { signedIn: boolean }) {
  const locale = useLocale();
  const [access, setAccess] = useState<UserMcpApiKeysAccess | null>(null);
  const [keyList, setKeyList] = useState<UserMcpApiKeysList | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [expiryDays, setExpiryDays] = useState<string>("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState("");
  const [createdKey, setCreatedKey] = useState<CreatedUserMcpApiKey | null>(null);
  const [copiedKey, setCopiedKey] = useState(false);
  const [copyError, setCopyError] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const [revokeTarget, setRevokeTarget] = useState<UserMcpApiKeyItem | null>(null);
  const [revoking, setRevoking] = useState(false);
  const [revokeError, setRevokeError] = useState("");

  const reload = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setFailed(false);
    setError("");
    try {
      const nextAccess = await readUserMcpApiKeysAccess(signal);
      if (signal?.aborted) return;
      setAccess(nextAccess);
      if (nextAccess.canManage) {
        const nextList = await listUserMcpApiKeysClient(signal);
        if (signal?.aborted) return;
        setKeyList(nextList);
      } else {
        setKeyList(null);
      }
    } catch {
      if (!signal?.aborted) setFailed(true);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void reload(controller.signal);
    return () => {
      controller.abort();
      clearTimeout(copyTimer.current);
    };
  }, [reload]);

  async function handleCopyKey(value: string) {
    setCopyError(false);
    try {
      await copyText(value);
      setCopiedKey(true);
      clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopiedKey(false), 2000);
    } catch {
      setCopyError(true);
    }
  }

  async function handleCreate() {
    const trimmed = newName.trim();
    if (!trimmed) return;
    setCreating(true);
    setCreateError("");
    setError("");
    setNotice("");
    try {
      const parsedExpiry = expiryDays ? Number.parseInt(expiryDays, 10) : null;
      const created = await createUserMcpApiKeyClient({
        name: trimmed,
        expiresInDays: parsedExpiry && Number.isInteger(parsedExpiry) ? parsedExpiry : null,
      });
      setCreatedKey(created);
      setNewName("");
      setExpiryDays("");
      setCopiedKey(false);
      setCopyError(false);
      await reload();
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : text.text(locale, "unavailable"));
    } finally {
      setCreating(false);
    }
  }

  async function handleConfirmRevoke() {
    if (!revokeTarget) return;
    setRevoking(true);
    setRevokeError("");
    setError("");
    setNotice("");
    try {
      await revokeUserMcpApiKeyClient(revokeTarget.id);
      setRevokeTarget(null);
      setRevokeError("");
      setNotice(text.text(locale, "revokedNotice"));
      await reload();
    } catch (err) {
      setRevokeError(err instanceof Error ? err.message : text.text(locale, "unavailable"));
    } finally {
      setRevoking(false);
    }
  }

  if (failed) {
    return (
      <WorkbenchCard>
        <p role="alert" className="text-sm text-destructive">{text.text(locale, "unavailable")}</p>
        <SetupActionButton variant="outline" className="mt-4" onClick={() => void reload()}>
          {text.text(locale, "retry")}
        </SetupActionButton>
      </WorkbenchCard>
    );
  }

  if (loading && !access) {
    return (
      <p role="status" className="py-8 text-center text-sm text-muted-foreground">
        {text.text(locale, "loading")}
      </p>
    );
  }

  if (!access || access.accessMode === "disabled") {
    return (
      <WorkbenchCard data-api-keys-disabled>
        <h2 className="text-sm font-semibold">{text.text(locale, "disabledTitle")}</h2>
        <p className={`${billing.caption} mt-2`}>{text.text(locale, "disabledDescription")}</p>
      </WorkbenchCard>
    );
  }

  if (!signedIn) {
    return (
      <WorkbenchCard data-api-keys-sign-in>
        <h2 className="text-sm font-semibold">{text.text(locale, "signInTitle")}</h2>
        <p className={`${billing.caption} mt-2`}>{text.text(locale, "signInDescription")}</p>
        <SetupActionButton
          variant="outline"
          className="mt-5"
          onClick={(event) => requestAccountSignIn(event.currentTarget)}
        >
          {text.text(locale, "signInButton")}
        </SetupActionButton>
      </WorkbenchCard>
    );
  }

  if (!access.canManage) {
    if (access.visible && !access.emailVerified) {
      return (
        <WorkbenchCard data-api-keys-email-unverified>
          <h2 className="text-sm font-semibold">{text.text(locale, "emailUnverifiedTitle")}</h2>
          <p className={`${billing.caption} mt-2`}>{text.text(locale, "emailUnverifiedDescription")}</p>
          <SetupActionButton
            nativeButton={false}
            variant="outline"
            className="mt-5"
            render={<Link to="/settings" />}
          >
            {text.text(locale, "goToSettingsVerify")}
            <ArrowUpRight className="size-3.5" />
          </SetupActionButton>
        </WorkbenchCard>
      );
    }
    return (
      <WorkbenchCard data-api-keys-restricted>
        <h2 className="text-sm font-semibold">{text.text(locale, "adminOnlyTitle")}</h2>
        <p className={`${billing.caption} mt-2`}>{text.text(locale, "adminOnlyDescription")}</p>
      </WorkbenchCard>
    );
  }

  const activeCount = keyList?.activeCount ?? 0;
  const maxActiveKeys = keyList?.maxActiveKeys ?? access.maxActiveKeys;
  const quotaReached = activeCount >= maxActiveKeys;
  const keys = (keyList?.keys ?? []).filter((item) => item.status === "active");
  const trimmedNewName = newName.trim();
  const hasDuplicateName = Boolean(trimmedNewName) && keys.some(
    (item) => !isExpired(item) && item.name.trim().toLowerCase() === trimmedNewName.toLowerCase(),
  );

  return (
    <>
      {error && (
        <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="rounded-lg border border-primary/30 bg-primary/5 px-4 py-3 text-sm">
          {notice}
        </p>
      )}

      <WorkbenchCard>
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex flex-wrap items-center gap-6">
            {access.wallet && (
              <div>
                <p className="text-xs text-muted-foreground">{text.text(locale, "balanceLabel")}</p>
                <p className="mt-1 text-2xl font-semibold tabular-nums">
                  {formatPoints(access.wallet.totalPoints)}
                </p>
              </div>
            )}
            <div>
              <p className="text-xs text-muted-foreground">
                {text.text(locale, "activeQuota", { active: activeCount, max: maxActiveKeys })}
              </p>
              {quotaReached && (
                <p className="mt-1 text-xs text-amber-600 dark:text-amber-300">
                  {text.text(locale, "quotaReachedHint")}
                </p>
              )}
            </div>
          </div>

          <Button
            type="button"
            disabled={quotaReached}
            onClick={() => {
              setCreatedKey(null);
              setCreateError("");
              setError("");
              setCreateOpen(true);
            }}
          >
            <Plus className="mr-1.5 size-4" aria-hidden="true" />
            {text.text(locale, "createButton")}
          </Button>
        </div>
      </WorkbenchCard>

      <WorkbenchCard>
        <div className="mb-4">
          <h2 className="text-base font-semibold">{text.text(locale, "sectionKeys")}</h2>
          <p className="mt-1 text-xs text-muted-foreground">{text.text(locale, "sectionKeysHint")}</p>
        </div>

        {keys.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed py-10 text-center text-sm text-muted-foreground">
            <KeyRound className="size-6 opacity-60" aria-hidden="true" />
            <p>{text.text(locale, "emptyKeys")}</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[680px] border-collapse text-sm">
              <thead>
                <tr className="border-b text-left text-xs text-muted-foreground">
                  <th className="py-2 pr-3 font-medium">{text.text(locale, "colName")}</th>
                  <th className="py-2 pr-3 font-medium">{text.text(locale, "colStatus")}</th>
                  <th className="py-2 pr-3 font-medium">{text.text(locale, "colLastUsed")}</th>
                  <th className="py-2 pr-3 font-medium">{text.text(locale, "colCreatedExpires")}</th>
                  <th className="py-2 font-medium">{text.text(locale, "colActions")}</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {keys.map((item) => {
                  const expired = isExpired(item);
                  return (
                    <tr key={item.id}>
                      <td className="py-3 pr-3">
                        <div className="font-medium">{item.name}</div>
                        <div className="font-mono text-xs text-muted-foreground">{item.keyPrefix}…</div>
                      </td>
                      <td className="py-3 pr-3">
                        <span
                          className={
                            !expired
                              ? "text-emerald-600 dark:text-emerald-400"
                              : "text-amber-600 dark:text-amber-300"
                          }
                        >
                          {text.text(locale, !expired ? "statusActive" : "statusExpired")}
                        </span>
                      </td>
                      <td className="py-3 pr-3 text-xs text-muted-foreground">
                        {formatDateTime(item.lastUsedAt, locale, text.text(locale, "neverUsed"))}
                      </td>
                      <td className="py-3 pr-3 text-xs text-muted-foreground">
                        <div>{formatDateTime(item.createdAt, locale, "-")}</div>
                        <div>
                          {item.expiresAt
                            ? `${text.text(locale, "expiresAtPrefix")}${formatDateTime(item.expiresAt, locale, "-")}`
                            : text.text(locale, "neverExpires")}
                        </div>
                      </td>
                      <td className="py-3">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => {
                            setRevokeError("");
                            setRevokeTarget(item);
                          }}
                        >
                          <Trash2 className="mr-1 size-3.5" aria-hidden="true" />
                          {text.text(locale, "revokeButton")}
                        </Button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </WorkbenchCard>

      <Dialog
        open={createOpen}
        onOpenChange={(open) => {
          setCreateOpen(open);
          if (!open) {
            setCreatedKey(null);
            setCreateError("");
            setCopiedKey(false);
            setCopyError(false);
          }
        }}
      >
        <DialogContent>
          {createdKey ? (
            <>
              <DialogHeader>
                <DialogTitle>{text.text(locale, "revealTitle")}</DialogTitle>
                <DialogDescription>{text.text(locale, "revealWarning")}</DialogDescription>
              </DialogHeader>
              <DialogBody className="space-y-3">
                <div className="flex items-center gap-2">
                  <Input
                    readOnly
                    className="h-11 rounded-full bg-background px-4 font-mono text-xs"
                    value={createdKey.apiKey}
                    onFocus={(event) => event.currentTarget.select()}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    className="h-11 rounded-full px-4"
                    onClick={() => void handleCopyKey(createdKey.apiKey)}
                  >
                    {copiedKey ? <Check className="mr-1 size-3.5" /> : <Copy className="mr-1 size-3.5" />}
                    {text.text(locale, copiedKey ? "copied" : "copyKey")}
                  </Button>
                </div>

                {copyError && (
                  <p role="alert" className="text-xs text-destructive">{text.text(locale, "copyFailed")}</p>
                )}
              </DialogBody>
              <DialogFooter>
                <Button type="button" className="h-10 rounded-full px-6" onClick={() => setCreateOpen(false)}>
                  {text.text(locale, "doneButton")}
                </Button>
              </DialogFooter>
            </>
          ) : (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void handleCreate();
              }}
            >
              <DialogHeader>
                <DialogTitle>{text.text(locale, "createDialogTitle")}</DialogTitle>
                <DialogDescription>
                  {text.text(locale, "createDialogDescription", { max: maxActiveKeys })}
                </DialogDescription>
              </DialogHeader>
              <DialogBody className="space-y-5">
                <div className="grid gap-1.5">
                  <Input
                    aria-label={text.text(locale, "nameLabel")}
                    aria-invalid={hasDuplicateName}
                    className="h-11 rounded-full bg-background px-4 text-sm"
                    maxLength={64}
                    disabled={creating}
                    placeholder={text.text(locale, "namePlaceholder")}
                    value={newName}
                    onChange={(event) => {
                      setNewName(event.target.value);
                      if (createError) setCreateError("");
                    }}
                  />
                  {hasDuplicateName && (
                    <p role="alert" className="px-2 text-xs text-destructive">
                      {text.text(locale, "duplicateNameError")}
                    </p>
                  )}
                </div>
                <Label className="grid gap-2 text-sm font-medium">
                  <span>{text.text(locale, "expiryLabel")}</span>
                  <div className="relative">
                    <select
                      className="h-11 w-full appearance-none rounded-full border border-input bg-background pl-4 pr-10 text-sm transition-colors outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50"
                      disabled={creating}
                      value={expiryDays}
                      onChange={(event) => setExpiryDays(event.target.value)}
                    >
                      <option value="">{text.text(locale, "expiryNever")}</option>
                      <option value="30">{text.text(locale, "expiry30")}</option>
                      <option value="90">{text.text(locale, "expiry90")}</option>
                      <option value="180">{text.text(locale, "expiry180")}</option>
                      <option value="365">{text.text(locale, "expiry365")}</option>
                    </select>
                    <ChevronDown
                      className="pointer-events-none absolute right-4 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
                      aria-hidden="true"
                    />
                  </div>
                </Label>
                {createError && (
                  <p role="alert" className="rounded-xl border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive">
                    {createError}
                  </p>
                )}
              </DialogBody>
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  className="h-10 rounded-full px-6"
                  disabled={creating}
                  onClick={() => setCreateOpen(false)}
                >
                  {text.text(locale, "cancel")}
                </Button>
                <Button
                  type="submit"
                  className="h-10 rounded-full px-6"
                  disabled={creating || !trimmedNewName || hasDuplicateName}
                >
                  {text.text(locale, creating ? "creating" : "submitCreate")}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      <Dialog
        open={Boolean(revokeTarget)}
        onOpenChange={(open) => {
          if (!open && !revoking) {
            setRevokeTarget(null);
            setRevokeError("");
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{text.text(locale, "revokeDialogTitle")}</DialogTitle>
            <DialogDescription>
              {revokeTarget
                ? text.text(locale, "revokeDialogDescription", {
                    name: revokeTarget.name,
                    prefix: revokeTarget.keyPrefix,
                  })
                : ""}
            </DialogDescription>
          </DialogHeader>
          {revokeError && (
            <DialogBody>
              <p role="alert" className="rounded-xl border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive">
                {revokeError}
              </p>
            </DialogBody>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="h-10 rounded-full px-6"
              disabled={revoking}
              onClick={() => {
                setRevokeTarget(null);
                setRevokeError("");
              }}
            >
              {text.text(locale, "cancel")}
            </Button>
            <Button
              type="button"
              variant="destructive"
              className="h-10 rounded-full px-6"
              disabled={revoking}
              onClick={() => void handleConfirmRevoke()}
            >
              {text.text(locale, revoking ? "revoking" : "confirmRevoke")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
