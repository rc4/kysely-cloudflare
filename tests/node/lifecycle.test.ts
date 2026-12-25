import { CompiledQuery, Kysely, SqliteDialect, sql, type DatabaseConnection } from 'kysely';
import { Migrator } from 'kysely/migration';
import { expect, test, vi } from 'vitest';
import { batch, CloudflareDialect, type CloudflareDatabase, type D1DatabaseLike } from '../../src';
import { createSchema, type TestDatabase } from '../shared/suite';
import { SQLiteStorage } from './sqlite-storage';

test('binding factories initialize lazily, retry failures, and reuse successful connections', async () => {
  const storage = new SQLiteStorage();
  let available = false;
  const factory = vi.fn<() => Promise<CloudflareDatabase>>(async () => {
    if (!available) throw new Error('binding unavailable');
    return storage;
  });
  const db = new Kysely<TestDatabase>({
    dialect: new CloudflareDialect({ database: factory }),
  });
  try {
    db.selectFrom('cats').selectAll().compile();
    expect(factory).not.toHaveBeenCalled();
    await expect(sql`select 1`.execute(db)).rejects.toThrow('binding unavailable');
    available = true;
    expect((await sql`select 42 as n`.execute(db)).rows).toEqual([{ n: 42 }]);
    available = false;
    expect((await sql`select 84 as n`.execute(db)).rows).toEqual([{ n: 84 }]);
  } finally {
    await db.destroy();
    storage.database.close();
  }
});

test('connection setup retries failures and preserves later configuration changes', async () => {
  const storage = new SQLiteStorage();
  const hook = vi
    .fn<(connection: DatabaseConnection) => Promise<void>>(async (connection) => {
      await connection.executeQuery(CompiledQuery.raw('pragma foreign_keys = off'));
    })
    .mockRejectedValueOnce(new Error('setup failed'));
  const db = new Kysely({
    dialect: new CloudflareDialect({ database: storage, onCreateConnection: hook }),
  });
  try {
    await expect(sql`select 1`.execute(db)).rejects.toThrow('setup failed');
    expect((await sql`pragma foreign_keys`.execute(db)).rows).toEqual([{ foreign_keys: 0 }]);
    await sql`pragma foreign_keys = on`.execute(db);
    expect((await sql`pragma foreign_keys`.execute(db)).rows).toEqual([{ foreign_keys: 1 }]);
  } finally {
    await db.destroy();
    storage.database.close();
  }
});

test('a missing binding fails on the first query', async () => {
  const db = new Kysely({
    dialect: new CloudflareDialect({ database: undefined as unknown as CloudflareDatabase }),
  });
  await expect(sql`select 1`.execute(db)).rejects.toThrow('Expected a D1 binding');
});

test('concurrent Durable Object migrators wait for each other instead of failing', async () => {
  const storage = new SQLiteStorage();
  const databases = [
    new Kysely({ dialect: new CloudflareDialect({ database: storage }) }),
    new Kysely({ dialect: new CloudflareDialect({ database: storage.sql }) }),
  ];
  const provider = {
    getMigrations: async () => ({
      '001': {
        up: async (migrationDb: Kysely<any>) => {
          await migrationDb.schema.createTable('example').addColumn('id', 'integer').execute();
        },
      },
    }),
  };
  try {
    const results = await Promise.all(
      databases.map((db) => new Migrator({ db, provider }).migrateToLatest()),
    );
    expect(results.map((result) => result.error)).toEqual([undefined, undefined]);
    expect(
      results.flatMap((result) => result.results ?? []).map((result) => result.status),
    ).toEqual(['Success']);
  } finally {
    await Promise.all(databases.map((db) => db.destroy()));
    storage.database.close();
  }
});

test('a failed native transaction start allows a later transaction to commit', async () => {
  const storage = new SQLiteStorage();
  vi.spyOn(storage, 'transaction').mockRejectedValueOnce(new Error('storage unavailable'));
  const db = new Kysely<TestDatabase>({ dialect: new CloudflareDialect({ database: storage }) });
  try {
    await createSchema(db);
    await expect(db.startTransaction().execute()).rejects.toThrow('storage unavailable');
    await db.transaction().execute(async (trx) => {
      await trx.insertInto('cats').values({ name: 'King Kibby', age: 1, active: 1 }).execute();
    });
    expect(await db.selectFrom('cats').select('name').execute()).toEqual([{ name: 'King Kibby' }]);
  } finally {
    await db.destroy();
    storage.database.close();
  }
});

test('destroy rolls back an open controlled transaction without disposing the binding', async () => {
  const storage = new SQLiteStorage();
  const db = new Kysely<TestDatabase>({ dialect: new CloudflareDialect({ database: storage }) });
  try {
    await createSchema(db);
    const trx = await db.startTransaction().execute();
    await trx.insertInto('cats').values({ name: 'King Kibby', age: 1, active: 1 }).execute();
    await db.destroy();
    expect(storage.database.prepare('select * from cats').all()).toEqual([]);
  } finally {
    storage.database.close();
  }
});

test('a reserved connection stays usable after a failed start while another transaction rolls back', async () => {
  const storage = new SQLiteStorage();
  const db = new Kysely<TestDatabase>({ dialect: new CloudflareDialect({ database: storage }) });
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let outside: Promise<unknown> | undefined;
  try {
    await createSchema(db);
    await db.connection().execute(async (reserved) => {
      outside = db
        .transaction()
        .execute(async (trx) => {
          await trx.insertInto('cats').values({ name: 'rolled back', age: 1, active: 1 }).execute();
          entered.resolve();
          await resume.promise;
          throw new Error('outside rollback');
        })
        .catch((error: unknown) => error);
      await expect(
        reserved
          .transaction()
          .setAccessMode('read only')
          .execute(async () => {}),
      ).rejects.toThrow(/access mode/);
      await entered.promise;
      const write = reserved
        .insertInto('cats')
        .values({ name: 'retained', age: 1, active: 1 })
        .execute();
      resume.resolve();
      await write;
    });
    expect(await outside).toEqual(new Error('outside rollback'));
    expect(await db.selectFrom('cats').select('name').execute()).toEqual([{ name: 'retained' }]);
  } finally {
    resume.resolve();
    await db.destroy();
    storage.database.close();
  }
});

test('unsupported parameters reject without persisting a write', async () => {
  const storage = new SQLiteStorage();
  const db = new Kysely({ dialect: new CloudflareDialect({ database: storage }) });
  try {
    await sql`create table parameters (value)`.execute(db);
    for (const value of [undefined, new Date(), {}, 9007199254740992n, Infinity, NaN]) {
      // oxlint-disable-next-line no-await-in-loop
      await expect(sql`insert into parameters values (${value})`.execute(db)).rejects.toThrow(
        /parameter/i,
      );
    }
    expect((await sql`select * from parameters`.execute(db)).rows).toEqual([]);
  } finally {
    await db.destroy();
    storage.database.close();
  }
});

test('D1 queries execute concurrently on a single Kysely instance', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const bothStarted = Promise.withResolvers<void>();
  const d1: D1DatabaseLike = {
    prepare(query) {
      return {
        bind() {
          return this;
        },
        async all<T>() {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          if (inFlight === 2) bothStarted.resolve();
          await bothStarted.promise;
          inFlight -= 1;
          return { results: [{ query } as T], meta: { changes: 0, last_row_id: 0 } };
        },
      };
    },
    async batch() {
      return [];
    },
  };
  const db = new Kysely({ dialect: new CloudflareDialect({ database: d1 }) });
  try {
    const [first, second] = await Promise.all([
      sql`select 1`.execute(db),
      sql`select 2`.execute(db),
    ]);
    expect(maxInFlight).toBe(2);
    expect(first.rows).toEqual([{ query: 'select 1' }]);
    expect(second.rows).toEqual([{ query: 'select 2' }]);
  } finally {
    await db.destroy();
  }
});

test('Durable Object db.connection() allows concurrent queries and transactions on db', async () => {
  const storage = new SQLiteStorage();
  const db = new Kysely<TestDatabase>({ dialect: new CloudflareDialect({ database: storage }) });
  try {
    await createSchema(db);
    await db.connection().execute(async (reserved) => {
      await db.transaction().execute(async (trx) => {
        await trx.insertInto('cats').values({ name: 'King Kibby', age: 12, active: 1 }).execute();
      });
      expect(await db.selectFrom('cats').select('name').execute()).toEqual([
        { name: 'King Kibby' },
      ]);
      expect(await reserved.selectFrom('cats').select('name').execute()).toEqual([
        { name: 'King Kibby' },
      ]);
    });
  } finally {
    await db.destroy();
    storage.database.close();
  }
});

test('concurrent Durable Object transactions run sequentially', async () => {
  const storage = new SQLiteStorage();
  const db = new Kysely<TestDatabase>({ dialect: new CloudflareDialect({ database: storage }) });
  const enteredFirst = Promise.withResolvers<void>();
  const finishFirst = Promise.withResolvers<void>();
  try {
    await createSchema(db);
    const first = db.transaction().execute(async (trx) => {
      await trx.insertInto('cats').values({ name: 'King Kibby', age: 12, active: 1 }).execute();
      enteredFirst.resolve();
      await finishFirst.promise;
    });
    await enteredFirst.promise;
    const second = db.transaction().execute(async (trx) => {
      const existing = await trx.selectFrom('cats').select('name').execute();
      await trx.insertInto('cats').values({ name: 'Queen Eleanor', age: 9, active: 1 }).execute();
      return existing;
    });
    finishFirst.resolve();
    await first;
    expect(await second).toEqual([{ name: 'King Kibby' }]);
    expect(await db.selectFrom('cats').select('name').orderBy('id').execute()).toEqual([
      { name: 'King Kibby' },
      { name: 'Queen Eleanor' },
    ]);
  } finally {
    finishFirst.resolve();
    await db.destroy();
    storage.database.close();
  }
});

test('supportsTransactionalDdl reflects direct bindings before the first query', async () => {
  const storage = new SQLiteStorage();
  const directStorage = new Kysely({ dialect: new CloudflareDialect({ database: storage }) });
  const directSql = new Kysely({ dialect: new CloudflareDialect({ database: storage.sql }) });
  const lazyStorage = new Kysely({
    dialect: new CloudflareDialect({ database: async () => storage }),
  });
  try {
    expect(directStorage.getExecutor().adapter.supportsTransactionalDdl).toBe(true);
    expect(directSql.getExecutor().adapter.supportsTransactionalDdl).toBe(false);
    expect(lazyStorage.getExecutor().adapter.supportsTransactionalDdl).toBe(false);
    await sql`select 1`.execute(lazyStorage);
    expect(lazyStorage.getExecutor().adapter.supportsTransactionalDdl).toBe(true);
  } finally {
    await Promise.all([directStorage.destroy(), directSql.destroy(), lazyStorage.destroy()]);
    storage.database.close();
  }
});

test('batch rejects other dialects', async () => {
  const db = new Kysely({
    dialect: new SqliteDialect({
      database: {
        prepare: () => {
          throw new Error('should not execute');
        },
        close() {},
      },
    }),
  });
  try {
    await expect(batch(db, [CompiledQuery.raw('select 1')])).rejects.toThrow(
      'requires a kysely-cloudflare dialect',
    );
  } finally {
    await db.destroy();
  }
});
