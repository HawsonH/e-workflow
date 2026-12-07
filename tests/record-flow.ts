// Manual helper: records the web console while it runs one workflow, then waits for the run to end.
// Needs the console running with WEBSPIDER_RECORD=1 so each node's browser page is recorded too
// (those land in runs/<run id>/videos). This script only records the console page itself.
//   npx tsx tests/record-flow.ts <workflow file> <output dir>
// If the workflow asks for inputs when it starts, pass them as JSON in FLOW_INPUTS, for example
//   $env:FLOW_INPUTS = '{"shop":"Hiiot","price":"199"}'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_VIEWPORT, launchBrowser } from '../apps/server/src/browser'

const file = process.argv[2] ?? 'maozi-flow.json'
const out = process.argv[3] ?? 'recordings'
const base = process.env.CONSOLE ?? 'http://127.0.0.1:8787'
const maxWaitMs = Number(process.env.RECORD_MAX_MS ?? 900_000)
const flowInputs = JSON.parse(process.env.FLOW_INPUTS ?? '{}') as Record<string, string>
mkdirSync(out, { recursive: true })

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled'])
interface WfRun {
  id: string
  workflow_file: string
  status: string
  nodes: { id: string; status: string; run_id: string | null; items: number; error: string | null }[]
}
const latest = async (): Promise<WfRun | undefined> => {
  const rows = (await (await fetch(`${base}/api/workflow-runs?limit=5`)).json()) as WfRun[]
  return rows.find((r) => r.workflow_file === file)
}

const before = (await latest())?.id
const browser = await launchBrowser({ headless: true })
const ctx = await browser.newContext({
  viewport: DEFAULT_VIEWPORT,
  locale: 'zh-CN',
  recordVideo: { dir: out, size: DEFAULT_VIEWPORT },
})
const page = await ctx.newPage()
let final: WfRun | undefined
try {
  await page.goto(`${base}/#/workflows/${encodeURIComponent(file)}`)
  await page.getByLabel('工作流画布').waitFor()
  await page.waitForTimeout(2500)
  await page.getByRole('button', { name: '运行', exact: true }).click()
  const ask = page.getByRole('dialog', { name: '运行工作流' })
  if (await ask.waitFor({ timeout: 3000 }).then(() => true, () => false)) {
    for (const [name, value] of Object.entries(flowInputs)) {
      await ask.locator('label', { has: page.locator('b.mono', { hasText: new RegExp(`^${name}$`) }) }).locator('input').fill(value)
    }
    await page.waitForTimeout(1500)
    await ask.getByRole('button', { name: '开始' }).click()
  }

  const deadline = Date.now() + maxWaitMs
  for (;;) {
    await page.waitForTimeout(2000)
    const run = await latest()
    if (run && run.id !== before) {
      final = run
      if (TERMINAL.has(run.status)) break
    }
    if (Date.now() > deadline) throw new Error('workflow did not finish in time')
  }
  await page.waitForTimeout(4000)
  // Click each node so the recording shows what it received and produced.
  for (const n of final?.nodes ?? []) {
    await page.locator('.wf-node-head b', { hasText: n.id }).first().click({ timeout: 3000 }).catch(() => undefined)
    await page.waitForTimeout(3500)
  }
} finally {
  await ctx.close()
  await page.video()?.saveAs(join(out, 'console.webm'))
  await browser.close()
}
console.log(JSON.stringify(final, null, 2))
