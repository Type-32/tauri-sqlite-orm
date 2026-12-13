// db.select() / db.select({ ... }).from(table): Drizzle-style selects with typed partial selections and joins.
import { Expression, isExpression, Kysely, QueryCreator, sql } from 'kysely'
import type { Condition } from '../operators'
import type { AnySQLiteColumn, AnyTable, ExtractColumnType, InferSelectModel } from '../types'
import { columnRef, deserializeValue, displayParameters, isColumn, isTable, rowCount, type DeferredParam } from '../serialization'
import { QueryBuilderError } from '../errors'
import type { Placeholder } from '../placeholder'
import { runCompiled, type PlaceholderValues } from './query-base'

/** A selection field: a column, a table (all its columns, nested), a `sql` expression, or a nested object of fields. */
export type SelectionField = AnySQLiteColumn | AnyTable | Expression<unknown> | SelectionRecord
export interface SelectionRecord {
    [key: string]: SelectionField
}

type Simplify<T> = { [K in keyof T]: T[K] } & {}
/** The table a column belongs to (type-level brand set by sqliteTable()); `unknown` when not branded. */
type TableOf<F> = F extends { readonly '~table'?: infer N } ? N : unknown
/** `never` when a column carries two brands (a view's column re-branded): treated as never nullable. */
type OrNull<V, TTable, TNullable extends string> = [TTable] extends [never] ? V : TTable extends TNullable ? V | null : V

/** Whether a field's columns all come from tables that may be missing from the row (outer joins); expressions never. */
type FromNullable<F, TNullable extends string> = F extends AnySQLiteColumn
    ? TableOf<F> extends TNullable ? true : false
    : F extends AnyTable
      ? F['_']['name'] extends TNullable ? true : false
      : F extends Expression<unknown>
        ? false
        : F extends SelectionRecord
          ? AllFromNullable<F, TNullable>
          : false

/** True when every field, nested ones included, is from a nullable table: the runtime then nulls the whole group. */
type AllFromNullable<F extends SelectionRecord, TNullable extends string> = [keyof F] extends [never]
    ? false
    : { [K in keyof F]: FromNullable<F[K], TNullable> }[keyof F] extends true
      ? true
      : false

/** Names of the tables a field's columns come from. */
type LeafTables<F> = F extends AnySQLiteColumn
    ? TableOf<F>
    : F extends AnyTable
      ? F['_']['name']
      : F extends Expression<unknown>
        ? never
        : F extends SelectionRecord
          ? { [K in keyof F]: LeafTables<F[K]> }[keyof F]
          : never
type IsUnion<T, U = T> = T extends unknown ? ([U] extends [T] ? false : true) : never

/**
 * Nullable tables inside a group that is itself `| null`: a non-null group proves its table's row exists only when all
 * its columns come from that one table; with several tables, each may still be missing.
 */
type InsideNullableGroup<F, TNullable extends string> = true extends IsUnion<LeafTables<F>> ? TNullable : Exclude<TNullable, LeafTables<F>>

type FieldResult<F, TNullable extends string> = F extends AnySQLiteColumn
    ? OrNull<ExtractColumnType<F>, TableOf<F>, TNullable>
    : F extends AnyTable
      ? OrNull<InferSelectModel<F>, F['_']['name'], TNullable>
      : F extends Expression<infer V>
        ? V
        : F extends SelectionRecord
          ? AllFromNullable<F, TNullable> extends true
              ? Simplify<{ [K in keyof F]: FieldResult<F[K], InsideNullableGroup<F, TNullable>> }> | null
              : Simplify<{ [K in keyof F]: FieldResult<F[K], TNullable> }>
          : never

/**
 * Row type: a selection maps field by field; `select()` without one gives the base table's row, or, after joins,
 * `{ [tableName]: row }` with outer-joined tables nullable.
 */
export type SelectResult<
    TSelection extends SelectionRecord | undefined,
    TBase extends AnyTable,
    TTables extends Record<string, AnyTable>,
    TNullable extends string,
    THasJoins extends boolean,
> = TSelection extends SelectionRecord
    ? Simplify<{ [K in keyof TSelection]: FieldResult<TSelection[K], TNullable> }>
    : THasJoins extends true
      ? Simplify<{ [K in keyof TTables]: OrNull<InferSelectModel<TTables[K]>, K, TNullable> }>
      : InferSelectModel<TBase>

/** A select compiled once; `execute` / `all` return rows, `get` the first row. */
export interface PreparedSelect<TRow> {
    execute(values?: PlaceholderValues): Promise<TRow[]>
    all(values?: PlaceholderValues): Promise<TRow[]>
    get(values?: PlaceholderValues): Promise<TRow | undefined>
}

type JoinType = 'leftJoin' | 'innerJoin' | 'rightJoin' | 'fullJoin' | 'crossJoin'
type SetOperator = 'union' | 'unionAll' | 'intersect' | 'except'
type AnySelect = SelectQuery<any, any, any, any, any>

interface Leaf {
    path: string[]
    expr: Expression<unknown>
    /** Converts the raw value (a column, or an aggregate's `mapWith`). */
    column?: AnySQLiteColumn
    /** Name of the table a selected column comes from. */
    table?: string
}
/** A nested object in the result; set to null when all its fields are columns of missing outer-joined tables. */
interface Group {
    path: string[]
    leaves: number[]
}

const fromClause = (table: AnyTable) => (table._.alias ? `${table._.alias} as ${table._.name}` : table._.name)

function flatten(selection: SelectionRecord, path: string[], leaves: Leaf[], groups: Group[]): void {
    for (const [key, field] of Object.entries(selection)) {
        const fieldPath = [...path, key]
        if (isColumn(field)) {
            leaves.push({ path: fieldPath, expr: columnRef(field), column: field, table: field.__table!._.name })
        } else if (isExpression(field)) {
            const mapWith = 'mapWith' in field && isColumn(field.mapWith) ? field.mapWith : undefined
            leaves.push({ path: fieldPath, expr: field, column: mapWith })
        } else {
            const start = leaves.length
            flatten(isTable(field) ? field._.columns : (field as SelectionRecord), fieldPath, leaves, groups)
            groups.push({ path: fieldPath, leaves: Array.from({ length: leaves.length - start }, (_, i) => start + i) })
        }
    }
}

/** Own data property even for keys like `__proto__` (plain assignment would set the prototype). */
const defineKey = (target: Record<string, unknown>, key: string, value: unknown) =>
    Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })

function setPath(target: Record<string, unknown>, path: string[], value: unknown): void {
    let current = target
    for (const key of path.slice(0, -1)) {
        if (!Object.hasOwn(current, key)) defineKey(current, key, {})
        current = current[key] as Record<string, unknown>
    }
    defineKey(current, path[path.length - 1], value)
}

export class SelectBuilder<TSelection extends SelectionRecord | undefined> {
    constructor(
        private readonly kysely: Kysely<any>,
        private readonly creator: QueryCreator<any>,
        private readonly selection: TSelection,
        private readonly distinct: boolean
    ) {
        if (isTable(selection)) {
            throw new QueryBuilderError('select(table) was removed in 1.0: use select().from(table), or select({ ...fields }).from(table)')
        }
        if (selection && Object.keys(selection).length === 0) throw new QueryBuilderError('select({}) needs at least one field; use select() for all columns')
    }

    from<T extends AnyTable>(table: T): SelectQuery<TSelection, T, { [K in T['_']['name']]: T }, never, false> {
        return new SelectQuery(this.kysely, this.creator, this.selection, this.distinct, table)
    }
}

export class SelectQuery<
    TSelection extends SelectionRecord | undefined,
    TBase extends AnyTable,
    TTables extends Record<string, AnyTable>,
    TNullable extends string,
    THasJoins extends boolean,
> {
    private joins: { type: JoinType; table: AnyTable; on?: Condition }[] = []
    /** Tables whose columns may be NULL because of outer joins (tracked like TNullable). */
    private nullable = new Set<string>()
    private conditions: Condition[] = []
    private groupings: Expression<unknown>[] = []
    private havingCondition?: Condition
    private ordering: { by: AnySQLiteColumn | Expression<unknown>; direction?: 'asc' | 'desc' }[] = []
    private limitValue?: number | DeferredParam
    private offsetValue?: number | DeferredParam
    private setOps: { operator: SetOperator; query: AnySelect }[] = []

    constructor(
        private readonly kysely: Kysely<any>,
        private readonly creator: QueryCreator<any>,
        private readonly selection: TSelection,
        private readonly distinct: boolean,
        private readonly base: TBase
    ) {}

    private join(type: JoinType, table: AnyTable, on?: Condition) {
        if ([this.base, ...this.joins.map((j) => j.table)].some((t) => t._.name === table._.name)) {
            throw new QueryBuilderError(`"${table._.name}" is already in this query; join it again under another name: alias(${table._.name}, '${table._.name}2')`)
        }
        if (type === 'rightJoin' || type === 'fullJoin') {
            this.nullable.add(this.base._.name)
            for (const join of this.joins) this.nullable.add(join.table._.name)
        }
        if (type === 'leftJoin' || type === 'fullJoin') this.nullable.add(table._.name)
        this.joins.push({ type, table, on })
        // Same builder, with the join recorded in its type parameters
        return this as unknown
    }

    leftJoin<T extends AnyTable>(table: T, on: Condition) {
        return this.join('leftJoin', table, on) as SelectQuery<TSelection, TBase, TTables & { [K in T['_']['name']]: T }, TNullable | T['_']['name'], true>
    }

    innerJoin<T extends AnyTable>(table: T, on: Condition) {
        return this.join('innerJoin', table, on) as SelectQuery<TSelection, TBase, TTables & { [K in T['_']['name']]: T }, TNullable, true>
    }

    /** RIGHT JOIN (SQLite ≥ 3.39): the tables joined so far become nullable. */
    rightJoin<T extends AnyTable>(table: T, on: Condition) {
        return this.join('rightJoin', table, on) as SelectQuery<TSelection, TBase, TTables & { [K in T['_']['name']]: T }, keyof TTables & string, true>
    }

    /** FULL OUTER JOIN (SQLite ≥ 3.39): every table becomes nullable. */
    fullJoin<T extends AnyTable>(table: T, on: Condition) {
        return this.join('fullJoin', table, on) as SelectQuery<TSelection, TBase, TTables & { [K in T['_']['name']]: T }, (keyof TTables & string) | T['_']['name'], true>
    }

    crossJoin<T extends AnyTable>(table: T) {
        return this.join('crossJoin', table) as SelectQuery<TSelection, TBase, TTables & { [K in T['_']['name']]: T }, TNullable, true>
    }

    /** Multiple calls are ANDed; `undefined` is ignored, for optional filters. */
    where(condition: Condition | undefined): this {
        if (condition) this.conditions.push(condition)
        return this
    }

    groupBy(...items: (AnySQLiteColumn | Expression<unknown>)[]): this {
        this.groupings.push(...items.map((item) => (isColumn(item) ? columnRef(item) : item)))
        return this
    }

    /** `having(gt(count(), 1))`, or `having(({ n }) => gt(n, 1))` with the selection's fields. */
    having(condition: Condition | ((fields: TSelection extends SelectionRecord ? TSelection : TBase['_']['columns']) => Condition)): this {
        this.havingCondition =
            typeof condition === 'function' ? condition((this.selection ?? this.base._.columns) as never) : condition
        return this
    }

    /** `orderBy(users.name)`, `orderBy(users.name, 'desc')`, `orderBy(desc(users.createdAt), users.id)`. */
    orderBy(...items: (AnySQLiteColumn | Expression<unknown> | 'asc' | 'desc')[]): this {
        for (const item of items) {
            if (item === 'asc' || item === 'desc') {
                const last = this.ordering[this.ordering.length - 1]
                if (last) last.direction = item
            } else {
                this.ordering.push({ by: item })
            }
        }
        return this
    }

    limit(count: number | Placeholder): this {
        this.limitValue = rowCount('limit', count)
        return this
    }

    offset(count: number | Placeholder): this {
        this.offsetValue = rowCount('offset', count)
        return this
    }

    /** Compound select: columns are matched by position, rows come back shaped like this query. */
    union(query: AnySelect): this {
        this.setOps.push({ operator: 'union', query })
        return this
    }

    unionAll(query: AnySelect): this {
        this.setOps.push({ operator: 'unionAll', query })
        return this
    }

    intersect(query: AnySelect): this {
        this.setOps.push({ operator: 'intersect', query })
        return this
    }

    except(query: AnySelect): this {
        this.setOps.push({ operator: 'except', query })
        return this
    }

    /** Drizzle compatibility: the builder is already reusable for conditional chaining. */
    $dynamic(): this {
        return this
    }

    private selectionRecord(): SelectionRecord {
        if (this.selection) return this.selection
        if (this.joins.length === 0) return this.base._.columns
        return Object.fromEntries([this.base, ...this.joins.map((j) => j.table)].map((t) => [t._.name, t]))
    }

    private shape(): { leaves: Leaf[]; groups: Group[] } {
        const leaves: Leaf[] = []
        const groups: Group[] = []
        flatten(this.selectionRecord(), [], leaves, groups)
        return { leaves, groups }
    }

    /**
     * The Kysely query; `aliases` names the projected leaves (positional `c0`, `c1`, … by default).
     * `limit`/`offset` override the builder's own for one run (first(), paginate()) without changing it.
     */
    private build(
        leaves: Leaf[],
        aliases: string[] = leaves.map((_, i) => `c${i}`),
        limit = this.limitValue,
        offset = this.offsetValue
    ): any {
        let query: any = this.creator.selectFrom(fromClause(this.base))
        for (const { type, table, on } of this.joins) {
            query = type === 'crossJoin' ? query.crossJoin(fromClause(table)) : query[type](fromClause(table), (join: any) => join.on(on))
        }
        query = query.select(leaves.map((leaf, i) => sql`${leaf.expr}`.as(aliases[i])))
        if (this.distinct) query = query.distinct()
        // Kysely ANDs repeated where() calls
        for (const condition of this.conditions) query = query.where(condition)
        if (this.groupings.length > 0) query = query.groupBy(this.groupings)
        if (this.havingCondition) query = query.having(this.havingCondition)
        for (const { by, direction } of this.ordering) query = query.orderBy(this.orderTarget(by, leaves, aliases), direction)
        if (limit !== undefined) query = query.limit(limit)
        if (offset !== undefined) {
            // SQLite requires LIMIT before OFFSET; -1 means "no limit"
            if (limit === undefined) query = query.limit(-1)
            query = query.offset(offset)
        }
        for (const { operator, query: other } of this.setOps) query = query[operator](other.toKyselyExpression())
        return query
    }

    private orderTarget(by: AnySQLiteColumn | Expression<unknown>, leaves: Leaf[], aliases: string[]): Expression<unknown> {
        if (isExpression(by)) return by
        if (this.setOps.length === 0) return columnRef(by)
        // A compound select can only be ordered by its output columns
        const index = leaves.findIndex((leaf) => leaf.column === by)
        if (index === -1) throw new QueryBuilderError(`orderBy(${by._.name}) on a union / intersect / except must use a selected column`)
        // One identifier: a view's alias is the column's DB name, which may contain a dot
        return sql.id(aliases[index])
    }

    private toRows(raw: Record<string, unknown>[], leaves: Leaf[], groups: Group[]): SelectResult<TSelection, TBase, TTables, TNullable, THasJoins>[] {
        return raw.map((row) => {
            const values = leaves.map((leaf, i) => (leaf.column ? deserializeValue(row[`c${i}`], leaf.column) : row[`c${i}`]))
            const out: Record<string, unknown> = {}
            leaves.forEach((leaf, i) => setPath(out, leaf.path, values[i]))
            // Groups are listed innermost first, so an outer group sees its own leaves, not nulled children
            for (const group of groups) {
                const missing = group.leaves.every((i) => {
                    const table = leaves[i].table
                    return values[i] === null && table !== undefined && this.nullable.has(table)
                })
                if (missing && group.leaves.length > 0) setPath(out, group.path, null)
            }
            return out as SelectResult<TSelection, TBase, TTables, TNullable, THasJoins>
        })
    }

    private async run(limit = this.limitValue, offset = this.offsetValue): Promise<SelectResult<TSelection, TBase, TTables, TNullable, THasJoins>[]> {
        const { leaves, groups } = this.shape()
        const compiled = this.build(leaves, undefined, limit, offset).compile()
        return this.toRows((await runCompiled(this.kysely, compiled)).rows, leaves, groups)
    }

    execute(): Promise<SelectResult<TSelection, TBase, TTables, TNullable, THasJoins>[]> {
        return this.run()
    }

    /** Awaiting the query runs it, Drizzle style: `const rows = await db.select().from(users)`. */
    then<R1 = SelectResult<TSelection, TBase, TTables, TNullable, THasJoins>[], R2 = never>(
        onfulfilled?: ((value: SelectResult<TSelection, TBase, TTables, TNullable, THasJoins>[]) => R1 | PromiseLike<R1>) | null,
        onrejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null
    ): Promise<R1 | R2> {
        return this.execute().then(onfulfilled, onrejected)
    }

    all(): Promise<SelectResult<TSelection, TBase, TTables, TNullable, THasJoins>[]> {
        return this.execute()
    }

    /** First row (runs with LIMIT 1; the query itself is unchanged), or undefined. */
    async get(): Promise<SelectResult<TSelection, TBase, TTables, TNullable, THasJoins> | undefined> {
        return (await this.run(1))[0]
    }

    first(): Promise<SelectResult<TSelection, TBase, TTables, TNullable, THasJoins> | undefined> {
        return this.get()
    }

    /** Compile once; each execute binds `sql.placeholder()` values: `prepared.execute({ id: 1 })`. */
    prepare(): PreparedSelect<SelectResult<TSelection, TBase, TTables, TNullable, THasJoins>> {
        const { leaves, groups } = this.shape()
        const compiled = this.build(leaves).compile()
        const all = async (values?: PlaceholderValues) => this.toRows((await runCompiled(this.kysely, compiled, values)).rows, leaves, groups)
        return { execute: all, all, get: async (values) => (await all(values))[0] }
    }

    /** Number of rows this query returns. */
    async count(): Promise<number> {
        const query = this.creator.selectFrom(this.toKyselyExpression().as('__count')).select(sql`count(*)`.as('count'))
        const [row] = (await runCompiled(this.kysely, query.compile())).rows
        return Number(row?.count ?? 0)
    }

    async exists(): Promise<boolean> {
        const query = this.creator.selectFrom(this.toKyselyExpression().as('__exists')).select(sql.lit(1).as('one')).limit(1)
        return (await runCompiled(this.kysely, query.compile())).rows.length > 0
    }

    /** Values of one column, in this query's order (null for a missing outer-joined row). */
    async pluck<C extends AnySQLiteColumn>(column: C): Promise<FieldResult<C, TNullable>[]> {
        const leaf: Leaf = { path: ['value'], expr: columnRef(column), column }
        const rows = (await runCompiled(this.kysely, this.build([leaf]).compile())).rows
        return rows.map((row) => deserializeValue(row.c0, column))
    }

    async paginate(
        page: number = 1,
        pageSize: number = 10
    ): Promise<{
        data: SelectResult<TSelection, TBase, TTables, TNullable, THasJoins>[]
        total: number
        page: number
        pageSize: number
        totalPages: number
        hasNextPage: boolean
        hasPrevPage: boolean
    }> {
        if (page < 1) page = 1
        if (pageSize < 1) pageSize = 10
        const { limitValue: ownLimit, offsetValue: ownOffset = 0 } = this
        if ((ownLimit !== undefined && typeof ownLimit !== 'number') || typeof ownOffset !== 'number') {
            throw new QueryBuilderError('paginate() cannot be combined with a placeholder limit / offset')
        }
        // Pages are cut from this query's own rows: a limit/offset on it bounds them, like the total
        const total = await this.count()
        const totalPages = Math.ceil(total / pageSize)
        const start = (page - 1) * pageSize
        const data = await this.run(ownLimit === undefined ? pageSize : Math.max(0, Math.min(pageSize, ownLimit - start)), ownOffset + start)
        return { data, total, page, pageSize, totalPages, hasNextPage: page < totalPages, hasPrevPage: page > 1 }
    }

    toSQL(): { sql: string; params: any[] } {
        const compiled = this.build(this.shape().leaves).compile()
        return { sql: compiled.sql, params: displayParameters(compiled.parameters) }
    }

    /** The query as a Kysely expression, for subqueries (`inArray(users.id, subquery)`) and set operations. */
    toKyselyExpression(): any {
        return this.build(this.shape().leaves)
    }

    private flatLeaves(purpose: string): { key: string; leaf: Leaf }[] {
        const record = this.selectionRecord()
        const { leaves, groups } = this.shape()
        if (groups.length > 0) throw new QueryBuilderError(`${purpose} needs a flat selection (no tables or nested objects)`)
        return Object.keys(record).map((key, i) => ({ key, leaf: leaves[i] }))
    }

    /** @internal Top-level selection keys in projection order (INSERT … SELECT). */
    selectedKeys(): string[] {
        return this.flatLeaves('INSERT … SELECT').map((f) => f.key)
    }

    /** @internal Selected columns by key (a view's columns). */
    selectedColumns(): Record<string, AnySQLiteColumn> {
        return Object.fromEntries(
            this.flatLeaves('A view').map(({ key, leaf }) => {
                if (!isColumn(this.selectionRecord()[key])) throw new QueryBuilderError(`View field "${key}" must be a column`)
                return [key, leaf.column!]
            })
        )
    }

    /** @internal Columns named by their DB names, expressions by their keys: for CREATE VIEW and CTEs. */
    plainSelect(): Expression<unknown> {
        const fields = this.flatLeaves('A view or CTE')
        const aliases = fields.map(({ key, leaf }) => (leaf.column && isColumn(this.selectionRecord()[key]) ? leaf.column._.name : key))
        const duplicate = aliases.find((a, i) => aliases.indexOf(a) !== i)
        if (duplicate) throw new QueryBuilderError(`A view or CTE selects two columns named "${duplicate}"; select one of them under a different key via sql`)
        return this.build(fields.map((f) => f.leaf), aliases)
    }
}

const setOperation =
    (operator: SetOperator) =>
    <Q extends AnySelect>(first: Q, ...rest: AnySelect[]): Q => {
        for (const query of rest) first[operator](query)
        return first
    }

/** Standalone set operations: `union(a, b, c)` is `a.union(b).union(c)`. */
export const union = setOperation('union')
export const unionAll = setOperation('unionAll')
export const intersect = setOperation('intersect')
export const except = setOperation('except')
