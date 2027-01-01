"use client";

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Link } from "@tanstack/react-router";
import {
  ArrowLeft,
  BarChart3,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  FileText,
  Info,
} from "lucide-react";
import { useLocale } from "use-intl";
import { createLocalizer } from "@riic/arknights-domain/i18n/localize";
import type Messages from "../../../messages/zh-CN/AK_components_api_keys_ApiDocsPage.json";
import { MCP_TOOL_CATALOG, type McpToolName } from "@/mcp-policy";
import { SetupActionButton } from "@/components/setup/SetupActionButton";
import { Button } from "@/components/ui/button";
import { WorkbenchCard } from "@/components/workbench/WorkbenchCard";
import { WorkbenchPageHeading } from "@/components/workbench/WorkbenchPageHeading";
import { copyText } from "@/download";
import billing from "@/components/billing/BillingPrototype.module.css";
import {
  API_ENDPOINT_DOCS,
  API_TOOL_DOCS,
  PAID_ERROR_402_EXAMPLE,
  type ApiFieldSpec,
} from "./api-docs-catalog";
import { readUserMcpApiKeysAccess, type UserMcpApiKeysAccess } from "./api-keys-client";

const text = createLocalizer<typeof Messages>("AK_components_api_keys_ApiDocsPage");

const subscribeOrigin = () => () => {};
const readOrigin = () => window.location.origin;
const serverOrigin = () => "https://your-domain.com";

type GuideDocId = "quick-start" | "pricing" | "limits" | "errors";
type EndpointDocId = "ep-account" | "ep-tools";
type ToolDocId = `tool-${McpToolName}`;
type DocPageId = GuideDocId | EndpointDocId | ToolDocId;

const GUIDE_DOC_IDS: readonly GuideDocId[] = ["quick-start", "pricing", "limits", "errors"];
const ENDPOINT_DOC_IDS: readonly EndpointDocId[] = ["ep-account", "ep-tools"];
const ALL_DOC_IDS: readonly DocPageId[] = [
  ...GUIDE_DOC_IDS,
  ...ENDPOINT_DOC_IDS,
  ...MCP_TOOL_CATALOG.map((meta): ToolDocId => `tool-${meta.name}`),
];

function isDocPageId(value: string): value is DocPageId {
  return (ALL_DOC_IDS as readonly string[]).includes(value);
}

function readInitialDocFromHash(): DocPageId {
  if (typeof window === "undefined") return "quick-start";
  const raw = window.location.hash.replace(/^#/, "").trim();
  if (isDocPageId(raw)) return raw;
  return "quick-start";
}

function buildRequestSnippet(input: {
  lang: "curl" | "python" | "nodejs" | "json";
  method: "GET" | "POST";
  url: string;
  body?: Record<string, unknown>;
  includeIdempotency?: boolean;
  idempotencyHint?: string;
}): string {
  const { lang, method, url, body, includeIdempotency, idempotencyHint } = input;
  const jsonBody = body ? JSON.stringify(body, null, 2) : "";
  const idemKey = idempotencyHint ?? "req_20270101_0001";

  if (lang === "json") {
    return body ? jsonBody : `// ${method} ${url}\n// No request body required`;
  }

  if (lang === "curl") {
    if (method === "GET") {
      return `curl ${url} \\\n  -H "Authorization: Bearer \${RIIC_API_KEY}"`;
    }
    const headers = [
      '  -H "Content-Type: application/json" \\',
      '  -H "Authorization: Bearer ${RIIC_API_KEY}" \\',
      ...(includeIdempotency ? [`  -H "Idempotency-Key: ${idemKey}" \\`] : []),
    ];
    return `curl ${url} \\\n${headers.join("\n")}\n  -d '${jsonBody}'`;
  }

  if (lang === "python") {
    if (method === "GET") {
      return `# pip install requests
import os
import requests

resp = requests.get(
    "${url}",
    headers={"Authorization": f"Bearer {os.environ['RIIC_API_KEY']}"},
    timeout=15,
)
print(resp.json())`;
    }
    const pyBody = jsonBody
      .replace(/\btrue\b/g, "True")
      .replace(/\bfalse\b/g, "False")
      .replace(/\bnull\b/g, "None");
    const extraImports = includeIdempotency ? "import uuid\n" : "";
    const idemLine = includeIdempotency ? `\n        "Idempotency-Key": f"py_{uuid.uuid4().hex}",` : "";
    return `# pip install requests
import os
${extraImports}import requests

resp = requests.post(
    "${url}",
    headers={
        "Content-Type": "application/json",
        "Authorization": f"Bearer {os.environ['RIIC_API_KEY']}",${idemLine}
    },
    json=${pyBody},
    timeout=${includeIdempotency ? 195 : 30},
)
payload = resp.json()
print(payload)`;
  }

  // nodejs
  if (method === "GET") {
    return `// Node.js 18+ (built-in fetch)
const response = await fetch("${url}", {
  headers: {
    Authorization: \`Bearer \${process.env.RIIC_API_KEY}\`,
  },
});
console.log(await response.json());`;
  }
  const importLine = includeIdempotency ? 'import { randomUUID } from "node:crypto";\n\n' : "// Node.js 18+ (built-in fetch)\n";
  const idemLine = includeIdempotency ? '\n    "Idempotency-Key": `node_${randomUUID().replace(/-/g, "")}`,' : "";
  return `${importLine}const response = await fetch("${url}", {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    Authorization: \`Bearer \${process.env.RIIC_API_KEY}\`,${idemLine}
  },
  body: JSON.stringify(${jsonBody}),
});

const payload = await response.json();
console.log(payload);`;
}

function CodeBlock({
  code,
  copyLabel,
  copiedLabel,
  maxHeightClass,
}: {
  code: string;
  copyLabel: string;
  copiedLabel: string;
  maxHeightClass?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  async function onCopy() {
    try {
      await copyText(code);
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard failures in restricted contexts.
    }
  }

  return (
    <div className="relative rounded-lg border bg-muted/40">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="absolute top-2 right-2 z-10 h-7 bg-background/80 px-2 text-xs backdrop-blur-xs"
        onClick={() => void onCopy()}
      >
        {copied ? <Check className="mr-1 size-3.5" /> : <Copy className="mr-1 size-3.5" />}
        {copied ? copiedLabel : copyLabel}
      </Button>
      <pre
        className={`overflow-x-auto p-3.5 pr-20 font-mono text-xs leading-relaxed text-foreground ${maxHeightClass ?? ""}`}
      >
        <code>{code}</code>
      </pre>
    </div>
  );
}

function MethodBadge({ method, compact = false }: { method: "GET" | "POST"; compact?: boolean }) {
  const color = method === "GET"
    ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
    : "bg-blue-500/15 text-blue-700 dark:text-blue-300";
  return (
    <span
      className={`inline-flex shrink-0 items-center justify-center rounded font-mono font-semibold ${color} ${
        compact ? "w-10 py-0.5 text-[10px]" : "px-2 py-0.5 text-xs"
      }`}
    >
      {method}
    </span>
  );
}

function FieldSpecList({
  fields,
  locale,
  requiredLabel,
  defaultLabel,
}: {
  fields: readonly ApiFieldSpec[];
  locale: string;
  requiredLabel: string;
  defaultLabel: string;
}) {
  return (
    <div className="divide-y rounded-lg border bg-background">
      {fields.map((field) => (
        <div key={field.name} className="space-y-1 px-3.5 py-3">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <code className="font-mono font-semibold text-foreground">{field.name}</code>
            <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
              {field.type}
            </span>
            {field.required && (
              <span className="rounded bg-destructive/12 px-1.5 py-0.5 text-[11px] font-medium text-destructive">
                {requiredLabel}
              </span>
            )}
            {field.defaultValue && (
              <span className="text-[11px] text-muted-foreground">
                {defaultLabel}: <code className="font-mono">{field.defaultValue}</code>
              </span>
            )}
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {locale === "en" ? field.descriptionEn : field.descriptionZh}
          </p>
        </div>
      ))}
    </div>
  );
}

function buildPageMarkdown(
  activeDoc: DocPageId,
  origin: string,
  access: UserMcpApiKeysAccess | null,
): string {
  const liveByName = new Map((access?.tools ?? []).map((t) => [t.name, t]));
  if (activeDoc === "ep-account" || activeDoc === "ep-tools") {
    const ep = API_ENDPOINT_DOCS[activeDoc === "ep-account" ? "account" : "tools"];
    return [
      `# ${ep.method} ${ep.path} — ${ep.titleZh}`,
      "",
      ep.purposeZh,
      "",
      "## 请求示例（cURL）",
      "```bash",
      buildRequestSnippet({ lang: "curl", method: "GET", url: `${origin}${ep.path}` }),
      "```",
      "",
      "## 响应示例（HTTP 200）",
      "```json",
      JSON.stringify(ep.responseExample, null, 2),
      "```",
    ].join("\n");
  }
  if (activeDoc.startsWith("tool-")) {
    const toolName = activeDoc.slice("tool-".length) as McpToolName;
    const meta = MCP_TOOL_CATALOG.find((item) => item.name === toolName);
    const spec = API_TOOL_DOCS[toolName];
    const live = liveByName.get(toolName);
    const pts = live?.points ?? meta?.defaultPoints ?? 0;
    const conc = live?.maxConcurrentPerUser ?? meta?.defaultLimits.maxConcurrentPerUser ?? 1;
    const rc = live?.rateLimitCount ?? meta?.defaultLimits.rateLimitCount ?? 60;
    const rw = live?.rateLimitWindowSeconds ?? meta?.defaultLimits.rateLimitWindowSeconds ?? 60;
    return [
      `# POST /api/v1/tools/${toolName}/invoke — ${meta?.titleZh ?? toolName}`,
      "",
      `- **计费**：${pts === 0 ? "免费（0 积分）" : `${pts} 积分`}`,
      `- **单账号限流**：并发 ${conc} · ${rc} 次 / ${rw} 秒`,
      "",
      `## 功能与作用\n${spec.purposeZh}`,
      "",
      "## 参数说明",
      ...spec.fields.map((f) => `- \`${f.name}\` (\`${f.type}\`${f.required ? ", 必填" : ""}): ${f.descriptionZh}`),
      "",
      "## 请求示例（cURL）",
      "```bash",
      buildRequestSnippet({
        lang: "curl",
        method: "POST",
        url: `${origin}/api/v1/tools/${toolName}/invoke`,
        body: spec.requestBody,
        includeIdempotency: pts > 0,
        idempotencyHint: `req_${toolName}_20270101_01`,
      }),
      "```",
      "",
      "## 响应示例（HTTP 200）",
      "```json",
      JSON.stringify(spec.responseExample, null, 2),
      "```",
    ].join("\n");
  }

  const toolRows = MCP_TOOL_CATALOG.map((meta) => {
    const live = liveByName.get(meta.name);
    const spec = API_TOOL_DOCS[meta.name];
    const pts = live?.points ?? meta.defaultPoints;
    const conc = live?.maxConcurrentPerUser ?? meta.defaultLimits.maxConcurrentPerUser;
    const rc = live?.rateLimitCount ?? meta.defaultLimits.rateLimitCount;
    const rw = live?.rateLimitWindowSeconds ?? meta.defaultLimits.rateLimitWindowSeconds;
    return `| \`${meta.name}\`（${meta.titleZh}） | ${spec.summaryZh} | ${pts === 0 ? "0 积分（免费）" : `${pts} 积分`} | 并发 ${conc} · ${rc} 次/${rw}s |`;
  });

  return [
    "# 首次调用 API — 可露希尔基建终端（RIIC-Web）",
    "",
    "| PARAM | VALUE |",
    "|---|---|",
    `| \`base_url\` | \`${origin}\` |`,
    `| \`api_key\` | 在 \`${origin}/api-keys\` 申请（格式 \`riic_api_...\`，需完成邮箱验证） |`,
    "| `Authorization` | `Bearer ${RIIC_API_KEY}` |",
    "| `Idempotency-Key` | 可选（16–128 位防重放键，推荐用于付费工具） |",
    "| `RIIC-MCP` | 本地 `npx -y @riic/mcp`（stdio）或远程 `POST /mcp`（Streamable HTTP） |",
    "",
    "## 开放接口与积分计费说明",
    "",
    "| 工具接口 | 功能与作用 | 单次收费 | 单账号并发 / 频控 |",
    "|---|---|---|---|",
    ...toolRows,
  ].join("\n");
}

export function ApiDocsPage() {
  const locale = useLocale();
  const origin = useSyncExternalStore(subscribeOrigin, readOrigin, serverOrigin);
  const [access, setAccess] = useState<UserMcpApiKeysAccess | null>(null);
  const [loading, setLoading] = useState(true);
  const [activeDoc, setActiveDoc] = useState<DocPageId>(() => readInitialDocFromHash());
  const [quickLang, setQuickLang] = useState<"curl" | "python" | "nodejs">("curl");
  const [callScenario, setCallScenario] = useState<"free" | "paid">("free");
  const [mcpMode, setMcpMode] = useState<"stdio" | "http">("stdio");
  const [apiReqLang, setApiReqLang] = useState<"curl" | "python" | "nodejs" | "json">("curl");
  const [apiResTab, setApiResTab] = useState<"200" | "400" | "402">("200");
  const [mdCopied, setMdCopied] = useState(false);
  const mdTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    const controller = new AbortController();
    void readUserMcpApiKeysAccess(controller.signal)
      .then((next) => {
        if (!controller.signal.aborted) setAccess(next);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => {
      controller.abort();
      clearTimeout(mdTimer.current);
    };
  }, []);

  useEffect(() => {
    const onHashChange = () => {
      const next = readInitialDocFromHash();
      setActiveDoc(next);
      setApiResTab("200");
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  function selectDoc(next: DocPageId) {
    setActiveDoc(next);
    setApiResTab("200");
    if (typeof window !== "undefined") {
      window.history.replaceState(null, "", `#${next}`);
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  }

  async function handleCopyMarkdown() {
    try {
      await copyText(buildPageMarkdown(activeDoc, origin, access));
      setMdCopied(true);
      clearTimeout(mdTimer.current);
      mdTimer.current = setTimeout(() => setMdCopied(false), 2000);
    } catch {
      // Ignore clipboard failures.
    }
  }

  const liveToolsByName = useMemo(
    () => new Map((access?.tools ?? []).map((t) => [t.name, t])),
    [access],
  );

  const copyLabel = text.text(locale, "copy");
  const copiedLabel = text.text(locale, "copied");
  const requiredLabel = text.text(locale, "badgeRequired");
  const defaultLabel = text.text(locale, "badgeDefault");

  const docMetaMap = useMemo(() => {
    const map = new Map<DocPageId, { title: string; group: string; method?: "GET" | "POST" }>();
    map.set("quick-start", { title: text.text(locale, "navQuickStart"), group: text.text(locale, "groupQuickStart") });
    map.set("pricing", { title: text.text(locale, "navPricing"), group: text.text(locale, "groupQuickStart") });
    map.set("limits", { title: text.text(locale, "navLimits"), group: text.text(locale, "groupQuickStart") });
    map.set("errors", { title: text.text(locale, "navErrors"), group: text.text(locale, "groupQuickStart") });
    map.set("ep-account", {
      title: locale === "en" ? API_ENDPOINT_DOCS.account.titleEn : API_ENDPOINT_DOCS.account.titleZh,
      group: text.text(locale, "groupApiRef"),
      method: "GET",
    });
    map.set("ep-tools", {
      title: locale === "en" ? API_ENDPOINT_DOCS.tools.titleEn : API_ENDPOINT_DOCS.tools.titleZh,
      group: text.text(locale, "groupApiRef"),
      method: "GET",
    });
    for (const meta of MCP_TOOL_CATALOG) {
      map.set(`tool-${meta.name}`, {
        title: locale === "en" ? meta.titleEn : meta.titleZh,
        group: text.text(locale, "groupApiRef"),
        method: "POST",
      });
    }
    return map;
  }, [locale]);

  const currentIdx = ALL_DOC_IDS.indexOf(activeDoc);
  const prevDocId = currentIdx > 0 ? ALL_DOC_IDS[currentIdx - 1] : null;
  const nextDocId = currentIdx >= 0 && currentIdx < ALL_DOC_IDS.length - 1 ? ALL_DOC_IDS[currentIdx + 1] : null;
  const activeMeta = docMetaMap.get(activeDoc);

  const readonlyTools = MCP_TOOL_CATALOG.filter((m) => m.category === "readonly");
  const analysisTools = MCP_TOOL_CATALOG.filter((m) => m.category === "analysis");
  const computeTools = MCP_TOOL_CATALOG.filter((m) => m.category === "compute");

  const mcpStdioSample = JSON.stringify(
    {
      mcpServers: {
        riic: {
          command: "npx",
          args: ["-y", "@riic/mcp"],
          env: {
            RIIC_API_BASE_URL: origin,
            RIIC_API_KEY: "riic_api_YOUR_64_HEX_KEY",
          },
        },
      },
    },
    null,
    2,
  );

  const mcpHttpSample = JSON.stringify(
    {
      mcpServers: {
        riic: {
          url: "https://mcp.your-domain.com/mcp",
          headers: {
            Authorization: "Bearer riic_api_YOUR_64_HEX_KEY",
          },
        },
      },
    },
    null,
    2,
  );

  const quickCallCode = buildRequestSnippet({
    lang: quickLang,
    method: "POST",
    url: `${origin}/api/v1/tools/${callScenario === "free" ? "query_skills" : "solve_schedule"}/invoke`,
    body: callScenario === "free"
      ? API_TOOL_DOCS.query_skills.requestBody
      : API_TOOL_DOCS.solve_schedule.requestBody,
    includeIdempotency: callScenario === "paid",
    idempotencyHint: "solve_20270101_0001",
  });

  const successEnvelope = JSON.stringify(API_TOOL_DOCS.calculate_recruitment.responseExample, null, 2);
  const errorEnvelope = JSON.stringify(API_TOOL_DOCS.calculate_recruitment.error400Example, null, 2);
  const operboxSample = JSON.stringify(
    [{ id: "char_172_svrash", name: "银灰", elite: 2, level: 90, own: true, potential: 1, rarity: 6 }],
    null,
    2,
  );

  function renderMainContent() {
    if (activeDoc === "quick-start") {
      return (
        <div className="grid min-w-0 gap-5">
          <WorkbenchCard>
            <div className="space-y-4">
              <div>
                <h2 className="text-xl font-semibold tracking-tight">{text.text(locale, "navQuickStart")}</h2>
                <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{text.text(locale, "description")}</p>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[520px] border-collapse text-sm">
                  <thead>
                    <tr className="border-b text-left text-xs tracking-wider text-muted-foreground">
                      <th className="w-40 py-2.5 pr-4 font-semibold">{text.text(locale, "paramCol")}</th>
                      <th className="py-2.5 font-semibold">{text.text(locale, "valueCol")}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    <tr>
                      <td className="py-3 pr-4 font-mono text-xs font-medium">{text.text(locale, "paramBaseUrl")}</td>
                      <td className="py-3 font-mono text-xs">
                        <code className="rounded bg-muted px-1.5 py-0.5">{origin}</code>
                      </td>
                    </tr>
                    <tr>
                      <td className="py-3 pr-4 font-mono text-xs font-medium">{text.text(locale, "paramApiKey")}</td>
                      <td className="py-3 text-xs">
                        <Link to="/api-keys" className="font-medium text-primary underline underline-offset-4">
                          {text.text(locale, "applyApiKeyLink")}
                        </Link>
                        <span className="ml-1.5 text-muted-foreground">{text.text(locale, "paramApiKeyNote")}</span>
                      </td>
                    </tr>
                    <tr>
                      <td className="py-3 pr-4 font-mono text-xs font-medium">{text.text(locale, "paramAuth")}</td>
                      <td className="py-3 font-mono text-xs">
                        <code className="rounded bg-muted px-1.5 py-0.5">Bearer ${"{RIIC_API_KEY}"}</code>
                      </td>
                    </tr>
                    <tr>
                      <td className="py-3 pr-4 font-mono text-xs font-medium">{text.text(locale, "paramIdempotency")}</td>
                      <td className="py-3 text-xs text-muted-foreground">{text.text(locale, "paramIdempotencyVal")}</td>
                    </tr>
                    <tr>
                      <td className="py-3 pr-4 font-mono text-xs font-medium">{text.text(locale, "paramMcp")}</td>
                      <td className="py-3 text-xs text-muted-foreground">{text.text(locale, "paramMcpVal")}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <div className="flex items-start gap-2.5 rounded-lg border border-primary/25 bg-primary/5 px-3.5 py-3 text-xs leading-relaxed text-muted-foreground">
                <Info className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />
                <p>{text.text(locale, "quickStartNote")}</p>
              </div>
            </div>
          </WorkbenchCard>

          <WorkbenchCard>
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-base font-semibold">{text.text(locale, "sectionAgent")}</h2>
                <div className="inline-flex rounded-md border bg-background p-0.5">
                  <Button
                    type="button"
                    size="sm"
                    variant={mcpMode === "stdio" ? "default" : "ghost"}
                    className="h-7 px-3 text-xs"
                    onClick={() => setMcpMode("stdio")}
                  >
                    {text.text(locale, "mcpTabStdio")}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={mcpMode === "http" ? "default" : "ghost"}
                    className="h-7 px-3 text-xs"
                    onClick={() => setMcpMode("http")}
                  >
                    {text.text(locale, "mcpTabHttp")}
                  </Button>
                </div>
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">{text.text(locale, "sectionAgentBody")}</p>
              <CodeBlock
                code={mcpMode === "stdio" ? mcpStdioSample : mcpHttpSample}
                copyLabel={copyLabel}
                copiedLabel={copiedLabel}
              />
              {mcpMode === "http" && (
                <p className="text-xs leading-relaxed text-muted-foreground">{text.text(locale, "mcpHttpNote")}</p>
              )}
            </div>
          </WorkbenchCard>

          <WorkbenchCard>
            <div className="space-y-4">
              <div>
                <h2 className="text-base font-semibold">{text.text(locale, "sectionCallApi")}</h2>
                <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{text.text(locale, "sectionCallApiHint")}</p>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="inline-flex rounded-md border bg-background p-0.5">
                  {(["curl", "python", "nodejs"] as const).map((lang) => (
                    <Button
                      key={lang}
                      type="button"
                      size="sm"
                      variant={quickLang === lang ? "default" : "ghost"}
                      className="h-7 px-3 font-mono text-xs"
                      onClick={() => setQuickLang(lang)}
                    >
                      {lang}
                    </Button>
                  ))}
                </div>
                <div className="inline-flex rounded-md border bg-background p-0.5">
                  <Button
                    type="button"
                    size="sm"
                    variant={callScenario === "free" ? "default" : "ghost"}
                    className="h-7 px-2.5 text-xs"
                    onClick={() => setCallScenario("free")}
                  >
                    {text.text(locale, "callTabFree")}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={callScenario === "paid" ? "default" : "ghost"}
                    className="h-7 px-2.5 text-xs"
                    onClick={() => setCallScenario("paid")}
                  >
                    {text.text(locale, "callTabPaid")}
                  </Button>
                </div>
              </div>
              <CodeBlock code={quickCallCode} copyLabel={copyLabel} copiedLabel={copiedLabel} />
            </div>
          </WorkbenchCard>
        </div>
      );
    }

    if (activeDoc === "pricing") {
      return (
        <WorkbenchCard>
          <div className="space-y-5">
            <div>
              <h2 className="text-xl font-semibold tracking-tight">{text.text(locale, "sectionTools")}</h2>
              <p className="mt-2 text-xs leading-relaxed text-muted-foreground">{text.text(locale, "sectionToolsHint")}</p>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full min-w-[700px] border-collapse text-sm">
                <thead>
                  <tr className="border-b text-left text-xs text-muted-foreground">
                    <th className="py-2.5 pr-3 font-medium">{text.text(locale, "colTool")}</th>
                    <th className="py-2.5 pr-3 font-medium">{text.text(locale, "colPurpose")}</th>
                    <th className="py-2.5 pr-3 font-medium">{text.text(locale, "colFee")}</th>
                    <th className="py-2.5 pr-3 font-medium">{text.text(locale, "colLimits")}</th>
                    <th className="py-2.5 font-medium">{text.text(locale, "colDetail")}</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {(["account", "tools"] as const).map((epId) => {
                    const ep = API_ENDPOINT_DOCS[epId];
                    return (
                      <tr key={ep.id} className="hover:bg-muted/30">
                        <td className="py-2.5 pr-3 align-top">
                          <div className="flex items-center gap-1.5 font-medium">
                            <MethodBadge method="GET" compact />
                            <span>{locale === "en" ? ep.titleEn : ep.titleZh}</span>
                          </div>
                          <div className="mt-0.5 font-mono text-xs text-muted-foreground">{ep.path}</div>
                        </td>
                        <td className="py-2.5 pr-3 align-top text-xs leading-relaxed text-muted-foreground">
                          {locale === "en" ? ep.summaryEn : ep.summaryZh}
                        </td>
                        <td className="py-2.5 pr-3 align-top whitespace-nowrap font-medium tabular-nums">
                          {text.text(locale, "feeFree")}
                        </td>
                        <td className="py-2.5 pr-3 align-top whitespace-nowrap text-xs text-muted-foreground tabular-nums">
                          {text.text(locale, "limitFormat", { conc: 10, count: 60, window: 60 })}
                        </td>
                        <td className="py-2.5 align-top whitespace-nowrap text-xs">
                          <button
                            type="button"
                            onClick={() => selectDoc(`ep-${ep.id}`)}
                            className="font-medium text-primary underline-offset-4 hover:underline"
                          >
                            {text.text(locale, "viewDetail")}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                  {MCP_TOOL_CATALOG.map((meta) => {
                    const live = liveToolsByName.get(meta.name);
                    const spec = API_TOOL_DOCS[meta.name];
                    const points = live?.points ?? meta.defaultPoints;
                    const conc = live?.maxConcurrentPerUser ?? meta.defaultLimits.maxConcurrentPerUser;
                    const rateCount = live?.rateLimitCount ?? meta.defaultLimits.rateLimitCount;
                    const rateWindow = live?.rateLimitWindowSeconds ?? meta.defaultLimits.rateLimitWindowSeconds;
                    return (
                      <tr key={meta.name} className="hover:bg-muted/30">
                        <td className="py-2.5 pr-3 align-top">
                          <div className="flex items-center gap-1.5 font-medium">
                            <MethodBadge method="POST" compact />
                            <span>{locale === "en" ? meta.titleEn : meta.titleZh}</span>
                          </div>
                          <div className="mt-0.5 font-mono text-xs text-muted-foreground">{meta.name}</div>
                        </td>
                        <td className="py-2.5 pr-3 align-top text-xs leading-relaxed text-muted-foreground">
                          {locale === "en" ? spec.summaryEn : spec.summaryZh}
                        </td>
                        <td className="py-2.5 pr-3 align-top whitespace-nowrap font-medium tabular-nums">
                          {points === 0
                            ? text.text(locale, "feeFree")
                            : text.text(locale, "feePoints", { points })}
                        </td>
                        <td className="py-2.5 pr-3 align-top whitespace-nowrap text-xs text-muted-foreground tabular-nums">
                          {text.text(locale, "limitFormat", { conc, count: rateCount, window: rateWindow })}
                        </td>
                        <td className="py-2.5 align-top whitespace-nowrap text-xs">
                          <button
                            type="button"
                            onClick={() => selectDoc(`tool-${meta.name}`)}
                            className="font-medium text-primary underline-offset-4 hover:underline"
                          >
                            {text.text(locale, "viewDetail")}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="flex items-start gap-2.5 rounded-lg border border-primary/25 bg-primary/5 px-3.5 py-3 text-xs leading-relaxed text-muted-foreground">
              <Info className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />
              <p>{text.text(locale, "quickStartNote")}</p>
            </div>
          </div>
        </WorkbenchCard>
      );
    }

    if (activeDoc === "limits") {
      return (
        <div className="grid min-w-0 gap-5">
          <WorkbenchCard>
            <div className="space-y-4">
              <div>
                <h2 className="text-xl font-semibold tracking-tight">{text.text(locale, "navLimits")}</h2>
                <p className="mt-2 text-xs leading-relaxed text-muted-foreground">{text.text(locale, "sectionEndpointsHint")}</p>
              </div>
              <div className="grid gap-4 lg:grid-cols-2">
                <div className="min-w-0 space-y-1.5">
                  <p className="text-xs font-medium">{text.text(locale, "envelopeSuccess")}</p>
                  <CodeBlock code={successEnvelope} copyLabel={copyLabel} copiedLabel={copiedLabel} />
                </div>
                <div className="min-w-0 space-y-1.5">
                  <p className="text-xs font-medium">{text.text(locale, "envelopeError")}</p>
                  <CodeBlock code={errorEnvelope} copyLabel={copyLabel} copiedLabel={copiedLabel} />
                </div>
              </div>
            </div>
          </WorkbenchCard>

          <WorkbenchCard>
            <div className="space-y-3">
              <h3 className="text-base font-semibold">{text.text(locale, "operboxTitle")}</h3>
              <p className="text-xs leading-relaxed text-muted-foreground">{text.text(locale, "operboxHint")}</p>
              <CodeBlock code={operboxSample} copyLabel={copyLabel} copiedLabel={copiedLabel} />
            </div>
          </WorkbenchCard>
        </div>
      );
    }

    if (activeDoc === "errors") {
      return (
        <WorkbenchCard>
          <div className="space-y-4">
            <div>
              <h2 className="text-xl font-semibold tracking-tight">{text.text(locale, "sectionErrors")}</h2>
              <p className="mt-2 text-xs leading-relaxed text-muted-foreground">{text.text(locale, "quickStartNote")}</p>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[600px] border-collapse text-sm">
                <thead>
                  <tr className="border-b text-left text-xs text-muted-foreground">
                    <th className="py-2 pr-3 font-medium">{text.text(locale, "colHttp")}</th>
                    <th className="py-2 pr-3 font-medium">{text.text(locale, "colCode")}</th>
                    <th className="py-2 font-medium">{text.text(locale, "colMeaning")}</th>
                  </tr>
                </thead>
                <tbody className="divide-y text-xs">
                  {[
                    { http: "400", code: "AIC-REQ-1001 / AIC-BOX-1101", key: "err400" as const },
                    { http: "401", code: "AIC-AUTH-2008", key: "err401" as const },
                    { http: "402", code: "AIC-BILLING-4101", key: "err402" as const },
                    { http: "403", code: "AIC-AUTH-2009", key: "err403" as const },
                    { http: "404", code: "AIC-AUTH-2007 / AIC-DATA-8004", key: "err404" as const },
                    { http: "409", code: "AIC-PLAN-3005", key: "err409" as const },
                    { http: "413", code: "AIC-REQ-1002", key: "err413" as const },
                    { http: "429", code: "AIC-RATE-6001 / AIC-PLAN-3002 / 3006", key: "err429" as const },
                    { http: "500 / 502 / 504", code: "AIC-SYS-5000 / AIC-PLAN-3004 / 3003", key: "err5xx" as const },
                  ].map((row) => (
                    <tr key={row.http}>
                      <td className="py-2.5 pr-3 font-mono font-medium whitespace-nowrap">{row.http}</td>
                      <td className="py-2.5 pr-3 font-mono text-muted-foreground whitespace-nowrap">{row.code}</td>
                      <td className="py-2.5 leading-relaxed text-muted-foreground">{text.text(locale, row.key)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </WorkbenchCard>
      );
    }

    // OpenAPI 2-column split layout for GET endpoints & all 11 POST tools
    if (activeDoc === "ep-account" || activeDoc === "ep-tools") {
      const ep = API_ENDPOINT_DOCS[activeDoc === "ep-account" ? "account" : "tools"];
      const fullUrl = `${origin}${ep.path}`;
      const reqCode = buildRequestSnippet({ lang: apiReqLang, method: "GET", url: fullUrl });
      const resCode = JSON.stringify(ep.responseExample, null, 2);

      return (
        <div className="grid min-w-0 gap-5 2xl:grid-cols-[minmax(0,1fr)_minmax(0,460px)] 2xl:items-start">
          <WorkbenchCard className="space-y-5">
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <MethodBadge method="GET" />
                <h2 className="text-xl font-semibold tracking-tight">
                  {locale === "en" ? ep.titleEn : ep.titleZh}
                </h2>
                <span className="rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-300">
                  {text.text(locale, "feeFree")}
                </span>
              </div>
              <div className="overflow-x-auto rounded-lg border bg-muted/40 px-3 py-2 font-mono text-xs text-foreground">
                GET {fullUrl}
              </div>
              <p className="text-sm leading-relaxed text-muted-foreground">
                {locale === "en" ? ep.purposeEn : ep.purposeZh}
              </p>
            </div>

            <div className="space-y-2">
              <h3 className="text-sm font-semibold">{text.text(locale, "headersTitle")}</h3>
              <FieldSpecList
                fields={[
                  {
                    name: "Authorization",
                    type: "string",
                    required: true,
                    descriptionZh: "Bearer API Key，格式为 Bearer riic_api_...",
                    descriptionEn: "Bearer API key in the format Bearer riic_api_...",
                  },
                ]}
                locale={locale}
                requiredLabel={requiredLabel}
                defaultLabel={defaultLabel}
              />
            </div>

            <div className="space-y-2">
              <h3 className="text-sm font-semibold">{text.text(locale, "responseFieldsTitle")}</h3>
              <FieldSpecList
                fields={ep.responseFields}
                locale={locale}
                requiredLabel={requiredLabel}
                defaultLabel={defaultLabel}
              />
            </div>
          </WorkbenchCard>

          <div className="grid min-w-0 gap-4 2xl:sticky 2xl:top-6">
            <WorkbenchCard className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold">{text.text(locale, "requestExample")}</h3>
                <div className="inline-flex rounded-md border bg-background p-0.5">
                  {(["curl", "python", "nodejs"] as const).map((lang) => (
                    <Button
                      key={lang}
                      type="button"
                      size="sm"
                      variant={(apiReqLang === "json" ? "curl" : apiReqLang) === lang ? "default" : "ghost"}
                      className="h-6 px-2 font-mono text-[11px]"
                      onClick={() => setApiReqLang(lang)}
                    >
                      {lang}
                    </Button>
                  ))}
                </div>
              </div>
              <CodeBlock code={reqCode} copyLabel={copyLabel} copiedLabel={copiedLabel} />
            </WorkbenchCard>

            <WorkbenchCard className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold">{text.text(locale, "responseExample")}</h3>
                <span className="rounded bg-emerald-500/15 px-2 py-0.5 font-mono text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                  200 OK
                </span>
              </div>
              <CodeBlock code={resCode} copyLabel={copyLabel} copiedLabel={copiedLabel} maxHeightClass="max-h-[460px]" />
            </WorkbenchCard>
          </div>
        </div>
      );
    }

    // Tool API Reference page
    const toolName = activeDoc.slice("tool-".length) as McpToolName;
    const meta = MCP_TOOL_CATALOG.find((item) => item.name === toolName) ?? MCP_TOOL_CATALOG[0];
    const spec = API_TOOL_DOCS[meta.name];
    const live = liveToolsByName.get(meta.name);
    const points = live?.points ?? meta.defaultPoints;
    const conc = live?.maxConcurrentPerUser ?? meta.defaultLimits.maxConcurrentPerUser;
    const rateCount = live?.rateLimitCount ?? meta.defaultLimits.rateLimitCount;
    const rateWindow = live?.rateLimitWindowSeconds ?? meta.defaultLimits.rateLimitWindowSeconds;
    const fullUrl = `${origin}/api/v1/tools/${meta.name}/invoke`;
    const isPaid = points > 0;

    const reqCode = buildRequestSnippet({
      lang: apiReqLang,
      method: "POST",
      url: fullUrl,
      body: spec.requestBody,
      includeIdempotency: isPaid,
      idempotencyHint: `req_${meta.name}_20270101_01`,
    });

    const activeResponseTab = !isPaid && apiResTab === "402" ? "200" : apiResTab;
    const resCode = JSON.stringify(
      activeResponseTab === "200"
        ? spec.responseExample
        : activeResponseTab === "402"
          ? PAID_ERROR_402_EXAMPLE
          : spec.error400Example,
      null,
      2,
    );

    const headerFields: ApiFieldSpec[] = [
      {
        name: "Authorization",
        type: "string",
        required: true,
        descriptionZh: "Bearer API Key，格式为 Bearer riic_api_...",
        descriptionEn: "Bearer API key in the format Bearer riic_api_...",
      },
      {
        name: "Content-Type",
        type: "string",
        required: true,
        defaultValue: "application/json",
        descriptionZh: "请求体格式，固定为 application/json",
        descriptionEn: "Must be application/json",
      },
      ...(isPaid
        ? [{
            name: "Idempotency-Key",
            type: "string",
            descriptionZh: "推荐填写（16–128 位字母/数字/_/-/:），防止网络超时重试造成重复扣费",
            descriptionEn: "Recommended (16–128 chars) to prevent duplicate billing on retries",
          }]
        : []),
    ];

    return (
      <div className="grid min-w-0 gap-5 2xl:grid-cols-[minmax(0,1fr)_minmax(0,460px)] 2xl:items-start">
        <WorkbenchCard className="space-y-5">
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <MethodBadge method="POST" />
                <h2 className="text-xl font-semibold tracking-tight">
                  {locale === "en" ? meta.titleEn : meta.titleZh}
                </h2>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-xs tabular-nums">
                <span
                  className={
                    points === 0
                      ? "rounded-full bg-emerald-500/15 px-2.5 py-0.5 font-medium text-emerald-700 dark:text-emerald-300"
                      : "rounded-full bg-amber-500/15 px-2.5 py-0.5 font-medium text-amber-700 dark:text-amber-300"
                  }
                >
                  {points === 0 ? text.text(locale, "feeFree") : text.text(locale, "feePoints", { points })}
                </span>
                <span className="rounded-full border px-2.5 py-0.5 text-muted-foreground">
                  {text.text(locale, "limitFormat", { conc, count: rateCount, window: rateWindow })}
                </span>
              </div>
            </div>
            <div className="overflow-x-auto rounded-lg border bg-muted/40 px-3 py-2 font-mono text-xs text-foreground">
              POST {fullUrl}
            </div>
            <p className="text-sm leading-relaxed text-muted-foreground">
              {locale === "en" ? spec.purposeEn : spec.purposeZh}
            </p>
          </div>

          <div className="space-y-2">
            <h3 className="text-sm font-semibold">{text.text(locale, "headersTitle")}</h3>
            <FieldSpecList
              fields={headerFields}
              locale={locale}
              requiredLabel={requiredLabel}
              defaultLabel={defaultLabel}
            />
          </div>

          <div className="space-y-2">
            <h3 className="text-sm font-semibold">{text.text(locale, "requestBodyTitle")}</h3>
            <FieldSpecList
              fields={spec.fields}
              locale={locale}
              requiredLabel={requiredLabel}
              defaultLabel={defaultLabel}
            />
          </div>

          <div className="space-y-2">
            <h3 className="text-sm font-semibold">{text.text(locale, "responseFieldsTitle")}</h3>
            <FieldSpecList
              fields={spec.responseFields}
              locale={locale}
              requiredLabel={requiredLabel}
              defaultLabel={defaultLabel}
            />
          </div>
        </WorkbenchCard>

        <div className="grid min-w-0 gap-4 2xl:sticky 2xl:top-6">
          <WorkbenchCard className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">{text.text(locale, "requestExample")}</h3>
              <div className="inline-flex rounded-md border bg-background p-0.5">
                {(["curl", "python", "nodejs", "json"] as const).map((lang) => (
                  <Button
                    key={lang}
                    type="button"
                    size="sm"
                    variant={apiReqLang === lang ? "default" : "ghost"}
                    className="h-6 px-2 font-mono text-[11px]"
                    onClick={() => setApiReqLang(lang)}
                  >
                    {lang}
                  </Button>
                ))}
              </div>
            </div>
            <CodeBlock code={reqCode} copyLabel={copyLabel} copiedLabel={copiedLabel} maxHeightClass="max-h-[380px]" />
          </WorkbenchCard>

          <WorkbenchCard className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">{text.text(locale, "responseExample")}</h3>
              <div className="inline-flex rounded-md border bg-background p-0.5">
                {(["200", "400", ...(isPaid ? (["402"] as const) : [])] as const).map((statusKey) => (
                  <Button
                    key={statusKey}
                    type="button"
                    size="sm"
                    variant={activeResponseTab === statusKey ? "default" : "ghost"}
                    className="h-6 px-2 font-mono text-[11px]"
                    onClick={() => setApiResTab(statusKey)}
                  >
                    {statusKey}
                  </Button>
                ))}
              </div>
            </div>
            <CodeBlock code={resCode} copyLabel={copyLabel} copiedLabel={copiedLabel} maxHeightClass="max-h-[420px]" />
          </WorkbenchCard>
        </div>
      </div>
    );
  }

  return (
    <section
      className={`${billing.page} grid min-w-0 w-full content-start gap-4 pt-2 pb-10 md:gap-5 md:pt-5`}
      data-api-docs-page
    >
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <WorkbenchPageHeading page="api-keys" accentColor="var(--billing-highlight)">
            {text.text(locale, "title")}
          </WorkbenchPageHeading>
          <p className="mt-1.5 text-xs text-muted-foreground">
            {activeMeta ? `${activeMeta.group} / ${activeMeta.title}` : ""}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {(!access || access.visible) && (
            <Button type="button" variant="outline" size="sm" onClick={() => void handleCopyMarkdown()}>
              {mdCopied ? <Check className="mr-1.5 size-3.5" /> : <FileText className="mr-1.5 size-3.5" />}
              {text.text(locale, mdCopied ? "markdownCopied" : "copyMarkdown")}
            </Button>
          )}
          <SetupActionButton
            nativeButton={false}
            variant="outline"
            className="!min-w-0"
            render={<Link to="/api-keys/usage" />}
          >
            <BarChart3 className="size-3.5" aria-hidden="true" />
            {text.text(locale, "usageLink")}
          </SetupActionButton>
          <SetupActionButton
            nativeButton={false}
            variant="outline"
            className="!min-w-0"
            render={<Link to="/api-keys" />}
          >
            <ArrowLeft className="size-3.5" aria-hidden="true" />
            {text.text(locale, "backToKeys")}
          </SetupActionButton>
        </div>
      </header>

      {loading ? (
        <p role="status" className="py-8 text-center text-sm text-muted-foreground">
          {text.text(locale, "loading")}
        </p>
      ) : access && access.accessMode === "disabled" ? (
        <WorkbenchCard data-api-docs-disabled>
          <h2 className="text-sm font-semibold">{text.text(locale, "disabledTitle")}</h2>
          <p className={`${billing.caption} mt-2`}>{text.text(locale, "disabledDescription")}</p>
        </WorkbenchCard>
      ) : access && !access.visible ? (
        <WorkbenchCard data-api-docs-restricted>
          <h2 className="text-sm font-semibold">{text.text(locale, "adminOnlyTitle")}</h2>
          <p className={`${billing.caption} mt-2`}>{text.text(locale, "adminOnlyDescription")}</p>
        </WorkbenchCard>
      ) : (
        <div className="grid min-w-0 gap-5 lg:grid-cols-[248px_minmax(0,1fr)] lg:items-start">
          {/* Mobile compact doc switcher */}
          <div className="lg:hidden">
            <select
              aria-label={text.text(locale, "sidebarAriaLabel")}
              className="h-10 w-full rounded-lg border bg-card px-3 text-sm font-medium"
              value={activeDoc}
              onChange={(event) => selectDoc(event.target.value as DocPageId)}
            >
              <optgroup label={text.text(locale, "groupQuickStart")}>
                {GUIDE_DOC_IDS.map((id) => (
                  <option key={id} value={id}>{docMetaMap.get(id)?.title}</option>
                ))}
              </optgroup>
              <optgroup label={text.text(locale, "groupApiRef")}>
                {ENDPOINT_DOC_IDS.map((id) => (
                  <option key={id} value={id}>[GET] {docMetaMap.get(id)?.title}</option>
                ))}
                {MCP_TOOL_CATALOG.map((meta) => (
                  <option key={meta.name} value={`tool-${meta.name}`}>
                    [POST] {locale === "en" ? meta.titleEn : meta.titleZh} ({meta.name})
                  </option>
                ))}
              </optgroup>
            </select>
          </div>

          {/* Desktop left docs sidebar (DeepSeek / Docusaurus style) */}
          <aside
            className="sticky top-6 hidden max-h-[calc(100dvh-5rem)] overflow-y-auto rounded-xl border bg-card p-3 lg:block"
            aria-label={text.text(locale, "sidebarAriaLabel")}
          >
            <nav className="space-y-4 text-xs">
              <div className="space-y-1">
                <p className="px-2 py-1 text-[11px] font-semibold tracking-wide text-muted-foreground">
                  {text.text(locale, "groupQuickStart")}
                </p>
                {GUIDE_DOC_IDS.map((id) => {
                  const active = activeDoc === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      onClick={() => selectDoc(id)}
                      className={`flex w-full items-center rounded-lg px-2.5 py-2 text-left font-medium transition-colors ${
                        active
                          ? "bg-primary/10 text-primary"
                          : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                      }`}
                    >
                      {docMetaMap.get(id)?.title}
                    </button>
                  );
                })}
              </div>

              <div className="space-y-1 border-t pt-3">
                <p className="px-2 py-1 text-[11px] font-semibold tracking-wide text-muted-foreground">
                  {text.text(locale, "groupApiRef")}
                </p>
                {ENDPOINT_DOC_IDS.map((id) => {
                  const active = activeDoc === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      onClick={() => selectDoc(id)}
                      className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors ${
                        active
                          ? "bg-primary/10 font-medium text-primary"
                          : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                      }`}
                    >
                      <MethodBadge method="GET" compact />
                      <span className="truncate">{docMetaMap.get(id)?.title}</span>
                    </button>
                  );
                })}

                {(
                  [
                    { labelKey: "catReadonly" as const, items: readonlyTools },
                    { labelKey: "catAnalysis" as const, items: analysisTools },
                    { labelKey: "catCompute" as const, items: computeTools },
                  ] as const
                ).map((group) => (
                  <div key={group.labelKey} className="pt-2">
                    <p className="px-2 py-1 text-[10px] font-semibold tracking-wide text-muted-foreground/80">
                      {text.text(locale, group.labelKey)}
                    </p>
                    <div className="space-y-0.5">
                      {group.items.map((meta) => {
                        const id: ToolDocId = `tool-${meta.name}`;
                        const active = activeDoc === id;
                        return (
                          <button
                            key={id}
                            type="button"
                            onClick={() => selectDoc(id)}
                            className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors ${
                              active
                                ? "bg-primary/10 font-medium text-primary"
                                : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                            }`}
                          >
                            <MethodBadge method="POST" compact />
                            <span className="truncate">{locale === "en" ? meta.titleEn : meta.titleZh}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            </nav>
          </aside>

          {/* Main docs canvas + DeepSeek-style Prev / Next pagination */}
          <div className="grid min-w-0 gap-5">
            {renderMainContent()}

            <div className="grid gap-3 pt-1 sm:grid-cols-2">
              {prevDocId ? (
                <button
                  type="button"
                  onClick={() => selectDoc(prevDocId)}
                  className="flex flex-col items-start gap-1 rounded-xl border bg-card px-4 py-3 text-left transition-colors hover:border-primary/40 hover:bg-muted/40"
                >
                  <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                    <ChevronLeft className="size-3.5" aria-hidden="true" />
                    {text.text(locale, "prevPage")}
                  </span>
                  <span className="text-sm font-medium text-foreground">
                    {docMetaMap.get(prevDocId)?.title}
                  </span>
                </button>
              ) : (
                <div />
              )}

              {nextDocId ? (
                <button
                  type="button"
                  onClick={() => selectDoc(nextDocId)}
                  className="flex flex-col items-end gap-1 rounded-xl border bg-card px-4 py-3 text-right transition-colors hover:border-primary/40 hover:bg-muted/40"
                >
                  <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                    {text.text(locale, "nextPage")}
                    <ChevronRight className="size-3.5" aria-hidden="true" />
                  </span>
                  <span className="text-sm font-medium text-foreground">
                    {docMetaMap.get(nextDocId)?.title}
                  </span>
                </button>
              ) : (
                <div />
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
