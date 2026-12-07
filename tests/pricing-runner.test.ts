import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { RunFiles } from '../apps/server/src/output'
import { createPaths, ensureDirs, type Paths } from '../apps/server/src/paths'
import { runPricingTask } from '../apps/server/src/pricing-runner'
import { parseTask, type Task } from '../apps/server/src/schema'

let root: string
let paths: Paths

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'webspider-pricing-'))
  paths = createPaths(root)
  ensureDirs(paths)
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

let n = 0

function pricingTask(body: string, inputsBlock = ''): Task {
  const text = `name: pricing-test\n${inputsBlock ? `inputs:\n${inputsBlock}\n` : ''}pricing:\n${body}\n`
  const r = parseTask(text)
  if (!r.ok) throw new Error(r.errors.join('; '))
  return r.task
}

async function run(body: string, inputs?: Record<string, string>, inputsBlock = '') {
  const dir = `r${++n}`
  const task = pricingTask(body, inputsBlock)
  const files = new RunFiles(join(root, 'runs', dir))
  const logs: string[] = []
  const result = await runPricingTask(task, {
    files,
    paths,
    signal: new AbortController().signal,
    inputs,
    onEvent: (e) => {
      if (e.type === 'log') logs.push(e.message)
    },
  })
  return { result, files, logs }
}

describe('runPricingTask', () => {
  it('matches the postal-500g tier from the spreadsheet', async () => {
    const { result, files } = await run('  cost: 30\n  weight: 300\n  settle: 51\n')
    expect(result.status).toBe('succeeded')
    expect(result.items).toBe(1)
    const items = files.readItems()
    expect(items).toHaveLength(1)
    const row = items[0]
    expect(row['档位']).toBe('邮政 500克内')
    expect(row['基础成本']).toBeCloseTo(37.63, 1)
    expect(row['佣金']).toBeCloseTo(7.65, 1)
    expect(row['货损']).toBeCloseTo(3.57, 1)
    expect(row['利润']).toBeCloseTo(2.15, 1)
    expect(row['销售价']).toBeCloseTo(69.79, 1)
    expect(row['保底价']).toBeCloseTo(48.92, 1)
  })

  it('picks the OGL channel and a manual tier, honoring custom margin/damage', async () => {
    const { result, files } = await run(
      '  cost: 33\n  weight: 800\n  settle: 105\n  channel: "rFBS OGL"\n  tier: "超小件 500G内"\n  margin: 0.2\n  damage: 0.1\n',
    )
    expect(result.status).toBe('succeeded')
    const row = files.readItems()[0]
    expect(row['渠道']).toBe('rFBS OGL')
    expect(row['档位']).toBe('超小件 500G内')
    expect(row['利润']).toBeCloseTo(23.09, 1)
    expect(row['销售价']).toBeCloseTo(102.39, 1)
  })

  it('resolves input placeholders before computing', async () => {
    const { result, files } = await run(
      '  cost: "' + '${input.cost}' + '"\n  weight: "' + '${input.weight}' + '"\n  settle: "' + '${input.settle}' + '"\n',
      { cost: '30', weight: '300', settle: '51' },
      '  cost: {}\n  weight: {}\n  settle: {}\n',
    )
    expect(result.status).toBe('succeeded')
    const row = files.readItems()[0]
    expect(row['产品成本']).toBe(30)
    expect(row['利润']).toBeCloseTo(2.15, 1)
  })

  it('fails with a Chinese error on invalid input instead of throwing', async () => {
    const { result, logs } = await run('  cost: 30\n  weight: 0\n  settle: 51\n')
    expect(result.status).toBe('failed')
    expect(result.error).toContain('单品重量必须大于 0')
    expect(logs.join(' ')).toContain('单品重量必须大于 0')
  })

  it('fails when a bound value does not parse as a number', async () => {
    const { result } = await run('  cost: "' + '${input.cost}' + '"\n  weight: 300\n  settle: 51\n', { cost: '不是数字' }, '  cost: {}\n')
    expect(result.status).toBe('failed')
    expect(result.error).toContain('产品成本')
  })

  it('rejects a tier that does not belong to the chosen channel', async () => {
    const { result } = await run('  cost: 30\n  weight: 300\n  settle: 51\n  tier: "超小件 500G内"\n')
    expect(result.status).toBe('failed')
    expect(result.error).toContain('不属于渠道')
  })

  it('supports a custom tier with headFee/perGram', async () => {
    const { result, files } = await run('  cost: 30\n  weight: 300\n  settle: 51\n  tier: "自定义"\n  headFee: 5\n  perGram: 0.02\n')
    expect(result.status).toBe('succeeded')
    const row = files.readItems()[0]
    expect(row['档位']).toBe('自定义')
    expect(row['固定头程费']).toBe(5)
    expect(row['每克尾程价']).toBe(0.02)
  })
})
