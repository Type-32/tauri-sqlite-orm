import { Expression, isExpression, sql, SqlBool } from 'kysely'
import { AnySQLiteColumn } from './types'
import { columnRef, isColumn, serializeValue } from './serialization'

export type Condition = Expression<SqlBool>

/** Left side of an operator: a column, or any `sql` expression (`gt(count(), 1)` in `having`). */
export type Operand = AnySQLiteColumn | Expression<unknown>

/**
 * Column reference qualified by `tableAlias`, else by the column's owning table, so conditions
 * stay unambiguous once joins bring in tables with the same column names. Expressions pass through.
 */
const ref = (operand: Operand, tableAlias?: string) => (isExpression(operand) ? operand : columnRef(operand, tableAlias))

/**
 * Right side: another column or expression as is, else a bound parameter serialized like the left column
 * (`eq(posts.userId, users.id)`, `eq(users.createdAt, someDate)`).
 */
const val = (operand: Operand, value: unknown) =>
    isColumn(value)
        ? columnRef(value)
        : isExpression(value)
          ? value
          : sql.val(isExpression(operand) ? value : serializeValue(value, operand))

export const asc = (column: Operand, tableAlias?: string): Expression<any> =>
    sql`${ref(column, tableAlias)} ASC`

export const desc = (column: Operand, tableAlias?: string): Expression<any> =>
    sql`${ref(column, tableAlias)} DESC`

export const eq = <T>(column: Operand, value: T, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} = ${val(column, value)}`

export const ne = <T>(column: Operand, value: T, tableAlias?: string): Condition =>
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

export const gt = <T>(column: Operand, value: T, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} > ${val(column, value)}`

export const gte = <T>(column: Operand, value: T, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} >= ${val(column, value)}`

export const lt = <T>(column: Operand, value: T, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} < ${val(column, value)}`

export const lte = <T>(column: Operand, value: T, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} <= ${val(column, value)}`

export const like = (column: Operand, pattern: string, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} LIKE ${sql.val(pattern)}`

export const ilike = (column: Operand, pattern: string, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} LIKE ${sql.val(pattern)} COLLATE NOCASE`

export const startsWith = (column: Operand, value: string, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} LIKE ${sql.val(`${value}%`)}`

export const endsWith = (column: Operand, value: string, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} LIKE ${sql.val(`%${value}`)}`

export const contains = (column: Operand, value: string, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} LIKE ${sql.val(`%${value}%`)}`

export const isNull = (column: Operand, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} IS NULL`

export const isNotNull = (column: Operand, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} IS NOT NULL`

// SQLite rejects EXISTS ((subquery)); use single paren level
export const exists = (subquery: Expression<any>): Condition =>
    sql<SqlBool>`EXISTS ${subquery}`

export const notExists = (subquery: Expression<any>): Condition =>
    sql<SqlBool>`NOT EXISTS ${subquery}`

export const eqSubquery = (column: Operand, subquery: Expression<any>, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} = (${subquery})`

export const neSubquery = (column: Operand, subquery: Expression<any>, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} != (${subquery})`

export const gtSubquery = (column: Operand, subquery: Expression<any>, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} > (${subquery})`

export const gteSubquery = (column: Operand, subquery: Expression<any>, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} >= (${subquery})`

export const ltSubquery = (column: Operand, subquery: Expression<any>, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} < (${subquery})`

export const lteSubquery = (column: Operand, subquery: Expression<any>, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} <= (${subquery})`

export const inArray = <T>(column: Operand, values: T[] | Expression<any>, tableAlias?: string): Condition => {
    if (isExpression(values)) {
        return sql<SqlBool>`${ref(column, tableAlias)} IN (${values})`
    }
    if (values.length === 0) return sql<SqlBool>`1 = 0`
    return sql<SqlBool>`${ref(column, tableAlias)} IN (${sql.join(values.map((v) => val(column, v)))})`
}

export const notIn = <T>(column: Operand, values: T[] | Expression<any>, tableAlias?: string): Condition => {
    if (isExpression(values)) {
        return sql<SqlBool>`${ref(column, tableAlias)} NOT IN (${values})`
    }
    if (values.length === 0) return sql<SqlBool>`1 = 1`
    return sql<SqlBool>`${ref(column, tableAlias)} NOT IN (${sql.join(values.map((v) => val(column, v)))})`
}

export const between = <T>(column: Operand, min: T, max: T, tableAlias?: string): Condition =>
    sql<SqlBool>`${ref(column, tableAlias)} BETWEEN ${val(column, min)} AND ${val(column, max)}`
