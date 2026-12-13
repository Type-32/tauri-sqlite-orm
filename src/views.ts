// Views: queryable like tables (`db.select().from(activeUsers)`), created and replaced by migrate().
import { Kysely, type RawBuilder } from 'kysely'
import { TauriDialect } from './dialect'
import { SelectBuilder, type SelectionRecord, type SelectQuery } from './builders/select'
import { createTable, type SQLiteTable } from './orm'
import type { AnySQLiteColumn, AnyTable } from './types'

/** Builder handed to `sqliteView(name).as(qb => …)`; its queries are only compiled (by migrate()), never run. */
export interface ViewQueryBuilder {
    select(): SelectBuilder<undefined>
    select<S extends SelectionRecord>(selection: S): SelectBuilder<S>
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
    // Implementation of the overloads: the selection type flows through SelectBuilder's type parameter
    select: ((selection?: SelectionRecord) => new SelectBuilder(compileOnly, compileOnly, selection, false)) as ViewQueryBuilder['select'],
}

/** A view's columns: the selection's columns, or all of the base table's. */
type ViewColumns<Q> =
    Q extends SelectQuery<infer S, infer B, any, any, any>
        ? S extends SelectionRecord
            ? { [K in keyof S]: Extract<S[K], AnySQLiteColumn> }
            : B['_']['columns']
        : never

/**
 * `sqliteView('active_users').as((qb) => qb.select().from(users).where(eq(users.active, true)))`: columns come from the
 * query (a selection may only hold columns: `qb.select({ id: users.id, name: users.name })`).
 * `sqliteView('v', { id: integer(), name: text() }).as(sql\`SELECT …\`)`: raw SQL needs the column shape.
 * `.existing()`: a view that already exists in the database and isn't managed by migrate().
 */
export function sqliteView<TName extends string>(
    name: TName
): {
    as<Q extends SelectQuery<any, any, any, any, any>>(query: (qb: ViewQueryBuilder) => Q): SQLiteTable<ViewColumns<Q>, TName>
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
        as: (query: ((qb: ViewQueryBuilder) => SelectQuery<any, any, any, any, any>) | RawBuilder<unknown>) => {
            if (typeof query !== 'function') return view(columns ?? {}, { definition: () => query })
            const select = query(viewQueryBuilder)
            return view(select.selectedColumns(), { definition: () => select.plainSelect() })
        },
        existing: () => view(columns ?? {}, { existing: true }),
    }
}
