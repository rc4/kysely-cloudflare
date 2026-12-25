import type { DatabaseConnection, Driver, TransactionSettings } from 'kysely';
import { CloudflareConnection, isD1, isStorage, validateDatabase } from './connection';
import type { CloudflareDatabase, CloudflareDialectConfig } from './types';

/**
 * Gates non-transactional queries and concurrent transactions against an active
 * Durable Object transaction, while letting D1 queries run concurrently.
 */
export class CloudflareDriver implements Driver {
  readonly #config: CloudflareDialectConfig;
  readonly #onInitialized: (database: CloudflareDatabase) => void;
  #database?: CloudflareDatabase;
  #sharedConnection?: CloudflareConnection;
  #transaction?: {
    owner: DatabaseConnection;
    commit: PromiseWithResolvers<boolean>;
    done: Promise<void>;
    released: PromiseWithResolvers<void>;
  };
  readonly #rollback = new Error('Rolled back');

  constructor(
    config: CloudflareDialectConfig,
    onInitialized: (database: CloudflareDatabase) => void,
  ) {
    this.#config = config;
    this.#onInitialized = onInitialized;
  }

  async init(): Promise<void> {
    const { database: binding } = this.#config;
    const database = typeof binding === 'function' ? await binding() : binding;
    validateDatabase(database);
    const connection = new CloudflareConnection(database);
    await this.#config.onCreateConnection?.(connection);
    this.#database = database;
    if (!isStorage(database)) this.#sharedConnection = connection;
    this.#onInitialized(database);
  }

  async acquireConnection(): Promise<DatabaseConnection> {
    if (this.#sharedConnection) return this.#sharedConnection;
    const connection = new CloudflareConnection(this.#database!, () =>
      this.#waitForTransaction(connection),
    );
    return connection;
  }

  async #waitForTransaction(connection: DatabaseConnection): Promise<void> {
    while (this.#transaction && this.#transaction.owner !== connection) {
      // oxlint-disable-next-line no-await-in-loop -- re-check in case another transaction starts next
      await this.#transaction.released.promise;
    }
  }

  async beginTransaction(
    connection: DatabaseConnection,
    settings: TransactionSettings,
  ): Promise<void> {
    const database = this.#database!;
    if (isD1(database)) {
      throw new Error("D1 doesn't support transactions; use batch() for atomic writes");
    }
    if (!isStorage(database)) {
      throw new Error('Transactions require ctx.storage, not ctx.storage.sql');
    }
    if (
      settings.accessMode
      || (settings.isolationLevel && settings.isolationLevel !== 'serializable')
    ) {
      throw new Error(
        "Durable Object transactions don't support access modes or isolation levels other than serializable",
      );
    }
    while (this.#transaction) {
      // oxlint-disable-next-line no-await-in-loop -- re-check in case another transaction starts next
      await this.#transaction.released.promise;
    }
    // Hold the native transaction open until Kysely commits or rolls back.
    const started = Promise.withResolvers<void>();
    const commit = Promise.withResolvers<boolean>();
    const released = Promise.withResolvers<void>();
    const done = database
      .transaction(async () => {
        started.resolve();
        if (!(await commit.promise)) throw this.#rollback;
      })
      .catch((error: unknown) => {
        started.reject(error);
        if (error !== this.#rollback) throw error;
      });
    // finishTransaction() surfaces this error; don't report it as unhandled first.
    done.catch(() => {});
    this.#transaction = { owner: connection, commit, done, released };
    try {
      await started.promise;
    } catch (error) {
      this.#transaction = undefined;
      released.resolve();
      throw error;
    }
  }

  async commitTransaction(): Promise<void> {
    await this.#finishTransaction(true);
  }

  async rollbackTransaction(): Promise<void> {
    await this.#finishTransaction(false);
  }

  async #finishTransaction(commit: boolean): Promise<void> {
    const transaction = this.#transaction;
    if (!transaction) return;
    transaction.commit.resolve(commit);
    try {
      await transaction.done;
    } finally {
      this.#transaction = undefined;
      transaction.released.resolve();
    }
  }

  async releaseConnection(): Promise<void> {}

  async destroy(): Promise<void> {
    await this.#finishTransaction(false);
  }
}
