# ikootenant

One PostgreSQL database per tenant, for Node. Inspired by [Tenancy for Laravel](https://tenancyforlaravel.com).

[En español](README.es.md)

```bash
npm install github:Jcrispin99/ikootenant
```

It creates a database for each of your clients, keeps them all up to date, shares a limited number of connections among them, and makes sure one is never opened as another. It does not know about web frameworks: you tell it which tenant, it gives you their database.

> Version 0.1: it is used by one real project, but the API may still change.

```js
import { slugFromHost, Tenancy } from 'ikootenant'

const tenancy = await Tenancy.open({
    server: { host: 'localhost', user: 'app', password: '…' }, // has to be able to create databases
    name: 'shop',                                              // central: shop — tenants: shop_acme, shop_globex…
    central: ['CREATE TABLE plans (name text)'],
    tenant: ['CREATE TABLE sales (id uuid PRIMARY KEY, total_cents int NOT NULL)'],
})

const acme = await tenancy.create({ slug: 'acme' })            // creates shop_acme and runs its steps
await tenancy.run(acme, (db) => db.all('SELECT * FROM sales')) // a transaction in shop_acme

// In a request to acme.example.com:
const tenant = await tenancy.findBySlug(slugFromHost(request.headers.host, 'example.com') ?? '')
```

Try it with nothing but PostgreSQL installed: clone this repository, then `npm install && npm run example`.

## What it takes care of

- **Databases are created and updated by themselves.** Steps run once per database, in order, each one whole or not at all. Call `prepareAll()` when your program starts: it also finishes what a crash cut off.
- **One that fails does not stop the others.** The tenant is kept, with `state: 'failed'` and a `problem` you can show. `prepare(id)` tries again.
- **Tenants never mix.** A connection belongs to one database for its whole life, and each database knows whose it is. A backup restored in the wrong place is refused (`foreign`), not read.
- **A lost database is never replaced by an empty one.** It is reported as `lost`, so someone looks for the backup.
- **Connections do not run out, and are not opened twice for nothing.** `maxConnections` counts every database together. When all are taken, one that comes back goes to whoever waits for its database; it only changes database for someone with none of theirs on its way, or who waited too long. One that has rested for a while is closed for whoever needs a place. Everyone is served in turn.

## API

| | |
| --- | --- |
| `Tenancy.open(options)` | Prepares the central database. Throws if it can't |
| `tenancy.create({ id?, slug })` | A new tenant with its database. Sending the same `id` again does no harm |
| `tenancy.register(db, { id, slug })` | The same inside your own change to the central database. Then call `prepare(id)` |
| `tenancy.prepare(id)` / `prepareAll()` | Brings one, or everyone who is behind, up to date |
| `tenancy.run(tenant, work)` | Works in their database, in a transaction. Refuses if it is suspended or not ready |
| `tenancy.inspect(tenant, work)` | The same without refusing, to look at what is wrong |
| `tenancy.central(work)` | Works in the central database, in a transaction |
| `tenancy.find(id)` / `findBySlug(slug)` / `list()` | `{ id, slug, database, state, problem, version, isSuspended, createdAt }` |
| `tenancy.setSuspended(id, yes)` | Closes or opens the door without touching the data |
| `tenancy.backup(id, file)` | A backup in one file, already restored somewhere else and compared, table by table. They can keep working meanwhile |
| `tenancy.remove(id, { backup: file })` | Drops the database of a suspended tenant, after such a backup. If it fails, nothing is removed. The slug stays taken |
| `tenancy.restore(id)` / `listRemoved()` | Brings back a removed one from its backup, still suspended |
| `tenancy.restore(id, { from: file })` | The same from another backup, also for one whose database was lost. Never over one that is there |
| `tenancy.close()` | Hangs up. Close your server first |
| `slugFromHost(host, domain)` | `'acme'` for `acme.example.com:8080`, or `null` |

`work` receives a `db` with `all(sql, ...values)`, `get(sql, ...values)`, `run(sql, ...values)` and the `client` from [pg](https://node-postgres.com).

Other options: `maxConnections` (60), `prepareAtOnce` (4), `onPrepared(tenant, error?)` to keep a record or warn someone, and `compatibleFrom`, below.

What is refused is a `TenancyError` with a `code`: `busy`, `not_found`, `slug_taken`, `slug_changed`, `slug_invalid`, `suspended`, `not_ready`, `not_suspended`, `not_lost` or `no_backup`. A `problem` has a `code`: `lost`, `foreign`, `occupied`, `too_new` or `failed`, the last one with PostgreSQL's own code in `cause`.

For your tests, `startPostgres(folder)` from `ikootenant/testing` runs a throwaway PostgreSQL. It needs `initdb` and `pg_ctl`, on Mac or Linux.

## Deploying without stopping

By default each step breaks what came before: after a deploy, a tenant is `preparing` until `prepareAll` reaches it, and the previous version of your program refuses the databases the new one upgraded (`too_new`).

When your latest steps only add (a table, a column with a default) and your new code still works without them, say from which version it works:

```js
const tenancy = await Tenancy.open({ …, tenant: [step1, step2, step3], compatibleFrom: 2 })
```

Then tenants with 2 or 3 steps are `ready` while they are brought up to date, and the program that knew 2 steps keeps working with the databases this one takes to 3. It is written down in the central database, so the older program finds out by itself.

To take something away, do it in two deploys: first stop using it, then remove it in a step that is not compatible with the version that still used it.

## Good to know

- Never edit a step that was released: add another one. A step can also be a function that receives `db`.
- Steps run in a transaction, so `CREATE INDEX CONCURRENTLY` does not work in them.
- It keeps its own tables in a schema called `tenancy`. Your tables can reference `tenancy.tenants (id)` in the central database.
- Do not call `run` inside another `run` or `central`: each one needs its own connection, and with many at once they could end up waiting for each other.
- Backups use `pg_dump` and `pg_restore`: they have to be installed, and not older than your PostgreSQL. A backup is not encrypted, and only the user running your program can read it. Keep copies on another disk.
- `restore` looks for the backup where `remove` left it.
- Queries are cut after 15 seconds. Steps are not.
- PostgreSQL allows 100 connections by default. With several copies of your program, share them out with `maxConnections`.

## What it does not do yet

Scheduled backups, one PostgreSQL user per tenant, and tenants spread over several servers.

## Developing

`npm test` starts and removes its own PostgreSQL. `npm run mutate` changes the code on purpose to see if some test notices.

MIT
