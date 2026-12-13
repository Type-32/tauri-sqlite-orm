import { Expression, sql } from 'kysely'
import { AnySQLiteColumn, ExtractColumnType } from './types'
import { columnRef } from './serialization'

// Columns are qualified by their table (or alias), so aggregates stay unambiguous across joins.

export const count = (column?: AnySQLiteColumn): Expression<number> =>
    sql<number>`COUNT(${column ? columnRef(column) : sql.raw('*')})`

export const countDistinct = (column: AnySQLiteColumn): Expression<number> =>
    sql<number>`COUNT(DISTINCT ${columnRef(column)})`

export const sum = (column: AnySQLiteColumn): Expression<number | null> =>
    sql<number | null>`SUM(${columnRef(column)})`

export const avg = (column: AnySQLiteColumn): Expression<number | null> =>
    sql<number | null>`AVG(${columnRef(column)})`

/** An expression whose result db.select() converts like `column` (e.g. a timestamp number back to a Date). */
const mappedWith = <T>(expr: Expression<T>, column: AnySQLiteColumn) => Object.assign(expr, { mapWith: column })

/** NULL when there are no rows; otherwise converted like the column (a timestamp column gives a Date). */
export const max = <C extends AnySQLiteColumn>(column: C) =>
    mappedWith(sql<NonNullable<ExtractColumnType<C>> | null>`MAX(${columnRef(column)})`, column)

/** NULL when there are no rows; otherwise converted like the column (a timestamp column gives a Date). */
export const min = <C extends AnySQLiteColumn>(column: C) =>
    mappedWith(sql<NonNullable<ExtractColumnType<C>> | null>`MIN(${columnRef(column)})`, column)

export const groupConcat = (column: AnySQLiteColumn, separator: string = ','): Expression<string | null> =>
    sql<string | null>`GROUP_CONCAT(${columnRef(column)}, ${sql.val(separator)})`

export const as = <T>(aggregate: Expression<T>, alias: string): Expression<T> & { alias: string } =>
    Object.assign(aggregate, { alias })
