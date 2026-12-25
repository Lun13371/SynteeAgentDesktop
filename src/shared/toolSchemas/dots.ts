// ── Dots tool: manage_dots — управление always-on фоновыми агентами ──────
// Один мульти-action тул (паттерн manage_chats): create/list/get/update/
// delete/wake. Мутирующие action'ы всегда требуют подтверждения
// (Agent.ts, поверх allowlist и авто-настроек).
//
// Тул доступен ТОЛЬКО в normal-режиме основного чата: ask/planning/
// read-only персоны и фоновые wake-раны Dot'ов (oneShotMode:'ask') его
// не получают — иначе Dot мог бы создавать других Dot'ов (рекурсия).

export const DOTS_TOOL_SCHEMAS = [
  {
    type: 'function' as const,
    function: {
      name: 'manage_dots',
      description: 'Manage Dots — always-on background agents. A Dot sleeps until its trigger fires (schedule, interval, watched files, webhook, manual), does its task read-only, then either reports to its chat or stays silent. Actions: create, list, get, update, delete, wake. Mutating actions need user confirmation. If the user asked for a Dot without saying when it should wake, ask for the trigger before creating it.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['create', 'list', 'get', 'update', 'delete', 'wake'],
            description: 'create — new Dot; list — all Dots; get — details + recent runs; update — patch config; delete — remove Dot + its chat; wake — run now.',
          },
          dot_id: {
            type: 'string',
            description: 'Dot id from list/get (or pass name).',
          },
          name: {
            type: 'string',
            description: 'Dot name, e.g. «Наблюдатель». Required for create; for get/delete/wake it replaces dot_id.',
          },
          purpose: {
            type: 'string',
            description: 'What the Dot does on every wake-up (injected into its system prompt). Required for create. Write in the user\'s language.',
          },
          rules: {
            type: 'string',
            description: 'Boundaries the Dot must not cross.',
          },
          schedule_kind: {
            type: 'string',
            enum: ['cron', 'interval'],
            description: 'cron — 5-field expression; interval — seconds (min 60).',
          },
          schedule_value: {
            type: 'string',
            description: 'Cron expression like "0 9 * * *" or interval in seconds like "3600".',
          },
          watch_paths: {
            type: 'array',
            items: { type: 'string' },
            description: 'Absolute folders to watch — file changes wake the Dot.',
          },
          webhook_enabled: {
            type: 'boolean',
            description: 'Enable the webhook trigger (POST http://127.0.0.1:48765/dot/{id}?secret=...). The URL is returned after create.',
          },
          model_id: {
            type: 'string',
            description: 'Model for the Dot (with model_provider). Omit both to use the global Dots model.',
          },
          model_provider: {
            type: 'string',
            description: 'Provider of model_id (e.g. "syntee-gateway").',
          },
          enabled: {
            type: 'boolean',
            description: 'update only: enable or disable the Dot (a disabled Dot never wakes).',
          },
          icon: {
            type: 'string',
            description: 'Avatar icon: eye, star, zap, globe, bot, radio, bell, flame, sparkle, gem, aperture, droplets, wind, shell, cpu, compass. Default bot.',
          },
          color: {
            type: 'string',
            description: 'Blob avatar color (hex, e.g. #7c6cff).',
          },
        },
        required: ['action'],
      },
    },
  },
] as const
