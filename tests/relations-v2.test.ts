import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { MockDatabase, removeDb } from './helpers/mock-db'
import { createOrmV2, users, posts, tags, postTags } from './helpers/schema-v2'

const DB_PATH = 'relations-v2-test.db'

let orm: ReturnType<typeof createOrmV2>['orm']
let db: MockDatabase

let aliceId: number
let bobId: number
let post1Id: number
let tagJsId: number
let tagTsId: number

beforeAll(async () => {
    removeDb(DB_PATH)
    ;({ orm, db } = createOrmV2(DB_PATH))
    await orm.migrate()

    const alice = await orm.insert(users)
        .values({ name: 'Alice', email: 'alice@v2.com', age: 30, isActive: true, role: 'admin' })
        .returningFirst()
    const bob = await orm.insert(users)
        .values({ name: 'Bob', email: 'bob@v2.com', age: 25, isActive: true, role: 'user' })
        .returningFirst()
    aliceId = alice!.id
    bobId = bob!.id

    const p1 = await orm.insert(posts)
        .values({ title: 'Alice Post 1', content: 'content', userId: aliceId, views: 100, published: true })
        .returningFirst()
    post1Id = p1!.id

    const js = await orm.insert(tags).values({ name: 'javascript' }).returningFirst()
    const ts = await orm.insert(tags).values({ name: 'typescript' }).returningFirst()
    tagJsId = js!.id
    tagTsId = ts!.id

    await orm.insert(postTags).values([
        { postId: post1Id, tagId: tagJsId },
        { postId: post1Id, tagId: tagTsId },
    ]).execute()
})

afterAll(() => {
    db.close()
    removeDb(DB_PATH)
})


describe('Relations v2: defineRelations with from/to', () => {
    test('one-to-many: users with { posts }', async () => {
        const rows = await orm.query.users.findMany({ with: { posts: true } })

        const alice = rows.find((r) => r.id === aliceId)
        expect(alice).toBeDefined()
        expect(alice!.posts).toHaveLength(1)
        expect(alice!.posts[0].title).toBe('Alice Post 1')
    })

    test('many-to-one: posts with { user }', async () => {
        const post = await orm.query.posts.findFirst({ where: { id: post1Id }, with: { user: true } })

        expect(post).toBeDefined()
        expect(post!.user).toBeDefined()
        expect(post!.user!.name).toBe('Alice')
    })

    test('many-to-many: posts with { postTags: { with: { tag: true } } }', async () => {
        const post = await orm.query.posts.findFirst({ where: { id: post1Id }, with: { postTags: { with: { tag: true } } } })

        expect(post).toBeDefined()
        expect(post!.postTags).toHaveLength(2)
        expect(post!.postTags.map((pt) => pt.tag!.name).sort()).toEqual(['javascript', 'typescript'])
    })

    test('many-to-many via through(): posts with { tags: true }', async () => {
        const post = await orm.query.posts.findFirst({ where: { id: post1Id }, with: { tags: true } })

        expect(post).toBeDefined()
        expect(post!.tags).toHaveLength(2)
        expect(post!.tags.map((t) => t.name).sort()).toEqual(['javascript', 'typescript'])
    })

    test('predefined where filter: users with { publishedPosts: true }', async () => {
        const alice = await orm.query.users.findFirst({ where: { id: aliceId }, with: { publishedPosts: true } })

        expect(alice).toBeDefined()
        // Alice has 1 post, and it's published (published: true)
        expect(alice!.publishedPosts).toHaveLength(1)
        expect(alice!.publishedPosts[0].published).toBe(true)
    })
})
