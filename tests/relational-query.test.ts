import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { sql, eq, EmptyFilter, QueryBuilderError, defineRelations, TauriORM } from '../src/index'
import { createOrmV2, users, posts, tags, postTags } from './helpers/schema-v2'
import { removeDb } from './helpers/mock-db'

const DB_PATH = 'relational-query-test.db'

let orm: ReturnType<typeof createOrmV2>['orm']
let db: { close(): void }

beforeAll(async () => {
    removeDb(DB_PATH)
    ;({ orm, db } = createOrmV2(DB_PATH))
    await orm.migrate()

    await orm.insert(users).values({ name: 'Alice', email: 'alice@q2.com', age: 30, isActive: true, role: 'admin' }).execute()
    await orm.insert(users).values({ name: 'Bob', email: 'bob@q2.com', age: 25, isActive: true, role: 'user' }).execute()
    // Carol has no age (null)
    await orm.insert(users).values({ name: 'Carol', email: 'carol@q2.com', isActive: true, role: 'user' }).execute()

    await orm.insert(posts).values({ title: 'A1', content: 'x', userId: 1, views: 100, published: true }).execute()
    await orm.insert(posts).values({ title: 'A2', content: 'x', userId: 1, views: 50, published: false }).execute()

    await orm.insert(tags).values({ name: 'javascript' }).execute()
    await orm.insert(tags).values({ name: 'typescript' }).execute()
    await orm.insert(postTags).values([
        { postId: 1, tagId: 1 },
        { postId: 1, tagId: 2 },
    ]).execute()
})

afterAll(() => {
    db.close()
    removeDb(DB_PATH)
})

describe('orm.query: findMany / findFirst', () => {
    test('findMany() returns all rows', async () => {
        const rows = await orm.query.users.findMany()
        expect(rows).toHaveLength(3)
    })

    test('findMany({ where }) equality', async () => {
        const rows = await orm.query.users.findMany({ where: { name: 'Alice' } })
        expect(rows).toHaveLength(1)
        expect(rows[0].name).toBe('Alice')
    })

    test('findMany({ where }) operator object', async () => {
        const rows = await orm.query.users.findMany({ where: { age: { gt: 26 } } })
        expect(rows.map((r) => r.name)).toEqual(['Alice'])
    })

    test('findMany({ where }) isNull', async () => {
        const rows = await orm.query.users.findMany({ where: { age: { isNull: true } } })
        expect(rows.map((r) => r.name)).toEqual(['Carol'])
    })

    test('findMany({ where }) between', async () => {
        const rows = await orm.query.users.findMany({ where: { age: { between: [20, 28] } } })
        expect(rows.map((r) => r.name)).toEqual(['Bob'])
    })

    test('findMany({ where }) AND / OR / NOT', async () => {
        const andRows = await orm.query.users.findMany({ where: { AND: [{ age: { gte: 25 } }, { role: 'admin' }] } })
        expect(andRows.map((r) => r.name)).toEqual(['Alice'])

        const orRows = await orm.query.users.findMany({ where: { OR: [{ name: 'Alice' }, { name: 'Bob' }] } })
        expect(orRows).toHaveLength(2)

        const notRows = await orm.query.users.findMany({ where: { NOT: { role: 'admin' } } })
        expect(notRows.map((r) => r.name).sort()).toEqual(['Bob', 'Carol'])
    })

    test('findMany({ where }) string operators', async () => {
        expect((await orm.query.users.findMany({ where: { name: { like: 'Al%' } } })).map((r) => r.name)).toEqual(['Alice'])
        expect((await orm.query.users.findMany({ where: { name: { startsWith: 'Al' } } })).map((r) => r.name)).toEqual(['Alice'])
        expect((await orm.query.users.findMany({ where: { name: { endsWith: 'b' } } })).map((r) => r.name)).toEqual(['Bob'])
        expect((await orm.query.users.findMany({ where: { name: { contains: 'ar' } } })).map((r) => r.name)).toEqual(['Carol'])
    })

    test('findMany({ where }) inArray / notInArray', async () => {
        expect(await orm.query.users.findMany({ where: { name: { inArray: ['Alice', 'Bob'] } } })).toHaveLength(2)
        expect((await orm.query.users.findMany({ where: { name: { notInArray: ['Alice'] } } })).map((r) => r.name).sort()).toEqual(['Bob', 'Carol'])
    })

    test('findMany({ where }) RAW', async () => {
        const rows = await orm.query.users.findMany({
            where: { RAW: (t) => sql`LOWER(${t.name}) = 'alice'` },
        })
        expect(rows.map((r) => r.name)).toEqual(['Alice'])
    })

    test('findMany({ orderBy }) object', async () => {
        const asc = await orm.query.users.findMany({ orderBy: { name: 'asc' } })
        expect(asc.map((r) => r.name)).toEqual(['Alice', 'Bob', 'Carol'])

        const desc = await orm.query.users.findMany({ orderBy: { name: 'desc' } })
        expect(desc.map((r) => r.name)).toEqual(['Carol', 'Bob', 'Alice'])
    })

    test('findMany({ limit, offset })', async () => {
        const limited = await orm.query.users.findMany({ orderBy: { name: 'asc' }, limit: 2 })
        expect(limited.map((r) => r.name)).toEqual(['Alice', 'Bob'])

        const offset = await orm.query.users.findMany({ orderBy: { name: 'asc' }, offset: 1 })
        expect(offset.map((r) => r.name)).toEqual(['Bob', 'Carol'])
    })

    test('findMany({ with }) loads relations via include', async () => {
        const rows = (await orm.query.users.findMany({ with: { posts: true } }))

        const alice = rows.find((r) => r.name === 'Alice')!
        const bob = rows.find((r) => r.name === 'Bob')!
        expect(alice.posts).toHaveLength(2)
        expect(bob.posts).toHaveLength(0)
    })

    test('findMany({ with }) nested relation', async () => {
        const rows = (await orm.query.users.findMany({
            with: { posts: { with: { user: true } } },
        }))

        const alice = rows.find((r) => r.name === 'Alice')!
        expect(alice.posts).toHaveLength(2)
        expect(alice.posts.every((p) => p.user?.name === 'Alice')).toBe(true)
    })

    test('findMany({ with }) many-to-many through()', async () => {
        const rows = (await orm.query.posts.findMany({
            where: { title: 'A1' },
            with: { tags: true },
        }))

        expect(rows).toHaveLength(1)
        expect(rows[0].tags.map((t) => t.name).sort()).toEqual(['javascript', 'typescript'])
    })

    test('findMany({ with }) column selection on a relation', async () => {
        const rows = (await orm.query.posts.findMany({
            where: { title: 'A1' },
            with: { postTags: { columns: { postId: true }, with: { tag: true } } },
        }))

        expect(rows).toHaveLength(1)
        expect(rows[0].postTags).toHaveLength(2)
        expect(rows[0].postTags[0].postId).toBe(1)
        expect(rows[0].postTags[0].tag?.name).toBeDefined()
    })

    test('findFirst({ with }) loads relations', async () => {
        const alice = (await orm.query.users.findFirst({
            where: { name: 'Alice' },
            with: { posts: true },
        }))

        expect(alice?.name).toBe('Alice')
        expect(alice?.posts).toHaveLength(2)
    })

    test('findFirst() returns first match or undefined', async () => {
        const alice = await orm.query.users.findFirst({ where: { name: 'Alice' } })
        expect(alice?.name).toBe('Alice')

        const none = await orm.query.users.findFirst({ where: { name: 'Nobody' } })
        expect(none).toBeUndefined()
    })
})

describe('orm.query: $count', () => {
    test('counts all rows', async () => {
        expect(await orm.$count(users)).toBe(3)
    })

    test('counts with a filter', async () => {
        expect(await orm.$count(users, { role: 'admin' })).toBe(1)
        expect(await orm.$count(users, { age: { gte: 25 } })).toBe(2)
    })

    test('counts with a relation filter', async () => {
        expect(await orm.$count(users, { posts: { published: true } })).toBe(1)
    })
})

describe('orm.query: filtering by relations', () => {
    test('where: { posts: { ... } } keeps only users with a matching post', async () => {
        const rows = await orm.query.users.findMany({ where: { posts: { published: true } } })
        expect(rows.map((r) => r.name)).toEqual(['Alice'])
    })

    test('where: { posts: { ... } } with operator sub-filter', async () => {
        const rows = await orm.query.users.findMany({ where: { posts: { title: { like: 'A%' } } } })
        expect(rows.map((r) => r.name)).toEqual(['Alice'])
    })

    test('where: { posts: { ... } } negative case', async () => {
        const rows = await orm.query.users.findMany({ where: { posts: { published: false } } })
        expect(rows.map((r) => r.name)).toEqual(['Alice'])
    })

    test('filters by a `one` relation (reverse direction)', async () => {
        const rows = await orm.query.posts.findMany({ where: { user: { name: 'Alice' } } })
        expect(rows.map((r) => r.title).sort()).toEqual(['A1', 'A2'])
    })

    test('filters by a many-to-many relation via through()', async () => {
        const rows = await orm.query.posts.findMany({ where: { tags: { name: 'javascript' } } })
        expect(rows.map((r) => r.title)).toEqual(['A1'])
    })

    test('nested relation filter (relation within relation)', async () => {
        const rows = await orm.query.users.findMany({ where: { posts: { user: { name: 'Alice' } } } })
        expect(rows.map((r) => r.name)).toEqual(['Alice'])
    })

    test('AND combining a column and a relation filter', async () => {
        const rows = await orm.query.users.findMany({
            where: { AND: [{ age: { gt: 26 } }, { posts: { published: true } }] },
        })
        expect(rows.map((r) => r.name)).toEqual(['Alice'])
    })
})

describe('orm.query: per-relation filters in with', () => {
    test('with: { posts: { where } } filters the loaded relation array', async () => {
        const rows = (await orm.query.users.findMany({
            with: { posts: { where: { published: true } } },
        }))

        const alice = rows.find((r) => r.name === 'Alice')!
        expect(alice.posts).toHaveLength(1)
        expect(alice.posts[0].title).toBe('A1')
    })

    test('with: { posts: { orderBy } } sorts the loaded relation array', async () => {
        const rows = (await orm.query.users.findMany({
            with: { posts: { orderBy: { title: 'desc' } } },
        }))

        const alice = rows.find((r) => r.name === 'Alice')!
        expect(alice.posts.map((p) => p.title)).toEqual(['A2', 'A1'])
    })

    test('with: { posts: { orderBy, limit } } slices the relation array', async () => {
        const rows = (await orm.query.users.findMany({
            with: { posts: { orderBy: { title: 'asc' }, limit: 1 } },
        }))

        const alice = rows.find((r) => r.name === 'Alice')!
        expect(alice.posts.map((p) => p.title)).toEqual(['A1'])
    })

    test('with: { posts: { orderBy, offset } } offsets the relation array', async () => {
        const rows = (await orm.query.users.findMany({
            with: { posts: { orderBy: { title: 'asc' }, offset: 1 } },
        }))

        const alice = rows.find((r) => r.name === 'Alice')!
        expect(alice.posts.map((p) => p.title)).toEqual(['A2'])
    })
})

describe('orm.query: Drizzle v1 filter semantics', () => {
    test('in / notIn / notLike and column-level OR', async () => {
        expect((await orm.query.users.findMany({ where: { name: { in: ['Alice', 'Bob'] } } })).map((r) => r.name)).toEqual(['Alice', 'Bob'])
        expect((await orm.query.users.findMany({ where: { name: { notIn: ['Alice'] } } })).map((r) => r.name)).toEqual(['Bob', 'Carol'])
        expect((await orm.query.users.findMany({ where: { name: { notLike: 'A%' } } })).map((r) => r.name)).toEqual(['Bob', 'Carol'])
        expect((await orm.query.users.findMany({ where: { age: { OR: [{ lt: 26 }, { isNull: true }] } } })).map((r) => r.name)).toEqual(['Bob', 'Carol'])
    })

    test('explicit undefined throws; EmptyFilter skips the key', async () => {
        const maybeName: string | undefined = undefined
        await expect(orm.query.users.findMany({ where: { name: maybeName } })).rejects.toThrow(QueryBuilderError)
        await expect(orm.query.users.findMany({ where: { age: { gt: maybeName } } })).rejects.toThrow(QueryBuilderError)
        expect(await orm.query.users.findMany({ where: { name: maybeName ?? EmptyFilter } })).toHaveLength(3)
    })

    test('relation key true / false: has some / has none; {} filters nothing', async () => {
        expect((await orm.query.users.findMany({ where: { posts: true } })).map((r) => r.name)).toEqual(['Alice'])
        expect((await orm.query.users.findMany({ where: { posts: false } })).map((r) => r.name)).toEqual(['Bob', 'Carol'])
        expect(await orm.query.users.findMany({ where: { posts: {} } })).toHaveLength(3)
    })

    test('relation filters respect the relation\'s predefined where', async () => {
        // A2 is unpublished: publishedPosts never matches it
        expect(await orm.query.users.findMany({ where: { publishedPosts: { title: 'A2' } } })).toHaveLength(0)
        expect((await orm.query.users.findMany({ where: { posts: { title: 'A2' } } })).map((r) => r.name)).toEqual(['Alice'])
    })
})

describe('orm.query: columns, extras, orderBy callback, $count', () => {
    test('top-level columns narrow the row, even alongside with', async () => {
        const [alice] = await orm.query.users.findMany({ columns: { name: true }, with: { posts: { columns: { title: true } } }, where: { name: 'Alice' } })
        expect(Object.keys(alice).sort()).toEqual(['name', 'posts'])
        expect(alice.posts.map((p) => p.title).sort()).toEqual(['A1', 'A2'])

        const withoutEmail = await orm.query.users.findFirst({ columns: { email: false }, where: { name: 'Bob' } })
        expect(withoutEmail).not.toHaveProperty('email')
        expect(withoutEmail?.name).toBe('Bob')
    })

    test('extras compute fields from column refs', async () => {
        const rows = await orm.query.users.findMany({
            extras: { lowerName: (t, { sql }) => sql<string>`lower(${t.name})` },
            with: { posts: true },
            orderBy: { name: 'asc' },
            limit: 2,
        })
        expect(rows.map((r) => r.lowerName)).toEqual(['alice', 'bob'])
        expect(rows[0].posts).toHaveLength(2)
    })

    test('orderBy callback', async () => {
        const rows = await orm.query.users.findMany({ orderBy: (t, { desc }) => [desc(t.name)] })
        expect(rows.map((r) => r.name)).toEqual(['Carol', 'Bob', 'Alice'])
    })

    test('$count accepts a condition or an object filter', async () => {
        expect(await orm.$count(users, eq(users.role, 'admin'))).toBe(1)
        expect(await orm.$count(users, { posts: { published: true } })).toBe(1)
    })
})

describe('orm.query: relations belong to the ORM instance', () => {
    test('an ORM only sees the relations it was given', async () => {
        const articleRelations = defineRelations({ users, posts }, (r) => ({
            users: { articles: r.many.posts({ from: r.users.id, to: r.posts.userId }) },
        }))
        const other = new TauriORM(db as never, { schema: { users, posts }, relations: articleRelations })
        const [alice] = await other.query.users.findMany({ where: { name: 'Alice' }, with: { articles: true } })
        expect(alice.articles).toHaveLength(2)
        // `publishedPosts` exists on the main ORM's relations, not on this one
        await expect(other.query.users.findMany({ where: { publishedPosts: true } as never })).rejects.toThrow(QueryBuilderError)
        expect((await orm.query.users.findMany({ where: { publishedPosts: true } })).map((r) => r.name)).toEqual(['Alice'])
    })
})

describe('orm.query: result types', () => {
    type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false
    const assertType = <T extends true>() => {}

    test('follow with / columns / extras', async () => {
        const post = await orm.query.posts.findFirst({ with: { user: { columns: { name: true } }, tags: true } })
        assertType<Equal<NonNullable<typeof post>['user'], { name: string } | null>>()
        assertType<Equal<NonNullable<typeof post>['tags'][number]['name'], string>>()

        const users2 = await orm.query.users.findMany({ columns: { id: true }, extras: { n: (t, { sql }) => sql<number>`length(${t.name})` } })
        assertType<Equal<(typeof users2)[number], { id: number; n: number }>>()

        // @ts-expect-error unknown relation
        await orm.query.users.findMany({ with: { nope: true } }).catch(() => {})
        expect(post?.user).toBeDefined()
    })
})
