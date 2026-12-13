import { sql as kyselySql } from 'kysely'
import { placeholder } from './placeholder'

/** Kysely's `sql` tag (with `sql.ref`, `sql.raw`, …) plus Drizzle's `sql.placeholder(name)` for prepared queries. */
export const sql: typeof kyselySql & { placeholder: typeof placeholder } = Object.assign(
    // Same call behavior; the wrapper exists so `placeholder` can be added without touching Kysely's frozen `sql`
    ((strings: TemplateStringsArray, ...values: unknown[]) => kyselySql(strings, ...values)) as typeof kyselySql,
    kyselySql,
    { placeholder }
)
