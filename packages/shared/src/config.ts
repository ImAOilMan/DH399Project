// Single config loader for server, runner and scripts (spec 14a). Node only.
// Reads the ROOT .env. Every external value is optional so the code runs with an empty .env.
import { config as loadDotenv } from 'dotenv';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { IntegrationStatus } from './types';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const envPath = resolve(REPO_ROOT, '.env');
if (existsSync(envPath)) loadDotenv({ path: envPath });

const opt = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() !== '' ? v.trim() : undefined));

const ConfigSchema = z.object({
  PORT: opt.transform((v) => Number(v ?? 8787)),
  PUBLIC_BASE_URL: opt,
  LAN_MODE: opt.transform((v) => v === '1'),
  DB_PATH: opt,
  ELEVENLABS_API_KEY: opt,
  ELEVENLABS_TTS_MODEL: opt.transform((v) => v ?? 'eleven_flash_v2_5'),
  ELEVENLABS_STT_MODEL: opt.transform((v) => v ?? 'scribe_v1'),
  VOICE_ID_INNKEEPER: opt,
  VOICE_ID_BLACKSMITH: opt,
  VOICE_ID_ORACLE: opt,
  ADMIN_TOKEN: opt,
  /** 1 = trust X-Forwarded-For (needed behind a reverse proxy for per-IP rate limits). Auto-on when RAILWAY_ENVIRONMENT_ID is set. */
  TRUST_PROXY: opt.transform((v) => v === '1'),
  /** Max characters sent to ElevenLabs TTS per UTC day across all users (cost cap). 0 = unlimited. */
  TTS_DAILY_CHAR_LIMIT: opt.transform((v) => (v === undefined ? 20000 : Math.max(0, Number(v) || 0))),
  GROK_TOKEN: opt,
  VITE_LOCAL_OLLAMA_URL: opt.transform((v) => v ?? 'http://localhost:11434'),
  SIDEKICK_SERVER: opt,
  SIDEKICK_TOKEN: opt,
  OLLAMA_HOST: opt.transform((v) => v ?? 'http://127.0.0.1:11434'),
  DIALOGUE_MODEL: opt.transform((v) => v ?? 'llama3.1:8b'),
  EMBED_MODEL: opt.transform((v) => v ?? 'nomic-embed-text'),
});

export type SidekickConfig = z.infer<typeof ConfigSchema>;
export const cfg: SidekickConfig = ConfigSchema.parse(process.env);

/** Integration table used by `pnpm check:config`, /status, /status.json and the load panel. */
export function integrationStatus(c: SidekickConfig = cfg): IntegrationStatus[] {
  const need = (keys: (keyof SidekickConfig)[]) => keys.filter((k) => !c[k]);
  const rows: { name: string; keys: (keyof SidekickConfig)[]; stub: string; extra?: string[] }[] = [
    {
      name: 'ElevenLabs (STT, TTS, SFX)',
      keys: ['ELEVENLABS_API_KEY', 'VOICE_ID_INNKEEPER', 'VOICE_ID_BLACKSMITH', 'VOICE_ID_ORACLE'],
      stub: 'Voice: browser fallback (Web Speech recognition + speechSynthesis)',
    },
    {
      name: 'Grok Bot tokens',
      keys: ['GROK_TOKEN', 'ADMIN_TOKEN'],
      stub: 'Random tokens generated at startup and printed once to the server log',
    },
    {
      name: 'Public URL (Railway)',
      keys: ['PUBLIC_BASE_URL'],
      stub: 'Defaults to http://localhost:PORT (LAN IP if LAN_MODE=1)',
    },
  ];
  return rows.map((r) => {
    const missing = [...need(r.keys), ...(r.extra ?? [])];
    return { name: r.name, configured: missing.length === 0, missing, stub: missing.length ? r.stub : '' };
  });
}

export function formatIntegrationTable(rows = integrationStatus()): string {
  const w = [32, 11];
  const lines = [
    `${'Integration'.padEnd(w[0])} ${'Status'.padEnd(w[1])} Missing keys / stub behavior`,
    `${'-'.repeat(w[0])} ${'-'.repeat(w[1])} ${'-'.repeat(40)}`,
  ];
  for (const r of rows) {
    lines.push(`${r.name.padEnd(w[0])} ${(r.configured ? 'configured' : 'missing').padEnd(w[1])} ${r.missing.join(', ')}`);
    if (!r.configured) lines.push(`${''.padEnd(w[0] + w[1] + 2)}stub: ${r.stub}`);
  }
  return lines.join('\n');
}
