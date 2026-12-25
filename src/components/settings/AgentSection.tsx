import { useCallback, useEffect, useState } from "react";
import { Bot, Loader2, Pencil, Plus, RefreshCw, ScanSearch, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { useT } from "@/i18n";
import {
  api,
  errorMessage,
  type AgentDiscoveredProvider,
  type AgentProviderKind,
  type AgentStateView,
} from "@/lib/tauri";
import { useUi } from "@/store/ui";
import { useAgent } from "@/store/agent";

const DEFAULT_BASE: Record<AgentProviderKind, string> = {
  openai_compatible: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com/v1",
  gemini: "https://generativelanguage.googleapis.com/v1beta",
};

export function AgentSection() {
  const t = useT();
  const enabled = useUi((s) => s.features.agent);
  const setFeature = useUi((s) => s.setFeature);
  const notify = useUi((s) => s.notify);
  const view = useAgent((s) => s.view);
  const [found, setFound] = useState<AgentDiscoveredProvider[]>([]);
  const [scanning, setScanning] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [originalEndpoint, setOriginalEndpoint] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [kind, setKind] = useState<AgentProviderKind>("openai_compatible");
  const [baseUrl, setBaseUrl] = useState(DEFAULT_BASE.openai_compatible);
  const [apiKey, setApiKey] = useState("");
  const [model, setModel] = useState("");
  const [insecure, setInsecure] = useState(false);

  const scan = useCallback(async () => {
    setScanning(true);
    setError(null);
    try {
      const [items] = await Promise.all([api.agentScanProviders(), useAgent.getState().loadView()]);
      const local = useAgent.getState().view?.providers.filter((p) => p.kind === "local_cli");
      setFound(items.filter((item) =>
        item.source !== "cli_setup" ||
        !local?.some((p) => p.id === item.candidateId.replace("cli:", "local:")),
      ));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setScanning(false);
    }
  }, []);

  useEffect(() => {
    if (enabled) void scan();
    else setFound([]);
  }, [enabled, scan]);

  const run = async (key: string, action: () => Promise<AgentStateView>): Promise<boolean> => {
    setBusy(key);
    setError(null);
    try {
      useAgent.setState({ view: await action() });
      return true;
    } catch (err) {
      setError(errorMessage(err));
      notify(errorMessage(err), { tone: "error", timeout: 7000 });
      return false;
    } finally {
      setBusy(null);
    }
  };

  const setEnabled = async (value: boolean) => {
    if (!value) {
      try {
        await api.agentStop();
      } catch {
        /* stopping an idle run is harmless */
      }
    }
    setFeature("agent", value);
    if (value) void useAgent.getState().loadView();
  };


  const openNew = (item?: AgentDiscoveredProvider) => {
    setEditId(null);
    setOriginalEndpoint(null);
    setName(item?.name ?? "");
    setKind(item?.kind ?? "openai_compatible");
    setBaseUrl(item?.baseUrl ?? DEFAULT_BASE.openai_compatible);
    setApiKey("");
    setModel(item?.models[0] ?? "");
    setInsecure(false);
    setShowForm(true);
  };

  const editProvider = (provider: NonNullable<AgentStateView["providers"]>[number]) => {
    if (provider.kind === "local_cli") return;
    setEditId(provider.id);
    setOriginalEndpoint(`${provider.kind}|${provider.baseUrl}`);
    setName(provider.name);
    setKind(provider.kind);
    setBaseUrl(provider.baseUrl);
    setApiKey("");
    setModel(provider.defaultModel ?? "");
    setInsecure(provider.insecureHttp);
    setShowForm(true);
  };
  const endpoint = `${kind}|${baseUrl.trim().replace(/\/+$/, "")}`;
  const endpointChanged = !!editId && originalEndpoint !== endpoint;

  const saveCustom = async () => {
    const saved = await run("save", async () =>
      api.agentSaveProvider({
        id: editId,
        name,
        kind,
        baseUrl,
        apiKey: apiKey.trim() || null,
        defaultModel: model.trim() || null,
        insecureHttp: insecure,
      }),
    );
    if (!saved) return;
    setShowForm(false);
    setEditId(null);
    setOriginalEndpoint(null);
    setName("");
    setApiKey("");
    setModel("");
    setInsecure(false);
  };

  return (
    <div className="max-w-[570px]">
      <div className="flex items-center gap-3 rounded-lg border border-border/70 p-3">
        <Button
          size="none"
          className="-m-2 size-9 shrink-0 cursor-pointer text-brand"
          disabled={!enabled}
          aria-label={t("Open Agent")}
          title={t("Open Agent")}
          onClick={() => {
            const ui = useUi.getState();
            ui.setSettingsOpen(false);
            ui.setFocusMode(false);
            ui.setAgentOpen(true);
          }}
        >
          <Bot aria-hidden="true" className="size-5" />
        </Button>
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium">{t("Agent")}</div>
          <p className="mt-0.5 text-[11.5px] leading-relaxed text-muted-foreground">
            {t("Show the Agent workspace panel. Turning it off keeps your providers and local chat history.")}
          </p>
        </div>
        <Switch checked={enabled} onChange={(value) => void setEnabled(value)} label={t("Agent")} />
      </div>

      {!enabled ? (
        <div className="mt-4 text-[12px] text-muted-foreground">
          {t("Enable Agent to configure or use model providers.")}
        </div>
      ) : (
        <>
          <div className="mt-5 flex items-center justify-between gap-3">
            <div>
              <div className="text-[13px] font-medium">{t("Model providers")}</div>
              <div className="mt-0.5 text-[11.5px] text-muted-foreground">
                {t("Credentials stay in Novion's private local config and are never shown again after saving.")}
              </div>
              <div className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                {t("Prompts and note content returned by MCP tools are sent to the model provider you select.")}
              </div>
            </div>
            <div className="flex shrink-0 gap-1.5">
              <Button size="sm" variant="outline" disabled={scanning || !!busy} onClick={() => void scan()}>
                {scanning ? <Loader2 className="size-3.5 animate-spin" /> : <ScanSearch className="size-3.5" />}
                {t("Scan system")}
              </Button>
              <Button size="sm" variant="default" onClick={() => (showForm ? setShowForm(false) : openNew())}>
                <Plus className="size-3.5" /> {t("Custom provider")}
              </Button>
            </div>
          </div>

          {showForm && (
            <div className="mt-3 rounded-lg border border-border p-3">
              <div className="grid grid-cols-2 gap-2.5">
                <label className="text-[11px] font-medium text-muted-foreground">
                  {t("Name")}
                  <Input className="mt-1" value={name} onChange={(event) => setName(event.target.value)} placeholder="OpenAI gateway" />
                </label>
                <label className="text-[11px] font-medium text-muted-foreground">
                  {t("Protocol")}
                  <select
                    value={kind}
                    onChange={(event) => {
                      const next = event.target.value as AgentProviderKind;
                      setKind(next);
                      setBaseUrl(DEFAULT_BASE[next]);
                    }}
                    className="mt-1 flex h-8 w-full rounded-md border border-border bg-background px-2 text-[12.5px] text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    <option value="openai_compatible">OpenAI-compatible</option>
                    <option value="anthropic">Anthropic</option>
                    <option value="gemini">Google Gemini</option>
                  </select>
                </label>
                <label className="col-span-2 text-[11px] font-medium text-muted-foreground">
                  Base URL
                  <Input className="mt-1 font-mono text-[11.5px]" value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} />
                </label>
                <label className="text-[11px] font-medium text-muted-foreground">
                  {t("API key")}
                  <Input className="mt-1" type="password" value={apiKey} onChange={(event) => setApiKey(event.target.value)} placeholder={endpointChanged ? t("Enter a new key for this endpoint") : editId ? t("Leave blank to keep the saved key") : t("Optional for local models")} />
                </label>
                <label className="text-[11px] font-medium text-muted-foreground">
                  {t("Model ID")}
                  <Input className="mt-1" value={model} onChange={(event) => setModel(event.target.value)} placeholder="gpt-4.1-mini" />
                </label>
              </div>
              <div className="mt-3 flex items-center justify-between gap-3">
                <label className="flex items-center gap-2 text-[11px] text-muted-foreground">
                  <input type="checkbox" checked={insecure} onChange={(event) => setInsecure(event.target.checked)} />
                  {t("Allow insecure HTTP for a non-local address")}
                </label>
                <div className="flex gap-1.5">
                  <Button size="sm" variant="ghost" onClick={() => setShowForm(false)}>{t("Cancel")}</Button>
                  <Button size="sm" variant="default" disabled={!!busy || !name.trim() || !baseUrl.trim()} onClick={() => void saveCustom()}>
                    {busy === "save" && <Loader2 className="size-3.5 animate-spin" />}
                    {t("Save provider")}
                  </Button>
                </div>
              </div>
            </div>
          )}

          {!!view?.providers.length && (
            <div className="mt-3 space-y-2">
              {view.providers.map((provider) => {
                if (provider.kind === "local_cli") {
                  const selected = provider.id === view.defaultProviderId;
                  return (
                    <div key={provider.id} className="flex items-center justify-between rounded-lg border border-border/70 p-3">
                      <div>
                        <span className="text-[12.5px] font-medium">{provider.name}</span>
                        <p className="text-xs text-muted-foreground">{t("This CLI may send note content to its configured model provider.")}</p>
                      </div>
                      <Button
                        size="sm"
                        variant={selected ? "ghost" : "outline"}
                        disabled={selected || !!busy}
                        onClick={() => void run(provider.id, () => api.agentSetDefaultModel(provider.id, "default"))}
                      >
                        {selected ? t("Default") : t("Use")}
                      </Button>
                    </div>
                  );
                }
                const models = Array.from(new Set([
                  ...provider.models,
                  ...(provider.defaultModel ? [provider.defaultModel] : []),
                ]));
                return (
                  <div key={provider.id} className="rounded-lg border border-border/70 p-3">
                    <div className="flex items-start gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[12.5px] font-medium">{provider.name}</div>
                        <div className="mt-0.5 truncate font-mono text-[10.5px] text-muted-foreground">{provider.baseUrl}</div>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10.5px] text-muted-foreground">
                          <span>{provider.kind.replaceAll("_", " ")}</span>
                          {provider.hasApiKey && <span>· {provider.apiKeyHint}</span>}
                        </div>
                      </div>
                      <Button
                        size="iconSm"
                        variant="ghost"
                        disabled={!!busy}
                        aria-label={t("Refresh models")}
                        title={t("Refresh models")}
                        onClick={() => void run(`models:${provider.id}`, () => api.agentFetchModels(provider.id))}
                      >
                        {busy === `models:${provider.id}` ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
                      </Button>
                      <Button
                        size="iconSm"
                        variant="ghost"
                        disabled={!!busy}
                        aria-label={t("Edit provider")}
                        title={t("Edit provider")}
                        onClick={() => editProvider(provider)}
                      >
                        <Pencil className="size-3.5" />
                      </Button>
                      <Button
                        size="iconSm"
                        variant="ghost"
                        disabled={!!busy}
                        aria-label={t("Delete provider")}
                        title={t("Delete provider")}
                        onClick={() => void run(`delete:${provider.id}`, () => api.agentDeleteProvider(provider.id))}
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </div>
                    <div className="mt-2 flex items-center gap-2">
                      <span className="shrink-0 text-[11px] text-muted-foreground">{t("Model")}</span>
                      <select
                        value={provider.defaultModel ?? ""}
                        disabled={!!busy}
                        onChange={(event) => void run(`model:${provider.id}`, () => api.agentSetDefaultModel(provider.id, event.target.value))}
                        className="h-7 min-w-0 flex-1 rounded-md border border-border bg-background px-2 text-[11.5px] outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50"
                      >
                        <option value="" disabled>{models.length ? t("Choose a model") : t("Refresh models or add a model ID")}</option>
                        {models.map((item) => <option key={item} value={item}>{item}</option>)}
                      </select>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {!!found.length && (
            <div className="mt-5">
              <div className="text-[11px] font-medium uppercase tracking-[0.06em] text-muted-foreground">
                {t("Found on this system")}
              </div>
              <div className="mt-2 divide-y divide-border/70 rounded-lg border border-border/70">
                {found.map((item) => {
                  const needsSetup = item.source === "cli_setup";
                  const imported = view?.providers.some((provider) => provider.source === item.candidateId);
                  return (
                    <div key={item.candidateId} className="flex items-center gap-2 px-3 py-2.5">
                      <div className="min-w-0 flex-1">
                        <div className="text-[12px] font-medium">{item.name}</div>
                        <div className="mt-0.5 break-all text-[10.5px] text-muted-foreground">
                          {needsSetup
                            ? t("CLI detected. Add an API key to use this provider in Novion.")
                            : item.source === "cli"
                              ? `${item.detail} · ${item.baseUrl} · ${item.apiKeyHint}`
                              : <>{item.detail} · {item.models.length ? t("{count} models", { count: item.models.length }) : item.baseUrl}</>}
                        </div>
                      </div>
                      <Button
                        size="sm"
                        variant={imported ? "ghost" : "outline"}
                        disabled={imported || !!busy}
                        onClick={() => needsSetup ? openNew(item) : void run(`import:${item.candidateId}`, () => api.agentImportCandidate(item.candidateId))}
                      >
                        {needsSetup ? t("Configure API key") : imported ? t("Added") : t("Use")}
                      </Button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {!scanning && !found.length && !view?.providers.length && (
            <div className="mt-4 rounded-lg border border-dashed border-border px-3 py-4 text-[11.5px] leading-relaxed text-muted-foreground">
              {t("No existing configuration found. Add a custom provider, or restart Novion after setting a supported API key environment variable.")}
            </div>
          )}
        </>
      )}

      {error && (
        <div className="mt-3 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-[11.5px] text-destructive">
          {error}
        </div>
      )}
    </div>
  );
}
