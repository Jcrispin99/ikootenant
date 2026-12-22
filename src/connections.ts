import { Client, type ClientConfig, type QueryResultRow } from 'pg'
import { TenancyError } from './errors.js'

interface Limits {
    /** How many lines may be open at once, counting every database: PostgreSQL has a maximum for all of them. */
    limit?: number
    /** How long a line waits for the next one who needs it. */
    idleMs?: number
    /** How long someone waits for a line. */
    patienceMs?: number
}

interface Resting {
    database: string
    client: Client
    timer: NodeJS.Timeout
    /** When it came back. */
    since: number
}

interface Waiting {
    database: string
    /** It waited long enough for a line of its own database: whatever comes back is good. */
    isNeedy: boolean
    /** Hands over a place, with its line when it is one for the same database. */
    give: (line?: Client | Promise<void>) => void
}

const CONNECT_MS = 5_000
/**
 * Lines come back within a moment. Someone waits that long for one of their
 * own, which may be held by a long job like a backup; and one that rested
 * longer is not about to be used again.
 */
const MOMENT_MS = 50
/** Nobody should hold a line for longer than this. */
const LONGEST_QUERY_MS = 15_000

/** One that is already broken has nothing left to say goodbye to. */
const hangUp = (client: Client) => client.end().catch(() => {})

/**
 * The lines to PostgreSQL. A line belongs to one database for its whole life,
 * so nothing of a tenant can be left behind in the line of another. Places
 * are handed over, never left free for someone who has not waited.
 */
export class Connections {
    /** From the one unused for longest to the latest. Someone may wait meanwhile, for a line of their own that is on its way. */
    #resting: Resting[] = []
    #waiting: Waiting[] = []
    /** The lines of each database that are working, opening or changing hands: they will come back. */
    readonly #taken = new Map<string, number>()
    #open = 0
    #isClosed = false
    readonly #limits: Required<Limits>

    constructor(
        readonly server: ClientConfig,
        { limit = 60, idleMs = 30_000, patienceMs = 10_000 }: Limits = {},
    ) {
        this.#limits = { limit, idleMs, patienceMs }
    }

    get open(): number {
        return this.#open
    }

    async use<T>(database: string, work: (client: Client) => Promise<T>): Promise<T> {
        const client = await this.#take(database)
        let result: T
        try {
            result = await work(client)
        } catch (error) {
            // Whatever was left half done goes away with the line.
            await hangUp(client)
            this.#lost(database)
            throw error
        }
        this.#putBack(database, client)
        return result
    }

    #count(database: string, change: 1 | -1): void {
        const taken = (this.#taken.get(database) ?? 0) + change
        if (taken) this.#taken.set(database, taken)
        else this.#taken.delete(database)
    }

    /** A line of this database that will not come back. */
    #lost(database: string): void {
        this.#count(database, -1)
        this.#leave()
    }

    /** Only the resting ones: whoever is working finishes first. */
    async close(): Promise<void> {
        this.#isClosed = true
        await Promise.all(this.#resting.map((one) => this.#dismiss(one)))
    }

    async #take(database: string): Promise<Client> {
        const ready = this.#resting.findLast((one) => one.database === database)
        const room = ready ?? this.#room(database)
        // Whoever hands over a line or a place counts it for the one waiting.
        if (!room) return (await this.#turn(database)) ?? this.#connect(database)
        this.#count(database, 1)
        if (ready) return this.#wake(ready)
        if (room === 'free') this.#open++
        else await hangUp(this.#wake(room))
        return this.#connect(database)
    }

    /**
     * What it takes to open a line for this database now: a free place, or a
     * resting line to close. Nothing when every place is taken and no line
     * rests, or when one of its own is on its way and the ones resting are
     * about to be used: closing one of those would only add work.
     */
    #room(database: string): 'free' | Resting | undefined {
        if (this.#open < this.#limits.limit) return 'free'
        const [oldest] = this.#resting
        if (!oldest) return undefined
        const ahead = this.#waiting.filter((one) => one.database === database).length
        const isComing = Date.now() - oldest.since < MOMENT_MS && ahead < (this.#taken.get(database) ?? 0)
        return isComing ? undefined : oldest
    }

    async #connect(database: string): Promise<Client> {
        const client = new Client({
            ...this.server,
            database,
            connectionTimeoutMillis: CONNECT_MS,
            statement_timeout: LONGEST_QUERY_MS,
            idle_in_transaction_session_timeout: LONGEST_QUERY_MS,
        })
        // The server can cut a line that was resting; one in use fails by itself.
        client.on('error', () => {
            const cut = this.#resting.find((one) => one.client === client)
            if (cut) void this.#dismiss(cut)
        })
        try {
            await client.connect()
        } catch (error) {
            this.#lost(database)
            throw error
        }
        return client
    }

    #wake(one: Resting): Client {
        clearTimeout(one.timer)
        this.#resting = this.#resting.filter((other) => other !== one)
        return one.client
    }

    async #dismiss(one: Resting): Promise<void> {
        await hangUp(this.#wake(one))
        this.#leave()
    }

    #putBack(database: string, client: Client): void {
        this.#count(database, -1)
        const next = this.#next(database)
        if (!next && this.#isClosed) void hangUp(client).then(() => this.#leave())
        else if (!next) {
            const one: Resting = { database, client, since: Date.now(), timer: setTimeout(() => void this.#dismiss(one), this.#limits.idleMs) }
            one.timer.unref()
            this.#resting.push(one)
        } else if (next.database === database) this.#hand(next, client)
        // The place changes hands at once: whoever gets it can no longer give up waiting while the old line closes.
        else this.#hand(next, hangUp(client))
    }

    /** The line is gone; its place goes to whoever is waiting. */
    #leave(): void {
        const next = this.#next()
        if (next) this.#hand(next)
        else this.#open--
    }

    /**
     * Who gets a line of this database that comes back, or a free place: the
     * first one waiting for its database, or for one that has no line on its
     * way. A line that changes database opens again, so otherwise it only goes
     * to someone who waited too long, and if nobody did it rests. A free place
     * is for anyone.
     */
    #next(database?: string): Waiting | undefined {
        const fits = this.#waiting.find((one) => one.database === database || !this.#taken.has(one.database)) ?? this.#waiting.find((one) => one.isNeedy)
        return fits ?? (database === undefined ? this.#waiting[0] : undefined)
    }

    #hand(next: Waiting, line?: Client | Promise<void>): void {
        this.#count(next.database, 1)
        next.give(line)
    }

    #turn(database: string): Promise<Client | void> {
        return new Promise((done, fail) => {
            const stopWaiting = () => {
                clearTimeout(timer)
                clearTimeout(enough)
                this.#waiting = this.#waiting.filter((other) => other !== mine)
            }
            const mine: Waiting = {
                database,
                isNeedy: false,
                give: (line) => {
                    stopWaiting()
                    done(line)
                },
            }
            const timer = setTimeout(() => {
                stopWaiting()
                fail(new TenancyError('busy', 'Every connection is taken. Try again.'))
            }, this.#limits.patienceMs)
            const enough = setTimeout(() => this.#waitedEnough(mine), MOMENT_MS)
            this.#waiting.push(mine)
        })
    }

    /** From now on whatever is free is good for it, starting with a line that rests. */
    #waitedEnough(mine: Waiting): void {
        mine.isNeedy = true
        const [oldest] = this.#resting
        if (oldest) this.#hand(mine, hangUp(this.#wake(oldest)))
    }
}

/** What can be asked of one database. */
export class Db {
    constructor(readonly client: Client) {}

    async all<T extends QueryResultRow>(sql: string, ...values: unknown[]): Promise<T[]> {
        return (await this.client.query<T>(sql, values)).rows
    }

    async get<T extends QueryResultRow>(sql: string, ...values: unknown[]): Promise<T | undefined> {
        return (await this.all<T>(sql, ...values))[0]
    }

    /** Returns how many rows changed. */
    async run(sql: string, ...values: unknown[]): Promise<number> {
        return (await this.client.query(sql, values)).rowCount ?? 0
    }
}

/** Runs something whole or not at all: a failure drops the line, and with it all that was not confirmed. */
export function inDatabase<T>(connections: Connections, database: string, work: (db: Db) => Promise<T>): Promise<T> {
    return connections.use(database, async (client) => {
        await client.query('BEGIN')
        const result = await work(new Db(client))
        const { command } = await client.query('COMMIT')
        // After a failed query PostgreSQL answers a COMMIT by undoing everything, without complaining.
        if (command !== 'COMMIT') throw new Error('PostgreSQL rolled the change back.')
        return result
    })
}
