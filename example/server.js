/**
 * A guestbook for every company, each one in its own database.
 * Run `npm run example`: it starts a PostgreSQL of its own inside data/.
 */
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { slugFromHost, Tenancy, TenancyError } from 'pg-tenancy'
import { startPostgres } from 'pg-tenancy/testing'

const PORT = Number(process.env.PORT ?? 3000)
const postgres = startPostgres(resolve('data'))
const tenancy = await Tenancy.open({
    server: postgres.server,
    name: 'guestbook',
    central: [`CREATE TABLE companies (id uuid PRIMARY KEY REFERENCES tenancy.tenants, name text NOT NULL)`],
    tenant: [`CREATE TABLE visits (at timestamptz NOT NULL DEFAULT now())`],
    onPrepared: ({ slug, state, problem }) => console.log(`${slug}: ${state}`, problem?.message ?? ''),
})

/** Yours and ours in one change; the database is prepared after it is confirmed. */
async function addCompany(slug, name) {
    const id = crypto.randomUUID()
    await tenancy.central(async (db) => {
        await tenancy.register(db, { id, slug })
        await db.run('INSERT INTO companies (id, name) VALUES ($1, $2)', id, name)
    })
    return tenancy.prepare(id)
}
if (!(await tenancy.list()).length) {
    await addCompany('acme', 'Acme')
    await addCompany('globex', 'Globex')
}

const STATUS = { not_found: 404, suspended: 403, not_ready: 503, busy: 503 }
const server = createServer(async (request, response) => {
    // A browser also asks for /favicon.ico by itself: only the page is a visit.
    if (request.url !== '/') return response.writeHead(404).end()
    try {
        const tenant = await tenancy.findBySlug(slugFromHost(request.headers.host, 'localhost') ?? '')
        const { visits } = await tenancy.run(tenant, async (db) => {
            await db.run('INSERT INTO visits DEFAULT VALUES')
            return db.get('SELECT count(*)::int AS visits FROM visits')
        })
        response.end(`${tenant.slug} has had ${visits} visits. They live in ${tenant.database}.\n`)
    } catch (error) {
        response.statusCode = (error instanceof TenancyError && STATUS[error.code]) || 500
        response.end(`${error instanceof TenancyError ? error.message : 'Something failed.'}\n`)
    }
}).listen(PORT, () => console.log(`http://acme.localhost:${PORT}\nhttp://globex.localhost:${PORT}`))

let leaving
const leave = () => (leaving ??= new Promise((done) => (server.close(done), server.closeAllConnections())).then(() => tenancy.close()).then(() => (postgres.stop(), process.exit(0))))
process.on('SIGINT', leave).on('SIGTERM', leave)

// Whatever was cut off or is behind is finished while the server already answers.
void tenancy.prepareAll()
