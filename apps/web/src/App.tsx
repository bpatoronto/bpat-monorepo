import { lazy, Suspense, useEffect } from 'react'
import { BrowserRouter, Routes, Route, Navigate, useLocation } from 'react-router-dom'
import HomePage from './pages/HomePage'

// Split heavy / secondary routes out of the initial bundle.
// MapPage pulls in leaflet (~140KB), so it must not load on the homepage.
const MapPage = lazy(() => import('./pages/MapPage'))
const TeamPage = lazy(() => import('./pages/TeamPage'))
const FollowPage = lazy(() => import('./pages/FollowPage'))
const BlogsPage = lazy(() => import('./pages/BlogsPage'))
const ApiDocsPage = lazy(() => import('./pages/ApiDocsPage'))


/** Honour hash anchors on navigation; otherwise reset scroll per page. */
function ScrollManager() {
  const { pathname, hash } = useLocation()

  useEffect(() => {
    if (hash) {
      // getElementById, not querySelector: hashes like the API docs' "#tag/posts" aren't valid
      // CSS selectors, and querySelector would throw and blank the whole page.
      document.getElementById(hash.slice(1))?.scrollIntoView({ behavior: 'smooth' })
    } else {
      window.scrollTo(0, 0)
    }
  }, [pathname, hash])

  return null
}

export default function App() {
  return (
    <BrowserRouter>
      <ScrollManager />
      <Suspense fallback={null}>
        <Routes>
          <Route path="/" element={<HomePage />} />
          <Route path="/map" element={<MapPage />} />
          <Route path="/team" element={<TeamPage />} />
          <Route path="/experiment" element={<Navigate to="/" replace />} />
          <Route path="/follow" element={<FollowPage />} />
          <Route path="/blogs" element={<BlogsPage />} />
          <Route path="/api-docs" element={<ApiDocsPage />} />
        </Routes>
      </Suspense>
    </BrowserRouter>
  )
}
