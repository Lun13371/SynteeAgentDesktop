/**
 * IPC источников проекта (вкладка «Источники» в настройках проекта).
 *
 * Каналы:
 *   projects:getSources      — снимок источников проекта (инструкции, MCP,
 *                              скиллы, команды, плагины + глобальные)
 *   projects:setSourcesTrust — сохранить политику доверия к проекту
 *
 * Push-события (webContents.send):
 *   projects:sources-new — появились новые источники проекта (см. extensionsDetector)
 *
 * Только чтение + сохранение политики: переключение отдельных источников идёт
 * через существующие каналы расширений (mcp:setServerState, skills:setState,
 * plugins:setState, commands:setEnabled), чтобы не плодить второе состояние.
 */

import { ipcMain } from 'electron'
import { getProjectById, setProjectSourcesTrust } from '../../core/db'
import { buildProjectSourcesSnapshot } from '../../core/projectSources/projectSourcesSnapshot'
import { applyProjectTrustPolicy, resetProjectSourcesKnown } from '../../core/projectSources/projectTrust'
import type { ProjectSourcesTrust } from '../../shared/types/projectSources'
import { normalizeProjectSourcesTrust } from '../../shared/types/projectSources'

export function registerProjectSourcesIPC(): void {
  ipcMain.handle('projects:getSources', (_e, projectId: string) => {
    try {
      return buildProjectSourcesSnapshot(projectId) ?? null
    } catch (e) {
      console.warn('[projects:getSources] failed:', (e as Error).message)
      return null
    }
  })

  ipcMain.handle('projects:setSourcesTrust', async (_e, params: { projectId: string; trust: ProjectSourcesTrust }) => {
    const project = getProjectById(params.projectId)
    if (!project) return { ok: false, error: 'Проект не найден' }
    const trust = normalizeProjectSourcesTrust(params?.trust)
    setProjectSourcesTrust(params.projectId, trust)
    // Синхронизируем реестр известных источников, чтобы политика применялась
    // к источникам, появившимся ПОСЛЕ этого сохранения (не задним числом).
    try {
      await applyProjectTrustPolicy(params.projectId, project.workdir)
    } catch (e) {
      console.warn('[projects:setSourcesTrust] policy failed:', (e as Error).message)
    }
    return { ok: true, trust }
  })

  // Сброс реестра известных источников — при перепривязке проекта к другой
  // папке (набор источников другой папки считается новым).
  ipcMain.handle('projects:resetSourcesKnown', (_e, projectId: string) => {
    try {
      resetProjectSourcesKnown(projectId)
      return { ok: true }
    } catch (e) {
      return { ok: false, error: (e as Error).message }
    }
  })
}
