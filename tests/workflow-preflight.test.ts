import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../apps/server/src/server'
import { createPaths, ensureDirs } from '../apps/server/src/paths'
import { TaskLibrary } from '../apps/server/src/tasks'
import { parseWorkflow } from '../apps/server/src/workflow'
import { check1688Profile, workflowPreflight } from '../apps/server/src/workflow-preflight'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'wf-preflight-')); roots.push(root)
  const paths = createPaths(root); ensureDirs(paths)
  writeFileSync(join(paths.tasks, 'ali.yaml'), 'name: ali\nali1688PriceMatch: { rows: clean }\n')
  const parsed = parseWorkflow({ name: 'test', nodes: [{ id: 'one', task: 'ali.yaml' }, { id: 'two', task: 'ali.yaml' }] })
  if (!parsed.ok) throw new Error(parsed.errors.join(','))
  return { paths, def: parsed.workflow }
}
describe('workflow login preflight', () => {
  it('reports a missing persistent profile without creating it', async () => {
    const { paths } = setup()
    expect(await check1688Profile(paths, { profile: 'missing', baseUrl: 'https://s.1688.com' })).toContain('没有已登录')
  })
  it('checks a shared profile once and identifies each blocked node', async () => {
    const { paths, def } = setup()
    const check = vi.fn(async () => '登录失效')
    expect(await workflowPreflight(def, new TaskLibrary(paths), paths, check)).toEqual([
      { node: 'one', site: '1688', reason: '登录失效' }, { node: 'two', site: '1688', reason: '登录失效' },
    ])
    expect(check).toHaveBeenCalledTimes(1)
  })
  it('blocks the workflow before creating a run if 1688 has no profile', async () => {
    const { paths, def } = setup()
    writeFileSync(join(paths.workflows, 'test.json'), JSON.stringify(def))
    const service = await createApp(paths.root)
    try {
      const response = await service.app.inject({ method: 'POST', url: '/api/workflow-runs', payload: { file: 'test.json' } })
      expect(response.statusCode).toBe(409)
      expect(response.json().error).toContain('1688')
      expect(service.store.listWorkflowRuns(20)).toHaveLength(0)
    } finally { await service.close() }
  })
})
