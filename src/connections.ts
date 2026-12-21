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
}

interface Waiting {
    database: string
    /** Hands over a place, with its line when it is one for the same database. */
    give: (line?: Client | Promise<void>) => void
}

const CONNECT_MS = 5_000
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
    /** From the one unused for longest to the latest. Nobody waits while there are any. */
    #resting: Resting[] = []
    #waiting: Waiting[] = []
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
            this.#leave()
            throw error
        }
        this.#putBack(database, client)
        return result
    }

    /** Only the resting ones: whoever is working finishes first. */
    async close(): Promise<void> {
        this.#isClosed = true
        await Promise.all(this.#resting.map((one) => this.#dismiss(one)))
    }

    async #take(database: string): Promise<Client> {
        const ready = this.#resting.findLast((one) => one.database === database)
        if (ready) return this.#wake(ready)
        if (this.#open < this.#limits.limit) this.#open++
        else {
            const [oldest] = this.#resting
            const given = oldest ? await hangUp(this.#wake(oldest)) : await this.#turn(database)
            if (given) return given
        }
        return this.#connect(database)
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
            this.#leave()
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
        const next = this.#waiting.shift()
        if (!next && this.#isClosed) void hangUp(client).then(() => this.#leave())
        else if (!next) {
            const one: Resting = { database, client, timer: setTimeout(() => void this.#dismiss(one), this.#limits.idleMs) }
            one.timer.unref()
            this.#resting.push(one)
        } else if (next.database === database) next.give(client)
        // The place changes hands at once: whoever gets it can no longer give up waiting while the old line closes.
        else next.give(hangUp(client))
    }

    /** The line is gone; its place goes to whoever is waiting. */
    #leave(): void {
        const next = this.#waiting.shift()
        if (next) next.give()
        else this.#open--
    }

    #turn(database: string): Promise<Client | void> {
        return new Promise((done, fail) => {
            const mine: Waiting = {
                database,
                give: (line) => {
                    clearTimeout(timer)
                    done(line)
                },
            }
            const timer = setTimeout(() => {
                this.#waiting = this.#waiting.filter((other) => other !== mine)
                fail(new TenancyError('busy', 'Every connection is taken. Try again.'))
            }, this.#limits.patienceMs)
            this.#waiting.push(mine)
        })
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
