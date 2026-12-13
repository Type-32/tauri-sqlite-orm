import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { eq, like, desc, inArray, exists, alias, sqliteTable, integer, text, defineRelations, TauriORM } from '../src/index'
import { subquery } from '../src/subquery'
import { MockDatabase, removeDb } from './helpers/mock-db'
import { createOrm, users, posts, tags, postTags } from './helpers/schema'

const DB_PATH = 'relations-test.db'

let orm: ReturnType<typeof createOrm>['orm']
let db: MockDatabase

// Seeded IDs for assertions
let aliceId: number
let bobId: number
let post1Id: number
let post2Id: number
let post3Id: number
let tagJsId: number
let tagTsId: number

beforeAll(async () => {
    removeDb(DB_PATH)
    ;({ orm, db } = createOrm(DB_PATH))
    await orm.migrate()

    // Users
    const alice = await orm.insert(users)
        .values({ name: 'Alice', email: 'alice@rel.com', age: 30, isActive: true, role: 'admin' })
        .returningFirst()
    const bob = await orm.insert(users)
        .values({ name: 'Bob', email: 'bob@rel.com', age: 25, isActive: true, role: 'user' })
        .returningFirst()
    aliceId = alice!.id
    bobId = bob!.id

    // Posts
    const p1 = await orm.insert(posts)
        .values({ title: 'Alice Post 1', content: 'content', userId: aliceId, views: 100, published: true })
        .returningFirst()
    const p2 = await orm.insert(posts)
        .values({ title: 'Alice Post 2', content: 'content', userId: aliceId, views: 50, published: false })
        .returningFirst()
    const p3 = await orm.insert(posts)
        .values({ title: 'Bob Post 1', content: 'content', userId: bobId, views: 10, published: true })
        .returningFirst()
    post1Id = p1!.id
    post2Id = p2!.id
    post3Id = p3!.id

    // Tags
    const js = await orm.insert(tags).values({ name: 'javascript' }).returningFirst()
    const ts = await orm.insert(tags).values({ name: 'typescript' }).returningFirst()
    tagJsId = js!.id
    tagTsId = ts!.id

    // Post-tags (many-to-many)
    await orm.insert(postTags).values([
        { postId: post1Id, tagId: tagJsId },
        { postId: post1Id, tagId: tagTsId },
        { postId: post3Id, tagId: tagJsId },
    ]).execute()
})

afterAll(() => {
    db.close()
    removeDb(DB_PATH)
})

// ─── One-to-many: users → posts ───────────────────────────────────────────────

describe('One-to-many: query.users.findMany({ with: { posts } })', () => {
    test('loads related posts for each user', async () => {
        const rows = await orm.query.users.findMany({ with: { posts: true } })
        const alice = rows.find((r) => r.id === aliceId)
        const bob = rows.find((r) => r.id === bobId)

        expect(alice).toBeDefined()
        expect(bob).toBeDefined()
        expect(alice!.posts).toHaveLength(2)
        expect(bob!.posts).toHaveLength(1)
    })

    test('post titles are correct', async () => {
        const alice = await orm.query.users.findFirst({ where: { id: aliceId }, with: { posts: true } })

        const titles = alice!.posts.map((p) => p.title)
        expect(titles).toContain('Alice Post 1')
        expect(titles).toContain('Alice Post 2')
    })

    test('user with no posts has empty array', async () => {
        const lonely = await orm.insert(users)
            .values({ name: 'Lonely', email: 'lonely@rel.com', isActive: true, role: 'user' })
            .returningFirst()

        const row = await orm.query.users.findFirst({ where: { id: lonely!.id }, with: { posts: true } })
        expect(row!.posts).toHaveLength(0)

        await orm.delete(users).where(eq(users.id, lonely!.id)).execute()
    })
})

// ─── Many-to-one: posts → user ────────────────────────────────────────────────

describe('Many-to-one: query.posts.findMany({ with: { user } })', () => {
    test('loads the related user for each post', async () => {
        const rows = await orm.query.posts.findMany({ with: { user: true } })

        expect(rows.length).toBeGreaterThan(0)
        for (const row of rows) {
            expect(row.user).toBeDefined()
            expect(typeof row.user!.name).toBe('string')
        }
    })

    test('user data matches seeded data', async () => {
        const p1 = await orm.query.posts.findFirst({ where: { id: post1Id }, with: { user: true } })

        expect(p1!.user!.name).toBe('Alice')
        expect(p1!.user!.email).toBe('alice@rel.com')
    })
})

// ─── Many-to-many (Drizzle-style): posts → postTags → tags ────────────────────

describe('Many-to-many: query.posts with { postTags: { with: { tag: true } } }', () => {
    test('loads postTags with nested tag for posts through junction', async () => {
        const rows = await orm.query.posts.findMany({ with: { postTags: { with: { tag: true } } } })

        const p1 = rows.find((r) => r.id === post1Id)
        expect(p1).toBeDefined()
        expect(p1!.postTags).toHaveLength(2)

        const tagNames = p1!.postTags.map((pt) => pt.tag!.name)
        expect(tagNames).toContain('javascript')
        expect(tagNames).toContain('typescript')
    })

    test('post with one tag loads correctly', async () => {
        const p3 = await orm.query.posts.findFirst({ where: { id: post3Id }, with: { postTags: { with: { tag: true } } } })

        expect(p3!.postTags).toHaveLength(1)
        expect(p3!.postTags[0].tag!.name).toBe('javascript')
    })

    test('post with no tags has empty array', async () => {
        const p2 = await orm.query.posts.findFirst({ where: { id: post2Id }, with: { postTags: true } })

        expect(p2!.postTags).toHaveLength(0)
    })

    test('postTags only (without nested tag)', async () => {
        const p1 = await orm.query.posts.findFirst({ where: { id: post1Id }, with: { postTags: true } })

        expect(p1!.postTags).toHaveLength(2)
        expect(p1!.postTags[0]).toHaveProperty('postId')
        expect(p1!.postTags[0]).toHaveProperty('tagId')
    })
})

// ─── Column selection in relations ───────────────────────────────────────────

describe('Column selection in with', () => {
    test('postTags with columns + nested tag with columns', async () => {
        const p1 = await orm.query.posts.findFirst({
            where: { id: post1Id },
            with: {
                postTags: {
                    columns: { postId: true, tagId: true },
                    with: { tag: { columns: { id: true, name: true } } },
                },
            },
        })
        expect(p1!.postTags).toHaveLength(2)
        expect(p1!.postTags[0].postId).toBe(post1Id)
        expect(p1!.postTags[0].tag).toBeDefined()
        expect(p1!.postTags[0].tag!.name).toBeDefined()
        expect(p1!.postTags[0].tag!.id).toBeDefined()
    })
})

// ─── Combined relations ───────────────────────────────────────────────────────

describe('Combined with: { user, postTags: { with: { tag: true } } }', () => {
    test('loads both user and postTags with tags simultaneously', async () => {
        const p1 = await orm.query.posts.findFirst({
            where: { id: post1Id },
            with: { user: true, postTags: { with: { tag: true } } },
        })

        expect(p1!.user).toBeDefined()
        expect(p1!.user!.name).toBe('Alice')
        expect(p1!.postTags).toHaveLength(2)
        expect(p1!.postTags[0].tag!.name).toBeDefined()
    })
})

// ─── Subquery operators ───────────────────────────────────────────────────────

describe('Subquery operators', () => {
    test('inArray with subquery', async () => {
        const postsForAlice = orm.select({ userId: posts.userId }).from(posts)
            .where(eq(posts.userId, aliceId))

        const result = await orm.select().from(users)
            .where(inArray(users.id, subquery(postsForAlice)))
            .all()

        expect(result.map((r) => r.id)).toEqual([aliceId])
    })

    test('exists() with subquery', async () => {
        const postsForAlice = orm.select().from(posts).where(eq(posts.userId, aliceId))

        const result = await orm.select().from(users)
            .where(exists(subquery(postsForAlice)))
            .all()

        expect(result.length).toBeGreaterThan(0)
    })
})

// ─── Self reference ──────────────────────────────────────────────────────────

describe('Self-reference relation (quotingMessage)', () => {
    const DB_SELF = 'relations-self-ref.db'
    let dbSelf: MockDatabase

    const messages = sqliteTable('_msg', {
        id: integer('id').primaryKey({ autoIncrement: true }),
        text: text('text').notNull(),
        quotingMessageId: integer('quoting_message_id').references(() => messages._.columns.id),
    })
    const schemaSelf = { _msg: messages }
    const relationsSelf = defineRelations(schemaSelf, (r) => ({
        _msg: {
            quotingMessage: r.one._msg({ from: r._msg.quotingMessageId, to: r._msg.id }),
        },
    }))
    const makeOrm = (d: MockDatabase) => new TauriORM(d, { schema: schemaSelf, relations: relationsSelf })
    let ormSelf: ReturnType<typeof makeOrm>

    beforeAll(async () => {
        removeDb(DB_SELF)
        dbSelf = MockDatabase.open(DB_SELF)
        ormSelf = makeOrm(dbSelf)
        await ormSelf.migrate()
        await ormSelf.insert(messages).values({ text: 'First' }).execute()
        const m2 = await ormSelf.insert(messages).values({ text: 'Reply', quotingMessageId: 1 }).returningFirst()
        expect(m2?.quotingMessageId).toBe(1)
    })

    afterAll(() => {
        dbSelf.close()
        removeDb(DB_SELF)
    })

    test('with quotingMessage + where/orderBy avoids ambiguous column', async () => {
        const rows = await ormSelf.query._msg.findMany({
            where: { id: 2 },
            orderBy: { id: 'asc' },
            with: { quotingMessage: true },
        })
        expect(rows).toHaveLength(1)
        expect(rows[0].text).toBe('Reply')
        expect(rows[0].quotingMessage!.text).toBe('First')
    })
})

describe('Manual joins', () => {
    test('leftJoin users with their posts', async () => {
        const rows = await orm.select().from(users).leftJoin(posts, eq(posts.userId, users.id)).all()

        expect(rows).toHaveLength(3)
        expect(rows.filter((r) => r.users.id === aliceId).map((r) => r.posts!.title).sort())
            .toEqual(['Alice Post 1', 'Alice Post 2'])
    })

    test('aliased joined table can be filtered', async () => {
        const p = alias(posts, 'p')
        const rows = await orm.select({ title: p.title }).from(users)
            .innerJoin(p, eq(p.userId, users.id))
            .where(like(p.title, 'Alice%'))
            .all()

        // Alice has 2 posts; Bob's post is filtered out by the aliased LIKE
        expect(rows.map((r) => r.title).sort()).toEqual(['Alice Post 1', 'Alice Post 2'])
    })
})

describe('Column qualification', () => {
    test('where on a column shared with a related table is not ambiguous', async () => {
        const rows = await orm.query.users.findMany({ with: { posts: true }, where: { id: { gt: aliceId } } })

        expect(rows.map((r) => r.id)).toEqual([bobId])
    })

    test('orderBy(desc(column)) sorts descending', async () => {
        const rows = await orm.select().from(users).orderBy(desc(users.id)).all()

        expect(rows.map((r) => r.id)).toEqual([bobId, aliceId])
    })
})
