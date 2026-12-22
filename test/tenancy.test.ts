import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { problemOf, slugFromHost, Tenancy, type Db } from '../src/index.js'
import { behindTheScenes, newName, NOTES, open, server } from './harness.js'

const write = (text: string) => (db: Db) => db.run('INSERT INTO notes VALUES ($1)', text)
const read = async (db: Db) => (await db.all<{ text: string }>('SELECT text FROM notes ORDER BY text')).map(({ text }) => text)

describe('a tenant', () => {
    it('gets a database of its own, ready to be used', async () => {
        const tenancy = await open()
        const tenant = await tenancy.create({ slug: 'acme-peru' })
        expect(tenant).toEqual({ id: expect.stringMatching(/^[\da-f-]{36}$/), slug: 'acme-peru', database: `${tenancy.name}_acme_peru`, state: 'ready', problem: null, version: 1, isSuspended: false, createdAt: expect.any(Date) })
        await tenancy.run(tenant, write('hi'))
        expect(await tenancy.run(tenant.id, read)).toEqual(['hi'])
        expect([await tenancy.find(tenant.id), await tenancy.findBySlug('acme-peru'), (await tenancy.list())[0]]).toEqual([tenant, tenant, tenant])
    })

    it('never sees what belongs to another', async () => {
        const tenancy = await open()
        const [one, two] = [await tenancy.create({ slug: 'one' }), await tenancy.create({ slug: 'two' })]
        await Promise.all([tenancy.run(one, write('mine')), tenancy.run(two, write('theirs'))])
        expect([await tenancy.run(one, read), await tenancy.run(two, read)]).toEqual([['mine'], ['theirs']])
    })

    it('changes whole or not at all', async () => {
        const tenancy = await open()
        const tenant = await tenancy.create({ slug: 'acme' })
        await expect(tenancy.run(tenant, async (db) => (await write('half')(db), Promise.reject(new Error('cut'))))).rejects.toThrow('cut')
        expect(await tenancy.run(tenant, read)).toEqual([])
    })

    it('is created once however many times it is sent, also at the same time', async () => {
        const tenancy = await open()
        const id = randomUUID()
        const all = await Promise.all(Array.from({ length: 8 }, () => tenancy.create({ id, slug: 'acme' })))
        expect(new Set(all.map((one) => `${one.id} ${one.state}`))).toEqual(new Set([`${id} ready`]))
        expect(await tenancy.list()).toHaveLength(1)
    })

    it('can not take the slug of another, nor change its own, nor have one that is no good', async () => {
        const tenancy = await open()
        const { id } = await tenancy.create({ slug: 'acme' })
        await expect(tenancy.create({ slug: 'acme' })).rejects.toMatchObject({ code: 'slug_taken' })
        await expect(tenancy.create({ id, slug: 'other' })).rejects.toMatchObject({ code: 'slug_changed' })
        for (const slug of ['', 'Acme', 'a_b', '-a', 'a-', 'a--b', '1a', 'a b', 'a";', 'x'.repeat(60)]) await expect(tenancy.create({ slug })).rejects.toMatchObject({ code: 'slug_invalid' })
        expect(await tenancy.list()).toHaveLength(1)
    })

    it('can be written down together with your own data, or not at all', async () => {
        const tenancy = await open({ central: ['CREATE TABLE companies (id uuid REFERENCES tenancy.tenants, name text)'] })
        const id = randomUUID()
        const save = (name: string | null) => tenancy.central(async (db) => {
            const isNew = await tenancy.register(db, { id, slug: 'acme' })
            if (!name) throw new Error('no name')
            await db.run('INSERT INTO companies VALUES ($1, $2)', id, name)
            return isNew
        })
        await expect(save(null)).rejects.toThrow('no name')
        expect(await tenancy.list()).toEqual([])
        expect([await save('Acme'), await save('Acme')]).toEqual([true, false])
        expect(await tenancy.find(id)).toMatchObject({ state: 'preparing', version: 0 })
        await expect(tenancy.run(id, read)).rejects.toMatchObject({ code: 'not_ready' })
        expect(await tenancy.prepare(id)).toMatchObject({ state: 'ready' })
    })

    it('that is suspended keeps its data, and only an inspection gets in', async () => {
        const tenancy = await open()
        const { id } = await tenancy.create({ slug: 'acme' })
        await tenancy.run(id, write('hi'))
        expect([await tenancy.setSuspended(id, true), await tenancy.setSuspended(id, true)]).toEqual([true, false])
        await expect(tenancy.run(id, read)).rejects.toMatchObject({ code: 'suspended' })
        expect(await tenancy.inspect(id, read)).toEqual(['hi'])
        expect([await tenancy.setSuspended(id, false), (await tenancy.find(id)).isSuspended]).toEqual([true, false])
        expect(await tenancy.run(id, read)).toEqual(['hi'])
    })

    it('has to exist', async () => {
        const tenancy = await open()
        for (const ask of [() => tenancy.find(randomUUID()), () => tenancy.find('nonsense'), () => tenancy.findBySlug('nobody'), () => tenancy.setSuspended(randomUUID(), true), () => tenancy.run(randomUUID(), read), () => tenancy.prepare(randomUUID())]) await expect(ask()).rejects.toMatchObject({ name: 'TenancyError', code: 'not_found' })
    })
})

describe('steps', () => {
    it('run once each, in order, for the central and for every tenant', async () => {
        const seen: string[] = []
        const central = ['CREATE TABLE plans (name text)', async (db: Db) => (seen.push('central'), db.run("INSERT INTO plans VALUES ('free')"))]
        const tenant = [...NOTES, async (db: Db) => (seen.push('tenant'), write('welcome')(db))]
        const first = await open({ central, tenant })
        const { id } = await first.create({ slug: 'acme' })
        const again = await open({ name: first.name, central, tenant })
        expect(await again.prepare(id)).toMatchObject({ version: 2 })
        expect(await again.run(id, read)).toEqual(['welcome'])
        expect(await again.central((db) => db.all('SELECT name FROM plans'))).toEqual([{ name: 'free' }])
        expect(seen).toEqual(['central', 'tenant'])
    })

    it('several programs can start at once on an empty server', async () => {
        const name = newName()
        const central = ['CREATE TABLE plans (name text)', "INSERT INTO plans VALUES ('free')"]
        const all = await Promise.all(Array.from({ length: 5 }, () => open({ name, central })))
        expect(await all[0]!.central((db) => db.get('SELECT count(*)::int AS plans FROM plans'))).toEqual({ plans: 1 })
    })

    it('a slow one is not cut off, but a query of yours is', async () => {
        const tenancy = await open({ tenant: [...NOTES, 'SELECT pg_sleep(0.05)'] })
        const { id } = await tenancy.create({ slug: 'acme' })
        const limits = (db: Db) => db.get<{ limit: string }>("SELECT current_setting('statement_timeout') AS limit")
        expect(await tenancy.run(id, limits)).toEqual({ limit: '15s' })
        let during: unknown
        await (await open({ name: tenancy.name, tenant: [...NOTES, 'SELECT 1', async (db) => (during = await limits(db))] })).prepare(id)
        expect(during).toEqual({ limit: '0' })
    })

    it('a central one that fails does not let the program start, nor leaves lines open', async () => {
        const name = newName()
        await expect(open({ name, central: ['CREATE TABLE oops ('] })).rejects.toThrow('syntax error')
        expect(await behindTheScenes('postgres', `SELECT 1 FROM pg_stat_activity WHERE datname = '${name}'`)).toEqual([])
    })
})

describe('when something goes wrong with a database', () => {
    const BROKEN = [...NOTES, 'CREATE TABLE extra (id int)', 'CREATE TABLE oops (']

    it('the tenant is kept with what happened, what was done stays, and it can be tried again', async () => {
        const onPrepared = vi.fn()
        const tenancy = await open({ tenant: BROKEN, onPrepared })
        const tenant = await tenancy.create({ slug: 'acme' })
        expect(tenant).toMatchObject({ state: 'failed', problem: { code: 'failed', message: expect.stringContaining('syntax error'), cause: '42601' } })
        expect(onPrepared).toHaveBeenCalledExactlyOnceWith(tenant, expect.objectContaining({ code: '42601' }))
        await expect(tenancy.run(tenant.id, read)).rejects.toMatchObject({ code: 'not_ready' })
        const fixed = await open({ name: tenancy.name, tenant: [...BROKEN.slice(0, -1), 'CREATE TABLE fine (id int)'] })
        expect(await fixed.prepare(tenant.id)).toMatchObject({ state: 'ready', problem: null, version: 3 })
    })

    it('one that fails to update does not stop the others', async () => {
        const tenancy = await open()
        const [one, two, three] = [await tenancy.create({ slug: 'one' }), await tenancy.create({ slug: 'two' }), await tenancy.create({ slug: 'three' })]
        await behindTheScenes(two.database, 'CREATE TABLE extra (stray int)')
        const told: string[] = []
        const newer = await open({ name: tenancy.name, tenant: BROKEN.slice(0, -1), prepareAtOnce: 1, onPrepared: ({ slug, state }) => told.push(`${slug} ${state}`) })
        expect((await newer.find(one.id)).state).toBe('preparing')
        expect(await newer.prepareAll()).toEqual({ ready: 2, failed: 1 })
        expect(told).toEqual(['one ready', 'two failed', 'three ready'])
        expect(await newer.find(two.id)).toMatchObject({ state: 'failed', problem: { cause: '42P07' } })
        expect(await newer.run(three.id, read)).toEqual([])
        await behindTheScenes(two.database, 'DROP TABLE extra')
        expect([await newer.prepareAll(), await newer.prepareAll()]).toEqual([{ ready: 1, failed: 0 }, { ready: 0, failed: 0 }])
    })

    it('a user who may not create databases is told exactly that', async () => {
        const { name } = await open()
        await behindTheScenes('postgres', `CREATE ROLE ${name} LOGIN`)
        await behindTheScenes(name, `GRANT ALL ON ALL TABLES IN SCHEMA tenancy TO ${name}`, `GRANT ALL ON SCHEMA tenancy TO ${name}`)
        const poor = await Tenancy.open({ server: { ...server, user: name }, name, tenant: NOTES })
        expect(await poor.create({ slug: 'acme' })).toMatchObject({ state: 'failed', problem: { code: 'failed', cause: '42501' } })
        await poor.close()
        await behindTheScenes(name, `DROP OWNED BY ${name}`, `DROP ROLE ${name}`)
    })

    it('one that was cut off halfway is finished the next time', async () => {
        const tenancy = await open()
        const { id, database } = await tenancy.create({ slug: 'acme' })
        await tenancy.connections.close()
        await behindTheScenes(tenancy.name, 'UPDATE tenancy.tenants SET version = 0')
        await behindTheScenes('postgres', `DROP DATABASE ${database}`, `CREATE DATABASE ${database}`)
        expect((await tenancy.find(id)).state).toBe('preparing')
        expect(await tenancy.prepareAll()).toEqual({ ready: 1, failed: 0 })
    })

    it('a lost one is told, never replaced with an empty one', async () => {
        const tenancy = await open()
        const { id, database } = await tenancy.create({ slug: 'acme' })
        await tenancy.connections.close()
        await behindTheScenes('postgres', `DROP DATABASE ${database}`)
        expect(await tenancy.list()).toMatchObject([{ state: 'failed', problem: { code: 'lost' } }])
        await expect(tenancy.run(id, read)).rejects.toMatchObject({ code: 'not_ready' })
        expect(problemOf(await tenancy.inspect(id, read).catch((error) => error))).toMatchObject({ code: 'failed', cause: '3D000' })
        expect(await tenancy.prepare(id)).toMatchObject({ state: 'failed', problem: { code: 'lost' } })
        expect(await behindTheScenes('postgres', `SELECT 1 FROM pg_database WHERE datname = '${database}'`)).toEqual([])
        await behindTheScenes('postgres', `CREATE DATABASE ${database}`)
        expect(await tenancy.prepare(id)).toMatchObject({ state: 'failed', problem: { code: 'lost' } })
        expect(await behindTheScenes(database, "SELECT 1 FROM pg_namespace WHERE nspname = 'tenancy'")).toEqual([])
    })

    it('one that belongs to another tenant is never opened', async () => {
        const tenancy = await open()
        const [one, two] = [await tenancy.create({ slug: 'one' }), await tenancy.create({ slug: 'two' })]
        // Someone restored the backup of one over the other.
        await behindTheScenes(two.database, `UPDATE tenancy.owner SET tenant_id = '${one.id}'`)
        for (const work of [tenancy.run(two, read), tenancy.inspect(two, read)]) await expect(work).rejects.toMatchObject({ name: 'DatabaseProblem', problem: { code: 'foreign' } })
        expect(await tenancy.prepare(two.id)).toMatchObject({ state: 'failed', problem: { code: 'foreign' } })
    })

    it('one that was already there with other things is left alone, also the central one', async () => {
        const tenancy = await open()
        const database = `${tenancy.name}_acme`
        await behindTheScenes('postgres', `CREATE DATABASE ${database}`)
        await behindTheScenes(database, 'CREATE TABLE payroll (id int)')
        expect(await tenancy.create({ slug: 'acme' })).toMatchObject({ state: 'failed', problem: { code: 'occupied' } })
        expect(await behindTheScenes(database, "SELECT tablename FROM pg_tables WHERE schemaname IN ('public', 'tenancy')")).toEqual([{ tablename: 'payroll' }])
        await expect(Tenancy.open({ server, name: database, tenant: [] })).rejects.toMatchObject({ problem: { code: 'occupied' } })
    })

    it('an older program does not touch a newer database', async () => {
        const newer = await open({ tenant: [...NOTES, 'CREATE TABLE extra (id int)'] })
        const { id } = await newer.create({ slug: 'acme' })
        const older = await open({ name: newer.name })
        expect(await older.find(id)).toMatchObject({ state: 'failed', problem: { code: 'too_new' } })
        expect(await older.prepare(id)).toMatchObject({ problem: { code: 'too_new' } })
        expect(await newer.prepare(id)).toMatchObject({ state: 'ready', problem: null })
    })

    it('insisting while it is being prepared does not start it again', async () => {
        const onPrepared = vi.fn()
        const tenancy = await open({ tenant: [...NOTES, 'SELECT pg_sleep(0.2)'], onPrepared })
        const id = randomUUID()
        await tenancy.central((db) => tenancy.register(db, { id, slug: 'acme' }))
        const tries = [1, 2, 3, 4, 5].map(() => tenancy.prepare(id))
        await new Promise((done) => setTimeout(done, 100))
        expect(tenancy.connections.open).toBeLessThanOrEqual(3)
        await Promise.all(tries)
        await tenancy.prepare(id)
        expect(onPrepared).toHaveBeenCalledTimes(1)
    })
})

describe('a deploy without stopping', () => {
    const WITH_TIME = [...NOTES, 'ALTER TABLE notes ADD COLUMN at timestamptz']

    it('by default, a database behind the program waits until it is brought up to date', async () => {
        const first = await open()
        const { id } = await first.create({ slug: 'acme' })
        const newer = await open({ name: first.name, tenant: WITH_TIME })
        expect(await newer.find(id)).toMatchObject({ state: 'preparing', version: 1 })
        await expect(newer.run(id, read)).rejects.toMatchObject({ code: 'not_ready' })
    })

    it('a program that still works with older databases serves them while it brings them up to date', async () => {
        const first = await open()
        const { id } = await first.create({ slug: 'acme' })
        await first.run(id, write('hi'))
        const newer = await open({ name: first.name, tenant: WITH_TIME, compatibleFrom: 1 })
        expect(await newer.find(id)).toMatchObject({ state: 'ready', version: 1 })
        expect(await newer.run(id, read)).toEqual(['hi'])
        expect(await newer.prepareAll()).toEqual({ ready: 1, failed: 0 })
        expect(await newer.find(id)).toMatchObject({ state: 'ready', version: 2 })
    })

    it('an older program keeps working with the databases a newer one brought forward, if the newer says it can', async () => {
        const older = await open()
        const { id } = await older.create({ slug: 'acme' })
        const newer = await open({ name: older.name, tenant: WITH_TIME, compatibleFrom: 1 })
        await newer.prepare(id)
        expect(await older.find(id)).toMatchObject({ state: 'ready', problem: null, version: 2 })
        await older.run(id, write('hi'))
        expect(await older.prepare(id)).toMatchObject({ state: 'ready', problem: null, version: 2 })
        expect(await older.prepareAll()).toEqual({ ready: 0, failed: 0 })
        expect(await newer.run(id, read)).toEqual(['hi'])
    })

    it('what a later program breaks, it breaks only in the databases it reached', async () => {
        const older = await open()
        const [one, two] = [await older.create({ slug: 'one' }), await older.create({ slug: 'two' })]
        await (await open({ name: older.name, tenant: WITH_TIME, compatibleFrom: 1 })).prepareAll()
        const breaking = await open({ name: older.name, tenant: [...WITH_TIME, 'ALTER TABLE notes DROP COLUMN text'] })
        await breaking.prepare(two.id)
        expect(await older.find(one.id)).toMatchObject({ state: 'ready', version: 2 })
        expect(await older.find(two.id)).toMatchObject({ state: 'failed', problem: { code: 'too_new' }, version: 3 })
    })

    it('is told in steps the program has', async () => {
        for (const compatibleFrom of [0, 2, 0.5]) await expect(open({ compatibleFrom })).rejects.toThrow('compatibleFrom')
        await expect(open({ tenant: [], compatibleFrom: 0 })).resolves.toBeDefined()
    })
})

describe('what is around it', () => {
    it('shares a few connections among many tenants', async () => {
        const tenancy = await open({ maxConnections: 5 })
        const slugs = Array.from({ length: 12 }, (_, n) => `t${n}`)
        const tenants = await Promise.all(slugs.map((slug) => tenancy.create({ slug })))
        let most = 0
        await Promise.all(Array.from({ length: 120 }, async (_, n) => {
            await tenancy.run(tenants[n % 12]!, write(`${n % 12}`))
            most = Math.max(most, tenancy.connections.open)
        }))
        expect(most).toBe(5)
        for (const [n, tenant] of tenants.entries()) expect(await tenancy.run(tenant, read)).toEqual(Array(10).fill(`${n}`))
    })

    it('finds whose address it is', () => {
        const slugs = { 'acme.example.com': 'acme', 'ACME-peru.example.com:8080': 'acme-peru', 'example.com': null, '.example.com': null, 'a.b.example.com': null, 'acme.example.com.evil.com': null, 'acmeexample.com': null, '': null }
        for (const [host, slug] of Object.entries(slugs)) expect([host, slugFromHost(host, 'example.com')]).toEqual([host, slug])
        expect(slugFromHost(undefined, 'example.com')).toBeNull()
    })

    it('explains anything that may be thrown', () => {
        expect(problemOf(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }))).toEqual({ code: 'failed', message: 'refused', cause: 'ECONNREFUSED' })
        expect([problemOf(new Error('x')), problemOf('just text'), problemOf(null)]).toEqual([{ code: 'failed', message: 'x' }, { code: 'failed', message: 'just text' }, { code: 'failed', message: 'null' }])
    })
})
