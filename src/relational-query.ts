/**
 * Relational queries (Drizzle-style `db.query`): `orm.query.users.findMany({ where, with, columns, extras, orderBy })`.
 * Built on the select builder's relation joins; result types follow `columns`, `with` and `extras`.
 *
 * shortcut: per-relation `orderBy`/`limit`/`offset` run in JS after the query (all matching related rows are
 * fetched, then sorted/sliced); upgrade to window functions if large relation sets become a perf issue.
 */
import { sql, type Expression } from 'kysely'
import type { AnyTable, InferSelectModel, RelationConfig } from './types'
import { primaryKeyColumnKeys, selectedColumnKeys, type IncludeSpec, type RelationalSelect } from './builders/relational-select'
import { rowCount } from './serialization'
import { columnRefs, compileFilter, type ColumnRefs, type SQLFilter } from './filters'
import type { RelationsValue } from './relations-v2'
import type { ApplyColumns, GetRelationsForTable, InferRelationFields, RelationsByTable, WithShape } from './relational-types'

type RelationsLookup = (table: AnyTable) => Record<string, RelationConfig>
type Columns<T extends AnyTable> = T['_']['columns']
type OrderDirection = 'asc' | 'desc'

export type ColumnsSelection<T extends AnyTable> = { [K in keyof Columns<T>]?: boolean }
export type OrderByObject<T extends AnyTable> = { [K in keyof Columns<T>]?: OrderDirection }
export type OrderByCallback<T extends AnyTable> = (
    t: ColumnRefs<T>,
    ops: { asc: (expr: Expression<unknown>) => Expression<unknown>; desc: (expr: Expression<unknown>) => Expression<unknown>; sql: typeof sql }
) => Expression<unknown> | Expression<unknown>[]

type ForeignOf<M, K extends keyof M> = M[K] extends { foreignTable: infer F extends AnyTable } ? F : never

/** Options for one relation inside `with`. `orderBy`/`limit`/`offset` apply to that relation's rows. */
export type RelationWithConfig<F extends AnyTable, TAll extends RelationsByTable> = {
    columns?: ColumnsSelection<F>
    with?: WithConfig<F, TAll>
    where?: SQLFilter<F>
    orderBy?: OrderByObject<F>
    limit?: number
    offset?: number
}

export type WithConfig<T extends AnyTable, TAll extends RelationsByTable> = {
    [K in keyof GetRelationsForTable<T, TAll>]?: boolean | RelationWithConfig<ForeignOf<GetRelationsForTable<T, TAll>, K>, TAll>
}

export type FindManyConfig<T extends AnyTable, TAll extends RelationsByTable> = {
    columns?: ColumnsSelection<T>
    with?: WithConfig<T, TAll>
    /** Computed fields: `{ lowerName: (t, { sql }) => sql<string>\`lower(${t.name})\` }`. */
    extras?: Record<string, (t: ColumnRefs<T>, ops: { sql: typeof sql }) => Expression<unknown>>
    where?: SQLFilter<T>
    orderBy?: OrderByObject<T> | OrderByCallback<T>
    limit?: number
    offset?: number
}

export type FindFirstConfig<T extends AnyTable, TAll extends RelationsByTable> = Omit<FindManyConfig<T, TAll>, 'limit'>

type Simplify<T> = { -readonly [K in keyof T]: T[K] } & {}
type ExtrasOf<C> = C extends { extras: infer E }
    ? { [K in keyof E]: E[K] extends (...args: never[]) => Expression<infer V> ? V : never }
    : {}
type WithOf<C> = C extends { with: infer W extends Record<string, WithShape> } ? W : {}

/** Row type of a findMany/findFirst call with config `C`. */
export type FindResult<T extends AnyTable, TAll extends RelationsByTable, C> = Simplify<
    ApplyColumns<InferSelectModel<T>, C extends { columns: infer S } ? S : undefined> &
        InferRelationFields<T, GetRelationsForTable<T, TAll>, TAll, WithOf<C>> &
        ExtrasOf<C>
>

export interface TableQuery<T extends AnyTable, TAll extends RelationsByTable> {
    // `C & Config` keeps contextual types for callbacks (extras, orderBy, RAW) while C captures the literal config
    findMany<const C extends FindManyConfig<T, TAll> = {}>(config?: C & FindManyConfig<T, TAll>): Promise<FindResult<T, TAll, C>[]>
    findFirst<const C extends FindFirstConfig<T, TAll> = {}>(config?: C & FindFirstConfig<T, TAll>): Promise<FindResult<T, TAll, C> | undefined>
}

/** Relations re-keyed by table name (what the relation result types look up by). */
type RelationsByName<TSchema extends Record<string, AnyTable>, TRelations extends RelationsValue> = {
    [K in keyof TRelations & keyof TSchema as TSchema[K]['_']['name']]: TRelations[K]
}

export type RelationalQuery<TSchema extends Record<string, AnyTable>, TRelations extends RelationsValue> = {
    [K in keyof TSchema]: TableQuery<TSchema[K], RelationsByName<TSchema, TRelations>>
}

/** Starts the internal select for a table; `columns` undefined selects all. */
type NewSelect = (table: AnyTable, columns: string[] | undefined) => RelationalSelect<AnyTable>

type AnyFindConfig = FindManyConfig<AnyTable, RelationsByTable>
type AnyRelationWith = RelationWithConfig<AnyTable, RelationsByTable>
type Row = Record<string, unknown>

/** Convert `with` into the select builder's include shape (object filters become join conditions). */
function toInclude(table: AnyTable, spec: Record<string, unknown>, relationsOf: RelationsLookup): IncludeSpec {
    const out: Record<string, unknown> = {}
    for (const [relName, relSpec] of Object.entries(spec)) {
        const foreign = relationsOf(table)[relName]?.foreignTable
        if (typeof relSpec !== 'object' || relSpec === null || !foreign) {
            out[relName] = relSpec
            continue
        }
        const { columns, with: nested, where } = relSpec as AnyRelationWith
        out[relName] = {
            columns,
            with: nested && toInclude(foreign, nested, relationsOf),
            where: where && ((alias: string) => compileFilter(where, foreign, alias, relationsOf)),
        }
    }
    // Same shape as the builder's NestedInclude, built key by key
    return out as IncludeSpec
}

function compare(a: unknown, b: unknown): number {
    if (a == null && b == null) return 0
    if (a == null) return -1
    if (b == null) return 1
    if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime()
    if (typeof a === 'number' && typeof b === 'number') return a - b
    if (typeof a === 'bigint' && typeof b === 'bigint') return a < b ? -1 : a > b ? 1 : 0
    const sa = String(a)
    const sb = String(b)
    return sa < sb ? -1 : sa > sb ? 1 : 0
}

/** Apply per-relation `orderBy`/`limit`/`offset` to already-assembled relation arrays (recursively). */
function postProcess(rows: Row[], table: AnyTable, spec: Record<string, unknown> | undefined, relationsOf: RelationsLookup): void {
    if (!spec) return
    for (const [relName, relSpec] of Object.entries(spec)) {
        if (typeof relSpec !== 'object' || relSpec === null) continue
        const relation = relationsOf(table)[relName]
        if (!relation) continue
        const { orderBy, limit, offset, with: nested, columns } = relSpec as AnyRelationWith
        // Relation pagination is applied with Array.slice, where a negative limit would drop rows from the end
        if (limit !== undefined) rowCount('limit', limit)
        if (offset !== undefined) rowCount('offset', offset)
        for (const row of rows) {
            const value = row[relName]
            if (relation.type === 'one') {
                if (value && typeof value === 'object') {
                    postProcess([value as Row], relation.foreignTable, nested, relationsOf)
                    keepSelected([value as Row], relation.foreignTable, columns, nested)
                }
                continue
            }
            let items = (Array.isArray(value) ? value : []) as Row[]
            const order = Object.entries(orderBy ?? {}).filter(([col]) => relation.foreignTable._.columns[col])
            if (order.length > 0) {
                items = [...items].sort((a, b) => {
                    for (const [col, dir] of order) {
                        const cmp = compare(a[col], b[col])
                        if (cmp !== 0) return dir === 'desc' ? -cmp : cmp
                    }
                    return 0
                })
            }
            if (limit !== undefined || offset !== undefined) {
                const start = offset ?? 0
                items = items.slice(start, limit !== undefined ? start + limit : undefined)
            }
            postProcess(items, relation.foreignTable, nested, relationsOf)
            // After sorting, which may use columns that weren't selected
            keepSelected(items, relation.foreignTable, columns, nested)
            row[relName] = items
        }
    }
}

function buildQuery(newSelect: NewSelect, table: AnyTable, config: AnyFindConfig, relationsOf: RelationsLookup): RelationalSelect<AnyTable> {
    if (config.limit !== undefined) rowCount('limit', config.limit)
    if (config.offset !== undefined) rowCount('offset', config.offset)
    const requested = selectedColumnKeys(table, config.columns)
    const hasWith = Object.values(config.with ?? {}).some(Boolean)
    // Relation rows are grouped by the root's primary key, and joins need the root's join columns (the root may be a
    // subquery of only the selected columns): select both even when not requested; finish() drops them again
    const selected = hasWith
        ? [...new Set([...requested, ...primaryKeyColumnKeys(table), ...joinColumnKeys(table, config.with!, relationsOf)])]
        : requested
    let builder = newSelect(table, selected.length === Object.keys(table._.columns).length ? undefined : selected)

    if (config.where) builder = builder.where(compileFilter(config.where, table, table._.name, relationsOf))
    if (typeof config.orderBy === 'function') {
        const ordering = config.orderBy(columnRefs(table, table._.name), {
            asc: (expr) => sql`${expr} ASC`,
            desc: (expr) => sql`${expr} DESC`,
            sql,
        })
        for (const expr of Array.isArray(ordering) ? ordering : [ordering]) builder = builder.orderBy(expr)
    } else if (config.orderBy) {
        for (const [key, dir] of Object.entries(config.orderBy)) {
            if (dir) builder = builder.orderBy(table._.columns[key], dir)
        }
    }
    if (hasWith) builder = builder.include(toInclude(table, config.with!, relationsOf))
    const extras = config.extras
    if (extras) {
        builder = builder.extras((alias) =>
            Object.fromEntries(Object.entries(extras).map(([key, build]) => [key, build(columnRefs(table, alias), { sql })]))
        )
    }
    if (config.limit !== undefined) builder = builder.limit(config.limit)
    if (config.offset !== undefined) {
        // SQLite requires LIMIT before OFFSET; LIMIT -1 means "no limit".
        if (config.limit === undefined) builder = builder.limit(-1)
        builder = builder.offset(config.offset)
    }
    return builder
}

/** Keys of `table`'s columns that the relations in `withSpec` join on. */
function joinColumnKeys(table: AnyTable, withSpec: Record<string, unknown>, relationsOf: RelationsLookup): string[] {
    const columns = Object.entries(withSpec).flatMap(([relName, spec]) => {
        const relation = relationsOf(table)[relName]
        if (!spec || !relation) return []
        if (relation.fromJunction) return [relation.fromJunction.column]
        return (relation.type === 'one' ? relation.fields : relation.references) ?? []
    })
    return Object.entries(table._.columns)
        .filter(([, column]) => columns.includes(column))
        .map(([key]) => key)
}

function finish(rows: Row[], table: AnyTable, config: AnyFindConfig, relationsOf: RelationsLookup): Row[] {
    postProcess(rows, table, config.with, relationsOf)
    keepSelected(rows, table, config.columns, config.with, config.extras)
    return rows
}

/** With a `columns` selection, drop the keys that were only fetched internally (primary keys for grouping). */
function keepSelected(rows: Row[], table: AnyTable, columns: AnyFindConfig['columns'], withSpec?: object, extras?: object): void {
    if (!columns) return
    const keep = new Set([...selectedColumnKeys(table, columns), ...Object.keys(extras ?? {}), ...Object.keys(withSpec ?? {})])
    for (const row of rows) for (const key of Object.keys(row)) if (!keep.has(key)) delete row[key]
}

/** Build `orm.query` for a schema. */
export function createRelationalQuery<TSchema extends Record<string, AnyTable>, TRelations extends RelationsValue>(
    newSelect: NewSelect,
    schema: TSchema,
    relationsOf: RelationsLookup
): RelationalQuery<TSchema, TRelations> {
    const query: Record<string, TableQuery<AnyTable, RelationsByTable>> = {}
    for (const [key, table] of Object.entries(schema)) {
        query[key] = {
            findMany: async (config: AnyFindConfig = {}) =>
                finish((await buildQuery(newSelect, table, config, relationsOf).all()) as Row[], table, config, relationsOf) as never,
            findFirst: async (config: AnyFindConfig = {}) => {
                const row = await buildQuery(newSelect, table, config, relationsOf).get()
                return row ? (finish([row as Row], table, config, relationsOf)[0] as never) : undefined
            },
        }
    }
    // Keys come from the same schema object the mapped type ranges over.
    return query as unknown as RelationalQuery<TSchema, TRelations>
}
