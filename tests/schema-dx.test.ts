import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import {
    sqliteTable, snakeCase, camelCase, integer, text, real,
    eq, sql, getColumns, TauriORM, MigrationError, TauriORMError,
    type InferInsertModel,
} from '../src/index'
import { MockDatabase, removeDb } from './helpers/mock-db'

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false
const assertType = <T extends true>() => {}

const timestamps = {
    createdAt: integer({ mode: 'timestamp' }).notNull().$default(() => new Date(0)),
}

const authors = snakeCase.table('authors', {
    id: integer().primaryKey({ autoIncrement: true }),
    fullName: text().notNull(),
    nickName: text('Nick'),
    ...timestamps,
})

const books = sqliteTable('books', {
    id: integer().primaryKey({ autoIncrement: true }),
    authorId: integer().notNull().references(() => authors.id),
    title: text().notNull().unique('uq_books_title'),
    price: real(),
    titleUpper: text().generatedAlwaysAs(sql`upper(${sql.ref('title')})`),
    titleLen: integer().generatedAlwaysAs(sql`length(${sql.ref('title')})`, { mode: 'stored' }),
    addedOn: text().default(sql`CURRENT_TIMESTAMP`),
    ...timestamps,
})

const DB_PATH = 'schema-dx-test.db'
let db: MockDatabase
let orm: TauriORM

beforeAll(async () => {
    removeDb(DB_PATH)
    db = MockDatabase.open(DB_PATH)
    orm = new TauriORM(db, { schema: { authors, books } })
    await orm.migrate()
})

afterAll(() => {
    db.close()
    removeDb(DB_PATH)
})

describe('table definition', () => {
    test('columns are table properties, same objects as _.columns', () => {
        expect(books.title).toBe(books._.columns.title)
        expect(getColumns(books)).toBe(books._.columns)
    })

    test('unnamed columns take the key; snakeCase converts; explicit names win', () => {
        expect(books.authorId._.name).toBe('authorId')
        expect(authors.fullName._.name).toBe('full_name')
        expect(authors.createdAt._.name).toBe('created_at')
        expect(authors.nickName._.name).toBe('Nick')
        expect(camelCase.table('t', { full_name: text() }).full_name._.name).toBe('fullName')
    })

    test('a spread column bundle gets its own copy per table', async () => {
        expect(authors.createdAt).not.toBe(books.createdAt)
        expect(books.createdAt._.name).toBe('createdAt')
        expect(orm.select().from(books).where(eq(books.createdAt, new Date(0))).toSQL().sql).toContain('"books"."createdAt"')
    })

    test('"_" is a reserved column key', () => {
        expect(() => sqliteTable('bad', { _: text() })).toThrow(TauriORMError)
    })
})

describe('DDL and runtime behavior', () => {
    let authorId: number

    test('primaryKey({ autoIncrement }) and sql defaults', async () => {
        const author = await orm.insert(authors).values({ fullName: 'Ann Lee' }).returningFirst()
        authorId = author!.id
        expect(authorId).toBe(1)
        const [row] = await db.select<{ sql: string }[]>(`SELECT sql FROM sqlite_master WHERE name = 'authors'`)
        expect(row.sql).toContain('PRIMARY KEY AUTOINCREMENT')

        const book = await orm.insert(books).values({ authorId, title: 'dune' }).returningFirst()
        expect(book!.addedOn).toMatch(/^\d{4}-\d{2}-\d{2} /)
    })

    test('generated columns are computed and read back', async () => {
        const book = await orm.select().from(books).where(eq(books.title, 'dune')).first()
        expect(book!.titleUpper).toBe('DUNE')
        expect(book!.titleLen).toBe(4)
    })

    test('named unique constraint is enforced', async () => {
        const [row] = await db.select<{ sql: string }[]>(`SELECT sql FROM sqlite_master WHERE name = 'books'`)
        expect(row.sql).toContain('CONSTRAINT "uq_books_title" UNIQUE')
        await expect(orm.insert(books).values({ authorId, title: 'dune' }).execute()).rejects.toThrow(/UNIQUE/)
    })

    test('migration diff is stable for generated columns and sql defaults', async () => {
        const check = await orm.checkMigration()
        expect(check.changes).toEqual({
            tablesToCreate: [], tablesToRecreate: [], tablesToDrop: [], columnsToAdd: [], indexesToCreate: [], indexesToDrop: [],
    viewsToCreate: [], viewsToDrop: [],
        })
    })

    test('a virtual generated column is added with ALTER TABLE, keeping rows', async () => {
        const books2 = sqliteTable('books', {
            ...books._.columns,
            titleLower: text().generatedAlwaysAs(sql`lower(${sql.ref('title')})`),
        })
        const orm2 = new TauriORM(db, { schema: { authors, books: books2 } })
        expect((await orm2.checkMigration()).changes.columnsToAdd).toEqual([{ table: 'books', column: 'titleLower' }])
        await orm2.migrate()
        expect((await orm2.select().from(books2).first())!.titleLower).toBe('dune')
    })

    test('values and columns interpolated into schema SQL are inlined', async () => {
        const t = sqliteTable('inlined_default', {
            n: integer().default(sql`(${5} * 2)`),
            s: text().default(sql`(${"it's"})`),
        })
        const ormT = new TauriORM(db, { schema: { t } })
        await ormT.migrate()
        await ormT.insert(t).values({}).execute()
        expect(await ormT.select().from(t).first()).toEqual({ n: 10, s: "it's" })

        const bad = sqliteTable('bad_default', { n: integer().default(sql`(${[1, 2]})`) })
        await expect(new TauriORM(db, { schema: { bad } }).migrate()).rejects.toThrow(MigrationError)
    })
})

describe('types', () => {
    test('$inferSelect / $inferInsert', () => {
        type Book = typeof books.$inferSelect
        type NewBook = typeof books.$inferInsert
        assertType<Equal<Book['titleUpper'], string | null>>()
        assertType<Equal<Book['id'], number>>()
        assertType<Equal<NewBook, InferInsertModel<typeof books>>>()
        assertType<Equal<keyof NewBook, 'id' | 'authorId' | 'title' | 'price' | 'addedOn' | 'createdAt'>>()
        assertType<Equal<Pick<NewBook, 'authorId' | 'title'>, { authorId: number; title: string }>>()

        // @ts-expect-error generated columns can't be inserted
        orm.insert(books).values({ authorId: 1, title: 'x', titleUpper: 'X' })
        // @ts-expect-error generated columns can't be updated
        orm.update(books).set({ titleLen: 3 })
    })
})
