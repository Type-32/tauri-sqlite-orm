import { Expression, Kysely, QueryCreator, QueryResult } from 'kysely'
import { AnySQLiteColumn, AnyTable, InferSelectModel } from '../types'
import { MissingWhereClauseError } from '../errors'
import { Condition } from '../operators'
import { deserializeValue, displayParameters, rowCount, type DeferredParam } from '../serialization'
import type { Placeholder } from '../placeholder'
import { applyFilters, orderByExpression } from './update'
import { returningList } from './insert'
import { runCompiled, type PlaceholderValues, type PreparedQuery } from './query-base'

type DeleteResult<T extends AnyTable> = (InferSelectModel<T> & Record<string, any>)[]

export class DeleteQueryBuilder<T extends AnyTable> {
    private _table: T
    private _returningColumns: (keyof T['_']['columns'])[] = []
    private _conditions: Condition[] = []
    private _allowGlobal = false
    private _orderBy: Expression<unknown>[] = []
    private _limit?: number | DeferredParam

    constructor(
        private readonly kysely: Kysely<any>,
        table: T,
        /** Builds the query; differs from `kysely` (which runs it) when CTEs are attached via `$with()`. */
        private readonly creator: QueryCreator<any> = kysely
    ) {
        this._table = table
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

    /** Multiple calls are ANDed; `undefined` is ignored (the where-clause guard still applies). */
    where(condition: Condition | undefined): this {
        if (condition) this._conditions.push(condition)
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

    /** @internal Throws unless `.where()` or `.allowGlobalOperation()` was called; shared by execute() and orm.batch(). */
    assertWhereClause(): void {
        if (this._conditions.length === 0 && !this._allowGlobal) {
            throw new MissingWhereClauseError('DELETE', this._table._.name)
        }
    }

    private buildQuery() {
        let builder: any = this.creator.deleteFrom(this._table._.name)
        builder = applyFilters(builder, this.creator, this._table, this._conditions, this._orderBy, this._limit)
        if (this._returningColumns.length > 0) {
            builder = builder.returning(returningList(this._table, this._returningColumns as string[]))
        }
        return builder
    }

    private mapResult(result: QueryResult<any>): DeleteResult<T> {
        if (this._returningColumns.length > 0) return this.mapReturningRows(result.rows) as DeleteResult<T>
        return [{ rowsAffected: Number(result.numAffectedRows ?? 0) }] as unknown as DeleteResult<T>
    }

    /** Awaiting the builder runs it, Drizzle style: `await db.delete(users).where(…)`. */
    then<R1 = DeleteResult<T>, R2 = never>(
        onfulfilled?: ((value: DeleteResult<T>) => R1 | PromiseLike<R1>) | null,
        onrejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null
    ): Promise<R1 | R2> {
        return this.execute().then(onfulfilled, onrejected)
    }

    async execute(): Promise<DeleteResult<T>> {
        this.assertWhereClause()
        return this.mapResult(await runCompiled(this.kysely, this.buildQuery().compile()))
    }

    /** Compile once; each execute binds `sql.placeholder()` values. */
    prepare(): PreparedQuery<DeleteResult<T>> {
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
