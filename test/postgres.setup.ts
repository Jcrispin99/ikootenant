import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { TestProject } from 'vitest/node'
import { startPostgres } from '../src/testing.js'

declare module 'vitest' {
    export interface ProvidedContext {
        postgres: string
    }
}

const isAlive = (pid: number) => {
    try {
        return process.kill(pid, 0)
    } catch {
        return false
    }
}

/** The mutation test kills its programs without letting them clean up: whoever comes next does it. */
function clearAbandoned(): void {
    for (const name of readdirSync('/tmp')) {
        const [, owner] = /^pg-tenancy-test-(\d+)-/.exec(name) ?? []
        if (!owner || isAlive(Number(owner))) continue
        const folder = join('/tmp', name)
        if (existsSync(join(folder, 'postgres', 'postmaster.pid'))) execFileSync('pg_ctl', ['-D', join(folder, 'postgres'), '-m', 'immediate', 'stop'], { stdio: 'ignore' })
        rmSync(folder, { recursive: true, force: true })
    }
}

/** One PostgreSQL for every test, thrown away at the end. Its socket needs a short path. */
export default function setup(project: TestProject): () => void {
    clearAbandoned()
    const folder = mkdtempSync(join('/tmp', `pg-tenancy-test-${process.pid}-`))
    const { stop } = startPostgres(folder, { careless: true })
    project.provide('postgres', folder)
    return () => {
        stop()
        rmSync(folder, { recursive: true, force: true })
    }
}
