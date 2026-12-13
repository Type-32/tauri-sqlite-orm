import { Expression, Kysely, QueryCreator, QueryResult, sql } from 'kysely'
import { AnySQLiteColumn, AnyTable, InferSelectModel, UpdateData } from '../types'
import { MissingWhereClauseError, UpdateValidationError, ColumnNotFoundError, QueryBuilderError } from '../errors'
import { columnRef, DeferredParam, deserializeValue, displayParameters, rowCount, serializeValue } from '../serialization'
import type { Condition } from '../operators'
import type { Placeholder } from '../placeholder'
import { assignmentValue, returningList } from './insert'
import { runCompiled, type PlaceholderValues, type PreparedQuery } from './query-base'

type UpdateResult<T extends AnyTable> = (InferSelectModel<T> & Record<string, any>)[]

/** ORDER BY item for UPDATE / DELETE: a column of the table, or an expression (`desc(posts.id)`). */
export function orderByExpression(table: AnyTable, by: AnySQLiteColumn | Expression<unknown>, direction?: 'asc' | 'desc'): Expression<unknown> {
    if ('toOperationNode' in by) return direction ? sql`${by} ${sql.raw(direction.toUpperCase())}` : by
    return sql`${columnRef(by, by.__table?._.name ?? table._.name)} ${sql.raw((direction ?? 'asc').toUpperCase())}`
}

/**
 * Apply WHERE, and LIMIT (with its ORDER BY) as `rowid IN (SELECT rowid … ORDER BY … LIMIT n)`: the SQLite bundled
 * with plugin-sql is built without SQLITE_ENABLE_UPDATE_DELETE_LIMIT, so `UPDATE … LIMIT` is a syntax error there.
 * Without a limit, ORDER BY doesn't change which rows are affected and is left out.
 */
export function applyFilters(
    builder: any,
    creator: QueryCreator<any>,
    table: AnyTable,
    conditions: Condition[],
    orderBy: Expression<unknown>[],
    limit: number | DeferredParam | undefined
): any {
    // Kysely ANDs repeated where() calls
    if (limit === undefined) return conditions.reduce((b, c) => b.where(c), builder)
    let rows = conditions.reduce((b, c) => b.where(c), creator.selectFrom(table._.name).select(sql.ref('rowid').as('rowid')))
    for (const expr of orderBy) rows = rows.orderBy(expr)
    // A placeholder limit stays a bound parameter until execute()
    return builder.where('rowid', 'in', rows.limit(limit as number))
}

export class UpdateQueryBuilder<T extends AnyTable> {
    private _table: T
    private _updateData: UpdateData<T> = {}
    private _returningColumns: (keyof T['_']['columns'])[] = []
    private _conditions: Condition[] = []
    private _allowGlobal = false
    private _from?: AnyTable
    private _orderBy: Expression<unknown>[] = []
    private _limit?: number | DeferredParam
    private _incrementDecrementOps: Array<{
        column: string
        op: 'increment' | 'decrement'
        value: number
    }> = []

    constructor(
        private readonly kysely: Kysely<any>,
        table: T,
        /** Builds the query; differs from `kysely` (which runs it) when CTEs are attached via `$with()`. */
        private readonly creator: QueryCreator<any> = kysely
    ) {
        this._table = table
    }

    /** Values may be literals, other columns (`orders.total`), or `sql` expressions. */
    set(data: UpdateData<T>): this {
        this._updateData = { ...this._updateData, ...data }
        return this
    }

    /** Multiple calls are ANDed; `undefined` is ignored (the where-clause guard still applies). */
    where(condition: Condition | undefined): this {
        if (condition) this._conditions.push(condition)
        return this
    }

    /** UPDATE … FROM (SQLite ≥ 3.33): reference `table`'s columns in `set()` and `where()`. */
    from(table: AnyTable): this {
        this._from = table
        return this
    }

    orderBy(column: AnySQLiteColumn | Expression<unknown>, direction?: 'asc' | 'desc'): this {
        this._orderBy.push(orderByExpression(this._table, column, direction))
        return this
    }

    limit(count: number | Placeholder): this {
        this._limit = rowCount('limit', count)
        return this
    }

    increment(column: keyof T['_']['columns'], value: number = 1): this {
        const col = this._table._.columns[column as string]
        if (!col) throw new ColumnNotFoundError(String(column), this._table._.name)
        this._incrementDecrementOps.push({ column: col._.name, op: 'increment', value })
        return this
    }

    decrement(column: keyof T['_']['columns'], value: number = 1): this {
        const col = this._table._.columns[column as string]
        if (!col) throw new ColumnNotFoundError(String(column), this._table._.name)
        this._incrementDecrementOps.push({ column: col._.name, op: 'decrement', value })
        return this
    }

    allowGlobalOperation(): this {
        this._allowGlobal = true
        return this
    }

    returning(...columns: (keyof T['_']['columns'])[]): this {
        this._returningColumns.push(...columns)
        return this
    }

    /** Drizzle compatibility: builders are already reusable for conditional chaining. */
    $dynamic(): this {
        return this
    }

    private mapReturningRows(rows: any[]): InferSelectModel<T>[] {
        const dbNameToTs: Record<string, string> = {}
        for (const [tsName, col] of Object.entries(this._table._.columns)) {
            dbNameToTs[col._.name] = tsName
        }
        const norm = (k: string) => (k.startsWith('"') && k.endsWith('"') ? k.slice(1, -1) : k)
        return rows.map((row: Record<string, any>) => {
            const out: Record<string, any> = {}
            for (const [dbKey, value] of Object.entries(row)) {
                const logicalKey = norm(dbKey)
                const tsName = dbNameToTs[logicalKey] ?? logicalKey
                const column = this._table._.columns[tsName]
                out[tsName] = column ? deserializeValue(value, column) : value
            }
            return out
        }) as InferSelectModel<T>[]
    }

    private buildSetClause(): Record<string, unknown> {
        const finalData: Record<string, unknown> = { ...this._updateData }

        for (const [key, column] of Object.entries(this._table._.columns)) {
            const onUpdate = column.options.$onUpdateFn
            // Runs per execution, also for prepared queries
            if (finalData[key] === undefined && onUpdate) finalData[key] = new DeferredParam(() => serializeValue(onUpdate(), column))
        }

        const entries = Object.entries(finalData)
        if (entries.length === 0 && this._incrementDecrementOps.length === 0) {
            throw new UpdateValidationError(
                'Cannot execute an update query without a .set(), .increment(), or .decrement() call.'
            )
        }

        const setMap: Record<string, unknown> = {}
        for (const [key, value] of entries) {
            const column = this._table._.columns[key]
            if (!column) throw new ColumnNotFoundError(key, this._table._.name)
            setMap[column._.name] = assignmentValue(value, column)
        }
        for (const op of this._incrementDecrementOps) {
            const sign = op.op === 'increment' ? '+' : '-'
            setMap[op.column] = sql.raw(`${op.column} ${sign} ${op.value}`)
        }
        return setMap
    }

    /** @internal Throws unless `.where()` or `.allowGlobalOperation()` was called; shared by execute() and orm.batch(). */
    assertWhereClause(): void {
        if (this._conditions.length === 0 && !this._allowGlobal) {
            throw new MissingWhereClauseError('UPDATE', this._table._.name)
        }
    }

    private buildQuery() {
        if (this._from && (this._orderBy.length > 0 || this._limit !== undefined)) {
            throw new QueryBuilderError('UPDATE … FROM cannot be combined with orderBy() / limit()')
        }
        let builder: any = this.creator.updateTable(this._table._.name).set(this.buildSetClause())
        if (this._from) builder = builder.from(this._from._.name)
        builder = applyFilters(builder, this.creator, this._table, this._conditions, this._orderBy, this._limit)
        if (this._returningColumns.length > 0) {
            builder = builder.returning(returningList(this._table, this._returningColumns as string[]))
        }
        return builder
    }

    private mapResult(result: QueryResult<any>): UpdateResult<T> {
        if (this._returningColumns.length > 0) return this.mapReturningRows(result.rows) as UpdateResult<T>
        return [{ rowsAffected: Number(result.numAffectedRows ?? 0) }] as unknown as UpdateResult<T>
    }

    /** Awaiting the builder runs it, Drizzle style: `await db.update(users).set(…).where(…)`. */
    then<R1 = UpdateResult<T>, R2 = never>(
        onfulfilled?: ((value: UpdateResult<T>) => R1 | PromiseLike<R1>) | null,
        onrejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null
    ): Promise<R1 | R2> {
        return this.execute().then(onfulfilled, onrejected)
    }

    async execute(): Promise<UpdateResult<T>> {
        this.assertWhereClause()
        return this.mapResult(await runCompiled(this.kysely, this.buildQuery().compile()))
    }

    /** Compile once; each execute binds `sql.placeholder()` values and re-runs `$onUpdateFn`s. */
    prepare(): PreparedQuery<UpdateResult<T>> {
        this.assertWhereClause()
        const compiled = this.buildQuery().compile()
        return { execute: async (values?: PlaceholderValues) => this.mapResult(await runCompiled(this.kysely, compiled, values)) }
    }

    async returningAll(): Promise<InferSelectModel<T>[]> {
        const allCols = Object.keys(this._table._.columns) as (keyof T['_']['columns'])[]
        return this.returning(...allCols).execute() as Promise<InferSelectModel<T>[]>
    }

    async returningFirst(): Promise<InferSelectModel<T> | undefined> {
        const results = await this.returningAll()
        return results[0]
    }

    toSQL(): { sql: string; params: any[] } {
        const compiled = this.buildQuery().compile()
        return { sql: compiled.sql, params: displayParameters(compiled.parameters) }
    }
}
