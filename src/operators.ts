import { Expression, isExpression, sql, SqlBool } from 'kysely'
import { AnySQLiteColumn } from './types'
import { isColumn, serializeValue } from './serialization'

export type Condition = Expression<SqlBool>

/**
 * Column reference qualified by `tableAlias`, else by the column's owning table, so conditions
 * stay unambiguous once joins or includes bring in tables with the same column names.
 */
const ref = (column: AnySQLiteColumn, tableAlias?: string) => {
    const table = tableAlias ?? column.__table?._.name
    return sql.ref(table ? `${table}.${column._.name}` : column._.name)
}

/** Bound parameter, or a column reference when the value is a column (`eq(posts.userId, users.id)`). */
const val = (column: AnySQLiteColumn, value: unknown) => (isColumn(value) ? ref(value) : sql.val(serializeValue(value, column)))

export const asc = (column: AnySQLiteColumn, tableAlias?: string): Expression<any> =>
    sql`${ref(column, tableAlias)} ASC`

export const desc = (column: AnySQLiteColumn, tableAlias?: string): Expression<any> =>
    sql`${ref(column, tableAlias)} DESC`

export const eq = <T>(column: AnySQLiteColumn, value: T, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} = ${val(column, value)}`

export const ne = <T>(column: AnySQLiteColumn, value: T, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} != ${val(column, value)}`

export const and = (...conditions: Condition[]): Condition => {
    if (conditions.length === 0) return sql<SqlBool>`1 = 1`
    if (conditions.length === 1) return conditions[0]
    return sql<SqlBool>`(${sql.join(conditions.map(c => sql`(${c})`), sql` AND `)})`
}

export const or = (...conditions: Condition[]): Condition => {
    if (conditions.length === 0) return sql<SqlBool>`1 = 1`
    if (conditions.length === 1) return conditions[0]
    return sql<SqlBool>`(${sql.join(conditions.map(c => sql`(${c})`), sql` OR `)})`
}

export const not = (condition: Condition): Condition =>
    sql<SqlBool>`NOT (${condition})`

export const gt = <T>(column: AnySQLiteColumn, value: T, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} > ${val(column, value)}`

export const gte = <T>(column: AnySQLiteColumn, value: T, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} >= ${val(column, value)}`

export const lt = <T>(column: AnySQLiteColumn, value: T, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} < ${val(column, value)}`

export const lte = <T>(column: AnySQLiteColumn, value: T, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} <= ${val(column, value)}`

export const like = (column: AnySQLiteColumn, pattern: string, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} LIKE ${sql.val(pattern)}`

export const ilike = (column: AnySQLiteColumn, pattern: string, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} LIKE ${sql.val(pattern)} COLLATE NOCASE`

export const startsWith = (column: AnySQLiteColumn, value: string, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} LIKE ${sql.val(`${value}%`)}`

export const endsWith = (column: AnySQLiteColumn, value: string, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} LIKE ${sql.val(`%${value}`)}`

export const contains = (column: AnySQLiteColumn, value: string, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} LIKE ${sql.val(`%${value}%`)}`

export const isNull = (column: AnySQLiteColumn, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} IS NULL`

export const isNotNull = (column: AnySQLiteColumn, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} IS NOT NULL`

// SQLite rejects EXISTS ((subquery)); use single paren level
export const exists = (subquery: Expression<any>): Condition =>
    sql<SqlBool>`EXISTS ${subquery}`

export const notExists = (subquery: Expression<any>): Condition =>
    sql<SqlBool>`NOT EXISTS ${subquery}`

export const eqSubquery = (column: AnySQLiteColumn, subquery: Expression<any>, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} = (${subquery})`

export const neSubquery = (column: AnySQLiteColumn, subquery: Expression<any>, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} != (${subquery})`

export const gtSubquery = (column: AnySQLiteColumn, subquery: Expression<any>, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} > (${subquery})`

export const gteSubquery = (column: AnySQLiteColumn, subquery: Expression<any>, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} >= (${subquery})`

export const ltSubquery = (column: AnySQLiteColumn, subquery: Expression<any>, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} < (${subquery})`

export const lteSubquery = (column: AnySQLiteColumn, subquery: Expression<any>, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} <= (${subquery})`

export const inArray = <T>(column: AnySQLiteColumn, values: T[] | Expression<any>, tableAlias?: string): Condition => {
    if (isExpression(values)) {
        return sql<SqlBool>`${ref(column, tableAlias)} IN (${values})`
    }
    if (values.length === 0) return sql<SqlBool>`1 = 0`
    return sql<SqlBool>`${ref(column, tableAlias)} IN (${sql.join(values.map((v) => val(column, v)))})`
}

export const notIn = <T>(column: AnySQLiteColumn, values: T[] | Expression<any>, tableAlias?: string): Condition => {
    if (isExpression(values)) {
        return sql<SqlBool>`${ref(column, tableAlias)} NOT IN (${values})`
    }
    if (values.length === 0) return sql<SqlBool>`1 = 1`
    return sql<SqlBool>`${ref(column, tableAlias)} NOT IN (${sql.join(values.map((v) => val(column, v)))})`
}

export const between = <T>(column: AnySQLiteColumn, min: T, max: T, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} BETWEEN ${val(column, min)} AND ${val(column, max)}`
