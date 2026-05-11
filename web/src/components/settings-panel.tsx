"use client";

import * as React from "react";
import { toast } from "sonner";
import { RefreshCw, Save, SlidersHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

// Verified against the live Codex backend: these are the only accepted values.
const EFFORTS = ["none", "low", "medium", "high", "xhigh"] as const;
const SUMMARIES = ["auto", "concise", "detailed"] as const;

interface ProxyConfig {
  defaultReasoningEffort: (typeof EFFORTS)[number];
  reasoningSummary: (typeof SUMMARIES)[number];
  defaultModel: string;
}

interface SettingsPanelProps {
  basePath: string;
  doFetch: (url: string, init?: RequestInit) => Promise<Response>;
}

export function SettingsPanel({ basePath, doFetch }: SettingsPanelProps) {
  const [cfg, setCfg] = React.useState<ProxyConfig | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [saving, setSaving] = React.useState(false);

  const load = React.useCallback(async () => {
    setLoading(true);
    try {
      const res = await doFetch(`${basePath}/admin/gateway/config`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setCfg((await res.json()) as ProxyConfig);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load config");
    } finally {
      setLoading(false);
    }
  }, [basePath, doFetch]);

  React.useEffect(() => {
    void load();
  }, [load]);

  const save = async () => {
    if (!cfg) return;
    setSaving(true);
    try {
      const res = await doFetch(`${basePath}/admin/gateway/config`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(cfg),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setCfg((await res.json()) as ProxyConfig);
      toast.success("Proxy parameters saved.");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save config");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base flex items-center gap-2">
          <SlidersHorizontal className="size-4 text-muted-foreground" />
          Proxy parameters
        </CardTitle>
        <CardDescription>
          Defaults applied when a request doesn&apos;t specify its own values. These map directly
          onto the Codex Responses API (<span className="font-mono">reasoning.effort</span>,{" "}
          <span className="font-mono">reasoning.summary</span>). Values are the ones the live
          backend accepts.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {loading || !cfg ? (
          <div className="h-32 rounded-lg bg-muted/40 animate-pulse" />
        ) : (
          <>
            <div className="grid gap-4 sm:grid-cols-3">
              <div className="space-y-1.5">
                <Label className="text-xs">Default reasoning effort</Label>
                <Select
                  value={cfg.defaultReasoningEffort}
                  onValueChange={(v) =>
                    setCfg({ ...cfg, defaultReasoningEffort: v as ProxyConfig["defaultReasoningEffort"] })
                  }
                >
                  <SelectTrigger className="h-8 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {EFFORTS.map((v) => (
                      <SelectItem key={v} value={v} className="text-xs">
                        {v}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-[10px] text-muted-foreground">
                  When a request omits <span className="font-mono">reasoning_effort</span>.{" "}
                  <span className="font-mono">none</span> = no thinking, <span className="font-mono">xhigh</span> = max.
                </p>
              </div>

              <div className="space-y-1.5">
                <Label className="text-xs">Reasoning summary</Label>
                <Select
                  value={cfg.reasoningSummary}
                  onValueChange={(v) =>
                    setCfg({ ...cfg, reasoningSummary: v as ProxyConfig["reasoningSummary"] })
                  }
                >
                  <SelectTrigger className="h-8 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {SUMMARIES.map((v) => (
                      <SelectItem key={v} value={v} className="text-xs">
                        {v}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-[10px] text-muted-foreground">
                  Controls the streamed reasoning summary. Codex CLI uses{" "}
                  <span className="font-mono">auto</span>.
                </p>
              </div>

              <div className="space-y-1.5">
                <Label className="text-xs">Default model</Label>
                <Input
                  className="h-8 text-xs font-mono"
                  value={cfg.defaultModel}
                  onChange={(e) => setCfg({ ...cfg, defaultModel: e.target.value })}
                />
                <p className="text-[10px] text-muted-foreground">
                  When a request omits <span className="font-mono">model</span>.
                </p>
              </div>
            </div>

            <p className="text-[10px] text-muted-foreground">
              Note: the Codex ChatGPT-account backend rejects{" "}
              <span className="font-mono">max_output_tokens</span>, so output-token caps aren&apos;t
              available — incoming <span className="font-mono">max_tokens</span> is ignored rather
              than forwarded.
            </p>

            <div className="flex items-center gap-2">
              <Button size="sm" className="gap-1.5" onClick={() => void save()} disabled={saving}>
                {saving ? <RefreshCw className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
                Save parameters
              </Button>
              <Button variant="outline" size="sm" className="gap-1.5" onClick={() => void load()}>
                <RefreshCw className="size-3.5" />
                Reload
              </Button>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
