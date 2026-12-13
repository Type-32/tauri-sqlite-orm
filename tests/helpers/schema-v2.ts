/**
 * Schema using relations v2 API (defineRelations with from/to)
 */

import {
    sqliteTable,
    integer,
    text,
    boolean,
    real,
    defineRelations,
    TauriORM,
} from '../../src/index'
import { MockDatabase } from './mock-db'

// ─── Tables ──────────────────────────────────────────────────────────────────

export const users = sqliteTable('users', {
    id: integer('id').primaryKey({ autoIncrement: true }),
    name: text('name').notNull(),
    email: text('email').notNull().unique(),
    age: integer('age'),
    score: real('score'),
    isActive: boolean('is_active').notNull().default(true),
    role: text('role', { enum: ['admin', 'user', 'guest'] as const })
        .notNull()
        .default('user'),
    metadata: text('metadata', { mode: 'json' }).$type<{ theme: string } | null>(),
    createdAt: integer('created_at', { mode: 'timestamp' })
        .notNull()
        .$defaultFn(() => new Date()),
})

export const posts = sqliteTable('posts', {
    id: integer('id').primaryKey({ autoIncrement: true }),
    title: text('title').notNull(),
    content: text('content').notNull(),
    userId: integer('user_id').notNull().references(() => users.id),
    views: integer('views').notNull().default(0),
    published: boolean('published').notNull().default(false),
})

export const tags = sqliteTable('tags', {
    id: integer('id').primaryKey({ autoIncrement: true }),
    name: text('name').notNull().unique(),
})

export const postTags = sqliteTable('post_tags', {
    postId: integer('post_id').notNull().references(() => posts.id),
    tagId: integer('tag_id').notNull().references(() => tags.id),
})

// ─── Relations (v2 API) ───────────────────────────────────────────────────────

export const schema = { users, posts, tags, postTags }

export const relations = defineRelations(schema, (r) => ({
    users: {
        posts: r.many.posts({ from: r.users.id, to: r.posts.userId }),
        // Predefined filter: only published posts
        publishedPosts: r.many.posts({
            from: r.users.id,
            to: r.posts.userId,
            where: { published: true },
        }),
    },
    posts: {
        user: r.one.users({ from: r.posts.userId, to: r.users.id }),
        postTags: r.many.postTags({ from: r.posts.id, to: r.postTags.postId }),
        // Many-to-many via through(): posts -> tags directly
        tags: r.many.tags({
            from: r.posts.id.through(r.postTags.postId),
            to: r.tags.id.through(r.postTags.tagId),
        }),
    },
    tags: {
        postTags: r.many.postTags({ from: r.tags.id, to: r.postTags.tagId }),
        // Many-to-many via through(): tags -> posts directly
        posts: r.many.posts({
            from: r.tags.id.through(r.postTags.tagId),
            to: r.posts.id.through(r.postTags.postId),
        }),
    },
    postTags: {
        post: r.one.posts({ from: r.postTags.postId, to: r.posts.id }),
        tag: r.one.tags({ from: r.postTags.tagId, to: r.tags.id }),
    },
}))

// ─── Factory ──────────────────────────────────────────────────────────────────

export function createOrmV2(dbPath: string) {
    const db = MockDatabase.open(dbPath)
    const orm = new TauriORM(db, { schema, relations })
    return { orm, db }
}
