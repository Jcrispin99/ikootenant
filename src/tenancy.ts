import { randomUUID } from 'node:crypto'
import type { ClientConfig } from 'pg'
import { allowWrites, backUp, dropDatabase, renameDatabase, restoreInto, stopWrites } from './backups.js'
import { Connections, inDatabase, type Db } from './connections.js'
import { claim, createDatabase, databaseExists, openOwn, upgrade, type Step } from './databases.js'
import { DatabaseProblem, problem as problemFor, problemOf, TenancyError, type Problem } from './errors.js'

/** `preparing`: its database is not up to date yet; `failed`: `problem` says what has to be fixed. */
export type TenantState = 'ready' | 'preparing' | 'failed'

export interface Tenant {
    id: string
    /** Its name in addresses. It also names its database, so it never changes. */
    slug: string
    database: string
    state: TenantState
    problem: Problem | null
    /** How many of your steps its database has. */
    version: number
    isSuspended: boolean
    createdAt: Date
}

/** One that is no longer with us. Its slug stays taken, so nobody is mistaken for it. */
export interface RemovedTenant extends Pick<Tenant, 'id' | 'slug' | 'database'> {
    /** Where its last backup is; null if it never had a database. */
    backup: string | null
    removedAt: Date
}

export interface TenancyOptions {
    /** How to reach PostgreSQL. The user has to be able to create databases. */
    server: ClientConfig
    /** The name of the central database. The ones of the tenants are called the same plus their slug. */
    name: string
    /** What the central database needs besides the list of tenants, in order. */
    central?: readonly Step[]
    /** What every tenant has in its database, in order. Never edit one that was released: add another. */
    tenant: readonly Step[]
    /** How many connections may be open at once, counting every database. 60 if it is not said. */
    maxConnections?: number
    /** How many databases are prepared at once by `prepareAll`. 4 if it is not said. */
    prepareAtOnce?: number
    /** Runs after a database was brought up to date or failed to: to keep a record, or tell someone. */
    onPrepared?: (tenant: Tenant, error?: unknown) => unknown
}

/** Another program may be about to use the newer ones. */
const ABANDONED_MS = 3_600_000
const SLUG = /^[a-z](?:-?[a-z0-9])*$/
/** PostgreSQL silently cuts longer names, and two of them could end up being the same. */
const LONGEST_NAME = 63

/** The list of tenants, in the central database. */
const REGISTRY: readonly Step[] = [
    `CREATE TABLE tenancy.tenants (
        id uuid PRIMARY KEY, slug text NOT NULL UNIQUE, database text NOT NULL UNIQUE,
        version integer NOT NULL DEFAULT 0, problem jsonb, is_suspended boolean NOT NULL DEFAULT false,
        created_at timestamptz NOT NULL DEFAULT now()
    )`,
    'ALTER TABLE tenancy.tenants ADD COLUMN removed_at timestamptz, ADD COLUMN backup text',
]

interface RemovedRow extends Omit<RemovedTenant, 'removedAt'> {
    removed_at: Date
}

interface Row extends Omit<Tenant, 'state' | 'isSuspended' | 'createdAt'> {
    is_suspended: boolean
    created_at: Date
    /** Whether PostgreSQL has its database right now. */
    is_there: boolean
}

const toRemoved = ({ id, slug, database, backup, removed_at }: RemovedRow): RemovedTenant => ({ id, slug, database, backup, removedAt: removed_at })

const COLUMNS = `id, slug, database, version, problem, is_suspended, created_at,
    EXISTS (SELECT FROM pg_database WHERE datname = tenants.database) AS is_there`

/** One database for each tenant, and a central one that knows them all. */
export class Tenancy {
    readonly #options: Required<Omit<TenancyOptions, 'maxConnections' | 'central' | 'server'>>
    /** The ones this program is preparing right now. */
    readonly #preparing = new Map<string, Promise<Tenant>>()
    readonly #restoring = new Map<string, Promise<Tenant>>()
    readonly #removing = new Map<string, Promise<RemovedTenant>>()

    private constructor(
        readonly connections: Connections,
        { name, tenant, prepareAtOnce = 4, onPrepared = () => {} }: TenancyOptions,
    ) {
        this.#options = { name, tenant, prepareAtOnce, onPrepared }
    }

    /** Leaves the central database ready. The ones of the tenants wait for `prepareAll`, so one that fails does not stop your program. */
    static async open(options: TenancyOptions): Promise<Tenancy> {
        const { server, name, central = [], maxConnections } = options
        const connections = new Connections(server, { limit: maxConnections })
        try {
            if (!(await databaseExists(connections, name))) await createDatabase(connections, name)
            await upgrade(connections, name, { list: 'registry', steps: REGISTRY })
            await upgrade(connections, name, { list: 'central', steps: central })
        } catch (error) {
            await connections.close()
            throw error
        }
        return new Tenancy(connections, options)
    }

    /** The name of the central database. */
    get name(): string {
        return this.#options.name
    }

    /** Waits for nobody: close whatever uses this first. */
    close(): Promise<void> {
        return this.connections.close()
    }

    /** Works in the central database, whole or not at all. */
    central<T>(work: (db: Db) => Promise<T>): Promise<T> {
        return inDatabase(this.connections, this.#options.name, work)
    }

    /** Works in the database of a tenant, whole or not at all. Refuses if it is suspended or not ready. */
    async run<T>(tenant: string | Tenant, work: (db: Db) => Promise<T>): Promise<T> {
        const { id, slug, database, isSuspended, state } = typeof tenant === 'string' ? await this.find(tenant) : tenant
        if (isSuspended) throw new TenancyError('suspended', `${slug} is suspended.`)
        if (state !== 'ready') throw new TenancyError('not_ready', `The database of ${slug} is not ready.`)
        return openOwn(this.connections, database, id, work)
    }

    /** Like `run`, but also for a tenant that is suspended or has a problem: for whoever has to look what is wrong. */
    async inspect<T>(tenant: string | Pick<Tenant, 'id' | 'database'>, work: (db: Db) => Promise<T>): Promise<T> {
        const { id, database } = typeof tenant === 'string' ? await this.find(tenant) : tenant
        return openOwn(this.connections, database, id, work)
    }

    /**
     * Writes down a new tenant inside your own change to the central database;
     * after it is confirmed, call `prepare`. False if it was already there, so
     * sending the same one twice does no harm.
     */
    async register(db: Db, { id, slug }: { id: string; slug: string }): Promise<boolean> {
        const database = `${this.#options.name}_${slug.replaceAll('-', '_')}`
        if (!SLUG.test(slug) || database.length > LONGEST_NAME) throw new TenancyError('slug_invalid', `"${slug}" can't name a database.`)
        if (await db.run('INSERT INTO tenancy.tenants (id, slug, database) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', id, slug, database)) return true
        // The same one sent twice, or another one with its slug: only the id tells them apart.
        const known = await db.get<{ slug: string }>('SELECT slug FROM tenancy.tenants WHERE id = $1 AND removed_at IS NULL', id)
        if (!known) throw new TenancyError('slug_taken', `There is already a tenant called ${slug}.`)
        if (known.slug !== slug) throw new TenancyError('slug_changed', `${known.slug} can't be renamed: its slug names its database.`)
        return false
    }

    /** A new tenant with its database. If the database fails the tenant is kept, with its problem. */
    async create({ id = randomUUID(), slug }: { id?: string; slug: string }): Promise<Tenant> {
        await this.central((db) => this.register(db, { id, slug }))
        return this.prepare(id)
    }

    async list(): Promise<Tenant[]> {
        return (await this.central((db) => db.all<Row>(`SELECT ${COLUMNS} FROM tenancy.tenants WHERE removed_at IS NULL ORDER BY slug`))).map((row) => this.#toTenant(row))
    }

    find(id: string): Promise<Tenant> {
        return this.#findBy('id', id)
    }

    findBySlug(slug: string): Promise<Tenant> {
        return this.#findBy('slug', slug)
    }

    async #findBy(column: 'id' | 'slug', value: string): Promise<Tenant> {
        const row = await this.central((db) => db.get<Row>(`SELECT ${COLUMNS} FROM tenancy.tenants WHERE ${column}::text = $1 AND removed_at IS NULL`, value))
        if (!row) throw new TenancyError('not_found', `There is no tenant with ${column} "${value}".`)
        return this.#toTenant(row)
    }

    #toTenant({ is_suspended, created_at, is_there, ...row }: Row): Tenant {
        const latest = this.#options.tenant.length
        const problem = row.problem ?? this.#visibleProblem(row.version, is_there)
        const state = problem ? 'failed' : row.version === latest ? 'ready' : 'preparing'
        return { ...row, problem, state, isSuspended: is_suspended, createdAt: created_at }
    }

    /** What can be known without opening its database. */
    #visibleProblem(version: number, isThere: boolean): Problem | null {
        if (version > 0 && !isThere) return problemFor('lost')
        return version > this.#options.tenant.length ? problemFor('too_new') : null
    }

    /** Suspended tenants keep their data, but `run` refuses. False if it already was like that. */
    async setSuspended(id: string, isSuspended: boolean): Promise<boolean> {
        const { database } = await this.find(id)
        // A crash in the middle of removing it may have left it read-only.
        if (!isSuspended) await allowWrites(this.connections, database)
        return (await this.central((db) => db.run('UPDATE tenancy.tenants SET is_suspended = $2 WHERE id = $1 AND is_suspended <> $2 AND removed_at IS NULL', id, isSuspended))) > 0
    }

    /**
     * Creates the database of a tenant if it needs one and brings it up to
     * date. Never throws for what is wrong with it: that is written in the
     * tenant. Doing it again does no harm, and insisting waits for the one
     * already on its way.
     */
    prepare(id: string): Promise<Tenant> {
        const running = this.#preparing.get(id) ?? this.#prepareNow(id).finally(() => this.#preparing.delete(id))
        this.#preparing.set(id, running)
        return running
    }

    async #prepareNow(id: string): Promise<Tenant> {
        const { version: known, database } = await this.find(id)
        try {
            const version = await this.#bringUpToDate(id, database, known > 0)
            const changed = await this.central((db) =>
                db.run('UPDATE tenancy.tenants SET version = $2, problem = NULL WHERE id = $1 AND (version <> $2 OR problem IS NOT NULL)', id, version),
            )
            const tenant = await this.find(id)
            if (changed) await this.#options.onPrepared(tenant)
            return tenant
        } catch (error) {
            await this.central((db) => db.run('UPDATE tenancy.tenants SET problem = $2 WHERE id = $1', id, problemOf(error)))
            const tenant = await this.find(id)
            await this.#options.onPrepared(tenant, error)
            return tenant
        }
    }

    async #bringUpToDate(id: string, database: string, wasInUse: boolean): Promise<number> {
        const { connections } = this
        if (!(await databaseExists(connections, database))) {
            // One that went missing is a loss, and an empty one in its place would hide it.
            if (wasInUse) throw new DatabaseProblem('lost')
            await createDatabase(connections, database)
        }
        const version = await upgrade(connections, database, { list: 'tenant', steps: this.#options.tenant, wasInUse })
        await claim(connections, database, id)
        return version
    }

    /** When your program starts: finishes what was cut off and brings everyone up to date. One that fails does not stop the rest. */
    async prepareAll(): Promise<{ ready: number; failed: number }> {
        const { tenant, prepareAtOnce } = this.#options
        const pending = await this.central((db) =>
            db.all<{ id: string }>('SELECT id FROM tenancy.tenants WHERE (version < $1 OR problem IS NOT NULL) AND removed_at IS NULL ORDER BY created_at', tenant.length),
        )
        const total = { ready: 0, failed: 0 }
        const worker = async () => {
            for (let next = pending.shift(); next; next = pending.shift()) total[(await this.prepare(next.id)).state === 'ready' ? 'ready' : 'failed']++
        }
        await Promise.all(Array.from({ length: prepareAtOnce }, worker))
        await this.#finishRemovals()
        await this.#sweep()
        return total
    }

    /** A backup of a tenant in one file, already restored somewhere else and compared. It can keep working meanwhile. */
    async backup(id: string, file: string): Promise<string> {
        const { database } = await this.find(id)
        await openOwn(this.connections, database, id, async () => {})
        return this.#backUp(database, file)
    }

    #backUp(database: string, file: string): Promise<string> {
        return backUp(this.connections, database, file, this.#scratchName())
    }

    /** No slug can have a `~`, so this is never the name of a tenant. It says when it was made. */
    #scratchName = (): string => `${this.name.slice(0, 40)}~${Date.now().toString(36)}~${randomUUID().slice(0, 8)}`

    /** Copies that a crash left behind: someone's data, forgotten. One still in use can't be dropped, so it stays. */
    async #sweep(): Promise<void> {
        const start = `${this.name.slice(0, 40)}~`
        const found = await this.central((db) => db.all<{ name: string }>('SELECT datname AS name FROM pg_database WHERE starts_with(datname, $1)', start))
        for (const { name } of found) {
            const made = Number.parseInt(name.slice(start.length), 36)
            if (Date.now() - made > ABANDONED_MS) await dropDatabase(this.connections, name, { force: false }).catch(() => {})
        }
    }

    async listRemoved(): Promise<RemovedTenant[]> {
        return (await this.central((db) => db.all<RemovedRow>('SELECT * FROM tenancy.tenants WHERE removed_at IS NOT NULL ORDER BY removed_at DESC'))).map(toRemoved)
    }

    /**
     * Drops the database of a suspended tenant, after leaving a backup proven
     * to be complete. If the backup fails, nothing is removed. Its slug stays
     * taken, and `restore` brings it back.
     */
    remove(id: string, { backup }: { backup: string }): Promise<RemovedTenant> {
        const running = this.#removing.get(id) ?? this.#removeNow(id, backup).finally(() => this.#removing.delete(id))
        this.#removing.set(id, running)
        return running
    }

    async #removeNow(id: string, path: string): Promise<RemovedTenant> {
        const gone = await this.#findRemoved(id)
        if (gone) return gone
        const tenant = await this.find(id)
        const { slug, database, isSuspended } = tenant
        if (!isSuspended) throw new TenancyError('not_suspended', `${slug} has to be suspended first.`)
        if (!(await this.#hasItsOwn(tenant))) return this.#markRemoved(id, null)
        try {
            await stopWrites(this.connections, database)
            const removed = await this.#markRemoved(id, await this.#backUp(database, path))
            // From here on it is removed: if this is cut off, `prepareAll` finishes it.
            await dropDatabase(this.connections, database)
            return removed
        } catch (error) {
            if (!(await this.#findRemoved(id))) await allowWrites(this.connections, database)
            throw error
        }
    }

    async #findRemoved(id: string): Promise<RemovedTenant | undefined> {
        const row = await this.central((db) => db.get<RemovedRow>('SELECT * FROM tenancy.tenants WHERE id::text = $1 AND removed_at IS NOT NULL', id))
        return row && toRemoved(row)
    }

    async #markRemoved(id: string, backup: string | null): Promise<RemovedTenant> {
        const row = await this.central((db) =>
            db.get<RemovedRow>('UPDATE tenancy.tenants SET removed_at = now(), backup = $2 WHERE id = $1 AND is_suspended AND removed_at IS NULL RETURNING *', id, backup),
        )
        if (!row) throw new TenancyError('not_suspended', 'It was resumed meanwhile.')
        return toRemoved(row)
    }

    /** False if it never got a database: whatever is there with its name is not ours to touch. */
    async #hasItsOwn({ id, database, version }: Tenant): Promise<boolean> {
        const isThere = await databaseExists(this.connections, database)
        if (version === 0) return isThere && openOwn(this.connections, database, id, async () => true).catch(() => false)
        if (!isThere) throw new DatabaseProblem('lost')
        return openOwn(this.connections, database, id, async () => true)
    }

    /** What was marked as removed but is still there. One that fails is told and does not stop the rest. */
    async #finishRemovals(): Promise<void> {
        const pending = await this.central((db) =>
            db.all<{ id: string; database: string }>('SELECT id, database FROM tenancy.tenants JOIN pg_database ON datname = database WHERE removed_at IS NOT NULL AND backup IS NOT NULL'),
        )
        for (const { id, database } of pending) {
            await this.#dropOwn(id, database).catch(async (error) => {
                // PostgreSQL may have been finishing it on its own.
                if (await databaseExists(this.connections, database)) process.emitWarning(`Could not finish removing ${database}: ${String(error)}`)
            })
        }
    }

    async #dropOwn(id: string, database: string): Promise<void> {
        if (!(await databaseExists(this.connections, database))) return
        await openOwn(this.connections, database, id, async () => {})
        await dropDatabase(this.connections, database)
    }

    /**
     * Brings back a removed tenant from its last backup, up to date and still
     * suspended. With `from`, also one that was not removed but whose database
     * was lost. The backup stays where it was.
     */
    restore(id: string, { from }: { from?: string } = {}): Promise<Tenant> {
        const running = this.#restoring.get(id) ?? this.#restoreNow(id, from).finally(() => this.#restoring.delete(id))
        this.#restoring.set(id, running)
        return running
    }

    async #whatToRestore(id: string, from?: string): Promise<{ database: string; file: string }> {
        const removed = await this.#findRemoved(id)
        if (!removed && !from) throw new TenancyError('not_found', `No removed tenant has the id "${id}".`)
        const { slug, database } = removed ?? (await this.find(id))
        if (!removed && (await databaseExists(this.connections, database))) throw new TenancyError('not_lost', `The database of ${slug} is there.`)
        const file = from ?? removed?.backup
        if (!file) throw new TenancyError('no_backup', `${slug} was removed before having a database.`)
        return { database, file }
    }

    async #restoreNow(id: string, from?: string): Promise<Tenant> {
        const { database, file } = await this.#whatToRestore(id, from)
        const scratch = this.#scratchName()
        await restoreInto(this.connections, scratch, file)
        try {
            await openOwn(this.connections, scratch, id, async () => {})
            // One that was marked as removed but not dropped yet.
            if (await this.#findRemoved(id)) await this.#dropOwn(id, database)
            await renameDatabase(this.connections, scratch, database)
        } catch (error) {
            await dropDatabase(this.connections, scratch)
            throw error
        }
        await this.central((db) => db.run('UPDATE tenancy.tenants SET removed_at = NULL, backup = NULL WHERE id = $1', id))
        return this.prepare(id)
    }
}

/** The slug of `acme.example.com:8080` under `example.com`, or null when it is not one of its tenants. */
export function slugFromHost(host: string | undefined, domain: string): string | null {
    const name = (host ?? '').toLowerCase().replace(/:\d+$/, '')
    const slug = name.endsWith(`.${domain}`) ? name.slice(0, -domain.length - 1) : ''
    return SLUG.test(slug) ? slug : null
}
