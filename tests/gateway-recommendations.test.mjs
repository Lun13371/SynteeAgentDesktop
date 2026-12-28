import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { pathToFileURL, fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'syntee-gw-recs-'))

function compileModule(relPath, outName) {
  const src = fs.readFileSync(path.join(root, relPath), 'utf8')
  const js = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const outPath = path.join(tmpDir, `${outName}.js`)
  fs.writeFileSync(outPath, js)
  return outPath
}

compileModule('src/shared/types/provider.ts', 'provider_types')
// gatewayRecommendations imports only `type` from './types' — TS elides type-only imports,
// но на случай CommonJS-транспиляции создадим пустой types.js и подставим require.
fs.writeFileSync(path.join(tmpDir, 'types.js'), 'module.exports = {}')
const recPath = path.join(tmpDir, 'gatewayRecommendations.js')
{
  const src = fs.readFileSync(path.join(root, 'src/shared/gatewayRecommendations.ts'), 'utf8')
  const js = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  fs.writeFileSync(recPath, js)
}
const cooldownPath = compileModule('src/core/ai/modelCooldown.ts', 'modelCooldown')

import { createRequire } from 'node:module'
const requireFromTmp = createRequire(import.meta.url)
const {
  buildRoleModelChain,
  isCandidateCompatibleWithRole,
  resolveRoleModelAssignment,
} = requireFromTmp(recPath)
const cooldown = requireFromTmp(cooldownPath)

const CATALOG = [
  { modelId: 'glm-5.3', providerId: 'syntee-gateway', supportsTools: true, supportsVision: false, modality: 'chat' },
  { modelId: 'DeepSeek-V4-Flash-0731', providerId: 'syntee-gateway', supportsTools: true, supportsVision: true, modality: 'chat' },
  { modelId: 'deepseek-v4.1-flash-fast', providerId: 'syntee-gateway', supportsTools: true, supportsVision: true, modality: 'chat' },
  { modelId: 'deepseek-v4.1-flash-1214', providerId: 'syntee-gateway', supportsTools: true, supportsVision: false, modality: 'chat' },
  { modelId: 'gemini-4-helium', providerId: 'syntee-gateway', supportsTools: true, supportsVision: true, modality: 'chat', inputModalities: ['text', 'image', 'video', 'audio'] },
  { modelId: 'claude-fable-5', providerId: 'syntee-gateway', supportsTools: true, supportsVision: true, modality: 'chat', status: 'down' },
  { modelId: 'image-gen-model', providerId: 'syntee-gateway', supportsTools: false, modality: 'image' },
]

const OWNER_DEFAULTS = {
  main: ['glm-5.3'],
  fast: ['DeepSeek-V4-Flash-0731', { type: 'main_fallback' }],
  vision: ['deepseek-v4.1-flash-fast'],
  memory: ['DeepSeek-V4-Flash-0731', { type: 'main_fallback' }],
  summary: ['DeepSeek-V4-Flash-0731', { type: 'main_fallback' }],
  subagent: ['deepseek-v4.1-flash-1214'],
  video: ['gemini-4-helium'],
  audio: ['gemini-4-helium'],
}

const baseOpts = {
  catalog: CATALOG,
  recommendations: { version: 1, roles: OWNER_DEFAULTS },
  isProviderEnabled: () => true,
  isTemporarilyUnavailable: () => false,
}

test('владелец настроек Gateway: авто-режим выбирает именно дефолтные модели ролей', () => {
  for (const [role, expected] of [
    ['main', 'glm-5.3'],
    ['fast', 'DeepSeek-V4-Flash-0731'],
    ['vision', 'deepseek-v4.1-flash-fast'],
    ['memory', 'DeepSeek-V4-Flash-0731'],
    ['summary', 'DeepSeek-V4-Flash-0731'],
    ['subagent', 'deepseek-v4.1-flash-1214'],
    ['video', 'gemini-4-helium'],
    ['audio', 'gemini-4-helium'],
  ]) {
    const r = resolveRoleModelAssignment(role, { ...baseOpts, auto: true })
    assert.equal(r.modelId, expected, `role=${role}`)
    assert.equal(r.providerId, 'syntee-gateway')
    assert.equal(r.source, 'recommendation')
    assert.equal(r.isFallback, false)
  }
})

test('ручной режим никогда не перезаписывается рекомендациями Gateway', () => {
  const r = resolveRoleModelAssignment('summary', {
    ...baseOpts,
    auto: false,
    manual: { role: 'summary', modelId: 'claude-opus-5', providerId: 'anthropic' },
  })
  assert.equal(r.modelId, 'claude-opus-5')
  assert.equal(r.providerId, 'anthropic')
  assert.equal(r.source, 'manual')
})

test('когда DeepSeek для сжатия пропал из каталога — резерв переходит на основную GLM-5.3', () => {
  const opts = {
    ...baseOpts,
    auto: true,
    catalog: CATALOG.filter(m => m.modelId !== 'DeepSeek-V4-Flash-0731'),
  }
  const r = resolveRoleModelAssignment('summary', opts)
  assert.equal(r.modelId, 'glm-5.3')
  assert.equal(r.source, 'main_fallback')
  assert.equal(r.isFallback, true)

  const chain = buildRoleModelChain('summary', opts)
  assert.deepEqual(chain.map(c => c.modelId), ['glm-5.3'])
})

test('видео/аудио/STT не откатываются на текстовую основную модель', () => {
  const opts = {
    ...baseOpts,
    auto: true,
    catalog: CATALOG.filter(m => !['gemini-4-helium'].includes(m.modelId)),
  }
  for (const role of ['video', 'audio']) {
    const r = resolveRoleModelAssignment(role, opts)
    assert.notEqual(r.modelId, 'glm-5.3', `role=${role} не должен уходить на текстовую main`)
  }
})

test('пропускает down-модели, несовместимые модальности и модели в cooldown', () => {
  // claude-fable-5 в статусе down — должен быть пропущен, хотя стоит первым.
  const opts = {
    ...baseOpts,
    auto: true,
    recommendations: { roles: { ...OWNER_DEFAULTS, summary: ['claude-fable-5', 'image-gen-model', 'DeepSeek-V4-Flash-0731'] } },
    isTemporarilyUnavailable: (m) => m === 'DeepSeek-V4-Flash-0731',
  }
  // DeepSeek в cooldown → не подходит; кандидаты закончились → main_fallback.
  assert.equal(resolveRoleModelAssignment('summary', opts).modelId, 'glm-5.3')

  // Убираем DeepSeek из cooldown → он выбирается с флагом isFallback.
  const r = resolveRoleModelAssignment('summary', { ...opts, isTemporarilyUnavailable: () => false })
  assert.equal(r.modelId, 'DeepSeek-V4-Flash-0731')
  assert.equal(r.isFallback, true)
  assert.deepEqual(buildRoleModelChain('summary', opts).map(c => c.modelId), ['glm-5.3'])
})

test('проверки совместимости модальностей', () => {
  const textModel = CATALOG[0]
  assert.equal(isCandidateCompatibleWithRole('vision', textModel).ok, false)
  assert.equal(isCandidateCompatibleWithRole('vision', CATALOG[1]).ok, true)
  assert.equal(isCandidateCompatibleWithRole('video', textModel).ok, false)
  assert.equal(isCandidateCompatibleWithRole('video', CATALOG[4]).ok, true)
  assert.equal(isCandidateCompatibleWithRole('main', CATALOG[6]).ok, false)
  assert.equal(isCandidateCompatibleWithRole('stt', textModel).ok, false)
  assert.equal(isCandidateCompatibleWithRole('stt', { ...textModel, modality: 'transcription' }).ok, true)
  assert.equal(isCandidateCompatibleWithRole('tts', { ...textModel, modality: 'tts' }).ok, true)
})

test('cooldown: 404/503/429 ставят модель на паузу, 400/401/402 — нет; успех снимает паузу', () => {
  cooldown.clearGatewayModelCooldowns()
  cooldown.markGatewayModelFailure('GoneModel', 404)
  assert.equal(cooldown.isGatewayModelCoolingDown('GoneModel'), true)
  assert.equal(cooldown.isGatewayModelCoolingDown('gonemodel'), true)
  cooldown.markGatewayModelSuccess('GoneModel')
  assert.equal(cooldown.isGatewayModelCoolingDown('GoneModel'), false)

  cooldown.markGatewayModelFailure('AuthErr', 401)
  assert.equal(cooldown.isGatewayModelCoolingDown('AuthErr'), false)
  cooldown.markGatewayModelFailure('BadReq', 400)
  assert.equal(cooldown.isGatewayModelCoolingDown('BadReq'), false)

  cooldown.markGatewayModelFailure('ServerErr', 503)
  assert.equal(cooldown.isGatewayModelCoolingDown('ServerErr'), true)
  assert.equal(cooldown.isModelFailoverEligible({ status: 503 }), true)
  assert.equal(cooldown.isModelFailoverEligible({ status: 401 }), false)
  assert.equal(cooldown.isModelFailoverEligible({ name: 'AbortError' }), false)
  cooldown.clearGatewayModelCooldowns()
})

test('резерв на main для vision не берёт текстовую модель без поддержки изображений', () => {
  // DeepSeek-fast (vision) исчез, а основная GLM-5.3 НЕ поддерживает vision →
  // vision-резерв не должен отправить картинку на текстовую GLM-5.3.
  const opts = {
    ...baseOpts,
    auto: true,
    catalog: CATALOG.filter(m => m.modelId !== 'deepseek-v4.1-flash-fast'),
  }
  assert.equal(resolveRoleModelAssignment('vision', opts).modelId, '')
  // А если основная модель поддерживает vision — она станет резервом зрения.
  const visionMainCatalog = CATALOG.map(m => m.modelId === 'glm-5.3' ? { ...m, supportsVision: true } : m)
    .filter(m => m.modelId !== 'deepseek-v4.1-flash-fast')
  assert.equal(resolveRoleModelAssignment('vision', { ...opts, catalog: visionMainCatalog }).modelId, 'glm-5.3')
})

test('при отключённом Gateway рекомендации не выбираются — остаётся ручное назначение', () => {
  const r = resolveRoleModelAssignment('summary', {
    ...baseOpts,
    auto: true,
    isProviderEnabled: (pid) => pid !== 'syntee-gateway',
    manual: { role: 'summary', modelId: 'local-model', providerId: 'ollama' },
  })
  assert.equal(r.modelId, 'local-model')
  assert.equal(r.providerId, 'ollama')
})
