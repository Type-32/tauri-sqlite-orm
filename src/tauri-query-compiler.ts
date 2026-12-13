import { IdentifierNode, SqliteQueryCompiler, type SchemableIdentifierNode, type ValueNode } from 'kysely'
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

    /**
     * Kysely reads a table name `a.b` as schema `a`, table `b`. Tables here have no schema (sqliteTable() can't name
     * one), so a dot is part of the table's name: compile `"a.b"`.
     */
    protected override visitSchemableIdentifier(node: SchemableIdentifierNode): void {
        if (node.schema) this.visitNode(IdentifierNode.create(`${node.schema.name}.${node.identifier.name}`))
        else super.visitSchemableIdentifier(node)
    }

    /** A column inside a `sql` template (sql`upper(${users.name})`) is a column reference, not a bound value. */
    protected override visitValue(node: ValueNode): void {
        if (isColumn(node.value)) this.visitNode(columnRef(node.value).toOperationNode())
        else super.visitValue(node)
    }
}
