"use client";

import * as React from "react";
import { toast } from "sonner";
import { RefreshCw, Trash2, Cpu, Activity, AlertCircle, Hash } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from "@/components/ui/card";

interface UsageEvent {
  ts: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  latencyMs: number;
  status: number;
  stream: boolean;
  ok: boolean;
}

interface UsageSummary {
  totals: {
    requests: number;
    errors: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  byModel: Array<{
    model: string;
    requests: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  }>;
  recent: UsageEvent[];
}

interface UsagePanelProps {
  basePath: string;
  doFetch: (url: string, init?: RequestInit) => Promise<Response>;
}

function fmt(n: number): string {
  return n.toLocaleString();
}

function Stat({
  label,
  value,
  icon,
  tone,
}: {
  label: string;
  value: string;
  icon: React.ReactNode;
  tone?: "default" | "danger";
}) {
  return (
    <div className="rounded-lg border bg-muted/30 px-3 py-2.5">
      <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wide text-muted-foreground font-medium">
        {icon}
        {label}
      </div>
      <div
        className={cn(
          "mt-1 text-xl font-semibold tabular-nums",
          tone === "danger" && "text-red-500",
        )}
      >
        {value}
      </div>
    </div>
  );
}

export function UsagePanel({ basePath, doFetch }: UsagePanelProps) {
  const [data, setData] = React.useState<UsageSummary | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [auto, setAuto] = React.useState(true);

  const fetchUsage = React.useCallback(async () => {
    try {
      const res = await doFetch(`${basePath}/admin/gateway/usage`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setData((await res.json()) as UsageSummary);
    } catch (err) {
      // Quietly ignore on auto-refresh; surface only the first manual failure.
      if (!data) toast.error(err instanceof Error ? err.message : "Failed to load usage");
    } finally {
      setLoading(false);
    }
  }, [basePath, doFetch, data]);

  React.useEffect(() => {
    void fetchUsage();
  }, [fetchUsage]);

  React.useEffect(() => {
    if (!auto) return;
    const id = setInterval(() => void fetchUsage(), 4000);
    return () => clearInterval(id);
  }, [auto, fetchUsage]);

  const reset = async () => {
    if (typeof window !== "undefined" && !window.confirm("Clear all recorded usage?")) return;
    try {
      await doFetch(`${basePath}/admin/gateway/usage`, { method: "DELETE" });
      toast.success("Usage cleared.");
      void fetchUsage();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to clear usage");
    }
  };

  const t = data?.totals;

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <button
            type="button"
            role="switch"
            aria-checked={auto}
            onClick={() => setAuto((x) => !x)}
            className={cn(
              "relative inline-flex h-5 w-9 items-center rounded-full transition-colors",
              auto ? "bg-primary" : "bg-input",
            )}
          >
            <span
              className={cn(
                "inline-block h-3.5 w-3.5 rounded-full bg-white shadow-sm transition-transform",
                auto ? "translate-x-4" : "translate-x-1",
              )}
            />
          </button>
          <span className="text-xs text-muted-foreground">
            Auto-refresh {auto ? "on" : "off"}
          </span>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" className="gap-1.5" onClick={() => void fetchUsage()}>
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
            Refresh
          </Button>
          <Button variant="outline" size="sm" className="gap-1.5" onClick={() => void reset()}>
            <Trash2 className="size-3.5" />
            Clear
          </Button>
        </div>
      </div>

      {/* Totals */}
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-5">
        <Stat label="Requests" value={fmt(t?.requests ?? 0)} icon={<Activity className="size-3" />} />
        <Stat
          label="Errors"
          value={fmt(t?.errors ?? 0)}
          icon={<AlertCircle className="size-3" />}
          tone={t && t.errors > 0 ? "danger" : "default"}
        />
        <Stat label="Prompt tokens" value={fmt(t?.promptTokens ?? 0)} icon={<Hash className="size-3" />} />
        <Stat label="Output tokens" value={fmt(t?.completionTokens ?? 0)} icon={<Hash className="size-3" />} />
        <Stat label="Total tokens" value={fmt(t?.totalTokens ?? 0)} icon={<Cpu className="size-3" />} />
      </div>

      {/* By model */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2">
            <Cpu className="size-4 text-muted-foreground" />
            By model
          </CardTitle>
          <CardDescription>Token consumption grouped by the model that served each request.</CardDescription>
        </CardHeader>
        <CardContent>
          {data && data.byModel.length > 0 ? (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-muted-foreground text-left">
                    <th className="pb-2 font-medium">Model</th>
                    <th className="pb-2 font-medium text-right">Requests</th>
                    <th className="pb-2 font-medium text-right">Prompt</th>
                    <th className="pb-2 font-medium text-right">Output</th>
                    <th className="pb-2 font-medium text-right">Total</th>
                  </tr>
                </thead>
                <tbody className="font-mono">
                  {data.byModel.map((m) => (
                    <tr key={m.model} className="border-t">
                      <td className="py-1.5">{m.model}</td>
                      <td className="py-1.5 text-right tabular-nums">{fmt(m.requests)}</td>
                      <td className="py-1.5 text-right tabular-nums">{fmt(m.promptTokens)}</td>
                      <td className="py-1.5 text-right tabular-nums">{fmt(m.completionTokens)}</td>
                      <td className="py-1.5 text-right tabular-nums font-semibold">{fmt(m.totalTokens)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">No requests recorded yet. Send a request through the proxy to see consumption here.</p>
          )}
        </CardContent>
      </Card>

      {/* Recent requests */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2">
            <Activity className="size-4 text-muted-foreground" />
            Recent requests
          </CardTitle>
          <CardDescription>The most recent calls through the proxy, newest first.</CardDescription>
        </CardHeader>
        <CardContent>
          {data && data.recent.length > 0 ? (
            <div className="space-y-1 max-h-96 overflow-auto">
              {data.recent.map((e, i) => (
                <div
                  key={`${e.ts}-${i}`}
                  className="flex items-center gap-2 text-[11px] font-mono rounded-md border bg-muted/20 px-2 py-1.5 flex-wrap"
                >
                  <span
                    className={cn(
                      "px-1.5 py-0.5 rounded text-[10px]",
                      e.ok
                        ? "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400"
                        : "bg-red-100 text-red-600 dark:bg-red-900/30 dark:text-red-400",
                    )}
                  >
                    {e.status}
                  </span>
                  <span className="text-foreground">{e.model}</span>
                  {e.stream && (
                    <span className="text-[9px] px-1 py-0.5 rounded bg-sky-500/10 text-sky-600 dark:text-sky-400">
                      stream
                    </span>
                  )}
                  <span className="text-muted-foreground">
                    {fmt(e.promptTokens)} in / {fmt(e.completionTokens)} out
                  </span>
                  <span className="ml-auto text-muted-foreground">{e.latencyMs}ms</span>
                  <span className="text-muted-foreground">
                    {new Date(e.ts).toLocaleTimeString()}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">No requests yet.</p>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
