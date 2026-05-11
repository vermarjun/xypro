import { ProxyAdmin } from "@/components/proxy-admin";
import { Toaster } from "@/components/ui/sonner";

export default function App() {
  return (
    <div className="min-h-screen bg-background text-foreground">
      <Toaster position="top-right" />
      <div className="mx-auto max-w-4xl px-4 py-8 sm:px-6 sm:py-10">
        <header className="mb-8 space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight">Xypro</h1>
          <p className="text-sm text-muted-foreground">
            Your ChatGPT Codex, speaking fluent OpenAI on localhost. Point your app at{" "}
            <code className="font-mono">/v1</code>, then connect, watch, and tune it here.
          </p>
        </header>

        {/* basePath is relative — Vite proxies /api to the backend in dev, and the
            backend serves this build same-origin in production. */}
        <ProxyAdmin basePath="/api/proxy" />
      </div>
    </div>
  );
}
