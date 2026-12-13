import {
    CompiledQuery,
    DatabaseConnection,
    DatabaseIntrospector,
    Dialect,
    DialectAdapter,
    Driver,
    Kysely,
    QueryResult,
    SqliteAdapter,
    SqliteIntrospector,
    TransactionSettings,
} from 'kysely'
import { TauriQueryCompiler } from './tauri-query-compiler'

/**
 * Minimal interface that any SQLite-over-Tauri (or compatible mock) database must satisfy.
 * Using this instead of the concrete `@tauri-apps/plugin-sql` type keeps the dialect
 * portable and testable outside a Tauri runtime.
 */
/**
 * Matches @tauri-apps/plugin-sql QueryResult so Database satisfies DatabaseLike.
 */
export interface DatabaseLike {
    select<T>(query: string, bindValues?: unknown[]): Promise<T>
    execute(
        query: string,
        bindValues?: unknown[]
    ): Promise<{ rowsAffected: number; lastInsertId?: number }>
    /**
     * Pin one connection until `release()`. Required by `orm.transaction()`: stock plugin-sql
     * sends every call to any idle pooled connection, so BEGIN/COMMIT cannot span calls.
     */
    acquire?(): Promise<PinnedConnection>
    /** Run all statements atomically on one connection (e.g. a Rust command using `pool.begin()`). Required by `orm.batch()`. */
    batch?(statements: BatchStatement[]): Promise<{ rowsAffected: number; lastInsertId?: number }[]>
}

export interface PinnedConnection extends Pick<DatabaseLike, 'select' | 'execute'> {
    release(): Promise<void>
}

export interface BatchStatement {
    query: string
    bindValues: unknown[]
}

/**
 * Type assertion for @tauri-apps/plugin-sql Database when TS reports
 * structural incompatibility. Use: new TauriORM(asTauriDatabase(db), { schema, relations })
 */
export function asTauriDatabase(db: {
    select<T>(query: string, bindValues?: unknown[]): Promise<T>
    execute(query: string, bindValues?: unknown[]): Promise<{ rowsAffected: number; lastInsertId?: number }>
}): DatabaseLike {
    return db as DatabaseLike
}

class TauriConnection implements DatabaseConnection {
    constructor(private readonly db: DatabaseLike) {}

    async executeQuery<O>(compiledQuery: CompiledQuery): Promise<QueryResult<O>> {
        const { sql, parameters } = compiledQuery
        const params = parameters as any[]
        const trimmed = sql.trimStart()
        const isSelect = /^\s*(SELECT|WITH|PRAGMA)/i.test(trimmed)
        const hasReturning = /\bRETURNING\b/i.test(sql)

        // INSERT/UPDATE/DELETE with RETURNING returns rows; use select() not execute()
        if (isSelect || hasReturning) {
            const rows = await this.db.select<O[]>(sql, params)
            return { rows } as QueryResult<O>
        }

        const result = await this.db.execute(sql, params)
        return {
            rows: [] as O[],
            insertId: BigInt(Math.round(result.lastInsertId ?? 0)),
            numAffectedRows: BigInt(result.rowsAffected ?? 0),
        }
    }

    async *streamQuery<O>(_compiledQuery: CompiledQuery): AsyncIterableIterator<QueryResult<O>> {
        throw new Error('Streaming queries are not supported by @tauri-apps/plugin-sql')
    }
}

class TauriDriver implements Driver {
    constructor(private readonly db: DatabaseLike) {}

    async init(): Promise<void> {}

    async acquireConnection(): Promise<DatabaseConnection> {
        return new TauriConnection(this.db)
    }

    async beginTransaction(conn: DatabaseConnection, _settings: TransactionSettings): Promise<void> {
        await conn.executeQuery(CompiledQuery.raw('BEGIN'))
    }

    async commitTransaction(conn: DatabaseConnection): Promise<void> {
        await conn.executeQuery(CompiledQuery.raw('COMMIT'))
    }

    async rollbackTransaction(conn: DatabaseConnection): Promise<void> {
        await conn.executeQuery(CompiledQuery.raw('ROLLBACK'))
    }

    async releaseConnection(_conn: DatabaseConnection): Promise<void> {}

    async destroy(): Promise<void> {}
}

export class TauriDialect implements Dialect {
    constructor(private readonly db: DatabaseLike) {}

    createAdapter(): DialectAdapter {
        return new SqliteAdapter()
    }

    createDriver(): Driver {
        return new TauriDriver(this.db)
    }

    createIntrospector(db: Kysely<any>): DatabaseIntrospector {
        return new SqliteIntrospector(db)
    }

    createQueryCompiler() {
        return new TauriQueryCompiler()
    }
}
