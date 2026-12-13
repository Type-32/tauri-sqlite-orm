/**
 * Serialization and Deserialization utilities for SQLite type conversion
 */

import { sql } from 'kysely'
import type { AnySQLiteColumn, AnyTable } from './types'
import { Placeholder } from './placeholder'
import { QueryBuilderError, ValidationError } from './errors'

/**
 * A query parameter resolved when the query runs (not when it's built): a placeholder bound to the column it's
 * compared with or assigned to, or a `$defaultFn` / `$onUpdateFn` value that must be fresh on every execution.
 */
export class DeferredParam {
    constructor(
        readonly resolve: (values: Record<string, unknown>) => unknown,
        /** Set for placeholders; shown by toSQL(). */
        readonly placeholder?: Placeholder
    ) {}
}

/** A column object used as a value (`eq(posts.userId, users.id)`, `set({ total: orders.amount })`). */
export const isColumn = (value: unknown): value is AnySQLiteColumn =>
    typeof value === 'object' && value !== null && '__table' in value && 'options' in value && '_' in value

/** A table (or alias / view) object: has `_.columns`. */
export const isTable = (value: unknown): value is AnyTable =>
    typeof value === 'object' && value !== null && '_' in value && typeof value._ === 'object' && value._ !== null && 'columns' in value._

/**
 * `"table"."column"`, qualified by `tableAlias` or the column's own table (an `alias()` table's name is the alias).
 * Built with sql.id, not sql.ref, which would split a column name containing a dot.
 */
export const columnRef = (column: AnySQLiteColumn, tableAlias?: string) => {
    const table = tableAlias ?? column.__table?._.name
    return table ? sql.id(table, column._.name) : sql.id(column._.name)
}

function placeholderValue(values: Record<string, unknown>, name: string): unknown {
    if (!(name in values)) throw new QueryBuilderError(`No value for placeholder "${name}"; pass it to execute()`)
    return values[name]
}

/**
 * A limit/offset: must be a non-negative integer (SQLite reads a negative limit as "no limit"). Checked now, or for a
 * placeholder when its value is bound.
 */
export function rowCount(method: 'limit' | 'offset', value: number | Placeholder): number | DeferredParam {
    if (value instanceof Placeholder) {
        return new DeferredParam((values) => rowCount(method, placeholderValue(values, value.name) as number), value)
    }
    if (!(Number.isInteger(value) && value >= 0)) throw new QueryBuilderError(`${method}() needs a non-negative integer, got ${value}`)
    return value
}

/** Resolve placeholders and deferred values in compiled parameters. */
export function bindParameters(parameters: readonly unknown[], values: Record<string, unknown>): unknown[] {
    return parameters.map((p) =>
        p instanceof DeferredParam ? p.resolve(values) : p instanceof Placeholder ? placeholderValue(values, p.name) : p
    )
}

/** Parameters for toSQL(): deferred defaults resolved, placeholders left as `Placeholder` objects. */
export function displayParameters(parameters: readonly unknown[]): unknown[] {
    return parameters.map((p) => (p instanceof DeferredParam ? (p.placeholder ?? p.resolve({})) : p))
}

/**
 * Serialize JavaScript value to SQLite-compatible format
 * Used for INSERT and UPDATE operations
 */
export function serializeValue(value: any, column: AnySQLiteColumn): any {
    if (value instanceof DeferredParam) return value
    if (value instanceof Placeholder) {
        return new DeferredParam((values) => serializeValue(placeholderValue(values, value.name), column), value)
    }
    // Handle null/undefined
    if (value === null || value === undefined) {
        return null
    }

    const { dataType, mode } = column._

    // TEXT type
    if (dataType === 'TEXT') {
        if (mode === 'json') {
            return typeof value === 'string' ? value : JSON.stringify(value)
        }
        return String(value)
    }

    // INTEGER type
    if (dataType === 'INTEGER') {
        if (mode === 'timestamp' || mode === 'timestamp_ms') {
            // Numbers and digit strings are epoch values already; other strings are dates (ISO strings from JSON)
            const date = value instanceof Date ? value : typeof value === 'string' && !/^-?\d+$/.test(value.trim()) ? new Date(value) : undefined
            if (date) {
                if (isNaN(date.getTime())) throw new ValidationError(`Invalid date for column "${column._.name}": ${String(value)}`)
                return mode === 'timestamp_ms' ? date.getTime() : Math.floor(date.getTime() / 1000)
            }
            return typeof value === 'number' ? value : parseInt(String(value), 10)
        }
        if (mode === 'boolean') {
            // Convert boolean to 0/1
            return value ? 1 : 0
        }
        // Regular integer
        return typeof value === 'number' ? Math.floor(value) : parseInt(String(value), 10)
    }

    // REAL type
    if (dataType === 'REAL') {
        return typeof value === 'number' ? value : parseFloat(String(value))
    }

    // BOOLEAN type
    if (dataType === 'BOOLEAN') {
        return value ? 1 : 0
    }

    // BLOB type
    if (dataType === 'BLOB') {
        if (mode === 'json') {
            return typeof value === 'string' ? value : JSON.stringify(value)
        }
        if (mode === 'bigint') {
            return String(value) // SQLite stores bigint as string
        }
        return value
    }

    // NUMERIC type
    if (dataType === 'NUMERIC') {
        if (mode === 'bigint') {
            return String(value) // SQLite stores bigint as string
        }
        return typeof value === 'number' ? value : parseFloat(String(value))
    }

    return value
}

/**
 * Deserialize SQLite value to proper TypeScript type
 * Used for SELECT operations
 */
export function deserializeValue(value: any, column: AnySQLiteColumn): any {
    // Handle null/undefined
    if (value === null || value === undefined) {
        return null
    }

    const { dataType, mode } = column._

    // TEXT type
    if (dataType === 'TEXT') {
        if (mode === 'json') {
            try {
                return JSON.parse(value as string)
            } catch {
                return value
            }
        }
        return value // Already string
    }

    // INTEGER type
    if (dataType === 'INTEGER') {
        if (mode === 'timestamp' || mode === 'timestamp_ms') {
            // SQLite stores timestamps as numbers, convert to Date
            const num = typeof value === 'string' ? parseInt(value, 10) : value
            if (isNaN(num)) return null
            return mode === 'timestamp_ms' ? new Date(num) : new Date(num * 1000)
        }
        if (mode === 'boolean') {
            // SQLite stores booleans as 0/1
            return value === 1 || value === '1' || value === true
        }
        // Regular integer
        return typeof value === 'string' ? parseInt(value, 10) : value
    }

    // REAL type
    if (dataType === 'REAL') {
        return typeof value === 'string' ? parseFloat(value) : value
    }

    // BOOLEAN type
    if (dataType === 'BOOLEAN') {
        return value === 1 || value === '1' || value === true
    }

    // BLOB type
    if (dataType === 'BLOB') {
        if (mode === 'json') {
            try {
                return JSON.parse(value as string)
            } catch {
                return value
            }
        }
        if (mode === 'bigint') {
            return typeof value === 'string' ? BigInt(value) : BigInt(value)
        }
        // Assume Uint8Array or similar
        return value
    }

    // NUMERIC type
    if (dataType === 'NUMERIC') {
        if (mode === 'bigint') {
            return typeof value === 'string' ? BigInt(value) : BigInt(value)
        }
        return typeof value === 'string' ? parseFloat(value) : value
    }

    return value
}

