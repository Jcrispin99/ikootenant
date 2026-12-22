import { afterEach, beforeEach, describe, expect, inject, it } from 'vitest'
import { Connections, inDatabase } from '../src/connections.js'
import { newName } from './harness.js'

const server = { host: inject('postgres'), user: 'postgres' }
const idOf = async (connections: Connections, database: string) => connections.use(database, async (client) => (await client.query('SELECT pg_backend_pid() AS id')).rows[0].id as number)
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms))

describe('talking to many databases', () => {
    const databases = [newName(), newName(), newName()] as const
    const [one, two, three] = databases
    let connections: Connections

    const toEach = async (order: (name: string) => string) => {
        const apart = new Connections(server, { limit: 1 })
        for (const name of databases) await apart.use('postgres', (client) => client.query(order(name)))
        await apart.close()
    }

    beforeEach(async () => {
        connections = new Connections(server, { limit: 2, idleMs: 60_000, patienceMs: 300 })
        await toEach((name) => `CREATE DATABASE ${name}`)
    })
    afterEach(async () => {
        await connections.close()
        await toEach((name) => `DROP DATABASE ${name} WITH (FORCE)`)
    })
    /** Keeps a line busy until told. */
    const hold = (database: string, pool = connections) => {
        const { promise, resolve } = Promise.withResolvers<void>()
        return { release: resolve, done: pool.use(database, () => promise) }
    }

    it('keeps the line open for the next one who needs the same database', async () => {
        const first = await idOf(connections, one)
        expect(await idOf(connections, one)).toBe(first)
        expect(await idOf(connections, two)).not.toBe(first)
        expect(await idOf(connections, one)).toBe(first)
    })

    it('never opens more than allowed: it gives up the line nobody has used for longest', async () => {
        await idOf(connections, one)
        const kept = await idOf(connections, two)
        await idOf(connections, three)
        expect(connections.open).toBe(2)
        expect(await idOf(connections, two)).toBe(kept)
    })

    it('makes the rest wait their turn, in order and whatever database they want', async () => {
        const [first, second] = [hold(one), hold(two)]
        const served: string[] = []
        const waiting = [three, one, one].map((database, turn) => connections.use(database, async () => void served.push(`${turn}`)))
        await new Promise((done) => setTimeout(done, 50))
        expect(served).toEqual([])
        first.release()
        await Promise.all(waiting)
        expect(served).toEqual(['0', '1', '2'])
        second.release()
        await Promise.all([first.done, second.done])
        expect(connections.open).toBe(2)
    })

    it('does not let anyone slip in while a line is being changed for another', async () => {
        await idOf(connections, one)
        await idOf(connections, two)
        const busy = [hold(three), hold(two)]
        await expect(Promise.any([idOf(connections, one), idOf(connections, three)])).rejects.toMatchObject({ errors: [{ code: 'busy' }, { code: 'busy' }] })
        expect(connections.open).toBe(2)
        busy.forEach(({ release }) => release())
        await Promise.all(busy.map(({ done }) => done))
    })

    it('says so when it takes too long, and the turn is not lost', async () => {
        const busy = [hold(one), hold(two)]
        await expect(idOf(connections, three)).rejects.toMatchObject({ name: 'TenancyError', code: 'busy' })
        busy.forEach(({ release }) => release())
        await Promise.all(busy.map(({ done }) => done))
        await expect(idOf(connections, three)).resolves.toBeGreaterThan(0)
    })

    it('a line that comes back goes to whoever waits for its database, before changing it for someone else', async () => {
        const lines = [await idOf(connections, one), await idOf(connections, two)]
        const [first, second] = [hold(one), hold(two)]
        const waiting = [idOf(connections, two), idOf(connections, one)]
        first.release()
        second.release()
        expect(await Promise.all(waiting)).toEqual([lines[1], lines[0]])
        await Promise.all([first.done, second.done])
    })

    it('waits for a line of its database that is on its way, instead of closing one that rests', async () => {
        const resting = await idOf(connections, two)
        const mine = await idOf(connections, one)
        const busy = hold(one)
        const waiting = idOf(connections, one)
        busy.release()
        expect(await waiting).toBe(mine)
        expect(await idOf(connections, two)).toBe(resting)
        await busy.done
    })

    it('a line that comes back rests, rather than changing for someone whose own line is on its way', async () => {
        const lines = [await idOf(connections, one), await idOf(connections, two)]
        const [first, second] = [hold(one), hold(two)]
        const waiting = idOf(connections, one)
        second.release()
        await second.done
        first.release()
        expect(await waiting).toBe(lines[0])
        expect(await idOf(connections, two)).toBe(lines[1])
        await first.done
    })

    it('does not wait for its own line when one rested for a while: nobody is about to use it', async () => {
        const resting = await idOf(connections, two)
        const mine = await idOf(connections, one)
        await new Promise((done) => setTimeout(done, 80))
        const busy = hold(one)
        const waiting = idOf(connections, one)
        busy.release()
        expect(await waiting).not.toBe(mine)
        expect(await waiting).not.toBe(resting)
        await busy.done
    })

    it('when more wait for a database than lines of it are on their way, the rest take one that rests', async () => {
        await idOf(connections, two)
        const mine = await idOf(connections, one)
        const busy = hold(one)
        const waiting = [idOf(connections, one), idOf(connections, one)]
        busy.release()
        const [first, second] = await Promise.all(waiting)
        expect(first).toBe(mine)
        expect(second).not.toBe(mine)
        await busy.done
    })

    it('only counts who waits for the same database', async () => {
        const wide = new Connections(server, { limit: 3, idleMs: 60_000, patienceMs: 300 })
        const resting = await idOf(wide, three)
        const lines = [await idOf(wide, one), await idOf(wide, two)]
        const busy = [hold(one, wide), hold(two, wide)]
        const waiting = [idOf(wide, two), idOf(wide, one)]
        busy.forEach(({ release }) => release())
        expect(await Promise.all(waiting)).toEqual([lines[1], lines[0]])
        expect(await idOf(wide, three)).toBe(resting)
        await Promise.all(busy.map(({ done }) => done))
        await wide.close()
    })

    it('does not wait for a line that went wrong', async () => {
        await idOf(connections, two)
        await expect(connections.use(one, () => Promise.reject(new Error('se cortó')))).rejects.toThrow('se cortó')
        const busy = hold(one)
        const waiting = [idOf(connections, one), idOf(connections, one)]
        busy.release()
        const [first, second] = await Promise.all(waiting)
        expect(second).not.toBe(first)
        await busy.done
    })

    it('a line that changes hands is still on its way for whoever comes next', async () => {
        await idOf(connections, two)
        const mine = await idOf(connections, one)
        const first = hold(one)
        const second = hold(one)
        first.release()
        await first.done
        const waiting = idOf(connections, one)
        second.release()
        expect(await waiting).toBe(mine)
        await second.done
    })

    it('whoever is served in time takes nothing more later', async () => {
        const lines = [await idOf(connections, one), await idOf(connections, two)]
        const busy = hold(one)
        const waiting = idOf(connections, one)
        busy.release()
        expect(await waiting).toBe(lines[0])
        await pause(80)
        expect(await idOf(connections, two)).toBe(lines[1])
        expect(await idOf(connections, one)).toBe(lines[0])
        await busy.done
    })

    it('a line nobody of its database waits for goes to whoever waited too long for their own', async () => {
        const [first, second] = [hold(one), hold(two)]
        const waiting = idOf(connections, one)
        await pause(80)
        second.release()
        await expect(waiting).resolves.toBeGreaterThan(0)
        first.release()
        await Promise.all([first.done, second.done])
    })

    it('a place that frees up goes to whoever waits, even with a line of theirs on its way', async () => {
        const busy = hold(two)
        const broken = connections.use(one, async () => {
            await pause(20)
            throw new Error('se cortó')
        })
        const waiting = idOf(connections, two)
        await expect(broken).rejects.toThrow('se cortó')
        await expect(waiting).resolves.toBeGreaterThan(0)
        busy.release()
        await busy.done
    })

    it('knows that a database whose lines all went away has none on its way', async () => {
        await expect(connections.use(two, () => Promise.reject(new Error('se cortó')))).rejects.toThrow('se cortó')
        const busy = [hold(one), hold(one)]
        const served: string[] = []
        const waiting = [two, one].map((database) => connections.use(database, async () => void served.push(database)))
        busy[0]!.release()
        await waiting[0]
        expect(served).toEqual([two])
        busy[1]!.release()
        await Promise.all([...waiting, ...busy.map(({ done }) => done)])
    })

    it('does not wait long for a line of its database that someone keeps: it takes one that rests', async () => {
        await idOf(connections, two)
        const busy = hold(one)
        await expect(idOf(connections, one)).resolves.toBeGreaterThan(0)
        busy.release()
        await busy.done
    })

    it('still serves first whoever has no line of their database on its way', async () => {
        const busy = [hold(one), hold(one)]
        const served: string[] = []
        const waiting = [two, one].map((database) => connections.use(database, async () => void served.push(database)))
        busy[0]!.release()
        await waiting[0]
        expect(served).toEqual([two])
        busy[1]!.release()
        await Promise.all([...waiting, ...busy.map(({ done }) => done)])
        expect(served).toEqual([two, one])
    })

    it('hands the same line to whoever waits for the same database', async () => {
        const tight = new Connections(server, { limit: 1, patienceMs: 2_000 })
        const first = await idOf(tight, one)
        const holding = tight.use(one, () => new Promise((done) => setTimeout(done, 40)))
        expect(await idOf(tight, one)).toBe(first)
        await holding
        await tight.close()
    })

    it('whoever waits always gets the database they asked for', async () => {
        const tight = new Connections(server, { limit: 1, patienceMs: 2_000 })
        const nameOf = (database: string) => tight.use(database, async (client) => (await client.query('SELECT current_database() AS name')).rows[0].name)
        const asked = [one, two, two, one, three, one]
        expect(await Promise.all(asked.map(nameOf))).toEqual(asked)
        await tight.close()
    })

    it('one who gives up does not take the others out of the line', async () => {
        const tight = new Connections(server, { limit: 1, patienceMs: 100 })
        const holding = tight.use(one, () => new Promise((done) => setTimeout(done, 130)))
        const impatient = idOf(tight, two)
        await new Promise((done) => setTimeout(done, 60))
        const patient = idOf(tight, three)
        await expect(impatient).rejects.toMatchObject({ code: 'busy' })
        await expect(patient).resolves.toBeGreaterThan(0)
        await holding
        await tight.close()
    })

    it('gives the place to the next one also when the work before failed', async () => {
        const tight = new Connections(server, { limit: 1, patienceMs: 2_000 })
        const broken = tight.use(one, async () => {
            await new Promise((done) => setTimeout(done, 40))
            throw new Error('se cortó')
        })
        const next = idOf(tight, two)
        await expect(broken).rejects.toThrow('se cortó')
        expect(await next).toBeGreaterThan(0)
        await tight.close()
        expect(tight.open).toBe(0)
    })

    it('does not lose a place when someone gives up just as it is being handed over', async () => {
        const tight = new Connections(server, { limit: 1, patienceMs: 40 })
        for (let ms = 36; ms <= 44; ms++) {
            const holding = tight.use(one, () => new Promise((done) => setTimeout(done, ms)))
            await Promise.allSettled([holding, idOf(tight, two)])
        }
        await expect(idOf(tight, three)).resolves.toBeGreaterThan(0)
        await tight.close()
        expect(tight.open).toBe(0)
    })

    it('does not reuse a line where something went wrong', async () => {
        const first = await idOf(connections, one)
        await expect(connections.use(one, (client) => client.query('SELECT nada'))).rejects.toThrow('nada')
        expect(connections.open).toBe(0)
        expect(await idOf(connections, one)).not.toBe(first)
    })

    it('does not lose its place when a database can not be opened', async () => {
        for (let time = 0; time < 3; time++) await expect(idOf(connections, 'no_existe')).rejects.toMatchObject({ code: '3D000' })
        expect(connections.open).toBe(0)
        await expect(idOf(connections, one)).resolves.toBeGreaterThan(0)
    })

    it('survives the server cutting the lines that were resting', async () => {
        const first = await idOf(connections, one)
        const other = new Connections(server)
        await other.use('postgres', (client) => client.query('SELECT pg_terminate_backend($1)', [first]))
        await other.close()
        await expect.poll(() => connections.open).toBe(0)
        expect(await idOf(connections, one)).not.toBe(first)
    })

    it('keeps nothing open once closed, not even the line of whoever was still working', async () => {
        const busy = hold(one)
        await idOf(connections, two)
        await connections.close()
        expect(connections.open).toBe(1)
        busy.release()
        await busy.done
        await expect.poll(() => connections.open).toBe(0)
    })

    it('lets go only of the line the server cut', async () => {
        const kept = await idOf(connections, one)
        const cut = await idOf(connections, two)
        const other = new Connections(server)
        await other.use('postgres', (client) => client.query('SELECT pg_terminate_backend($1)', [cut]))
        await other.close()
        await expect.poll(() => connections.open).toBe(1)
        expect(await idOf(connections, one)).toBe(kept)
        expect(await idOf(connections, two)).not.toBe(cut)
    })

    it('a line back at work is not let go for the silence before', async () => {
        const brief = new Connections(server, { idleMs: 40 })
        await idOf(brief, one)
        const slow = brief.use(one, async (client) => {
            await pause(80)
            return (await client.query('SELECT 1 AS one')).rows[0].one
        })
        await expect(slow).resolves.toBe(1)
        await brief.close()
    })

    it('lets go of a line after a while of silence', async () => {
        const brief = new Connections(server, { idleMs: 40 })
        await idOf(brief, one)
        expect(brief.open).toBe(1)
        await expect.poll(() => brief.open).toBe(0)
    })

    describe('a change', () => {
        beforeEach(() => inDatabase(connections, one, (db) => db.run('CREATE TABLE notes (text TEXT NOT NULL)')))
        const notes = () => inDatabase(connections, one, (db) => db.all('SELECT text FROM notes'))

        it('happens whole or not at all', async () => {
            expect(await inDatabase(connections, one, (db) => db.run("INSERT INTO notes VALUES ('a'), ('b')"))).toBe(2)
            const broken = inDatabase(connections, one, async (db) => {
                await db.run("INSERT INTO notes VALUES ('c')")
                throw new Error('se cortó')
            })
            await expect(broken).rejects.toThrow('se cortó')
            expect(await notes()).toEqual([{ text: 'a' }, { text: 'b' }])
            expect(await inDatabase(connections, one, (db) => db.get('SELECT text FROM notes WHERE text = $1', 'b'))).toEqual({ text: 'b' })
        })

        it('is never told as done when the database undid it', async () => {
            const hidden = inDatabase(connections, one, async (db) => {
                await db.run("INSERT INTO notes VALUES ('c')")
                await db.run('SELECT nada').catch(() => {})
            })
            await expect(hidden).rejects.toThrow('rolled')
            expect(await notes()).toEqual([])
        })
    })
})
