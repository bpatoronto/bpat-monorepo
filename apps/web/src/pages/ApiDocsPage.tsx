import { Helmet } from 'react-helmet-async'
import Footer from '../components/Footer'
import Nav from '../components/Nav'

/**
 * Placeholder for the backend's OpenAPI docs. Left blank on purpose.
 *
 * When the backend exists:
 * - render its OpenAPI spec below the heading (e.g. with Redoc or Swagger UI)
 * - remove the noindex tag
 * - add /api-docs to public/sitemap.xml and public/llms.txt
 */
export default function ApiDocsPage() {
    return (
        <>
            <Helmet>
                <title>BPAT API – Bike Parking Alliance of Toronto</title>
                {/* Keep this empty page out of search results until it has content. */}
                <meta name="robots" content="noindex" />
            </Helmet>
            <Nav solid />
            {/* pt-32 keeps the heading clear of the fixed nav bar */}
            <main className="bg-paper pb-24 pt-32 md:pb-32 md:pt-44">
                <div className="container-pg">
                    <h1 className="max-w-3xl text-balance text-[2.75rem] font-semibold leading-[1.02] tracking-[-0.035em] text-pine-950 md:text-7xl">
                        API
                    </h1>
                </div>
            </main>
            <Footer />
        </>
    )
}
