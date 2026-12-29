import { App, PluginSettingTab, Plugin, Setting, Notice, Platform } from 'obsidian';
import { activeProviderLabel, isLocalProvider, LOCAL_PROVIDER_ID, PRESETS, type ProviderConfig, type VaneSettings } from './settings';
import { versionLine } from './about';

export interface SettingsHost {
  settings: VaneSettings;
  activeProvider(): ProviderConfig | null | undefined;
  saveSettings(): Promise<void>;
  setApiKey(key: string): void;
  clearApiKey(): void;
  hasApiKey(): boolean;
  testConnection(): Promise<{ ok: boolean; dimension?: number; message: string }>;
  reindex(): Promise<void>;
  localAssetStatus(): Promise<{ ready: boolean; bytes: number; missing: string[]; corrupt: string[] }>;
  downloadLocalAssets(onProgress: (doneBytes: number, totalBytes: number) => void): Promise<void>;
}

export class VaneSettingsTab extends PluginSettingTab {
  constructor(app: App, private plugin: Plugin, private host: SettingsHost) { super(app, plugin); }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    const s = this.host.settings;

    const active = new Setting(containerEl).setName('Active search provider')
      .setDesc(activeProviderLabel(this.host.activeProvider()));

    new Setting(containerEl).setName('Provider').setDesc('Where embeddings are computed. Built-in Bekko runs on this desktop after a one-time model download.')
      .addDropdown((d) => {
        for (const [k, p] of Object.entries(PRESETS)) {
          if (k !== LOCAL_PROVIDER_ID || Platform.isDesktopApp) d.addOption(k, p.label);
        }
        if (!Platform.isDesktopApp && isLocalProvider(s)) d.addOption(LOCAL_PROVIDER_ID, 'Bekko a25m · desktop only');
        d.setValue(s.providerId).onChange(async (v) => {
          const preset = PRESETS[v as keyof typeof PRESETS];
          Object.assign(s, { providerId: v, baseUrl: preset.baseUrl, model: preset.model, dimension: preset.dimension,
            queryPrefix: preset.queryPrefix, docPrefix: preset.docPrefix,
            maxBatch: v === LOCAL_PROVIDER_ID ? 1 : 64 });
          await this.host.saveSettings();
          this.display();
        });
      });

    if (isLocalProvider(s)) {
      const assets = new Setting(containerEl).setName('Local model files')
        .setDesc(Platform.isDesktopApp ? 'Checking saved model files…' : 'Built-in Bekko requires Obsidian desktop. Choose another provider on this device.');
      if (Platform.isDesktopApp) {
        void this.host.localAssetStatus().then((status) => {
          assets.setDesc(status.ready
            ? `Ready for offline use · ${(status.bytes / 1024 / 1024).toFixed(1)} MiB. Notes stay on this device.`
            : status.corrupt.length ? 'Some model files failed verification. Download to repair them.'
            : 'Download the model and runtime files once. Indexing and search then work offline; notes stay on this device.');
        }).catch((error) => assets.setDesc(`Cannot read model files: ${String(error)}`));
        assets.addButton((b) => b.setButtonText('Download / repair').onClick(async () => {
          b.setDisabled(true);
          try {
            await this.host.downloadLocalAssets((done, total) =>
              assets.setDesc(`Downloading model files… ${Math.round(100 * done / Math.max(total, 1))}%`));
            assets.setDesc('Model files verified. Rebuild the index to use Bekko a25m.');
          } catch (error) {
            assets.setDesc(`Download failed: ${error instanceof Error ? error.message : String(error)}`);
          } finally { b.setDisabled(false); }
        }));
      }
      new Setting(containerEl).setName('Bekko a25m')
        .setDesc('Experimental · 384 dimensions · 192-token chunks with 32-token overlap. The pinned model configuration is fixed.');
    } else {
      new Setting(containerEl).setName('Base URL').addText((t) =>
        t.setValue(s.baseUrl).onChange(async (v) => { s.baseUrl = v.trim(); await this.host.saveSettings(); }));
      new Setting(containerEl).setName('Model').addText((t) =>
        t.setValue(s.model).onChange(async (v) => { s.model = v.trim(); await this.host.saveSettings(); }));
      new Setting(containerEl).setName('Embedding dimension').setDesc('Must match the model. "Test connection" fills this in.')
        .addText((t) => t.setValue(String(s.dimension)).onChange(async (v) => { const n = Number(v); if (Number.isFinite(n) && n > 0) { s.dimension = n; await this.host.saveSettings(); } }));

      new Setting(containerEl).setName('API key').setDesc('Stored in Obsidian SecretStorage, never in data.json. Leave blank for local Ollama.')
        .addText((t) => { t.inputEl.type = 'password'; t.setPlaceholder(this.host.hasApiKey() ? '•••••• (saved)' : 'not set');
          t.onChange((v) => { if (v) this.host.setApiKey(v); else this.host.clearApiKey(); }); });
    }

    new Setting(containerEl).setName(isLocalProvider(s) ? 'Test local model' : 'Test connection')
      .setDesc(isLocalProvider(s) ? 'Loads the saved model files and embeds a probe. No download is started.' : 'Embeds a probe string; on success, fills in the dimension.')
      .addButton((b) => b.setButtonText('Test').onClick(async () => {
        b.setDisabled(true);
        try {
          const r = await this.host.testConnection();
          new Notice(r.message);
          if (r.ok && r.dimension) { this.host.settings.dimension = r.dimension; await this.host.saveSettings(); this.display(); }
        } finally { b.setDisabled(false); }
      }));

    new Setting(containerEl).setName('Minimum match score').setDesc('0-1, 0 = show all results regardless of relevance.')
      .addSlider((sl) => sl.setLimits(0, 1, 0.01).setValue(s.minScore).setDynamicTooltip()
        .onChange(async (v) => { s.minScore = v; await this.host.saveSettings(); }));

    new Setting(containerEl).setName('Rebuild index').setDesc('Build with the selected provider. Search keeps using the previous indexed provider until the rebuild succeeds.')
      .addButton((b) => b.setButtonText('Rebuild').setWarning().onClick(async () => {
        await this.host.reindex();
        active.setDesc(activeProviderLabel(this.host.activeProvider()));
      }));

    new Setting(containerEl).setName('Version').setDesc(versionLine(this.plugin.manifest.version, __VANEDB_ENGINE_VERSION__));
  }
}
