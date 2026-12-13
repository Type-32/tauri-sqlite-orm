import type { CompiledQuery, Kysely, QueryResult } from 'kysely'
import { bindParameters } from '../serialization'

/** Values for `sql.placeholder(name)`s, keyed by name. */
export type PlaceholderValues = Record<string, unknown>

/** A query compiled once by `.prepare()`; each `execute()` binds placeholder values and runs it. */
export interface PreparedQuery<TResult> {
    execute(values?: PlaceholderValues): Promise<TResult>
}

/** Run a compiled query after resolving placeholders and per-execution defaults. */
export function runCompiled(executor: Kysely<any>, compiled: CompiledQuery, values: PlaceholderValues = {}): Promise<QueryResult<any>> {
    return executor.executeQuery({ ...compiled, parameters: bindParameters(compiled.parameters, values) })
}
