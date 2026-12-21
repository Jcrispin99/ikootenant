import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { ClientConfig } from 'pg'

const isRunning = (data: string) => spawnSync('pg_ctl', ['-D', data, 'status']).status === 0

export interface LocalPostgres {
    server: ClientConfig
    stop: () => void
}

/**
 * A PostgreSQL of our own, for tests and demos: its data live in one
 * folder and only this computer's user can talk to it. Needs `initdb` and
 * `pg_ctl` in the PATH. Careless is faster and loses everything in a power cut.
 */
export function startPostgres(folder: string, { careless = false, user = 'postgres' }: { careless?: boolean; user?: string } = {}): LocalPostgres {
    const data = join(folder, 'postgres')
    const run = (program: string, ...options: string[]) => execFileSync(program, options, { stdio: ['ignore', 'ignore', 'pipe'] })
    if (!existsSync(join(data, 'PG_VERSION'))) {
        mkdirSync(folder, { recursive: true, mode: 0o700 })
        run('initdb', '-D', data, '-U', user, '-A', 'trust', '-E', 'UTF8', '--locale=C', '--no-sync')
    }
    const settings = [`-k '${folder}'`, "-c listen_addresses=''", '-c unix_socket_permissions=0700', ...(careless ? ['-c fsync=off', '-c max_connections=300'] : [])]
    // One left running by a program that was killed is still good.
    if (!isRunning(data)) run('pg_ctl', '-D', data, '-l', join(folder, 'postgres.log'), '-o', settings.join(' '), '-w', 'start')
    const stop = () => {
        if (isRunning(data)) run('pg_ctl', '-D', data, '-m', 'fast', '-w', 'stop')
    }
    return { server: { host: folder, user }, stop }
}
