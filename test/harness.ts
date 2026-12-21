import { randomBytes } from 'node:crypto'
import { inject, onTestFinished } from 'vitest'
import { Connections, Tenancy, type TenancyOptions } from '../src/index.js'

export const server = { host: inject('postgres'), user: 'postgres' }
/** Every test has databases of its own. */
export const newName = () => `t_${randomBytes(5).toString('hex')}`

/** Something asked straight to PostgreSQL, the way someone with the server's password would. */
export async function behindTheScenes(database: string, ...orders: string[]): Promise<any[]> {
    const apart = new Connections(server, { limit: 1 })
    let rows: any[] = []
    for (const order of orders) rows = await apart.use(database, async (client) => (await client.query(order)).rows)
    await apart.close()
    return rows
}

export const NOTES = ['CREATE TABLE notes (text text NOT NULL)']

/** Its databases go away with the test. */
export async function open(options: Partial<TenancyOptions> = {}): Promise<Tenancy> {
    const name = options.name ?? newName()
    onTestFinished(async () => {
        for (const { datname } of await behindTheScenes('postgres', `SELECT datname FROM pg_database WHERE datname LIKE '${name}%'`)) await behindTheScenes('postgres', `DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`)
    })
    const tenancy = await Tenancy.open({ server, name, tenant: NOTES, ...options })
    onTestFinished(() => tenancy.close())
    return tenancy
}
