import { isExpression, Kysely, QueryCreator, QueryResult, sql } from 'kysely'
import { AnySQLiteColumn, AnyTable, InferSelectModel, InsertData, UpdateData } from '../types'
import { InsertValidationError } from '../errors'
import { columnRef, DeferredParam, deserializeValue, displayParameters, isColumn, serializeValue } from '../serialization'
import type { Condition } from '../operators'
import type { SelectQuery } from './select'
import { runCompiled, type PlaceholderValues, type PreparedQuery } from './query-base'

type InsertResult<T extends AnyTable> = (InferSelectModel<T> & Record<string, any>)[]

/** @internal RETURNING list for column keys; sql.id because Kysely would split a column name containing a dot. */
export const returningList = (table: AnyTable, keys: string[]) =>
    keys.map((key) => {
        const name = table._.columns[key]._.name
        return sql.id(name).as(name)
    })

/** A value for INSERT / UPDATE SET: another column, a `sql` expression, or a value serialized for `column`. */
export function assignmentValue(value: unknown, column: AnySQLiteColumn): unknown {
    if (isColumn(value)) return columnRef(value)
    if (isExpression(value)) return value
    return serializeValue(value, column)
}

export class InsertQueryBuilder<T extends AnyTable> {
    private _table: T
    private _dataSets: InsertData<T>[] = []
    private _source?: SelectQuery<any, any, any, any, any>
    private _returningColumns: (keyof T['_']['columns'])[] = []
    private _onConflict?: {
        action: 'nothing' | 'update'
        target: AnySQLiteColumn[]
        set?: UpdateData<T>
        targetWhere?: Condition
        setWhere?: Condition
    }

    constructor(
        private readonly kysely: Kysely<any>,
        table: T,
        /** Builds the query; differs from `kysely` (which runs it) when CTEs are attached via `$with()`. */
        private readonly creator: QueryCreator<any> = kysely
    ) {
        this._table = table
    }

    values(data: InsertData<T> | InsertData<T>[]): this {
        const arr = Array.isArray(data) ? data : [data]
        this._dataSets.push(...arr)
        return this
    }

    /** INSERT … SELECT: the query's selected column keys must exist on this table (matched by key). */
    select(query: SelectQuery<any, any, any, any, any>): this {
        this._source = query
        return this
    }

    returning(...columns: (keyof T['_']['columns'])[]): this {
        this._returningColumns.push(...columns)
        return this
    }

    onConflictDoNothing(target?: AnySQLiteColumn | AnySQLiteColumn[]): this {
        this._onConflict = { action: 'nothing', target: target ? (Array.isArray(target) ? target : [target]) : [] }
        return this
    }

    /**
     * Upsert. `targetWhere` is the conflict target's index predicate (partial unique index); `setWhere` limits which
     * conflicting rows are updated. Use sql`excluded.<column>` to refer to the row being inserted.
     */
    onConflictDoUpdate(config: {
        target: AnySQLiteColumn | AnySQLiteColumn[]
        set: UpdateData<T>
        targetWhere?: Condition
        setWhere?: Condition
    }): this {
        this._onConflict = {
            action: 'update',
            target: Array.isArray(config.target) ? config.target : [config.target],
            set: config.set,
            targetWhere: config.targetWhere,
            setWhere: config.setWhere,
        }
        return this
    }

    /** Drizzle compatibility: builders are already reusable for conditional chaining. */
    $dynamic(): this {
        return this
    }

    /** Fills `$defaultFn` columns; the function runs per execution, also for prepared queries. */
    private processDefaults(data: InsertData<T>): Record<string, unknown> {
        const out: Record<string, unknown> = { ...data }
        for (const [key, column] of Object.entries(this._table._.columns)) {
            const defaultFn = column.options.$defaultFn
            if (out[key] === undefined && defaultFn) out[key] = new DeferredParam(() => serializeValue(defaultFn(), column))
        }
        return out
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

    private serializeDataSet(data: Record<string, unknown>): Record<string, unknown> {
        const out: Record<string, unknown> = {}
        for (const [key, value] of Object.entries(data)) {
            const column = this._table._.columns[key]
            out[column ? column._.name : key] = column ? assignmentValue(value, column) : value
        }
        return out
    }

    private buildQuery() {
        let builder: any = this.creator.insertInto(this._table._.name)
        if (this._source) {
            const keys = this._source.selectedKeys()
            const missing = keys.filter((k) => !this._table._.columns[k])
            if (missing.length > 0) {
                throw new InsertValidationError(`INSERT … SELECT: "${this._table._.name}" has no column(s) ${missing.join(', ')}`)
            }
            builder = builder
                .columns(keys.map((k) => this._table._.columns[k]._.name))
                .expression(this._source.toKyselyExpression())
        } else {
            if (this._dataSets.length === 0) {
                throw new InsertValidationError('No data provided for insert. Use .values() to provide data.')
            }
            const rows = this._dataSets.map((d) => this.serializeDataSet(this.processDefaults(d)))
            // A single row of only defaults needs `DEFAULT VALUES`; `() VALUES ()` is a syntax error.
            builder =
                rows.length === 1 && Object.keys(rows[0]).length === 0
                    ? builder.defaultValues()
                    : builder.values(rows.length === 1 ? rows[0] : rows)
        }

        const conflict = this._onConflict
        if (conflict) {
            const targetCols = conflict.target.map((c) => c._.name)
            builder = builder.onConflict((oc: any) => {
                let target = targetCols.length > 0 ? oc.columns(targetCols) : oc
                if (conflict.targetWhere) target = target.where(conflict.targetWhere)
                if (conflict.action === 'nothing') return target.doNothing()
                const update = target.doUpdateSet(this.serializeDataSet(conflict.set ?? {}))
                return conflict.setWhere ? update.where(conflict.setWhere) : update
            })
        }

        if (this._returningColumns.length > 0) {
            builder = builder.returning(returningList(this._table, this._returningColumns as string[]))
        }
        return builder
    }

    private mapResult(result: QueryResult<any>): InsertResult<T> {
        if (this._returningColumns.length > 0) return this.mapReturningRows(result.rows) as InsertResult<T>
        return [
            { lastInsertId: Number(result.insertId ?? 0), rowsAffected: Number(result.numAffectedRows ?? 0) },
        ] as unknown as InsertResult<T>
    }

    /** Awaiting the builder runs it, Drizzle style: `await db.insert(users).values(…)`. */
    then<R1 = InsertResult<T>, R2 = never>(
        onfulfilled?: ((value: InsertResult<T>) => R1 | PromiseLike<R1>) | null,
        onrejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null
    ): Promise<R1 | R2> {
        return this.execute().then(onfulfilled, onrejected)
    }

    async execute(): Promise<InsertResult<T>> {
        return this.mapResult(await runCompiled(this.kysely, this.buildQuery().compile()))
    }

    /** Compile once; each execute binds `sql.placeholder()` values and re-runs `$defaultFn`s. */
    prepare(): PreparedQuery<InsertResult<T>> {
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
