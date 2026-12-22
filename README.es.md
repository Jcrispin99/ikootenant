# ikootenant

Una base PostgreSQL por cliente, para Node. Inspirado en [Tenancy for Laravel](https://tenancyforlaravel.com).

[In English](README.md)

```bash
npm install github:Jcrispin99/ikootenant
```

Crea una base para cada cliente, las mantiene todas al día, reparte entre ellas un número limitado de conexiones y cuida que nunca se abra una por otra. No depende de ningún framework web: tú le dices qué cliente es y te da su base.

> Versión 0.1: la usa un proyecto real, pero la forma de usarla todavía puede cambiar.

```js
import { slugFromHost, Tenancy } from 'ikootenant'

const tenancy = await Tenancy.open({
    server: { host: 'localhost', user: 'app', password: '…' }, // tiene que poder crear bases
    name: 'tienda',                                            // central: tienda; clientes: tienda_acme, tienda_globex…
    central: ['CREATE TABLE planes (nombre text)'],
    tenant: ['CREATE TABLE ventas (id uuid PRIMARY KEY, total_centimos int NOT NULL)'],
})

const acme = await tenancy.create({ slug: 'acme' })              // crea tienda_acme y corre sus pasos
await tenancy.run(acme, (db) => db.all('SELECT * FROM ventas'))  // una transacción en tienda_acme

// En un pedido a acme.ejemplo.com:
const cliente = await tenancy.findBySlug(slugFromHost(request.headers.host, 'ejemplo.com') ?? '')
```

Para probarlo solo hace falta tener PostgreSQL instalado: clona este repositorio y corre `npm install && npm run example`.

## De qué se encarga

- **Las bases se crean y se actualizan solas.** Cada paso corre una vez por base, en orden, y ocurre entero o no ocurre. Llama a `prepareAll()` al arrancar: también termina lo que un corte dejó a medias.
- **Una que falla no detiene a las demás.** El cliente se conserva, con `state: 'failed'` y un `problem` que puedes mostrar. `prepare(id)` lo intenta otra vez.
- **Los clientes nunca se mezclan.** Una conexión es de una sola base toda su vida, y cada base sabe de quién es. Un respaldo restaurado en el lugar equivocado se rechaza (`foreign`) sin leerlo.
- **Una base perdida nunca se reemplaza por una vacía.** Se avisa como `lost`, para que alguien busque el respaldo.
- **Las conexiones no se agotan ni se abren dos veces por nada.** `maxConnections` cuenta las de todas las bases juntas. Si están todas tomadas, la que vuelve es para quien espera su misma base; solo cambia de base para alguien que no tiene ninguna suya en camino, o que ya esperó demasiado. Una que lleva un rato sin uso se cierra para quien necesite lugar. Todos son atendidos por turno.

## Referencia

| | |
| --- | --- |
| `Tenancy.open(opciones)` | Prepara la base central. Falla si no puede |
| `tenancy.create({ id?, slug })` | Un cliente nuevo con su base. Mandar otra vez el mismo `id` no hace daño |
| `tenancy.register(db, { id, slug })` | Lo mismo dentro de tu propio cambio en la base central. Después llama a `prepare(id)` |
| `tenancy.prepare(id)` / `prepareAll()` | Pone al día a uno, o a todos los atrasados |
| `tenancy.run(cliente, trabajo)` | Trabaja en su base, en una transacción. Se niega si está suspendido o no está listo |
| `tenancy.inspect(cliente, trabajo)` | Lo mismo sin negarse, para mirar qué anda mal |
| `tenancy.central(trabajo)` | Trabaja en la base central, en una transacción |
| `tenancy.find(id)` / `findBySlug(slug)` / `list()` | `{ id, slug, database, state, problem, version, isSuspended, createdAt }` |
| `tenancy.setSuspended(id, sí)` | Cierra o abre la puerta sin tocar los datos |
| `tenancy.backup(id, archivo)` | Un respaldo en un archivo, ya restaurado aparte y comparado tabla por tabla. Pueden seguir trabajando mientras tanto |
| `tenancy.remove(id, { backup: archivo })` | Borra la base de un cliente suspendido, después de ese respaldo. Si falla, no se borra nada. El slug queda ocupado |
| `tenancy.restore(id)` / `listRemoved()` | Recupera a uno eliminado desde su respaldo, todavía suspendido |
| `tenancy.restore(id, { from: archivo })` | Lo mismo desde otro respaldo, también para uno cuya base se perdió. Nunca sobre una que está ahí |
| `tenancy.close()` | Cuelga. Cierra antes tu servidor |
| `slugFromHost(host, dominio)` | `'acme'` para `acme.ejemplo.com:8080`, o `null` |

El trabajo recibe un `db` con `all(sql, ...valores)`, `get(sql, ...valores)`, `run(sql, ...valores)` y el `client` de [pg](https://node-postgres.com).

Otras opciones: `maxConnections` (60), `prepareAtOnce` (4), `onPrepared(cliente, error?)` para dejar registro o avisar a alguien, y `compatibleFrom`, que se explica abajo.

Lo que se rechaza es un `TenancyError` con su `code`: `busy`, `not_found`, `slug_taken`, `slug_changed`, `slug_invalid`, `suspended`, `not_ready`, `not_suspended`, `not_lost` o `no_backup`. Un `problem` tiene `code`: `lost`, `foreign`, `occupied`, `too_new` o `failed`; este último trae en `cause` el código de PostgreSQL.

Para tus pruebas, `startPostgres(carpeta)` de `ikootenant/testing` levanta un PostgreSQL desechable. Necesita `initdb` y `pg_ctl`, en Mac o Linux.

## Desplegar sin cortes

Si no se dice nada, cada paso rompe lo anterior: después de desplegar, un cliente queda `preparing` hasta que `prepareAll` llega a él, y la versión anterior de tu programa rechaza las bases que la nueva actualizó (`too_new`).

Cuando tus últimos pasos solo agregan (una tabla, una columna con valor por defecto) y tu código nuevo funciona sin ellos, di desde qué versión funciona:

```js
const tenancy = await Tenancy.open({ …, tenant: [paso1, paso2, paso3], compatibleFrom: 2 })
```

Así, los clientes con 2 o 3 pasos están `ready` mientras se ponen al día, y el programa que conocía 2 pasos sigue funcionando con las bases que este lleva a 3. Queda anotado en la base central, y el programa anterior se entera solo.

Para quitar algo, en dos despliegues: primero se deja de usar, y después se quita en un paso que no es compatible con la versión que todavía lo usaba.

## Conviene saber

- Un paso publicado no se edita: se agrega otro. También puede ser una función que recibe `db`.
- Los pasos corren en una transacción, así que `CREATE INDEX CONCURRENTLY` no funciona en ellos.
- Guarda sus tablas en un esquema llamado `tenancy`. En la base central, las tuyas pueden apuntar a `tenancy.tenants (id)`.
- No llames a `run` dentro de otro `run` o `central`: cada uno necesita su conexión y, con muchos a la vez, podrían quedarse esperándose.
- Los respaldos usan `pg_dump` y `pg_restore`: tienen que estar instalados y no ser más viejos que tu PostgreSQL. Un respaldo no va cifrado, y solo lo puede leer el usuario que corre tu programa. Guarda copias en otro disco.
- `restore` busca el respaldo donde `remove` lo dejó.
- Las consultas se cortan a los 15 segundos. Los pasos no.
- PostgreSQL permite 100 conexiones si no se cambia. Con varias copias de tu programa, repártelas con `maxConnections`.

## Lo que todavía no hace

Respaldos programados, un usuario de PostgreSQL por cliente y clientes repartidos en varios servidores.

## Desarrollarlo

`npm test` levanta y borra su propio PostgreSQL. `npm run mutate` cambia el código a propósito para ver si alguna prueba se da cuenta.

MIT
