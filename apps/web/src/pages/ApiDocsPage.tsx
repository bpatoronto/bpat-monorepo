import { ApiReferenceReact } from '@scalar/api-reference-react'
import '@scalar/api-reference-react/style.css'
import { Helmet } from 'react-helmet-async'
import Footer from '../components/Footer'
import Nav from '../components/Nav'
// DRAFT: a hand-written placeholder spec. When the real backend exists, delete this file and
// render the spec it serves instead (content: draftSpec -> url: 'https://api.bpat.ca/openapi.json').
import draftSpec from '../data/openapi-draft.yaml?raw'

// Swap Scalar's colours and font for BPAT's (see src/index.css).
const customCss = `
.light-mode {
  --scalar-color-1: #0b2123;
  --scalar-color-2: #235257;
  --scalar-color-3: #3f8589;
  --scalar-color-accent: #276266;
  --scalar-background-1: #f8f7f3;
  --scalar-background-2: #f1f7f7;
  --scalar-background-3: #ddedee;
  --scalar-background-accent: #ddedee;
  --scalar-border-color: rgba(11, 33, 35, 0.12);
}
.scalar-app {
  --scalar-font: "Poppins", ui-sans-serif, system-ui, -apple-system, sans-serif;
}
`

/**
 * Docs for BPAT's planned backend, rendered by Scalar from an OpenAPI spec.
 * The spec is a draft: none of these endpoints exist yet.
 */
export default function ApiDocsPage() {
    return (
        <>
            <Helmet>
                <title>BPAT API – Bike Parking Alliance of Toronto</title>
                {/* Keep the draft out of search results. */}
                <meta name="robots" content="noindex" />
            </Helmet>
            <Nav solid />
            {/* The top padding clears the fixed nav, and the variable keeps Scalar's sticky sidebar below it. */}
            <main className="bg-paper pt-16 [--scalar-custom-header-height:4rem] md:pt-[4.5rem] md:[--scalar-custom-header-height:4.5rem]">
                <p className="bg-pine-950 px-4 py-3 text-center text-sm text-white md:text-base">
                    <strong className="font-semibold">Draft.</strong> These are the endpoints we're planning. None of them are live yet, and they'll change.
                </p>
                <ApiReferenceReact
                    configuration={{
                        content: draftSpec,
                        theme: 'default',
                        layout: 'modern',
                        forceDarkModeState: 'light',
                        hideDarkModeToggle: true,
                        // The API isn't live, so there's nothing to send test requests to.
                        hideClientButton: true,
                        hideTestRequestButton: true,
                        showDeveloperTools: 'never',
                        documentDownloadType: 'yaml',
                        // Use the site's fonts instead of downloading Scalar's.
                        withDefaultFonts: false,
                        // Nothing on this page should talk to Scalar's servers.
                        telemetry: false,
                        agent: { disabled: true },
                        mcp: { disabled: true },
                        customCss,
                    }}
                />
            </main>
            <Footer />
        </>
    )
}
