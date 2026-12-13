// Mistakes people make with a query builder (especially their first one), and inputs that used to break it.
import { describe, test, expect, beforeAll, beforeEach, afterAll } from 'bun:test'
import {
    sqliteTable, integer, text, sql, eq, ne, and, or, inArray, alias, defineRelations, TauriORM, QueryBuilderError, MissingWhereClauseError, ValidationError,
} from '../src/index'
import { MockDatabase, removeDb } from './helpers/mock-db'

const users = sqliteTable('users', {
    id: integer().primaryKey({ autoIncrement: true }),
    name: text().notNull(),
    email: text(),
    bornAt: integer({ mode: 'timestamp' }),
})
// SQL keywords as table and column names
const order = sqliteTable('order', { id: integer().primaryKey(), group: text(), select: text() })

const schema = { users, order }
const DB_PATH = 'footguns-test.db'
let db: MockDatabase
let orm: TauriORM<typeof schema>

beforeAll(async () => {
    removeDb(DB_PATH)
    db = MockDatabase.open(DB_PATH)
    orm = new TauriORM(db, { schema })
    await orm.migrate()
})
beforeEach(async () => {
    await orm.delete(users).allowGlobalOperation()
    await orm.insert(users).values([{ name: 'Ann', email: 'ann@x' }, { name: 'Bob' }, { name: 'Cid', email: 'cid@x' }])
})
afterAll(() => {
    db.close()
    removeDb(DB_PATH)
})

const names = async () => (await orm.select({ name: users.name }).from(users).orderBy(users.name)).map((r) => r.name)

describe('forgetting .execute() (Drizzle habit): awaiting a builder runs it', () => {
    test('select / insert / update / delete', async () => {
        const rows = await orm.select().from(users).where(eq(users.name, 'Ann'))
        expect(rows.map((r) => r.email)).toEqual(['ann@x'])
        await orm.insert(users).values({ name: 'Dee' })
        await orm.update(users).set({ email: 'bob@x' }).where(eq(users.name, 'Bob'))
        await orm.delete(users).where(eq(users.name, 'Cid'))
        expect(await orm.select({ name: users.name, email: users.email }).from(users).orderBy(users.name)).toEqual([
            { name: 'Ann', email: 'ann@x' },
            { name: 'Bob', email: 'bob@x' },
            { name: 'Dee', email: null },
        ])
    })
})

describe('reusing a query', () => {
    test('first() / paginate() do not limit later runs of the same builder', async () => {
        const q = orm.select().from(users).orderBy(users.id)
        expect((await q.first())?.name).toBe('Ann')
        expect(await q.execute()).toHaveLength(3)
        await q.paginate(2, 1)
        expect([await q.count(), (await q.execute()).length]).toEqual([3, 3])
    })

    test('first() and execute() running concurrently on one builder', async () => {
        const q = orm.select({ name: users.name }).from(users).orderBy(users.id)
        const [first, all] = await Promise.all([q.first(), q.execute()])
        expect([first, all.length]).toEqual([{ name: 'Ann' }, 3])
    })
})

describe('missing and null inputs', () => {
    test('comparing to undefined (a missing request param) throws instead of matching nothing', () => {
        const params: { id?: number } = {}
        expect(() => eq(users.id, params.id)).toThrow(QueryBuilderError)
        expect(() => inArray(users.id, [1, undefined])).toThrow(QueryBuilderError)
    })

    test('eq(col, null) / ne(col, null) mean IS NULL / IS NOT NULL', async () => {
        expect((await orm.select({ name: users.name }).from(users).where(eq(users.email, null))).map((r) => r.name)).toEqual(['Bob'])
        expect(await orm.select().from(users).where(ne(users.email, null)).count()).toBe(2)
    })

    test('optional filters: where(undefined) and undefined and() entries are skipped', async () => {
        const search: string | undefined = undefined
        expect(await orm.select().from(users).where(search ? eq(users.name, search) : undefined).count()).toBe(3)
        expect(await orm.select().from(users).where(and(undefined, eq(users.name, 'Bob'))).count()).toBe(1)
        expect(and()).toBeUndefined()
    })
})

describe('mass updates and deletes need intent', () => {
    test('or() over an empty list matches nothing, so delete().where(or(...[])) deletes nothing', async () => {
        const ids: number[] = []
        await orm.delete(users).where(or(...ids.map((id) => eq(users.id, id))))
        expect(await names()).toEqual(['Ann', 'Bob', 'Cid'])
        expect(await orm.query.users.findMany({ where: { OR: [] } })).toEqual([])
    })

    test('a where that ends up empty still trips the where-clause guard', async () => {
        // expect().rejects needs a real Promise, hence execute()
        await expect(orm.delete(users).where(undefined).execute()).rejects.toThrow(MissingWhereClauseError)
        await expect(orm.delete(users).where(and()).execute()).rejects.toThrow(MissingWhereClauseError)
        await expect(orm.update(users).set({ name: 'X' }).where(and(undefined)).execute()).rejects.toThrow(MissingWhereClauseError)
        expect(await names()).toEqual(['Ann', 'Bob', 'Cid'])
    })

    test('inArray(col, []) matches nothing', async () => {
        await orm.delete(users).where(inArray(users.id, []))
        expect(await names()).toEqual(['Ann', 'Bob', 'Cid'])
    })
})

describe('pagination input straight from a query string', () => {
    test('negative, fractional or NaN limit/offset throw (SQLite would read limit -1 as "no limit")', async () => {
        const q = () => orm.select().from(users)
        expect(() => q().limit(-5)).toThrow(QueryBuilderError)
        expect(() => q().limit(2.5)).toThrow(QueryBuilderError)
        expect(() => q().limit(Number('ten'))).toThrow(QueryBuilderError)
        expect(() => q().offset(-1)).toThrow(QueryBuilderError)
        expect(() => orm.delete(users).where(eq(users.id, 1)).limit(-1)).toThrow(QueryBuilderError)
        await expect(orm.query.users.findMany({ limit: -1 })).rejects.toThrow(QueryBuilderError)
    })

    test('a placeholder limit is checked when its value is bound', async () => {
        const page = orm.select({ name: users.name }).from(users).orderBy(users.id).limit(sql.placeholder('n')).prepare()
        expect(await page.execute({ n: 2 })).toEqual([{ name: 'Ann' }, { name: 'Bob' }])
        await expect(page.execute({ n: -1 })).rejects.toThrow(QueryBuilderError)
        const trim = orm.delete(users).where(eq(users.name, 'Nobody')).limit(sql.placeholder('n')).prepare()
        await expect(trim.execute({ n: 1.5 })).rejects.toThrow(QueryBuilderError)
    })

    test('limit(0) is a valid empty page', async () => {
        expect(await orm.select().from(users).limit(0)).toEqual([])
    })
})

describe('dates from JSON', () => {
    test('an ISO string for a timestamp column is stored as that date, not parseInt("2024-…") = 2024', async () => {
        await orm.update(users).set({ bornAt: '1990-05-17T00:00:00.000Z' as unknown as Date }).where(eq(users.name, 'Ann'))
        const ann = await orm.select({ bornAt: users.bornAt }).from(users).where(eq(users.name, 'Ann')).get()
        expect(ann?.bornAt).toEqual(new Date('1990-05-17T00:00:00.000Z'))
        expect(await orm.select().from(users).where(eq(users.bornAt, '1990-05-17T00:00:00.000Z' as unknown as Date)).count()).toBe(1)
    })

    test('an invalid date throws instead of storing NULL', async () => {
        expect(() => orm.insert(users).values({ name: 'Eve', bornAt: new Date('31/12/1990') }).toSQL()).toThrow(ValidationError)
        expect(() => eq(users.bornAt, 'yesterday' as unknown as Date)).toThrow(ValidationError)
    })
})

describe('selection and join mistakes', () => {
    test('select({}) is rejected with a hint', () => {
        expect(() => orm.select({})).toThrow('use select() for all columns')
    })

    test('joining the same table twice without alias() is rejected with a hint; alias() works', async () => {
        expect(() => orm.select().from(users).innerJoin(users, eq(users.id, users.id))).toThrow('alias(users')
        const twin = alias(users, 'twin')
        expect(await orm.select({ a: users.name, b: twin.name }).from(users).innerJoin(twin, eq(users.id, twin.id)).orderBy(users.id).limit(1)).toEqual([{ a: 'Ann', b: 'Ann' }])
    })

    test('SQL keywords as table and column names are quoted everywhere', async () => {
        await orm.insert(order).values({ id: 1, group: 'g', select: 's' })
        expect(await orm.select().from(order).where(eq(order.group, 'g')).orderBy(order.select)).toEqual([{ id: 1, group: 'g', select: 's' }])
        await orm.update(order).set({ select: 't' }).where(eq(order.id, 1))
        expect(await orm.query.order.findFirst({ where: { group: 'g' }, columns: { select: true } })).toEqual({ select: 't' })
    })

    test('table and column names containing a dot work through every builder and orm.query', async () => {
        const shelves = sqliteTable('lib.shelves', { id: integer('shelf.id').primaryKey(), label: text('shelf.label').notNull() })
        const books = sqliteTable('lib.books', {
            id: integer().primaryKey(),
            shelfId: integer('shelf.id').references(() => shelves.id),
            title: text('book.title').notNull().unique(),
        })
        const s = { shelves, books }
        const r = defineRelations(s, (r) => ({ shelves: { books: r.many.books() }, books: { shelf: r.one.shelves() } }))
        const o = new TauriORM(db, { schema: s, relations: r })
        await o.migrate()

        await o.insert(shelves).values({ id: 1, label: 'A' })
        expect((await o.insert(books).values([{ id: 1, shelfId: 1, title: 'x' }, { id: 2, shelfId: 1, title: 'y' }]).returning('title')).map((b) => b.title)).toEqual(['x', 'y'])
        await o.insert(books).values({ id: 3, shelfId: 1, title: 'x' }).onConflictDoUpdate({ target: books.title, set: { shelfId: null } })
        await o.update(books).set({ title: 'z' }).where(eq(books.title, 'y'))
        expect(await o.select({ title: books.title, label: shelves.label }).from(books).leftJoin(shelves, eq(books.shelfId, shelves.id)).orderBy(books.title, 'desc'))
            .toEqual([{ title: 'z', label: 'A' }, { title: 'x', label: null }])
        expect(await o.select().from(books).where(eq(books.title, 'z')).pluck(books.shelfId)).toEqual([1])
        const other = alias(books, 'other.books')
        expect(await o.select({ a: books.title, b: other.title }).from(books).innerJoin(other, eq(books.id, other.id)).orderBy(books.title)).toEqual([
            { a: 'x', b: 'x' },
            { a: 'z', b: 'z' },
        ])
        await o.update(books).set({ shelfId: shelves.id }).from(shelves).where(eq(books.title, 'x'))
        expect(await o.$count(books, { shelfId: 1 })).toBe(2)
        await o.update(books).set({ title: 'w' }).where(eq(books.title, 'x')).orderBy(books.id).limit(1)

        const shelf = await o.query.shelves.findFirst({ where: { label: 'A' }, with: { books: { where: { title: { ne: 'x' } }, orderBy: { title: 'asc' } } } })
        expect(shelf).toEqual({ id: 1, label: 'A', books: [{ id: 1, shelfId: 1, title: 'w' }, { id: 2, shelfId: 1, title: 'z' }] })
        expect(await o.query.books.findMany({ where: { shelf: { label: 'A' } }, columns: { title: true }, orderBy: { title: 'desc' } })).toEqual([{ title: 'z' }, { title: 'w' }])
        expect(await o.query.books.findFirst({ where: { title: 'w' }, columns: { title: true }, with: { shelf: { columns: { label: true } } } })).toEqual({ title: 'w', shelf: { label: 'A' } })
        // A CTE names its columns by DB name; ordering a union by one must keep "book.title" one identifier
        const titles = o.$with('titles').as(o.select({ title: books.title }).from(books).union(o.select({ title: shelves.label }).from(shelves)).orderBy(books.title))
        expect(await titles.select({ n: sql<number>`(SELECT count(*) FROM titles)` }).from(shelves)).toEqual([{ n: 3 }])

        expect((await o.delete(books).where(eq(books.shelfId, 1)).orderBy(books.id).limit(1).returning('title')).map((b) => b.title)).toEqual(['w'])
        expect((await o.delete(books).where(eq(books.shelfId, 1)).returning('title')).map((b) => b.title)).toEqual(['z'])
        // migrate() again: schema diffing reads the dotted tables back without changes
        await o.migrate()
    })

    test('snake_case relation names load, including names that used to collide as join aliases', async () => {
        const user_accounts = sqliteTable('user_accounts', { id: integer().primaryKey(), name: text().notNull() })
        const blog_posts = sqliteTable('blog_posts', { id: integer().primaryKey(), authorId: integer().notNull().references(() => user_accounts.id), title: text().notNull() })
        const extras = sqliteTable('extras', { id: integer().primaryKey(), postId: integer().notNull().references(() => blog_posts.id), note: text().notNull() })
        const s = { user_accounts, blog_posts, extras }
        const r = defineRelations(s, (r) => ({
            user_accounts: {
                blog_posts: r.many.blog_posts(),
                // Old alias scheme: user_accounts_blog_posts_extra, same as blog_posts → extra below
                blog_posts_extra: r.many.blog_posts({ from: r.user_accounts.id, to: r.blog_posts.authorId, alias: 'extra' }),
            },
            blog_posts: { post_author: r.one.user_accounts(), extra: r.many.extras() },
            extras: { post: r.one.blog_posts() },
        }))
        const o = new TauriORM(db, { schema: s, relations: r })
        await o.migrate()
        await o.insert(user_accounts).values({ id: 1, name: 'Ann' })
        await o.insert(blog_posts).values([{ id: 1, authorId: 1, title: 'a' }, { id: 2, authorId: 1, title: 'b' }])
        await o.insert(extras).values({ id: 1, postId: 2, note: 'n' })

        const [ann] = await o.query.user_accounts.findMany({
            with: { blog_posts: { columns: { title: true }, with: { extra: { columns: { note: true } } } }, blog_posts_extra: { columns: { id: true } } },
        })
        expect(ann).toEqual({
            id: 1,
            name: 'Ann',
            blog_posts: [{ title: 'a', extra: [] }, { title: 'b', extra: [{ note: 'n' }] }],
            blog_posts_extra: [{ id: 1 }, { id: 2 }],
        })
        expect(await o.query.blog_posts.findFirst({ where: { id: 2 }, columns: { title: true }, with: { post_author: { columns: { name: true } } } }))
            .toEqual({ title: 'b', post_author: { name: 'Ann' } })
        // A relation's limit is applied in memory; a negative one would drop rows from the end
        await expect(o.query.user_accounts.findMany({ with: { blog_posts: { limit: -1 } } })).rejects.toThrow(QueryBuilderError)
    })

    test('a column inside sql`` is a column reference, not a bound value', async () => {
        const rows = await orm.select({ contact: sql<string>`coalesce(${users.email}, ${'none'})` }).from(users).orderBy(users.id)
        expect(rows.map((r) => r.contact)).toEqual(['ann@x', 'none', 'cid@x'])
    })
})
