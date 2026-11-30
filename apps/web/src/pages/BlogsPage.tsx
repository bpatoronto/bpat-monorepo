import { useEffect, useState } from 'react'
import { Helmet } from 'react-helmet-async'
import Footer from '../components/Footer'
import Nav from '../components/Nav'

type Post = {
    id: number,
    title: string,
    body: string,
    userId: number
}

// One value instead of three separate ones, so the page can never be
// "loading" and "failed" at the same time. Only 'success' carries posts.
type PostsState =
    | { status: 'loading' }
    | { status: 'error' }
    | { status: 'success', posts: Post[] }

// Practice API until the real blog endpoint exists: 100 posts by 10 authors.
// /posts?userId=999 returns [] (the empty state); /postz returns a 404 (the error state).
const POSTS_URL = 'https://jsonplaceholder.typicode.com/posts'

/** Custom hook: fetches the posts and reports where the request is up to. */
function usePosts(): PostsState {
    const [state, setState] = useState<PostsState>({ status: 'loading' })

    useEffect(() => {
        const controller = new AbortController()

        fetch(POSTS_URL, { signal: controller.signal })
            .then((response) => {
                // fetch only rejects when the network fails, so a 404 or 500 has to be turned into an error here
                if (!response.ok) throw new Error(`HTTP ${response.status}`)
                return response.json() as Promise<Post[]>
            })
            .then((posts) => setState({ status: 'success', posts }))
            .catch((error) => {
                // We cancelled this request ourselves (see the cleanup below), so it isn't a real failure
                if (controller.signal.aborted) return
                console.error('Could not load posts:', error)
                setState({ status: 'error' })
            })

        // Cleanup: runs when the page unmounts, and once in development because StrictMode
        // runs every effect twice. Cancelling stops a finished request from updating a page
        // that's already gone.
        return () => controller.abort()
    }, [])

    return state
}

function PostCard({ post }: { post: Post }) {
    return (
        <article className="border-t-2 border-pine-950 pt-5">
            <h2 className="text-lg font-semibold leading-snug text-pine-950">{post.title}</h2>
            <p className="mt-2 leading-relaxed text-pine-900/75">{post.body}</p>
        </article>
    )
}

/** Picks what to show for each state. Early returns replace the nested ternaries. */
function PostList({ state }: { state: PostsState }) {
    const [query, setQuery] = useState('')
    const [authorChosen, setAuthorChosen] = useState(null as number | null)
    

    if (state.status === 'loading') {
        return <p role="status" className="text-lg text-pine-900/75">Loading posts…</p>
    }

    if (state.status === 'error') {
        return <p role="alert" className="text-lg text-pine-900/75">We couldn't load the blog right now. Please try again later.</p>
    }

    const postsByAuthor = new Map<number, Post[]>()
    for (const post of state.posts) {
        if (!postsByAuthor.has(post.userId)) {
            postsByAuthor.set(post.userId, [])
        }
        postsByAuthor.get(post.userId)!.push(post)
    }


    const filteredPosts = state.posts.filter((post) =>
        (authorChosen === null || post.userId === authorChosen) && (post.title.toLowerCase().includes(query.toLowerCase()) || post.body.toLowerCase().includes(query.toLowerCase()))
    )
    

    // TypeScript knows state.status is 'success' here, so state.posts is allowed
    if (state.posts.length === 0) {
        return (
            <p className="max-w-xl text-lg leading-relaxed text-pine-900/75">
                There are no blogs at the moment, but we'll be adding articles later on.
            </p>
        )
    }

    
    return (
        <>
            <input
                    type="search"
                    value={query}                               // the box shows what's in state
                    onChange={(e) => setQuery(e.target.value)}  // typing updates state
                    placeholder="Search posts"
                    aria-label="Search posts"
                />
            <div className="mb-10 mt-6 flex flex-wrap gap-2">
                {[...postsByAuthor.keys()].map((authorId) => {
                    const isChosen = authorId === authorChosen

                    return (
                        <button
                            key={authorId}
                            type="button"
                            aria-pressed={isChosen}
                            onClick={() => setAuthorChosen(authorId)}
                            className={`rounded-lg border px-3.5 py-2.5 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-pine-600 ${
                                isChosen
                                    ? 'border-pine-950 bg-pine-950 text-white'
                                    : 'border-pine-950/15 text-pine-900 hover:border-pine-950/40 hover:text-pine-950'
                            }`}
                        >
                            Author {authorId} <span className="opacity-60">({postsByAuthor.get(authorId)!.length})</span>
                        </button>
                    )
                })}
            </div>
            <div className="grid gap-x-8 gap-y-12 md:grid-cols-2">
                {filteredPosts.length > 0 ? (
                    filteredPosts.map((post) => (
                        <PostCard key={post.id} post={post} />
                    ))
                ) : (
                    <p className="col-span-2 text-lg text-pine-900/75">
                        There are no blogs of that search at the moment.
                    </p>
                )}
            </div>
        </>
    )
}

export default function BlogsPage() {
    const posts = usePosts()

    return (
        <>
            <Helmet>
                <title>BPAT Blogs – Bike Parking Alliance of Toronto</title>
                <meta name="description" content="Articles from BPAT, the Bike Parking Alliance of Toronto, about bike parking across the city." />
                <link rel="canonical" href="https://bpat.ca/blogs" />
            </Helmet>
            <Nav solid />
            {/* pt-32 keeps the heading clear of the fixed nav bar */}
            <main className="bg-paper pb-24 pt-32 md:pb-32 md:pt-44">
                <div className="container-pg">
                    <h1 className="max-w-3xl text-balance text-[2.75rem] font-semibold leading-[1.02] tracking-[-0.035em] text-pine-950 md:text-7xl">
                        Blogs
                    </h1>
                    <p className="mt-6 max-w-xl text-lg leading-relaxed text-pine-900/80 md:text-xl">
                        News and articles from the team.
                    </p>

                    <div className="mt-14 md:mt-20">
                        <PostList state={posts} />
                    </div>
                </div>
            </main>
            <Footer />
        </>
    )
}
