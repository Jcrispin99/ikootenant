import { execFile } from 'node:child_process'
import { link, mkdir, open, rm, stat } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { promisify } from 'node:util'
import { Client, escapeIdentifier, type ClientConfig } from 'pg'
import { inDatabase, type Connections, type Db } from './connections.js'
import { createDatabase } from './databases.js'

const FRONT_DOOR = 'postgres'
const GOODBYE_MS = 5_000
const run = promisify(execFile)

/** The password goes in the environment: anyone in the computer can read what a program was called with. */
function environment(server: ClientConfig): NodeJS.ProcessEnv {
    const { host, port, user, password } = new Client(server)
    return {
        ...process.env, PGHOST: host, PGPORT: String(port), PGUSER: user,
        ...(typeof password === 'string' && { PGPASSWORD: password }),
        ...(server.ssl && { PGSSLMODE: 'require' }),
    }
}

/** Runs one of PostgreSQL's own programs. */
async function call(server: ClientConfig, program: 'pg_dump' | 'pg_restore', ...options: string[]): Promise<void> {
    try {
        await run(program, options, { env: environment(server) })
    } catch (error) {
        const { code, stderr } = error as { code?: string; stderr?: string }
        if (code === 'ENOENT') throw new Error(`${program} is not installed, or not in the PATH.`)
        throw new Error(`${program} failed: ${stderr?.trim() || String(error)}`)
    }
}

/** How many rows each table has, by its full name. */
async function countRows(db: Db): Promise<Map<string, number>> {
    const tables = await db.all<{ name: string }>(
        "SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema') ORDER BY 1",
    )
    const rows = new Map<string, number>()
    for (const { name } of tables) rows.set(name, (await db.get<{ rows: number }>(`SELECT count(*)::float8 AS rows FROM ${name}`))!.rows)
    return rows
}

const takeYourTime = async (db: Db) => {
    await db.run('SET LOCAL statement_timeout = 0')
    await db.run('SET LOCAL idle_in_transaction_session_timeout = 0')
}

/** Restores it somewhere else and compares: a backup nobody has opened is only a hope. */
async function check(connections: Connections, file: string, expected: Map<string, number>, scratch: string): Promise<void> {
    await dropDatabase(connections, scratch)
    try {
        await restoreInto(connections, scratch, file)
        const found = await inDatabase(connections, scratch, async (db) => {
            await takeYourTime(db)
            return countRows(db)
        })
        for (const [table, rows] of expected) {
            if (found.get(table) !== rows) throw new Error(`The backup is not complete: ${table} has ${found.get(table) ?? 'no'} rows instead of ${rows}.`)
        }
    } finally {
        await dropDatabase(connections, scratch)
    }
}

/**
 * A copy of a database in one file, already proven to open with every row in
 * it. It only gets its name when it is, so a file with that name is always good.
 */
export async function backUp(connections: Connections, database: string, path: string, scratch: string): Promise<string> {
    const file = resolve(path)
    const partial = `${file}.partial`
    if (await stat(file).catch(() => null)) throw new Error(`There is already something at ${file}.`)
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    try {
        // Ours before anything is in it: whatever a client has is nobody else's business.
        await (await open(partial, 'w', 0o600)).close()
        const expected = await inDatabase(connections, database, async (db) => {
            // The copy and the count look at the same instant, whoever is writing meanwhile.
            await db.run('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
            await takeYourTime(db)
            const { snapshot } = (await db.get<{ snapshot: string }>('SELECT pg_export_snapshot() AS snapshot'))!
            await call(connections.server, 'pg_dump', '--format=custom', '--no-owner', '--no-acl', `--snapshot=${snapshot}`, `--file=${partial}`, `--dbname=${database}`)
            return countRows(db)
        })
        await check(connections, partial, expected, scratch)
        const written = await open(partial, 'r+')
        await written.sync().finally(() => written.close())
        // Unlike a rename, this never takes the place of another file.
        await link(partial, file)
        return file
    } finally {
        await rm(partial, { force: true })
    }
}

/** Creates a database with what a backup has, or leaves none. */
export async function restoreInto(connections: Connections, database: string, file: string): Promise<void> {
    await createDatabase(connections, database)
    try {
        await call(connections.server, 'pg_restore', '--no-owner', '--no-acl', '--exit-on-error', '--single-transaction', `--dbname=${database}`, file)
    } catch (error) {
        await dropDatabase(connections, database)
        throw error
    }
}

/** Gives a database its name at the end, when nothing is left to go wrong. Fails if the name is taken. */
export async function renameDatabase(connections: Connections, from: string, to: string): Promise<void> {
    await hangUpAll(connections, from)
    await connections.use(FRONT_DOOR, (client) => client.query(`ALTER DATABASE ${escapeIdentifier(from)} RENAME TO ${escapeIdentifier(to)}`))
}

export const dropDatabase = (connections: Connections, database: string, { force = true } = {}): Promise<unknown> =>
    connections.use(FRONT_DOOR, async (client) => {
        await client.query('SET statement_timeout = 0')
        await client.query(`DROP DATABASE IF EXISTS ${escapeIdentifier(database)}${force ? ' WITH (FORCE)' : ''}`)
        await client.query('RESET statement_timeout')
    })

/** Everyone out. What they had confirmed stays; what was halfway did not happen. */
async function hangUpAll(connections: Connections, database: string): Promise<void> {
    const deadline = Date.now() + GOODBYE_MS
    await connections.use(FRONT_DOOR, async (client) => {
        while ((await client.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1', [database])).rowCount) {
            if (Date.now() > deadline) throw new Error(`Someone does not let go of ${database}.`)
            await new Promise((done) => setTimeout(done, 20))
        }
    })
}

/** From here on it can only be read, also by whoever was already in. */
export async function stopWrites(connections: Connections, database: string): Promise<void> {
    await connections.use(FRONT_DOOR, (client) => client.query(`ALTER DATABASE ${escapeIdentifier(database)} SET default_transaction_read_only = on`))
    await hangUpAll(connections, database)
}

/** Undoes `stopWrites`, also one a crash left there. */
export async function allowWrites(connections: Connections, database: string): Promise<void> {
    const isStopped = await connections.use(FRONT_DOOR, async (client) => {
        const { rowCount } = await client.query(
            `SELECT 1 FROM pg_db_role_setting JOIN pg_database ON pg_database.oid = setdatabase
             WHERE datname = $1 AND 'default_transaction_read_only=on' = ANY (setconfig)`, [database],
        )
        if (rowCount) await client.query(`ALTER DATABASE ${escapeIdentifier(database)} RESET default_transaction_read_only`)
        return rowCount
    })
    if (isStopped) await hangUpAll(connections, database)
}

