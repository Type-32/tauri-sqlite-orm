// Views: queryable like tables (`orm.select(activeUsers)`), created and replaced by migrate().
import { Kysely, type RawBuilder } from 'kysely'
import { TauriDialect } from './dialect'
import { SelectQueryBuilder } from './builders/select'
import { createTable, type SQLiteTable } from './orm'
import type { AnySQLiteColumn, AnyTable } from './types'

/** Builder handed to `sqliteView(name).as(qb => …)`; its queries are only compiled (by migrate()), never run. */
export interface ViewQueryBuilder {
    select<T extends AnyTable, C extends (keyof T['_']['columns'])[] | undefined = undefined>(table: T, columns?: C): SelectQueryBuilder<T, C>
}

const compileOnly = new Kysely<any>({
    dialect: new TauriDialect({
        select: async () => {
            throw new Error('A view query is only compiled; query the view instead')
        },
        execute: async () => {
            throw new Error('A view query is only compiled; query the view instead')
        },
    }),
})
const viewQueryBuilder: ViewQueryBuilder = {
    select: (table, columns) => new SelectQueryBuilder(compileOnly, table, columns),
}

type PickColumns<T extends AnyTable, C> = C extends readonly (infer K)[]
    ? Pick<T['_']['columns'], K & keyof T['_']['columns']>
    : T['_']['columns']

/**
 * `sqliteView('active_users').as((qb) => qb.select(users).where(eq(users.active, true)))`: columns come from the query.
 * `sqliteView('v', { id: integer(), name: text() }).as(sql\`SELECT …\`)`: raw SQL needs the column shape.
 * `.existing()`: a view that already exists in the database and isn't managed by migrate().
 */
export function sqliteView<TName extends string>(
    name: TName
): {
    as<T extends AnyTable, C extends (keyof T['_']['columns'])[] | undefined>(
        query: (qb: ViewQueryBuilder) => SelectQueryBuilder<T, C>
    ): SQLiteTable<PickColumns<T, C>, TName>
}
export function sqliteView<TName extends string, TColumns extends Record<string, AnySQLiteColumn>>(
    name: TName,
    columns: TColumns
): {
    as(query: RawBuilder<unknown>): SQLiteTable<TColumns, TName>
    existing(): SQLiteTable<TColumns, TName>
}
// Implementation signature: callers only see the overloads above
export function sqliteView(name: string, columns?: Record<string, AnySQLiteColumn>): unknown {
    const view = (cols: Record<string, AnySQLiteColumn>, definition: AnyTable['_']['view']) => {
        const table = createTable(name, cols, (key) => key, undefined)
        table._.view = definition
        return table
    }
    return {
        as: (query: ((qb: ViewQueryBuilder) => SelectQueryBuilder<AnyTable, any>) | RawBuilder<unknown>) => {
            if (typeof query !== 'function') return view(columns ?? {}, { definition: () => query })
            const select = query(viewQueryBuilder)
            return view(select.selectedColumns(), { definition: () => select.plainSelect() })
        },
        existing: () => view(columns ?? {}, { existing: true }),
    }
}
