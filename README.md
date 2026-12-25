# kysely-cloudflare

A [Kysely](https://kysely.dev) dialect for [Cloudflare D1](https://developers.cloudflare.com/d1/) and [SQLite-backed Durable Objects](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/).

`CloudflareDialect` will automagically handle whichever type of binding you pass it. If you want to ensure a specific type (and have TypeScript check it), you can use `D1Dialect` or `DurableObjectDialect` explicitly instead.

## Why another package?

I use both D1 and Durable Objects, and didn't want to maintain two nearly identical packages. Writing this one was faster than auditing the community alternatives. See [XKCD 927](https://xkcd.com/927/).

## Install

```sh
pnpm add kysely kysely-cloudflare
```

Requires Kysely `^0.29.0` (and Node 22.12 or newer if you're running in Node).

## D1

```ts
import { Kysely, type Generated } from 'kysely';
import { CloudflareDialect } from 'kysely-cloudflare';

interface Database {
  cat: { id: Generated<number>; name: string };
}

const db = new Kysely<Database>({
  dialect: new CloudflareDialect({ database: env.DB }),
});

const cat = await db
  .insertInto('cat')
  .values({ name: 'Kibby' })
  .returningAll()
  .executeTakeFirstOrThrow();
```

You can also pass a D1 session, such as `env.DB.withSession('first-primary')`, though the dialect won't track session bookmarks for you. Queries on D1 run concurrently on a single `Kysely` instance, so `Promise.all()` runs them in parallel.

## Durable Objects

```ts
import { DurableObject } from 'cloudflare:workers';
import { Kysely, type Generated } from 'kysely';
import { DurableObjectDialect } from 'kysely-cloudflare';

interface Database {
  cat: { id: Generated<number>; name: string };
}

export class Cats extends DurableObject {
  readonly db = new Kysely<Database>({
    dialect: new DurableObjectDialect({ database: this.ctx.storage }),
  });

  async addCat(name: string) {
    return this.db.insertInto('cat').values({ name }).returningAll().executeTakeFirstOrThrow();
  }
}
```

Pass `this.ctx.storage` if you need transactions or `batch()`. Passing `this.ctx.storage.sql` also works, just without those two features.

## Supported features

Queries compile with Kysely's SQLite compiler. Other features depend on the binding:

| Feature                                             | D1 or D1 session | `ctx.storage` | `ctx.storage.sql` |
| --------------------------------------------------- | ---------------- | ------------- | ----------------- |
| Queries, schema, plugins, introspection, migrations | Yes              | Yes           | Yes               |
| Atomic `batch()`                                    | Yes              | Yes           | No                |
| `transaction()` and `startTransaction()`            | No               | Yes           | No                |
| Transactional migrations                            | No               | Yes           | No                |

Neither binding can stream results, so `stream()` loads the whole result and then yields it in chunks. Aborting a query stops Kysely from waiting for it, but the query still finishes on the binding.

### Results and parameters

For queries built with Kysely, affected-row counts don't include rows written by triggers. The bindings' own counts (D1's `meta.changes` and Durable Objects' `rowsWritten`) do, so the dialect asks SQLite's `changes()` instead. On D1, that means each insert, update, or delete runs in a batch with one extra statement.

Raw statements are a little trickier: the dialect doesn't know a statement writes until it runs, and a follow-up `select changes()` isn't safe on D1 - another query could run in between. A raw write therefore counts trigger rows on D1 but not on Durable Objects, where `changes()` still runs. If the count matters, build the query.

You'll only get an `insertId` for queries built with `insertInto()`.

You can pass these parameter types:

- Strings, numbers, and `null`
- Booleans (stored as `0` or `1`)
- Bigints within the safe integer range
- Binary data: `ArrayBuffer`, `Uint8Array`, `DataView`, or Node `Buffer`

Anything else throws, including dates, `undefined`, `NaN`, and `Infinity`. Results come back exactly as the binding returns them.

### Transactions

With `ctx.storage`, you can use both `db.transaction()` and `db.startTransaction()`:

```ts
await db.transaction().execute(async (trx) => {
  await trx.insertInto('cat').values({ name: 'Eleanor' }).execute();
  await trx.insertInto('cat').values({ name: 'Jane' }).execute();
});
```

Create one Kysely instance per Durable Object. While a transaction is open, other queries on that instance wait for it to finish (outside a transaction, queries and `db.connection()` callbacks don't block each other). Queries from another instance, or direct calls on `ctx.storage`, don't wait: they run inside the transaction.

You can leave the isolation level unset or set it to `serializable`. Other isolation levels, access modes, and savepoints aren't supported. Calling `db.destroy()` rolls back any open transaction.

### Atomic batches

```ts
import { batch } from 'kysely-cloudflare';

const [inserted, selected] = await batch(db, [
  db.insertInto('cat').values({ name: 'Kibby' }).returning('id').compile(),
  db.selectFrom('cat').selectAll().compile(),
]);
```

Make sure you build the queries from the same `db` you pass to `batch()`, so its plugins apply. For raw SQL, use `.compile(db)`. You'll get one `QueryResult` back per query, in order.

Result plugins run after the batch commits, so a plugin that throws can't undo the batch unless it ran inside a transaction. The batch's statements also don't appear in Kysely's query log.

### Migrations

Kysely's `Migrator` (from `kysely/migration`) works as usual, with a lock so that two migrators never run at once:

- On D1, the lock is a row in the database. A second migrator started at the same time fails instead of waiting.
- On Durable Objects, the lock is kept in memory, since only one instance of an object runs at a time. A second migrator waits for the first, then applies whatever is left. Because the lock isn't stored, an object evicted mid-migration can't leave it stuck.

With `ctx.storage`, each run happens in one transaction. D1 and `ctx.storage.sql` don't have transactions, so a migration that fails partway through can leave some of its schema changes behind.

If a migrator on D1 stops while holding the lock, later runs fail until you clear it. Check which migrations were applied, then set `kysely_migration_lock.is_locked` back to `0`, for example with `wrangler d1 execute`.

## Connection setup and Node usage

```ts
import { CompiledQuery } from 'kysely';

const dialect = new CloudflareDialect({
  database: async () => databaseBinding,
  onCreateConnection: async (connection) => {
    await connection.executeQuery(CompiledQuery.raw('PRAGMA foreign_keys = ON'));
  },
});
```

You can also pass a function as `database`; it'll run before the first query. If it or `onCreateConnection` throws, the next query tries again. Inside the hook, make sure to use `connection` for queries - querying `db` there will deadlock.

PRAGMAs set in the hook apply to later queries on Durable Objects, but not on D1, where a PRAGMA only affects the transaction that sets it.

To use the dialect in Node, get a binding from Miniflare, such as `await mf.getD1Database('DB')`.

## Development

```sh
pnpm install
pnpm check # typecheck, lint, format check, tests, build
```

## License

Released under the [Artistic License 2.0](LICENSE).
