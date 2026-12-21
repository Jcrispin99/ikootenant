import { escapeIdentifier } from 'pg'
import { inDatabase, type Connections, type Db } from './connections.js'
import { DatabaseProblem } from './errors.js'

/** SQL, or something that needs to look before it writes. Each one runs once per database, whole or not at all. */
export type Step = string | ((db: Db) => Promise<unknown>)

/** Every PostgreSQL has it; from there the others are created. */
const FRONT_DOOR = 'postgres'
const [TAKEN, TAKEN_JUST_NOW] = ['42P04', '23505']
const MIGRATING = 7_305_466

export const databaseExists = (connections: Connections, name: string): Promise<boolean> =>
    connections.use(FRONT_DOOR, async (client) => (await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rowCount === 1)

/** An empty one, unless someone else was faster. */
export async function createDatabase(connections: Connections, name: string): Promise<void> {
    try {
        await connections.use(FRONT_DOOR, (client) => client.query(`CREATE DATABASE ${escapeIdentifier(name)} TEMPLATE template0 ENCODING 'UTF8'`))
    } catch (error) {
        const { code } = error as { code?: string }
        if (code !== TAKEN && code !== TAKEN_JUST_NOW) throw error
    }
}

/** What we keep in each database lives in a schema of its own, away from yours. */
async function moveIn(db: Db, wasInUse: boolean): Promise<void> {
    if (await db.get("SELECT 1 FROM pg_namespace WHERE nspname = 'tenancy'")) return
    if (await db.get("SELECT 1 FROM pg_tables WHERE schemaname = 'public'")) throw new DatabaseProblem('occupied')
    if (wasInUse) throw new DatabaseProblem('lost')
    await db.run('CREATE SCHEMA tenancy')
    await db.run('CREATE TABLE tenancy.steps (list text, step integer, at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (list, step))')
}

interface Upgrade {
    /** Steps with different names are counted apart. */
    list: string
    steps: readonly Step[]
    /** One that was in use can't be empty. */
    wasInUse?: boolean
}

/** Brings a database up to date, one step at a time: what was done stays done if a later one fails. */
export async function upgrade(connections: Connections, database: string, { list, steps, wasInUse = false }: Upgrade): Promise<number> {
    for (;;) {
        const done = await inDatabase(connections, database, async (db) => {
            // Programs starting at the same time take turns here.
            await db.run('SELECT pg_advisory_xact_lock($1)', MIGRATING)
            await db.run('SET LOCAL statement_timeout = 0')
            await db.run('SET LOCAL idle_in_transaction_session_timeout = 0')
            await moveIn(db, wasInUse)
            const { before } = (await db.get<{ before: number }>('SELECT coalesce(max(step), 0) AS before FROM tenancy.steps WHERE list = $1', list))!
            if (before > steps.length) throw new DatabaseProblem('too_new')
            const step = steps[before]
            if (step === undefined) return before
            await (typeof step === 'string' ? db.client.query(step) : step(db))
            await db.run('INSERT INTO tenancy.steps (list, step) VALUES ($1, $2)', list, before + 1)
            return null
        })
        if (done !== null) return done
    }
}

async function requireOwner(db: Db, tenantId: string): Promise<void> {
    const owner = await db.get<{ tenant_id: string }>('SELECT tenant_id FROM tenancy.owner')
    if (owner?.tenant_id !== tenantId) throw new DatabaseProblem('foreign')
}

/** Leaves written in a database whose it is. One that is someone else's stays theirs. */
export const claim = (connections: Connections, database: string, tenantId: string): Promise<void> =>
    inDatabase(connections, database, async (db) => {
        await db.run('CREATE TABLE IF NOT EXISTS tenancy.owner (only_one boolean PRIMARY KEY DEFAULT true CHECK (only_one), tenant_id uuid NOT NULL)')
        await db.run('INSERT INTO tenancy.owner (tenant_id) VALUES ($1) ON CONFLICT DO NOTHING', tenantId)
        await requireOwner(db, tenantId)
    })

/** Opens the database of a tenant, after checking that it is really theirs. */
export const openOwn = <T>(connections: Connections, database: string, tenantId: string, work: (db: Db) => Promise<T>): Promise<T> =>
    inDatabase(connections, database, async (db) => {
        await requireOwner(db, tenantId)
        return work(db)
    })
