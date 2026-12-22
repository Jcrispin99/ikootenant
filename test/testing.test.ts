import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { Tenancy } from '../src/index.js'
import { startPostgres } from '../src/testing.js'

it('starts a PostgreSQL in a folder, finds it if it was left running, and keeps what it had', async () => {
    const folder = mkdtempSync(join('/tmp', `ikootenant-test-${process.pid}-`))
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }))
    const { server } = startPostgres(folder, { user: 'someone' })
    expect(server).toEqual({ host: folder, user: 'someone' })
    const first = await Tenancy.open({ server, name: 'app', tenant: [] })
    await first.create({ slug: 'acme' })
    await first.close()
    startPostgres(folder, { user: 'someone' }).stop()
    const again = startPostgres(folder, { user: 'someone' })
    const second = await Tenancy.open({ server: again.server, name: 'app', tenant: [] })
    expect(await second.list()).toMatchObject([{ slug: 'acme', state: 'ready' }])
    await second.close()
    again.stop()
    again.stop()
}, 20_000)
