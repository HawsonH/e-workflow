import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import YAML from 'yaml'

export async function startRussiaProxy(): Promise<{ url: string; close: () => Promise<void> }> {
  if (process.platform !== 'win32' || !process.env.APPDATA) throw new Error('俄罗斯线路需要 Windows 上的 Clash Verge 配置')
  const executable = join(process.env.ProgramFiles ?? 'C:/Program Files', 'Clash Verge', 'verge-mihomo.exe')
  const configPath = join(process.env.APPDATA, 'io.github.clash-verge-rev.clash-verge-rev', 'clash-verge.yaml')
  if (!existsSync(executable) || !existsSync(configPath)) throw new Error('未找到 Clash Verge 或其配置')
  const source = YAML.parse(readFileSync(configPath, 'utf8')) as { proxies?: { name?: string }[] }
  const proxy = source.proxies?.find((item) => item.name === '俄罗斯')
  if (!proxy) throw new Error('Clash Verge 配置中没有“俄罗斯”节点')
  const port = await new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { const address = server.address(); if (!address || typeof address === 'string') return reject(new Error('无法分配代理端口')); server.close(() => resolve(address.port)) })
  })
  const dir = mkdtempSync(join(tmpdir(), 'webspider-ru-'))
  try {
    writeFileSync(join(dir, 'config.yaml'), YAML.stringify({ 'mixed-port': port, 'allow-lan': false, mode: 'rule', 'log-level': 'error', proxies: [proxy], rules: ['MATCH,俄罗斯'] }), { mode: 0o600 })
    const child = spawn(executable, ['-d', dir], { stdio: 'ignore', windowsHide: true })
    let exited = false
    child.once('exit', () => { exited = true })
    await new Promise<void>((resolve, reject) => { child.once('error', reject); child.once('spawn', resolve) })
    let ready = false
    for (let attempt = 0; attempt < 30 && !exited; attempt++) {
      ready = await new Promise<boolean>((resolve) => {
        const socket = createConnection({ host: '127.0.0.1', port })
        socket.once('connect', () => { socket.destroy(); resolve(true) })
        socket.once('error', () => resolve(false))
      })
      if (ready) break
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    if (!ready) { child.kill(); throw new Error('独立俄罗斯代理启动失败') }
    return { url: 'http://127.0.0.1:' + port, close: async () => {
      if (!exited) { child.kill(); await Promise.race([new Promise<void>((resolve) => child.once('exit', () => resolve())), new Promise<void>((resolve) => setTimeout(resolve, 3000))]) }
      rmSync(dir, { recursive: true, force: true })
    } }
  } catch (error) { rmSync(dir, { recursive: true, force: true }); throw error }
}
