import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Connections, Tenancy, type Db } from '../src/index.js'
import { behindTheScenes, NOTES, open, server } from './harness.js'

const write = (text: string) => (db: Db) => db.run('INSERT INTO notes VALUES ($1)', text)
const read = async (db: Db) => (await db.all<{ text: string }>('SELECT text FROM notes ORDER BY text')).map(({ text }) => text)
const databases = async (name: string) => (await behindTheScenes('postgres', `SELECT datname FROM pg_database WHERE datname LIKE '${name}%' ORDER BY 1`)).map(({ datname }) => datname as string)

function newFolder(): string {
    const folder = mkdtempSync(join(tmpdir(), 'pg-tenancy-'))
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }))
    return folder
}

/** A suspended tenant with something to lose. */
async function leaving() {
    const tenancy = await open()
    const { id, database } = await tenancy.create({ slug: 'acme' })
    await tenancy.run(id, async (db) => { await write('one')(db); await write("two, with 'quotes' and ñ")(db) })
    await tenancy.setSuspended(id, true)
    const folder = newFolder()
    return { tenancy, id, database, folder, file: join(folder, 'backups', 'acme.dump') }
}

/** Puts a program of ours in the place of one of PostgreSQL's. */
function instead(program: string, script: string): void {
    const folder = newFolder()
    writeFileSync(join(folder, program), `#!/bin/sh\n${script}\n`)
    chmodSync(join(folder, program), 0o755)
    vi.stubEnv('PATH', `${folder}${delimiter}${process.env.PATH}`)
    onTestFinished(() => void vi.unstubAllEnvs())
}

describe('removing a tenant', () => {
    it('leaves a backup only its owner can read, takes the database away and keeps the slug', async () => {
        const { tenancy, id, database, file, folder } = await leaving()
        const removed = await tenancy.remove(id, { backup: file })
        expect(removed).toEqual({ id, slug: 'acme', database, backup: file, removedAt: expect.any(Date) })
        expect(readdirSync(join(folder, 'backups'))).toEqual(['acme.dump'])
        expect(readFileSync(file).subarray(0, 5).toString()).toBe('PGDMP')
        expect([statSync(file).mode & 0o777, statSync(join(folder, 'backups')).mode & 0o777]).toEqual([0o600, 0o700])
        expect(await databases(tenancy.name)).toEqual([tenancy.name])
        expect([await tenancy.list(), await tenancy.listRemoved()]).toEqual([[], [removed]])
        for (const ask of [() => tenancy.find(id), () => tenancy.findBySlug('acme'), () => tenancy.run(id, read), () => tenancy.prepare(id), () => tenancy.setSuspended(id, false)]) await expect(ask()).rejects.toMatchObject({ code: 'not_found' })
        await expect(tenancy.create({ slug: 'acme' })).rejects.toMatchObject({ code: 'slug_taken' })
        await expect(tenancy.create({ id, slug: 'acme' })).rejects.toMatchObject({ code: 'slug_taken' })
        expect(await tenancy.prepareAll()).toEqual({ ready: 0, failed: 0 })
    })

    it('can be undone: it comes back as it was, still suspended', async () => {
        const { tenancy, id, file } = await leaving()
        const before = await tenancy.find(id)
        await tenancy.remove(id, { backup: file })
        expect(await tenancy.restore(id)).toEqual(before)
        expect(await tenancy.inspect(id, read)).toEqual(['one', "two, with 'quotes' and ñ"])
        expect(await tenancy.listRemoved()).toEqual([])
        expect(existsSync(file)).toBe(true)
        await tenancy.setSuspended(id, false)
        await tenancy.run(id, write('three'))
        expect(await tenancy.run(id, read)).toHaveLength(3)
    })

    it('comes back up to date even if the program changed meanwhile', async () => {
        const { tenancy, id, file } = await leaving()
        await tenancy.remove(id, { backup: file })
        const newer = await open({ name: tenancy.name, tenant: [...NOTES, 'CREATE TABLE extra (id int)'] })
        expect(await newer.restore(id)).toMatchObject({ state: 'ready', version: 2 })
    })

    it('is only for one that is suspended, and does no harm twice', async () => {
        const { tenancy, id, file, folder } = await leaving()
        await tenancy.setSuspended(id, false)
        await expect(tenancy.remove(id, { backup: file })).rejects.toMatchObject({ code: 'not_suspended' })
        expect(readdirSync(folder)).toEqual([])
        await tenancy.setSuspended(id, true)
        const [one, two] = await Promise.all([tenancy.remove(id, { backup: file }), tenancy.remove(id, { backup: join(folder, 'other.dump') })])
        expect(one).toEqual(two)
        expect(await tenancy.remove(id, { backup: join(folder, 'other.dump') })).toEqual(one)
        expect(existsSync(join(folder, 'other.dump'))).toBe(false)
        await expect(tenancy.remove(randomUUID(), { backup: file })).rejects.toMatchObject({ code: 'not_found' })
        await expect(tenancy.restore(randomUUID())).rejects.toMatchObject({ code: 'not_found' })
    })

    it('never writes over a backup there already is', async () => {
        const { tenancy, id, file, folder } = await leaving()
        const taken = join(folder, 'taken.dump')
        writeFileSync(taken, 'another client')
        await expect(tenancy.remove(id, { backup: taken })).rejects.toThrow('already')
        expect(readFileSync(taken, 'utf8')).toBe('another client')
        await tenancy.remove(id, { backup: file })
    })
})

describe('when the backup is not to be trusted, nothing is removed', () => {
    const stays = async ({ tenancy, id, database, folder }: Awaited<ReturnType<typeof leaving>>) => {
        expect(await tenancy.inspect(id, read)).toHaveLength(2)
        expect(await databases(tenancy.name)).toEqual([tenancy.name, database])
        expect(existsSync(join(folder, 'backups')) ? readdirSync(join(folder, 'backups')) : []).toEqual([])
        await tenancy.setSuspended(id, false)
        await tenancy.run(id, write('still works'))
    }

    it('because it could not be made', async () => {
        const all = await leaving()
        instead('pg_dump', 'echo "no space left on device" >&2; exit 1')
        await expect(all.tenancy.remove(all.id, { backup: all.file })).rejects.toThrow('no space left')
        await stays(all)
    })

    it('because it can not be opened', async () => {
        const all = await leaving()
        instead('pg_dump', 'for last; do :; done; echo garbage; exit 0')
        await expect(all.tenancy.remove(all.id, { backup: all.file })).rejects.toThrow()
        await stays(all)
    })

    it('because something is missing in it', async () => {
        const all = await leaving()
        const real = process.env.PATH!.split(delimiter).map((folder) => join(folder, 'pg_dump')).find((path) => existsSync(path))!
        instead('pg_dump', `exec ${real} --exclude-table-data=public.notes "$@"`)
        await expect(all.tenancy.remove(all.id, { backup: all.file })).rejects.toThrow('notes')
        await stays(all)
    })

    it('because the program is not installed', async () => {
        const all = await leaving()
        vi.stubEnv('PATH', newFolder())
        await expect(all.tenancy.remove(all.id, { backup: all.file })).rejects.toThrow('pg_dump')
        vi.unstubAllEnvs()
        await stays(all)
    })

    it('nor when the database is gone or is someone else’s', async () => {
        const { tenancy, id, database, file } = await leaving()
        await behindTheScenes(database, `UPDATE tenancy.owner SET tenant_id = '${randomUUID()}'`)
        await expect(tenancy.remove(id, { backup: file })).rejects.toMatchObject({ problem: { code: 'foreign' } })
        expect(await databases(tenancy.name)).toContain(database)
        await tenancy.connections.close()
        await behindTheScenes('postgres', `DROP DATABASE ${database}`)
        await expect(tenancy.remove(id, { backup: file })).rejects.toMatchObject({ problem: { code: 'lost' } })
        expect(await tenancy.list()).toHaveLength(1)
    })
})

it('nothing is written after the backup started, not even by someone who was already in', async () => {
    const { tenancy, id, database, file } = await leaving()
    const tenant = await tenancy.find(id)
    let written = 0
    let isOver = false
    const writer = (async () => { while (!isOver) await tenancy.inspect(tenant, write('late')).then(() => written++, () => new Promise((done) => setTimeout(done, 2))) })()
    await expect.poll(() => written).toBeGreaterThan(5)
    await tenancy.remove(id, { backup: file })
    isOver = true
    await writer
    await tenancy.restore(id)
    expect(await tenancy.inspect(id, read)).toHaveLength(2 + written)
    expect(await databases(tenancy.name)).toEqual([tenancy.name, database])
})

it('one that never got a database of its own is removed without a backup, and what was there stays', async () => {
    const tenancy = await open()
    const database = `${tenancy.name}_acme`
    await behindTheScenes('postgres', `CREATE DATABASE ${database}`)
    await behindTheScenes(database, 'CREATE TABLE payroll (id int)')
    const { id } = await tenancy.create({ slug: 'acme' })
    await tenancy.setSuspended(id, true)
    const file = join(newFolder(), 'acme.dump')
    expect(await tenancy.remove(id, { backup: file })).toMatchObject({ backup: null })
    expect(existsSync(file)).toBe(false)
    expect(await databases(tenancy.name)).toContain(database)
    await expect(tenancy.restore(id)).rejects.toMatchObject({ code: 'no_backup' })
})

it('what a power cut left half removed is finished the next time', async () => {
    const { tenancy, id, database, file } = await leaving()
    await tenancy.remove(id, { backup: file })
    // As if the light went out just before dropping it.
    await tenancy.restore(id)
    await tenancy.connections.close()
    await behindTheScenes(tenancy.name, `UPDATE tenancy.tenants SET removed_at = now(), backup = '${file}'`)
    expect(await databases(tenancy.name)).toContain(database)
    const again = await open({ name: tenancy.name })
    expect(await again.prepareAll()).toEqual({ ready: 0, failed: 0 })
    expect(await databases(tenancy.name)).toEqual([tenancy.name])
    expect(await again.restore(id)).toMatchObject({ state: 'ready' })
})

it('asking twice for it back, even from two programs, never costs the one that came back', async () => {
    const { tenancy, id, database, file } = await leaving()
    await tenancy.remove(id, { backup: file })
    const other = await open({ name: tenancy.name })
    const all = await Promise.allSettled([tenancy.restore(id), tenancy.restore(id), other.restore(id)])
    // Whoever arrives late may be told no.
    expect(all.map(({ status }) => status)).toContain('fulfilled')
    expect(await tenancy.inspect(id, read)).toHaveLength(2)
    expect(await databases(tenancy.name)).toEqual([tenancy.name, database])
    await expect(tenancy.restore(id)).rejects.toMatchObject({ code: 'not_found' })
})

it('one left read-only by a crash works again when it is resumed', async () => {
    const { tenancy, id, database } = await leaving()
    await behindTheScenes('postgres', `ALTER DATABASE ${database} SET default_transaction_read_only = on`)
    await tenancy.connections.close()
    const again = await open({ name: tenancy.name })
    await expect(again.inspect(id, write('no'))).rejects.toMatchObject({ code: '25006' })
    await again.setSuspended(id, false)
    await again.run(id, write('yes'))
    expect(await again.run(id, read)).toHaveLength(3)
})

it('a lost database comes back from any backup of it, but one that is there is never replaced', async () => {
    const { tenancy, id, database, file } = await leaving()
    await tenancy.setSuspended(id, false)
    await tenancy.backup(id, file)
    await tenancy.run(id, write('after'))
    await expect(tenancy.restore(id, { from: file })).rejects.toMatchObject({ code: 'not_lost' })
    expect(await tenancy.run(id, read)).toHaveLength(3)
    const other = await tenancy.create({ slug: 'other' })
    const theirs = `${file}.other`
    await tenancy.backup(other.id, theirs)
    await tenancy.connections.close()
    await behindTheScenes('postgres', `DROP DATABASE ${database}`)
    await tenancy.prepare(id)
    await expect(tenancy.restore(id, { from: theirs })).rejects.toMatchObject({ problem: { code: 'foreign' } })
    expect(await tenancy.restore(id, { from: file })).toMatchObject({ state: 'ready', problem: null, isSuspended: false })
    expect(await tenancy.run(id, read)).toHaveLength(2)
    await expect(tenancy.restore(id)).rejects.toMatchObject({ code: 'not_found' })
    expect(await databases(tenancy.name)).toEqual([tenancy.name, database, other.database])
})

it('copies a crash left behind are swept, but not one that may be in use', async () => {
    const tenancy = await open()
    const scratch = (minutesAgo: number) => `${tenancy.name}~${(Date.now() - minutesAgo * 60_000).toString(36)}~x`
    const [old, busy, recent] = [scratch(61), scratch(90), scratch(59)]
    for (const name of [old, busy, recent]) await behindTheScenes('postgres', `CREATE DATABASE "${name}"`)
    const other = new Connections(server)
    await other.use(busy, (client) => client.query('SELECT 1'))
    await tenancy.prepareAll()
    expect(await databases(tenancy.name)).toEqual([tenancy.name, busy, recent].sort())
    await other.close()
})

it('a restore that fails leaves everything as it was', async () => {
    const { tenancy, id, file } = await leaving()
    await tenancy.remove(id, { backup: file })
    const good = readFileSync(file)
    writeFileSync(file, good.subarray(0, good.length / 2))
    await expect(tenancy.restore(id)).rejects.toThrow()
    expect(await databases(tenancy.name)).toEqual([tenancy.name])
    expect(await tenancy.listRemoved()).toHaveLength(1)
    writeFileSync(file, good)
    expect(await tenancy.restore(id)).toMatchObject({ state: 'ready' })
})

it('a backup can also be made any day, without removing anyone', async () => {
    const { tenancy, id, file } = await leaving()
    await tenancy.setSuspended(id, false)
    await tenancy.backup(id, file)
    await tenancy.run(id, write('after'))
    expect(await tenancy.run(id, read)).toHaveLength(3)
    expect(readFileSync(file).subarray(0, 5).toString()).toBe('PGDMP')
    expect(await databases(tenancy.name)).toHaveLength(2)
    expect(Tenancy.open).toBeTypeOf('function')
})
