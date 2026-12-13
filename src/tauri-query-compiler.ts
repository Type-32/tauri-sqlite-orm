import { SqliteQueryCompiler, type ValueNode } from 'kysely'
import { columnRef, isColumn } from './serialization'

/**
 * SQLite query compiler that uses $1, $2, $3 placeholders instead of ?.
 * Required for @tauri-apps/plugin-sql which expects PostgreSQL-style placeholders
 * for SQLite (per sqlx convention).
 */
export class TauriQueryCompiler extends SqliteQueryCompiler {
    protected override getCurrentParameterPlaceholder(): string {
        return '$' + (this as any).numParameters
    }

    /** A column inside a `sql` template (sql`upper(${users.name})`) is a column reference, not a bound value. */
    protected override visitValue(node: ValueNode): void {
        if (isColumn(node.value)) this.visitNode(columnRef(node.value).toOperationNode())
        else super.visitValue(node)
    }
}
