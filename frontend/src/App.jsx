import { useState, useEffect, useRef } from 'react'

import { auth } from './firebase'
import {
  onAuthStateChanged,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  sendEmailVerification,
  signInWithPopup,
  GoogleAuthProvider,
  signOut
} from 'firebase/auth'

const API_URL = 'https://mfteka7hvh.execute-api.us-east-2.amazonaws.com'

const CATEGORY_IMAGES = [
  { name: 'Basketball', image: 'https://images.unsplash.com/photo-1546519638-68e109498ffc?w=400&h=300&fit=crop' },
  { name: 'Running', image: 'https://images.unsplash.com/photo-1552674605-db6ffd4facb5?w=400&h=300&fit=crop' },
  { name: 'Lifestyle', image: 'https://images.unsplash.com/photo-1556906781-9a412961c28c?w=400&h=300&fit=crop' },
  { name: 'Soccer', image: 'https://images.unsplash.com/photo-1574629810360-7efbbe195018?w=400&h=300&fit=crop' },
  { name: 'Cricket', image: 'https://images.unsplash.com/photo-1531415074968-036ba1b575da?w=400&h=300&fit=crop' },
  { name: 'Luxury', image: 'https://images.unsplash.com/photo-1549298916-b41d501d3772?w=400&h=300&fit=crop' },
  { name: 'Slides', image: 'https://images.unsplash.com/photo-1603487742131-4160ec999306?w=400&h=300&fit=crop' },
  { name: 'Dress', image: 'https://images.unsplash.com/photo-1614252369475-531eba835eb1?w=400&h=300&fit=crop' }
]

const BRAND_LOGOS = [
  { name: 'Nike', logo: 'https://pngimg.com/uploads/nike/nike_PNG6.png' },
  { name: 'Jordan', logo: 'https://download.logo.wine/logo/Air_Jordan/Air_Jordan-Logo.wine.png' }, 
  { name: 'Adidas', logo: 'https://www.logo.wine/a/logo/Adidas/Adidas-Logo.wine.svg' },
  { name: 'New Balance', logo: 'https://www.logo.wine/a/logo/New_Balance/New_Balance-Logo.wine.svg' },
  { name: 'Puma', logo: 'https://www.logo.wine/a/logo/Puma_(brand)/Puma_(brand)-Logo.wine.svg' },
  { name: 'Asics', logo: 'https://upload.wikimedia.org/wikipedia/commons/b/b1/Asics_Logo.svg' },
  { name: 'Reebok', logo: 'https://www.logo.wine/a/logo/Reebok/Reebok-Logo.wine.svg' },
  { name: 'Converse', logo: 'https://www.logo.wine/a/logo/Converse_(shoe_company)/Converse_(shoe_company)-Logo.wine.svg' }
]

// ---- Client-side "similar shoes" scoring (no backend) -----------------------
// Used only on a zero-result search to suggest relevant catalog items.
const SIMILAR_STOPWORDS = new Set(['the', 'a', 'an', 'shoe', 'shoes', 'sneaker', 'sneakers', 'men', 'mens', 'women', 'womens'])

const normalizeText = (s) => (s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
const tokenizeText = (s) => normalizeText(s).split(' ').filter((t) => t && !SIMILAR_STOPWORDS.has(t))

// Levenshtein edit distance (small strings only).
const editDistance = (a, b) => {
  if (a === b) return 0
  const m = a.length, n = b.length
  if (!m) return n
  if (!n) return m
  let prev = Array.from({ length: n + 1 }, (_, i) => i)
  for (let i = 1; i <= m; i++) {
    const cur = [i]
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost)
    }
    prev = cur
  }
  return prev[n]
}

// Typo-tolerant token equality: exact, or normalized edit distance within tol
// (so "addidas" still matches "adidas"). Short tokens must match exactly.
const fuzzyEq = (a, b, tol = 0.34) => {
  if (a === b) return true
  const maxLen = Math.max(a.length, b.length)
  if (maxLen < 4) return false
  return editDistance(a, b) / maxLen <= tol
}

// Does the query contain this phrase? Every phrase token must fuzzy-appear.
const phraseInQuery = (phrase, qTokens) => {
  const pTokens = tokenizeText(phrase)
  return pTokens.length > 0 && pTokens.every((pt) => qTokens.some((qt) => fuzzyEq(pt, qt)))
}

// Explicit price hint only (e.g. "$120", "under 150") — ignores bare model numbers.
const queryPriceHint = (rawQuery) => {
  const m = (rawQuery || '').match(/\$\s?(\d{2,4})|\b(?:under|below|around|about|over|max)\s+\$?(\d{2,4})/i)
  return m ? Number(m[1] || m[2]) : null
}

const SIMILAR_WEIGHTS = { brand: 5, category: 2, nameToken: 1.5, nameTokenCap: 3, price: 1 }
const SIMILAR_MIN_SCORE = 2

const scoreProduct = (product, qTokens, priceHint) => {
  let score = 0
  if (product.brand && phraseInQuery(product.brand, qTokens)) score += SIMILAR_WEIGHTS.brand
  if (product.category && phraseInQuery(product.category, qTokens)) score += SIMILAR_WEIGHTS.category
  const nameTokens = tokenizeText(product.name)
  let matched = 0
  for (const qt of qTokens) if (nameTokens.some((nt) => fuzzyEq(qt, nt))) matched++
  if (matched) score += Math.min(matched, SIMILAR_WEIGHTS.nameTokenCap) * SIMILAR_WEIGHTS.nameToken
  if (priceHint && typeof product.lowest_price === 'number') {
    const diff = Math.abs(product.lowest_price - priceHint) / priceHint
    if (diff < 1) score += (1 - diff) * SIMILAR_WEIGHTS.price
  }
  return score
}

// Rank the catalog against the query; return top 4 over threshold, else fall
// back to popular/hot-deal items so the page is never a dead end.
const computeSimilarShoes = (query, catalog, hotDeals) => {
  const qTokens = tokenizeText(query)
  const priceHint = queryPriceHint(query)
  const scored = (catalog || [])
    .map((p) => ({ p, s: scoreProduct(p, qTokens, priceHint) }))
    .filter((x) => x.s >= SIMILAR_MIN_SCORE)
    .sort((a, b) => b.s - a.s)
  if (scored.length > 0) return { items: scored.slice(0, 4).map((x) => x.p), fallback: false }
  return { items: (hotDeals || []).slice(0, 4), fallback: true }
}

function ProductCard({ product, isFav, onToggleFavorite, onCompare }) {
  const [imgLoaded, setImgLoaded] = useState(false)
  const [imgError, setImgError] = useState(false)

  return (
    <div className="flex flex-col overflow-hidden rounded-[14px] border border-white/[0.08] bg-[#141416] transition hover:border-white/[0.14]">
      {/* Image area: white bg, fixed aspect, contain */}
      <div className="relative">
        <div className="relative aspect-square w-full cursor-pointer bg-white p-4 md:p-5" onClick={onCompare}>
          {!imgLoaded && !imgError && (
            <div className="absolute inset-0 animate-pulse bg-neutral-200" />
          )}
          {!imgError && product.image ? (
            <img
              src={product.image}
              alt={product.name}
              loading="lazy"
              onLoad={() => setImgLoaded(true)}
              onError={() => setImgError(true)}
              className={`h-full w-full object-contain transition-opacity duration-300 ${imgLoaded ? 'opacity-100' : 'opacity-0'}`}
            />
          ) : (
            <div className="flex h-full w-full items-center justify-center">
              <svg viewBox="0 0 24 24" className="h-12 w-12 text-neutral-300" fill="currentColor" aria-hidden="true">
                <path d="M2 18h20a1 1 0 0 0 1-1v-1.2a2 2 0 0 0-1.45-1.92l-5.34-1.53a3 3 0 0 1-1.2-.7l-2.6-2.5a1 1 0 0 0-1.4 0l-1.1 1.07 1.6 1.55a.75.75 0 1 1-1.04 1.08L7.4 11.8l-1 .98 1.6 1.55a.75.75 0 1 1-1.04 1.07L5.3 13.8l-1.4 1.37A3 3 0 0 1 2 16v2z" />
              </svg>
            </div>
          )}
        </div>

        {/* discount pill, top-left (guarded) */}
        {product.discount_percent > 0 && (
          <span className="absolute left-3 top-3 rounded-full bg-orange-500 px-2 py-0.5 text-xs font-medium text-[#2a1500] lg:text-[11px]">
            -{product.discount_percent}%
          </span>
        )}

        {/* wishlist heart, top-right */}
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); onToggleFavorite() }}
          aria-label={isFav ? 'Remove from wishlist' : 'Add to wishlist'}
          className={`absolute right-2 top-2 flex h-11 w-11 cursor-pointer items-center justify-center rounded-full transition desktop:right-3 desktop:top-3 desktop:h-9 desktop:w-9 ${
            isFav
              ? 'bg-orange-500 text-[#2a1500]'
              : 'bg-black/55 text-white/90 hover:bg-black/70'
          }`}
        >
          <svg viewBox="0 0 24 24" className="h-[18px] w-[18px]" fill={isFav ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 1 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z" />
          </svg>
        </button>
      </div>

      {/* Body */}
      <div className="flex min-w-0 flex-1 flex-col gap-2 p-3 md:p-3.5">
        <span className="text-xs uppercase tracking-[0.08em] text-[#7a7a80] lg:text-[11px]">{product.brand}</span>
        <h4 onClick={onCompare} className="line-clamp-2 min-h-[2.5rem] cursor-pointer break-words text-sm font-normal leading-[1.3] text-[#eaeaec]">
          {product.name}
        </h4>

        {/* price row */}
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-lg font-medium text-[#f4f4f5]">${product.lowest_price}</span>
          {product.retail_price > product.lowest_price && (
            <span className="text-sm text-[#6a6a6f] line-through lg:text-[13px]">${product.retail_price}</span>
          )}
          {/* "Save $X" is optional: only when a dollar discount is actually present */}
          {product.discount > 0 && (
            <span className="rounded-[6px] bg-[rgba(74,222,128,0.12)] px-1.5 py-0.5 text-xs text-[#4ade80] lg:text-[11px]">
              Save ${product.discount}
            </span>
          )}
        </div>

        {/* meta: Pre-Owned (only when applicable) + Verified */}
        <div className="flex flex-wrap items-center gap-2 text-xs">
          {product.condition === 'pre-owned' && (
            <span className="rounded-full border border-white/[0.08] bg-white/[0.04] px-2 py-0.5 text-xs text-[#8a8a8f] lg:text-[11px]">
              Pre-Owned
            </span>
          )}
          <span className="flex items-center gap-1 text-xs text-[#7a7a80]">
            <svg viewBox="0 0 24 24" className="h-3.5 w-3.5 text-[#4ade80]" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="9" />
              <path d="m8.5 12 2.5 2.5 4.5-4.5" />
            </svg>
            Verified
          </span>
        </div>

        {/* full-width outline "Compare prices" */}
        <button
          type="button"
          onClick={onCompare}
          className="mt-auto flex min-h-11 w-full cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-[10px] border border-orange-500/50 py-2 text-sm font-medium text-orange-500 transition hover:bg-orange-500 hover:text-[#2a1500] md:gap-2 desktop:min-h-0"
        >
          <svg viewBox="0 0 24 24" className="h-4 w-4 shrink-0" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M8 3 4 7l4 4" />
            <path d="M4 7h16" />
            <path d="m16 21 4-4-4-4" />
            <path d="M20 17H4" />
          </svg>
          Compare prices
        </button>
      </div>
    </div>
  )
}

function App() {
  // Restore the initial view from the URL on load (refresh / deep link).
  const initialRoute = (() => {
    const p = new URLSearchParams(window.location.search)
    if (p.get('view') === 'account') {
      const tab = p.get('tab')
      return { type: 'account', value: ['favorites', 'alerts', 'settings'].includes(tab) ? tab : 'favorites' }
    }
    if (p.get('product')) return { type: 'product', value: p.get('product') }
    if (p.get('category')) return { type: 'category', value: p.get('category') }
    if (p.get('brand')) return { type: 'brand', value: p.get('brand') }
    if (p.get('search')) return { type: 'search', value: p.get('search') }
    return null
  })()
  // Data routes paint a loading spinner on mount; the account view does not.
  const isDataRoute = !!initialRoute && initialRoute.type !== 'account'

  const [searchQuery, setSearchQuery] = useState('')
  const [results, setResults] = useState([])
  const [sneakerInfo, setSneakerInfo] = useState(null)
  const [hasSearched, setHasSearched] = useState(isDataRoute)
  const [loading, setLoading] = useState(isDataRoute)
  const [error, setError] = useState(null)
  const [categories, setCategories] = useState([])
  const [brands, setBrands] = useState([])
  const [selectedCategory, setSelectedCategory] = useState('')
  const [selectedBrand, setSelectedBrand] = useState('')
  const [allProducts, setAllProducts] = useState([])
  const [sortBy, setSortBy] = useState('price-asc')
  const [historyInitialized, setHistoryInitialized] = useState(false)
  
  const [hotDeals, setHotDeals] = useState([])
  const [dealsLoading, setDealsLoading] = useState(false)
  const [catalog, setCatalog] = useState([])  // full product list for client-side "similar shoes"
  
  const [user, setUser] = useState(null)
  const [showAuthModal, setShowAuthModal] = useState(false)
  const [authMode, setAuthMode] = useState('login')
  const [authEmail, setAuthEmail] = useState('')
  const [authPassword, setAuthPassword] = useState('')
  const [authConfirm, setAuthConfirm] = useState('')
  const [authError, setAuthError] = useState('')
  const [authLoading, setAuthLoading] = useState(false)
  // The API rejects unverified emails, so the banner stays up until they verify.
  const [needsVerification, setNeedsVerification] = useState(false)
  const [verifyStatus, setVerifyStatus] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [showConfirmPassword, setShowConfirmPassword] = useState(false)
  
  const [favorites, setFavorites] = useState([])
  const [showProfile, setShowProfile] = useState(initialRoute?.type === 'account' && !!localStorage.getItem('sneakersUser'))
  const [profileTab, setProfileTab] = useState(initialRoute?.type === 'account' ? initialRoute.value : 'favorites')
  const [priceAlerts, setPriceAlerts] = useState([])
  const [emailNotifications, setEmailNotifications] = useState(true)

  // One header menu is open at a time:
  // 'menu' (phone menu) | 'categories' | 'brands' | 'search' | 'wishlist' | 'account' | null
  const [openMenu, setOpenMenu] = useState(null)
  // Header search input is decoupled from the shared searchQuery so it never
  // shows a product slug — it binds only to the active ?search= query.
  const [headerSearchQuery, setHeaderSearchQuery] = useState('')
  const [signingOut, setSigningOut] = useState(false)
  const [signOutDone, setSignOutDone] = useState(false)
  const searchInputRef = useRef(null)
  const signingOutRef = useRef(false)

  const closeMenu = () => setOpenMenu(null)
  const toggleMenu = (name) => setOpenMenu((cur) => (cur === name ? null : name))

  // Categories / Brands dropdowns. A tap or click pins the menu open. A mouse can
  // also hover it open, with a small close delay so the cursor can travel from the
  // label down onto the items. Touch never triggers the hover path.
  const navPinned = useRef(false)
  const navCloseTimer = useRef(null)
  const toggleNavMenu = (name) => {
    clearTimeout(navCloseTimer.current)
    const isPinnedOpen = openMenu === name && navPinned.current
    navPinned.current = !isPinnedOpen
    setOpenMenu(isPinnedOpen ? null : name)
  }
  const hoverNavMenu = (e, name) => {
    if (e.pointerType !== 'mouse') return
    clearTimeout(navCloseTimer.current)
    if (openMenu === name || !['categories', 'brands', null].includes(openMenu)) return
    navPinned.current = false
    setOpenMenu(name)
  }
  const leaveNavMenu = (e, name) => {
    if (e.pointerType !== 'mouse' || navPinned.current) return
    clearTimeout(navCloseTimer.current)
    navCloseTimer.current = setTimeout(() => setOpenMenu((cur) => (cur === name ? null : cur)), 150)
  }

  useEffect(() => {
    fetchInitialData()
    fetchHotDeals()
    fetchCatalog()
    const savedUser = localStorage.getItem('sneakersUser')
    if (savedUser) {
      const userData = JSON.parse(savedUser)
      setUser(userData)
      loadUserData()
    }
    if (!historyInitialized) {
      if (initialRoute && initialRoute.type === 'account') {
        if (savedUser) {
          window.history.replaceState({ view: 'account', tab: initialRoute.value }, '', `?view=account&tab=${initialRoute.value}`)
          // showProfile + profileTab were lazy-initialized from initialRoute.
        } else {
          // Account view requires a logged-in user; fall back to home.
          window.history.replaceState({ page: 'home', isBase: true }, '', window.location.pathname)
          setShowProfile(false)
        }
      } else if (initialRoute) {
        const { type, value } = initialRoute
        window.history.replaceState({ [type]: value }, '', `?${type}=${encodeURIComponent(value)}`)
        if (type === 'product') restoreProduct(value)
        else if (type === 'category') restoreCategory(value)
        else if (type === 'brand') restoreBrand(value)
        else if (type === 'search') restoreSearch(value)
      } else {
        window.history.replaceState({ page: 'home', isBase: true }, '', window.location.pathname)
      }
      setHistoryInitialized(true)
    }
    const handlePopState = (event) => {
      const state = event.state
      if (state && state.view === 'account') restoreAccount(state.tab)
      else if (!state || state.page === 'home' || state.isBase) resetToHome()
      else if (state.category) restoreCategory(state.category)
      else if (state.brand) restoreBrand(state.brand)
      else if (state.search) restoreSearch(state.search)
      else if (state.product) restoreProduct(state.product)
      else resetToHome()
    }
    window.addEventListener('popstate', handlePopState)

    const unsubAuth = onAuthStateChanged(auth, async (firebaseUser) => {
      if (firebaseUser) {
        const userData = {
          email: firebaseUser.email,
          name: firebaseUser.displayName,
          photo: firebaseUser.photoURL,
        }
        setUser(userData)
        localStorage.setItem('sneakersUser', JSON.stringify(userData))
        setNeedsVerification(!firebaseUser.emailVerified)
        setShowAuthModal(false)
        resetAuthForm()
        await refreshStaleToken(firebaseUser)
        loadUserData()
      } else {
        setUser(null)
        setNeedsVerification(false)
        setVerifyStatus('')
        localStorage.removeItem('sneakersUser')
      }
    })

    return () => { window.removeEventListener('popstate', handlePopState); unsubAuth() }
  }, [historyInitialized])

  const fetchHotDeals = async () => {
    setDealsLoading(true)
    try {
      const response = await fetch(`${API_URL}/api/deals?limit=8`)
      if (response.ok) { const data = await response.json(); setHotDeals(data.deals || []) }
    } catch (e) { console.error('Failed to fetch deals:', e) }
    finally { setDealsLoading(false) }
  }

  // Load the full catalog once for client-side "similar shoes" suggestions.
  const fetchCatalog = async () => {
    try {
      const response = await fetch(`${API_URL}/api/products`)
      if (response.ok) { const data = await response.json(); setCatalog(data.products || []) }
    } catch (e) { console.error('Failed to fetch catalog:', e) }
  }

  const loadUserData = async () => {
    try {
      const token = await auth.currentUser?.getIdToken()
      const res = await fetch(`${API_URL}/api/user/data`, { headers: { Authorization: `Bearer ${token}` } })
      if (res.ok) { const data = await res.json(); setFavorites(data.favorites || []); setPriceAlerts(data.priceAlerts || []); setEmailNotifications(data.emailNotifications !== false) }
    } catch (e) { console.error('Failed to load user data:', e) }
  }

  const resetToHome = () => { setSelectedCategory(''); setSelectedBrand(''); setHasSearched(false); setSneakerInfo(null); setAllProducts([]); setResults([]); setSearchQuery(''); setShowProfile(false) }

  const restoreAccount = (tab) => {
    setShowProfile(true); setHasSearched(false)
    setProfileTab(['favorites', 'alerts', 'settings'].includes(tab) ? tab : 'favorites')
  }

  const selectProfileTab = (tab) => {
    setProfileTab(tab)
    window.history.replaceState({ view: 'account', tab }, '', `?view=account&tab=${tab}`)
  }
  
  const restoreCategory = async (category) => {
    setLoading(true); setHasSearched(true); setError(null); setSelectedCategory(category); setSelectedBrand(''); setSneakerInfo(null); setSearchQuery(''); setShowProfile(false)
    try { const response = await fetch(`${API_URL}/api/products?category=${encodeURIComponent(category)}`); if (!response.ok) throw new Error(); const data = await response.json(); setAllProducts(data.products || []); setResults([]) }
    catch { setError('Could not load products.'); setAllProducts([]) }
    finally { setLoading(false) }
  }

  const restoreBrand = async (brand) => {
    setLoading(true); setHasSearched(true); setError(null); setSelectedBrand(brand); setSelectedCategory(''); setSneakerInfo(null); setSearchQuery(''); setShowProfile(false)
    try { const response = await fetch(`${API_URL}/api/products?brand=${encodeURIComponent(brand)}`); if (!response.ok) throw new Error(); const data = await response.json(); setAllProducts(data.products || []); setResults([]) }
    catch { setError('Could not load products.'); setAllProducts([]) }
    finally { setLoading(false) }
  }

  const restoreSearch = async (term) => {
    setSearchQuery(term); setLoading(true); setHasSearched(true); setError(null); setSelectedCategory(''); setSelectedBrand(''); setShowProfile(false)
    try { const response = await fetch(`${API_URL}/api/search?q=${encodeURIComponent(term)}`); if (!response.ok) throw new Error(); const data = await response.json(); setResults(data.results || []); setSneakerInfo(data); setAllProducts([]) }
    catch { setError('Could not connect.'); setResults([]); setSneakerInfo(null) }
    finally { setLoading(false) }
  }

  const restoreProduct = async (productId) => {
    setLoading(true); setHasSearched(true); setShowProfile(false)
    try { const response = await fetch(`${API_URL}/api/search?q=${encodeURIComponent(productId)}`); if (!response.ok) throw new Error(); const data = await response.json(); setResults(data.results || []); setSneakerInfo(data); setAllProducts([]); setSearchQuery(productId) }
    catch (e) { console.error('Product fetch error:', e) }
    finally { setLoading(false) }
  }

  const fetchInitialData = async () => {
    try { const response = await fetch(`${API_URL}/`); const data = await response.json(); setCategories(data.categories || []); setBrands(data.brands || []) }
    catch (e) { console.error('Failed to fetch initial data:', e) }
  }

  const handleSearch = async () => {
    if (!searchQuery.trim()) return
    setLoading(true); setHasSearched(true); setError(null); setShowProfile(false)
    window.history.pushState({ search: searchQuery }, '', `?search=${encodeURIComponent(searchQuery)}`)
    try { const response = await fetch(`${API_URL}/api/search?q=${encodeURIComponent(searchQuery)}`); if (!response.ok) throw new Error(); const data = await response.json(); setResults(data.results || []); setSneakerInfo(data); setAllProducts([]) }
    catch { setError('Could not connect.'); setResults([]); setSneakerInfo(null) }
    finally { setLoading(false) }
  }

  const handleKeyPress = (e) => { if (e.key === 'Enter') handleSearch() }

  const quickSearch = async (term) => {
    setSearchQuery(term); setLoading(true); setHasSearched(true); setError(null); setSelectedCategory(''); setSelectedBrand(''); setShowProfile(false)
    window.history.pushState({ search: term }, '', `?search=${encodeURIComponent(term)}`)
    try { const response = await fetch(`${API_URL}/api/search?q=${encodeURIComponent(term)}`); if (!response.ok) throw new Error(); const data = await response.json(); setResults(data.results || []); setSneakerInfo(data); setAllProducts([]) }
    catch { setError('Could not connect.'); setResults([]); setSneakerInfo(null) }
    finally { setLoading(false) }
  }

  const browseByCategory = async (category) => {
    setLoading(true); setHasSearched(true); setError(null); setSelectedCategory(category); setSelectedBrand(''); setSneakerInfo(null); setSearchQuery(''); setShowProfile(false)
    window.history.pushState({ category }, '', `?category=${encodeURIComponent(category)}`)
    try { const response = await fetch(`${API_URL}/api/products?category=${encodeURIComponent(category)}`); if (!response.ok) throw new Error(); const data = await response.json(); setAllProducts(data.products || []); setResults([]) }
    catch { setError('Could not load products.'); setAllProducts([]) }
    finally { setLoading(false) }
  }

  const browseByBrand = async (brand) => {
    setLoading(true); setHasSearched(true); setError(null); setSelectedBrand(brand); setSelectedCategory(''); setSneakerInfo(null); setSearchQuery(''); setShowProfile(false)
    window.history.pushState({ brand }, '', `?brand=${encodeURIComponent(brand)}`)
    try { const response = await fetch(`${API_URL}/api/products?brand=${encodeURIComponent(brand)}`); if (!response.ok) throw new Error(); const data = await response.json(); setAllProducts(data.products || []); setResults([]) }
    catch { setError('Could not load products.'); setAllProducts([]) }
    finally { setLoading(false) }
  }

  const selectProduct = async (productId) => {
    setLoading(true); setHasSearched(true); setShowProfile(false); setSelectedCategory(''); setSelectedBrand(''); setAllProducts([])
    window.history.pushState({ product: productId }, '', `?product=${encodeURIComponent(productId)}`)
    try { const response = await fetch(`${API_URL}/api/search?q=${encodeURIComponent(productId)}`); if (!response.ok) throw new Error(); const data = await response.json(); setResults(data.results || []); setSneakerInfo(data); setSearchQuery(data.name || productId) }
    catch (e) { console.error('Product fetch error:', e) }
    finally { setLoading(false) }
  }

  const goHome = () => { resetToHome(); window.history.pushState({ page: 'home' }, '', window.location.pathname) }

  const handleLogin = async () => {
    if (!authEmail || !authPassword) { setAuthError('Email and password required'); return }
    setAuthLoading(true); setAuthError('')
    try { await signInWithEmailAndPassword(auth, authEmail, authPassword) }
    catch (e) { setAuthError(e?.message || 'Login failed') }
    finally { setAuthLoading(false) }
  }

  const handleRegister = async () => {
    if (!authEmail || !authPassword) { setAuthError('Email and password required'); return }
    if (authPassword.length < 6) { setAuthError('Password must be 6+ characters'); return }
    if (authPassword !== authConfirm) { setAuthError('Passwords do not match'); return }
    setAuthLoading(true); setAuthError('')
    try {
      const { user: newUser } = await createUserWithEmailAndPassword(auth, authEmail, authPassword)
      await sendVerification(newUser)
    }
    catch (e) { setAuthError(e?.message || 'Registration failed') }
    finally { setAuthLoading(false) }
  }

  const sendVerification = async (firebaseUser) => {
    try { await sendEmailVerification(firebaseUser); setVerifyStatus(`We sent a verification link to ${firebaseUser.email}.`) }
    catch (e) { console.error('Failed to send verification email:', e); setVerifyStatus('We could not send the verification email. Please try again in a few minutes.') }
  }

  // A cached ID token keeps saying "unverified" for up to an hour after the user
  // clicks the link, and the API would keep rejecting it. Swap it for a new one.
  const refreshStaleToken = async (firebaseUser) => {
    if (!firebaseUser.emailVerified) return
    try {
      const { claims } = await firebaseUser.getIdTokenResult()
      if (!claims.email_verified) await firebaseUser.getIdToken(true)
    } catch (e) { console.error('Failed to refresh token:', e) }
  }

  const checkVerified = async () => {
    const firebaseUser = auth.currentUser
    if (!firebaseUser) return
    try {
      await firebaseUser.reload()
      if (!firebaseUser.emailVerified) { setVerifyStatus('Not verified yet. Click the link in the email, then try again.'); return }
      await refreshStaleToken(firebaseUser)
      setNeedsVerification(false); setVerifyStatus('')
      loadUserData()
    } catch (e) { console.error('Failed to check verification:', e); setVerifyStatus('We could not check that right now. Please try again.') }
  }

  const handleLogout = async () => {
    try { await signOut(auth) } catch (e) { console.error(e) }
    setUser(null); setFavorites([]); setPriceAlerts([]); setEmailNotifications(true); localStorage.removeItem('sneakersUser')
    // Always land on a clean home view, regardless of where logout was triggered
    // (brand, category, search, product detail, or My Account).
    resetToHome()                 // clears brand, category, search, hasSearched, results, allProducts, sneakerInfo, showProfile
    setProfileTab('favorites')    // reset the account sub-tab
    setError(null)
    window.history.replaceState({ page: 'home', isBase: true }, '', window.location.pathname)  // clear URL query (?product/?category/?brand/?search/?view/?tab)
    window.scrollTo(0, 0)
  }

  // Sign out with a ~3s UX overlay: spinner -> green check. The real signOut still runs.
  const handleSignOut = async () => {
    if (signingOutRef.current) return            // guard rapid double-clicks (race-proof)
    signingOutRef.current = true
    closeMenu()
    setSignOutDone(false)
    setSigningOut(true)
    const logoutPromise = handleLogout()         // real Firebase signOut + state cleanup
    await new Promise((r) => setTimeout(r, 2400)) // spinner for ~2.4s from click
    await logoutPromise                           // ensure the real sign-out finished
    setSignOutDone(true)                          // swap to green check + "Signed out"
    await new Promise((r) => setTimeout(r, 600))  // ~0.6s (≈3s total)
    setSigningOut(false)
    setSignOutDone(false)
    signingOutRef.current = false
  }

  // Close the open header menu on an outside tap or Escape. pointerdown is used
  // because iOS Safari sends no mouse events for taps on plain page content.
  useEffect(() => {
    if (!openMenu) return
    const onPointerDown = (e) => { if (!e.target.closest(`[data-menu="${openMenu}"]`)) setOpenMenu(null) }
    const onKeyDown = (e) => { if (e.key === 'Escape') setOpenMenu(null) }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => { document.removeEventListener('pointerdown', onPointerDown); document.removeEventListener('keydown', onKeyDown) }
  }, [openMenu])

  // Autofocus the header search input when the panel opens.
  useEffect(() => { if (openMenu === 'search') searchInputRef.current?.focus() }, [openMenu])

  const resetAuthForm = () => {
    setAuthEmail(''); setAuthPassword(''); setAuthConfirm(''); setAuthError('')
    setShowPassword(false); setShowConfirmPassword(false)
  }

  const handleGoogleSignIn = async () => {
    setAuthLoading(true); setAuthError('')
    try { const provider = new GoogleAuthProvider(); await signInWithPopup(auth, provider) }
    catch (e) { setAuthError(e?.message || 'Google sign-in failed') }
    finally { setAuthLoading(false) }
  }

  const toggleFavorite = async (product) => {
    if (!user) { setShowAuthModal(true); return }
    const isFav = favorites.some(f => f.id === product.id)
    const newFavorites = isFav ? favorites.filter(f => f.id !== product.id) : [...favorites, { id: product.id, name: product.name, brand: product.brand, image: product.image, lowest_price: product.lowest_price || results[0]?.price, addedAt: new Date().toISOString() }]
    setFavorites(newFavorites)
    try { const token = await auth.currentUser?.getIdToken(); await fetch(`${API_URL}/api/user/favorites`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ email: user.email, favorites: newFavorites }) }) }
    catch (e) { console.error('Failed to save favorites:', e) }
  }

  const isFavorite = (productId) => favorites.some(f => f.id === productId)

  const addPriceAlert = async (product, targetPrice) => {
    if (!user) { setShowAuthModal(true); return }
    const newAlert = { id: product.id, name: product.name, image: product.image, currentPrice: product.lowest_price || results[0]?.price, targetPrice, createdAt: new Date().toISOString() }
    const newAlerts = [...priceAlerts.filter(a => a.id !== product.id), newAlert]
    setPriceAlerts(newAlerts)
    try { const token = await auth.currentUser?.getIdToken(); await fetch(`${API_URL}/api/user/alerts`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ email: user.email, alerts: newAlerts }) }) }
    catch (e) { console.error('Failed to save alert:', e) }
  }

  const removePriceAlert = async (productId) => {
    const newAlerts = priceAlerts.filter(a => a.id !== productId)
    setPriceAlerts(newAlerts)
    try { const token = await auth.currentUser?.getIdToken(); await fetch(`${API_URL}/api/user/alerts`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ email: user.email, alerts: newAlerts }) }) }
    catch (e) { console.error('Failed to remove alert:', e) }
  }

  // Email Notifications toggle: optimistic flip, persist, revert on failure.
  const updateEmailNotifications = async (next) => {
    const prev = emailNotifications
    setEmailNotifications(next)
    try {
      const token = await auth.currentUser?.getIdToken()
      const res = await fetch(`${API_URL}/api/user/settings`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ emailNotifications: next }) })
      if (!res.ok) throw new Error('Failed to save settings')
    } catch (e) { console.error('Failed to save settings:', e); setEmailNotifications(prev) }
  }

  const openProfile = (tab) => { const target = typeof tab === 'string' ? tab : profileTab; setShowProfile(true); setHasSearched(false); setProfileTab(target); window.history.pushState({ view: 'account', tab: target }, '', `?view=account&tab=${target}`) }

  const sortProducts = (products) => {
    const arr = [...products]
    if (sortBy === 'price-asc') arr.sort((a, b) => (a.lowest_price ?? Infinity) - (b.lowest_price ?? Infinity))
    else if (sortBy === 'price-desc') arr.sort((a, b) => (b.lowest_price ?? -Infinity) - (a.lowest_price ?? -Infinity))
    else if (sortBy === 'brand-asc') arr.sort((a, b) => (a.brand || '').localeCompare(b.brand || ''))
    return arr
  }

  const navSections = [
    { key: 'categories', label: 'Categories', items: categories, onPick: browseByCategory },
    { key: 'brands', label: 'Brands', items: brands, onPick: browseByBrand },
  ]

  return (
    <div className="app bg-[#0a0a0b] text-[#f4f4f5]">
      <header className="sticky top-0 z-50 border-b border-white/[0.07] bg-[#0a0a0b]/95 pt-[env(safe-area-inset-top)] backdrop-blur">
        <div className="edge-x flex items-center justify-between gap-2 py-2 [--edge:0.75rem] sm:gap-4 sm:[--edge:1.5rem] md:[--edge:2.5rem] lg:[--edge:4rem] desktop:py-3">
          {/* Left: phone menu + wordmark + quiet nav */}
          <div className="flex items-center gap-1 sm:gap-3 md:gap-6">
            {/* Phone menu: replaces the Categories / Brands nav below sm */}
            <div className="sm:hidden" data-menu="menu">
              <button type="button" onClick={() => toggleMenu('menu')} aria-expanded={openMenu === 'menu'} aria-controls="phone-menu" aria-label="Menu" className="flex h-11 w-11 items-center justify-center rounded-full text-[#f4f4f5]">
                <svg viewBox="0 0 24 24" className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  {openMenu === 'menu' ? <path d="M18 6 6 18M6 6l12 12" /> : <path d="M4 7h16M4 12h16M4 17h16" />}
                </svg>
              </button>
              {openMenu === 'menu' && (
                <nav id="phone-menu" aria-label="Menu" className="panel-x panel-max-h absolute top-full z-50 mt-2 overflow-y-auto overscroll-contain rounded-xl border border-white/[0.08] bg-[#141416] p-2 shadow-xl">
                  {navSections.map(({ key, label, items, onPick }) => (
                    <div key={key} className="not-first:mt-2 not-first:border-t not-first:border-white/[0.08] not-first:pt-2">
                      <h2 className="px-3 py-2 text-sm font-medium text-[#f4f4f5]">{label}</h2>
                      <div className="grid grid-cols-2 gap-x-2 gap-y-0">
                        {items.map((item) => (
                          <button key={item} type="button" onClick={() => { closeMenu(); onPick(item) }} className="flex min-h-11 items-center rounded-[10px] px-3 py-2 text-left text-base text-[#8a8a8f] transition hover:bg-orange-500 hover:text-[#2a1500] active:bg-orange-500 active:text-[#2a1500]">{item}</button>
                        ))}
                      </div>
                    </div>
                  ))}
                </nav>
              )}
            </div>
            <button type="button" onClick={goHome} aria-label="Sneakers For Less" className="flex min-h-11 items-center gap-1.5 whitespace-nowrap md:gap-2 desktop:min-h-0">
              <img src="/logo.png" alt="" width="978" height="678" className="h-8 w-auto min-[360px]:h-6 md:h-7" />
              {/* The logo image already spells the name, so the narrowest phones show it alone */}
              <span className="hidden flex-col text-left text-[13px] leading-[1.15] tracking-tight min-[360px]:flex md:block md:text-lg md:leading-7">
                <span className="font-medium text-orange-500">SNEAKERS</span>
                <span className="font-medium text-[#f4f4f5]"> FOR LESS</span>
              </span>
            </button>
            <nav className="hidden items-center gap-1 sm:flex">
              {navSections.map(({ key, label, items, onPick }) => (
                <div key={key} className="relative" data-menu={key} onPointerEnter={(e) => hoverNavMenu(e, key)} onPointerLeave={(e) => leaveNavMenu(e, key)}>
                  <button type="button" onClick={() => toggleNavMenu(key)} aria-expanded={openMenu === key} className="flex min-h-11 items-center gap-1 rounded-[10px] px-2.5 py-1.5 text-sm text-[#8a8a8f] transition hover:text-[#f4f4f5] lg:text-[13px] desktop:min-h-0">
                    {label}
                    <svg viewBox="0 0 24 24" className="h-3 w-3" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>
                  </button>
                  {/* Outer = positioner + transparent pt-1 bridge (no margin gap); inner keeps the styling */}
                  <div className={`absolute left-0 top-full z-50 pt-1 transition ${openMenu === key ? 'visible opacity-100' : 'invisible opacity-0'}`}>
                    <div className="max-h-[min(20rem,calc(100dvh-5rem))] w-56 overflow-auto overscroll-contain rounded-xl border border-white/[0.08] bg-[#141416] p-1 shadow-xl">
                      {items.map((item) => (
                        <button key={item} type="button" onClick={() => { closeMenu(); onPick(item) }} className="block min-h-11 w-full rounded-[10px] px-3 py-2 text-left text-sm text-[#8a8a8f] transition hover:bg-orange-500 hover:text-[#2a1500] desktop:min-h-0">{item}</button>
                      ))}
                    </div>
                  </div>
                </div>
              ))}
            </nav>
          </div>

          {/* Right: search + wishlist + account */}
          <div className="flex items-center gap-1 sm:gap-2">
            {/* Search: icon button + dropdown panel (reuses quickSearch) */}
            <div className="sm:relative" data-menu="search">
              <button type="button" onClick={() => { if (openMenu !== 'search') setHeaderSearchQuery(new URLSearchParams(window.location.search).get('search') || ''); toggleMenu('search') }} aria-haspopup="dialog" aria-expanded={openMenu === 'search'} aria-label="Search" className="flex h-11 w-11 items-center justify-center rounded-full border border-white/[0.08] bg-[#141416] text-[#8a8a8f] transition hover:border-white/[0.14] hover:text-[#f4f4f5] desktop:h-9 desktop:w-9">
                <svg viewBox="0 0 24 24" className="h-[18px] w-[18px]" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <circle cx="11" cy="11" r="8" />
                  <path d="m21 21-4.35-4.35" />
                </svg>
              </button>

              {openMenu === 'search' && (
                <div role="dialog" aria-label="Search" className="panel-x panel-max-h absolute top-full z-50 mt-2 overflow-y-auto overscroll-contain rounded-xl border border-white/[0.08] bg-[#141416] p-3 shadow-xl sm:left-auto sm:right-0 sm:w-[22rem]">
                  <div className="flex items-center gap-2">
                    <div className="relative flex-1">
                      <svg viewBox="0 0 24 24" className="pointer-events-none absolute left-3 top-1/2 h-[18px] w-[18px] -translate-y-1/2 text-[#6a6a6f]" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <circle cx="11" cy="11" r="8" />
                        <path d="m21 21-4.35-4.35" />
                      </svg>
                      <input
                        ref={searchInputRef}
                        type="text"
                        autoComplete="off"
                        placeholder="Search sneakers, brands, or styles…"
                        value={headerSearchQuery}
                        onChange={(e) => setHeaderSearchQuery(e.target.value)}
                        onKeyDown={(e) => { if (e.key === 'Enter') { const q = headerSearchQuery.trim(); if (q) { quickSearch(q); closeMenu() } } }}
                        className="w-full rounded-[12px] border border-white/[0.08] bg-[#0a0a0b] py-2.5 pl-10 pr-3 text-base text-ellipsis text-[#f4f4f5] desktop:text-sm placeholder:text-[#6a6a6f] transition focus:border-white/[0.14] focus:outline-none"
                      />
                    </div>
                    <button type="button" onClick={() => { const q = headerSearchQuery.trim(); if (q) { quickSearch(q); closeMenu() } }} className="min-h-11 shrink-0 cursor-pointer rounded-[12px] bg-orange-500 px-4 py-2.5 text-sm desktop:min-h-0 font-medium text-[#2a1500] transition hover:bg-orange-400">
                      {loading ? 'Searching…' : 'Search'}
                    </button>
                  </div>
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <span className="text-sm lg:text-[13px] text-[#6a6a6f]">Popular</span>
                    {['Jordan 1', 'Dunk Low', 'Yeezy 350', 'Travis Scott', 'Air Max 95', 'Air Force 1'].map((tag) => (
                      <button key={tag} type="button" onClick={() => { quickSearch(tag); closeMenu() }} className="inline-flex min-h-11 cursor-pointer items-center gap-1 rounded-full border border-white/[0.08] bg-[#141416] px-3 py-1 text-sm lg:text-[13px] desktop:min-h-0 text-[#8a8a8f] transition hover:border-white/[0.14] hover:text-[#f4f4f5]">
                        <svg viewBox="0 0 24 24" className="h-3.5 w-3.5 text-[#8a8a8f]" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <polyline points="23 6 13.5 15.5 8.5 10.5 1 18" />
                          <polyline points="17 6 23 6 23 12" />
                        </svg>
                        {tag}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {user ? (
            <div className="flex items-center gap-1 sm:gap-2">
              {/* Wishlist: trigger + preview dropdown. A round icon with a count badge until lg, then a labelled pill */}
              <div className="sm:relative" data-menu="wishlist">
                <button type="button" onClick={() => toggleMenu('wishlist')} aria-haspopup="menu" aria-expanded={openMenu === 'wishlist'} aria-label="Wishlist" className="relative flex h-11 w-11 cursor-pointer items-center justify-center gap-2 rounded-full border border-white/[0.08] bg-[#141416] text-[13px] lg:w-auto lg:px-3 desktop:h-auto desktop:py-1.5 text-[#f4f4f5] transition hover:border-white/[0.14]">
                  <svg viewBox="0 0 24 24" className="h-4 w-4 text-[#8a8a8f]" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 1 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z" />
                  </svg>
                  <span className="hidden lg:inline">Wishlist</span>
                  <span className="absolute -right-1 -top-1 inline-flex lg:static min-w-[1.25rem] items-center justify-center rounded-full bg-orange-500 px-1.5 text-xs font-medium leading-5 text-[#2a1500]">{favorites.length}</span>
                </button>

                {openMenu === 'wishlist' && (
                  <div role="menu" className="panel-x panel-max-h absolute top-full z-50 mt-2 flex flex-col overflow-hidden rounded-xl border border-white/[0.08] bg-[#141416] shadow-xl sm:left-auto sm:right-0 sm:w-80">
                    <div className="flex shrink-0 items-center justify-between border-b border-white/[0.08] px-4 py-3">
                      <span className="text-sm font-medium text-[#f4f4f5]">Wishlist</span>
                      <span className="text-xs text-[#8a8a8f]">{favorites.length} saved</span>
                    </div>
                    {favorites.length === 0 ? (
                      <div className="px-4 py-6 text-center text-sm text-[#8a8a8f]">No saved pairs yet</div>
                    ) : (
                      <div className="min-h-0 overflow-auto overscroll-contain p-1 sm:max-h-80">
                        {favorites.map((fav) => (
                          <div key={fav.id} className="flex items-center gap-3 rounded-[10px] px-2 py-2 transition hover:bg-white/[0.04]">
                            <div className="flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-[8px] bg-white p-1">
                              {fav.image && <img src={fav.image} alt={fav.name} loading="lazy" className="h-full w-full object-contain" />}
                            </div>
                            <div className="min-w-0 flex-1">
                              <div className="text-xs uppercase tracking-[0.08em] text-[#7a7a80] lg:text-[10px]">{fav.brand}</div>
                              <div className="truncate text-sm text-[#f4f4f5] lg:text-[13px]">{fav.name}</div>
                              <div className="text-sm font-medium text-[#f4f4f5] lg:text-[13px]">${fav.lowest_price}</div>
                            </div>
                            <button type="button" onClick={() => toggleFavorite(fav)} aria-label="Remove from wishlist" className="flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-full text-[#8a8a8f] transition hover:bg-red-500/10 hover:text-red-400 desktop:h-7 desktop:w-7">
                              <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M18 6 6 18" /><path d="m6 6 12 12" /></svg>
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                    <div className="shrink-0 border-t border-white/[0.08] p-1">
                      <button type="button" onClick={() => { closeMenu(); openProfile('favorites') }} className="flex min-h-11 w-full cursor-pointer items-center justify-center gap-2 rounded-[10px] px-3 py-2 text-sm font-medium text-orange-500 transition hover:bg-orange-500 hover:text-[#2a1500] desktop:min-h-0">
                        View full wishlist
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Account dropdown: avatar only until lg, then avatar + name */}
              <div className="sm:relative" data-menu="account">
                <button type="button" onClick={() => toggleMenu('account')} aria-haspopup="menu" aria-expanded={openMenu === 'account'} aria-label="Account" className="flex h-11 w-11 cursor-pointer items-center justify-center gap-2 rounded-full border border-white/[0.08] bg-[#141416] lg:w-auto lg:pl-1 lg:pr-2 desktop:h-auto desktop:py-1 text-[13px] text-[#f4f4f5] transition hover:border-white/[0.14]">
                  <span className="relative flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-full bg-orange-500 text-xs font-medium uppercase leading-none text-[#2a1500] lg:h-7 lg:w-7 lg:text-[11px]">
                    {(user.name ? user.name.trim().split(/\s+/).map(w => w[0]).slice(0, 2).join('') : user.email.split('@')[0].slice(0, 2)).toUpperCase()}
                    {user.photo && (
                      <img src={user.photo} alt="" referrerPolicy="no-referrer" onError={(e) => { e.currentTarget.style.display = 'none' }} className="absolute inset-0 h-full w-full rounded-full object-cover" />
                    )}
                  </span>
                  <span className="hidden max-w-40 truncate lg:inline">{user.name ? user.name.trim().split(/\s+/)[0] : user.email.split('@')[0]}</span>
                  <svg viewBox="0 0 24 24" className={`hidden h-4 w-4 text-[#8a8a8f] transition-transform duration-200 lg:block ${openMenu === 'account' ? 'rotate-180' : ''}`} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M6 9l6 6 6-6" />
                  </svg>
                </button>

                {openMenu === 'account' && (
                  <div role="menu" className="panel-x panel-max-h absolute top-full z-50 mt-2 overflow-y-auto overscroll-contain rounded-xl border border-white/[0.08] bg-[#141416] shadow-xl sm:left-auto sm:right-0 sm:w-60">
                    {/* Identity */}
                    <div className="flex items-center gap-3 border-b border-white/[0.08] px-4 py-3">
                      <span className="relative flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-full bg-orange-500 text-[13px] font-medium uppercase leading-none text-[#2a1500]">
                        {(user.name ? user.name.trim().split(/\s+/).map(w => w[0]).slice(0, 2).join('') : user.email.split('@')[0].slice(0, 2)).toUpperCase()}
                        {user.photo && (
                          <img src={user.photo} alt="" referrerPolicy="no-referrer" onError={(e) => { e.currentTarget.style.display = 'none' }} className="absolute inset-0 h-full w-full rounded-full object-cover" />
                        )}
                      </span>
                      <div className="min-w-0">
                        <div className="truncate text-sm font-medium text-[#f4f4f5]">{user.name ? user.name.trim().split(/\s+/)[0] : user.email.split('@')[0]}</div>
                        <div className="truncate text-xs text-[#8a8a8f]" title={user.email}>{user.email}</div>
                      </div>
                    </div>
                    {/* Menu rows */}
                    <div className="p-1">
                      <button type="button" role="menuitem" onClick={() => { closeMenu(); openProfile('favorites') }} className="flex min-h-11 w-full cursor-pointer items-center gap-2.5 rounded-[10px] px-3 py-2 text-left text-sm text-[#f4f4f5] transition hover:bg-orange-500 hover:text-[#2a1500] desktop:min-h-0">
                        <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
                          <circle cx="12" cy="7" r="4" />
                        </svg>
                        My account
                      </button>
                      <button type="button" role="menuitem" onClick={() => { closeMenu(); openProfile('settings') }} className="flex min-h-11 w-full cursor-pointer items-center gap-2.5 rounded-[10px] px-3 py-2 text-left text-sm text-[#f4f4f5] transition hover:bg-orange-500 hover:text-[#2a1500] desktop:min-h-0">
                        <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <circle cx="12" cy="12" r="3" />
                          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
                        </svg>
                        Settings
                      </button>
                    </div>
                    {/* Divider + Log out */}
                    <div className="border-t border-white/[0.08] p-1">
                      <button type="button" role="menuitem" onClick={handleSignOut} disabled={signingOut} className="flex min-h-11 w-full cursor-pointer items-center gap-2.5 rounded-[10px] px-3 py-2 text-left text-sm font-medium text-red-400 transition hover:bg-red-500/10 disabled:cursor-default disabled:opacity-60 desktop:min-h-0">
                        <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
                          <polyline points="16 17 21 12 16 7" />
                          <line x1="21" y1="12" x2="9" y2="12" />
                        </svg>
                        Log out
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <button type="button" onClick={() => setShowAuthModal(true)} className="min-h-11 cursor-pointer whitespace-nowrap rounded-[10px] bg-orange-500 px-3 py-2 text-sm font-medium text-[#2a1500] transition hover:bg-orange-400 sm:px-4 desktop:min-h-0">
              Login / Sign Up
            </button>
          )}
          </div>
        </div>
      </header>

      {user && needsVerification && (
        <div role="status" className="edge-x flex flex-wrap items-center justify-center gap-x-4 gap-y-1 border-b border-orange-500/30 bg-orange-500/10 pb-1 pt-3 text-center text-sm text-[#f4f4f5] sm:[--edge:1.5rem] desktop:gap-y-2 desktop:pb-3">
          <span className="min-w-0 wrap-anywhere"><strong className="font-medium text-orange-500">Check your inbox.</strong> {verifyStatus || `Verify ${user.email} with the link in our email, or resend it.`} Favorites and price alerts won't be saved until you verify.</span>
          <span className="flex gap-2 desktop:gap-4">
            <button type="button" onClick={checkVerified} className="min-h-11 cursor-pointer px-2 font-medium text-orange-500 hover:underline desktop:min-h-0 desktop:px-0">I've verified</button>
            <button type="button" onClick={() => auth.currentUser && sendVerification(auth.currentUser)} className="min-h-11 cursor-pointer px-2 text-[#8a8a8f] hover:underline desktop:min-h-0 desktop:px-0">Resend email</button>
          </span>
        </div>
      )}

      {signingOut && (
        <div className="fixed inset-0 z-[100] flex flex-col items-center justify-center gap-4 bg-black/70 backdrop-blur-sm" role="status" aria-live="polite">
          {signOutDone ? (
            <>
              <svg viewBox="0 0 24 24" className="h-12 w-12 text-green-400" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="12" cy="12" r="10" />
                <path d="M8 12l3 3 5-6" />
              </svg>
              <p className="text-base font-medium text-white">Signed out</p>
            </>
          ) : (
            <>
              <svg viewBox="0 0 24 24" className="h-12 w-12 animate-spin text-orange-500" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <path d="M21 12a9 9 0 1 1-6.219-8.56" strokeLinecap="round" />
              </svg>
              <p className="text-base font-medium text-white">Signing out…</p>
            </>
          )}
        </div>
      )}

      {showAuthModal && (
        <div className="modal-overlay edge-x h-dvh pb-[max(1rem,env(safe-area-inset-bottom))] pt-[max(1rem,env(safe-area-inset-top))]" onClick={() => { setShowAuthModal(false); resetAuthForm(); }}>
          <div className="auth-modal flex max-h-full w-full flex-col" onClick={e => e.stopPropagation()}>
            <button className="modal-close right-1.5 top-1.5 h-11 w-11 sm:right-3 sm:top-3" onClick={() => { setShowAuthModal(false); resetAuthForm(); }}>&times;</button>
            <h2 className="shrink-0 px-12 pb-4 pt-6 sm:pb-6 sm:pt-10">{authMode === 'login' ? 'Welcome Back' : 'Create Account'}</h2>

            {/* Only this part scrolls, so the title and close button stay in reach */}
            <div className="min-h-0 overflow-y-auto overscroll-contain px-5 pb-6 sm:px-10 sm:pb-10">
              <div className="auth-tabs">
                <button className={authMode === 'login' ? 'active' : ''} onClick={() => { setAuthMode('login'); resetAuthForm(); }}>Login</button>
                <button className={authMode === 'register' ? 'active' : ''} onClick={() => { setAuthMode('register'); resetAuthForm(); }}>Register</button>
              </div>

              <button className="google-btn" onClick={handleGoogleSignIn} disabled={authLoading}>
                <svg className="google-icon" viewBox="0 0 24 24" width="20" height="20">
                  <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/>
                  <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/>
                  <path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"/>
                  <path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"/>
                </svg>
                Continue with Google
              </button>

              <div className="auth-divider"><span>or continue with email</span></div>

              <input type="email" autoComplete="username" placeholder="Email address" value={authEmail} onChange={e => setAuthEmail(e.target.value)} onKeyPress={e => e.key === 'Enter' && (authMode === 'login' ? handleLogin() : null)} />

              <div className="password-input-container">
                <input type={showPassword ? 'text' : 'password'} autoComplete="current-password" placeholder="Password" value={authPassword} onChange={e => setAuthPassword(e.target.value)} onKeyPress={e => e.key === 'Enter' && (authMode === 'login' ? handleLogin() : null)} />
                <button type="button" className="password-toggle h-11 w-11" onClick={() => setShowPassword(!showPassword)} tabIndex={-1}>
                  {showPassword ? (
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/>
                      <line x1="1" y1="1" x2="23" y2="23"/>
                    </svg>
                  ) : (
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/>
                      <circle cx="12" cy="12" r="3"/>
                    </svg>
                  )}
                </button>
              </div>

              {authMode === 'register' && (
                <div className="password-input-container">
                  <input type={showConfirmPassword ? 'text' : 'password'} autoComplete="new-password" placeholder="Confirm Password" value={authConfirm} onChange={e => setAuthConfirm(e.target.value)} onKeyPress={e => e.key === 'Enter' && handleRegister()} />
                  <button type="button" className="password-toggle h-11 w-11" onClick={() => setShowConfirmPassword(!showConfirmPassword)} tabIndex={-1}>
                    {showConfirmPassword ? (
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/>
                        <line x1="1" y1="1" x2="23" y2="23"/>
                      </svg>
                    ) : (
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/>
                        <circle cx="12" cy="12" r="3"/>
                      </svg>
                    )}
                  </button>
                </div>
              )}

              {authError && <p className="auth-error wrap-anywhere">{authError}</p>}

              <button className="auth-submit" onClick={authMode === 'login' ? handleLogin : handleRegister} disabled={authLoading}>
                {authLoading ? 'Please wait...' : (authMode === 'login' ? 'Login' : 'Create Account')}
              </button>

              <p className="auth-terms text-sm lg:text-xs">By continuing, you agree to our Terms of Service and Privacy Policy</p>
            </div>
          </div>
        </div>
      )}

      {showProfile && user && (
        <div className="profile-page edge-x w-full py-5 sm:[--edge:1.25rem]">
          <div className="profile-header mb-6 sm:mb-10"><h2 className="text-account"><svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ display: 'inline-block', verticalAlign: 'middle', marginRight: '0.4em' }} aria-hidden="true"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" /><circle cx="12" cy="7" r="4" /></svg>My Account</h2><p className="wrap-anywhere">{user.email}</p></div>
          <div className="profile-tabs mb-6 flex flex-col gap-2 sm:mb-10 sm:flex-row sm:justify-center sm:gap-[15px]">
            <button className={`flex min-h-11 items-center justify-center ${profileTab === 'favorites' ? 'active' : ''}`} onClick={() => selectProfileTab('favorites')}><svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ verticalAlign: '-0.125em', marginRight: '0.4em' }} aria-hidden="true"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 1 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z" /></svg>Favorites ({favorites.length})</button>
            <button className={`flex min-h-11 items-center justify-center ${profileTab === 'alerts' ? 'active' : ''}`} onClick={() => selectProfileTab('alerts')}><svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ verticalAlign: '-0.125em', marginRight: '0.4em' }} aria-hidden="true"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" /><path d="M13.73 21a2 2 0 0 1-3.46 0" /></svg>Price Alerts ({priceAlerts.length})</button>
            <button className={`flex min-h-11 items-center justify-center ${profileTab === 'settings' ? 'active' : ''}`} onClick={() => selectProfileTab('settings')}><svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ verticalAlign: '-0.125em', marginRight: '0.4em' }} aria-hidden="true"><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" /></svg>Settings</button>
          </div>
          {profileTab === 'favorites' && (
            <div className="favorites-list">
              {favorites.length === 0 ? (
                <div className="empty-state px-0 py-12 sm:px-5 sm:py-20"><p>No favorites yet!</p><button onClick={goHome}>Browse Sneakers</button></div>
              ) : (
                <div className="product-grid">
                  {favorites.map(fav => (
                    <ProductCard
                      key={fav.id}
                      product={fav}
                      isFav={isFavorite(fav.id)}
                      onToggleFavorite={() => toggleFavorite(fav)}
                      onCompare={() => selectProduct(fav.id)}
                    />
                  ))}
                </div>
              )}
            </div>
          )}
          {profileTab === 'alerts' && (
            <div className="alerts-list">
              {priceAlerts.length === 0 ? (
                <div className="empty-state px-0 py-12 sm:px-5 sm:py-20"><p>No price alerts set!</p><p className="hint">Set alerts on products to get notified when prices drop.</p></div>
              ) : (
                priceAlerts.map(alert => (
                  <div key={alert.id} className="alert-card flex flex-wrap items-center gap-x-4 gap-y-3 p-4 sm:flex-nowrap sm:gap-5 sm:p-5">
                    {alert.image && <img src={alert.image} alt={alert.name} loading="lazy" />}
                    <div className="alert-info min-w-0 flex-1"><h4 className="line-clamp-2 break-words">{alert.name}</h4><p className="inline-flex flex-wrap items-center gap-1">Current: ${alert.currentPrice} <svg viewBox="0 0 24 24" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><line x1="5" y1="12" x2="19" y2="12" /><polyline points="12 5 19 12 12 19" /></svg> Target: ${alert.targetPrice}</p></div>
                    <button className="remove-alert min-h-11 w-full sm:w-auto" onClick={() => removePriceAlert(alert.id)}>Remove</button>
                  </div>
                ))
              )}
            </div>
          )}
          {profileTab === 'settings' && (
            <div className="settings-section">
              <div className="setting-item p-4 sm:p-[25px]"><div className="min-w-0 flex-1"><h4>Email Notifications</h4><p className="text-sm lg:text-[0.85rem]">Get notified when prices drop on your alerts</p></div><label className="toggle shrink-0"><input type="checkbox" checked={emailNotifications} onChange={(e) => updateEmailNotifications(e.target.checked)} /><span className="slider"></span></label></div>
              <div className="setting-item p-4 sm:p-[25px]"><div className="min-w-0 flex-1"><h4>Account</h4></div><button className="danger-btn" onClick={handleSignOut} disabled={signingOut}>Logout</button></div>
            </div>
          )}
        </div>
      )}

      <main className="main edge-x py-6 sm:py-[30px] sm:[--edge:1.25rem]">
        {!showProfile && (
          <>
            {!hasSearched && (
            <section className="mx-auto w-full max-w-2xl pb-10 pt-6 text-center sm:px-6 sm:py-16">
              {!hasSearched && (
                <>
                  <p className="text-xs font-medium uppercase tracking-[0.12em] text-orange-500">10+ stores, one search</p>
                  <h1 className="mx-auto mt-3 text-hero font-medium text-[#f4f4f5]">Find the lowest price on any sneaker.</h1>
                  <p className="mx-auto mt-3 max-w-md text-sm text-[#8a8a8f]">We compare StockX, GOAT, eBay, Flight Club and more, so you never overpay.</p>
                </>
              )}

              {/* Search: reuses searchQuery + handleSearch + handleKeyPress */}
              <div className="mt-7 flex items-center gap-2">
                <div className="relative flex-1">
                  <svg viewBox="0 0 24 24" className="pointer-events-none absolute left-3 top-1/2 h-[18px] w-[18px] -translate-y-1/2 text-[#6a6a6f]" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <circle cx="11" cy="11" r="8" />
                    <path d="m21 21-4.35-4.35" />
                  </svg>
                  <input
                    type="text"
                    autoComplete="off"
                    placeholder="Search sneakers, brands, or styles…"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    onKeyPress={handleKeyPress}
                    className="w-full rounded-[12px] border border-white/[0.08] bg-[#141416] py-3 pl-10 pr-3 text-base text-ellipsis text-[#f4f4f5] desktop:text-sm placeholder:text-[#6a6a6f] transition focus:border-white/[0.14] focus:outline-none"
                  />
                </div>
                <button type="button" onClick={handleSearch} className="min-h-11 shrink-0 cursor-pointer rounded-[12px] bg-orange-500 px-4 py-3 text-sm sm:px-5 font-medium text-[#2a1500] transition hover:bg-orange-400">
                  {loading ? 'Searching…' : 'Search'}
                </button>
              </div>

              {/* Popular chips: quiet pills; existing quickSearch behavior */}
              <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                <span className="text-sm lg:text-[13px] text-[#6a6a6f]">Popular</span>
                {['Jordan 1', 'Dunk Low', 'Yeezy 350', 'Travis Scott', 'Air Max 95', 'Air Force 1'].map((tag) => (
                  <button key={tag} type="button" onClick={() => quickSearch(tag)} className="min-h-11 cursor-pointer rounded-full border border-white/[0.08] bg-[#141416] px-3.5 py-1 text-sm text-[#8a8a8f] transition hover:border-white/[0.14] hover:text-[#f4f4f5] lg:px-3 lg:text-[13px] desktop:min-h-0">{tag}</button>
                ))}
              </div>
            </section>
            )}

            {error && <div className="error-message"><p>{error}</p></div>}
            {(selectedCategory || selectedBrand) && (
              <div className="mb-5 flex">
                <span className="inline-flex items-center gap-2 rounded-full border border-white/[0.08] bg-[#141416] pl-4 pr-2 text-sm text-[#8a8a8f] lg:text-[13px] desktop:px-3 desktop:py-1.5">
                  Showing: <span className="text-orange-500">{selectedCategory || selectedBrand}</span>
                  <button type="button" onClick={goHome} aria-label="Clear filter" className="ml-1 inline-flex min-h-11 items-center gap-1 px-2 text-[#6a6a6f] transition hover:text-[#f4f4f5] desktop:min-h-0 desktop:px-0">
                    Clear
                    <svg viewBox="0 0 24 24" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M18 6 6 18" /><path d="m6 6 12 12" /></svg>
                  </button>
                </span>
              </div>
            )}

            {hasSearched && !error && (
              <div className="results-section">
                {loading ? (
                  <div className="loading"><div className="spinner"></div><p>Finding the best prices...</p></div>
                ) : allProducts.length > 0 ? (
                  <div className="products-grid">
                    <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
                      <h3 className="text-sm text-[#8a8a8f]">{allProducts.length} products found</h3>
                      <div className="flex items-center gap-2 text-sm text-[#8a8a8f] lg:text-[13px]">
                        <label htmlFor="sort-select">Sort by:</label>
                        <select id="sort-select" value={sortBy} onChange={(e) => setSortBy(e.target.value)} className="rounded-[10px] border border-white/[0.08] bg-[#141416] px-3 py-1.5 text-base text-[#f4f4f5] transition focus:border-white/[0.14] focus:outline-none min-h-11 desktop:min-h-0 desktop:text-[13px]">
                          <option value="price-asc">Price: Low to High</option>
                          <option value="price-desc">Price: High to Low</option>
                          <option value="brand-asc">Brand (A-Z)</option>
                        </select>
                      </div>
                    </div>
                    <div className="product-grid">
                      {sortProducts(allProducts).map((product) => (
                        <ProductCard
                          key={product.id}
                          product={product}
                          isFav={isFavorite(product.id)}
                          onToggleFavorite={() => toggleFavorite(product)}
                          onCompare={() => selectProduct(product.id)}
                        />
                      ))}
                    </div>
                  </div>
                ) : results.length > 0 && sneakerInfo ? (
                  <div>
                    <div className="mb-6 flex flex-col gap-5 sm:mb-[30px] sm:flex-row sm:gap-6 md:gap-[30px]">
                      {sneakerInfo.image && <div className="aspect-[4/3] w-full shrink-0 self-start overflow-hidden rounded-2xl bg-white sm:aspect-square sm:w-60 md:w-[350px]"><img src={sneakerInfo.image} alt={sneakerInfo.name} loading="lazy" className="h-full w-full object-contain" /></div>}
                      <div className="min-w-0 flex-1">
                        <div className="sneaker-badges">
                          <span className="brand-tag">{sneakerInfo.brand}</span>
                          {sneakerInfo.category && <span className="category-tag">{sneakerInfo.category}</span>}
                          {sneakerInfo.condition === 'pre-owned' && <span className="preowned-tag">Pre-Owned</span>}
                          {sneakerInfo.discount_percent > 0 && <span className="discount-tag">-{sneakerInfo.discount_percent}% OFF</span>}
                        </div>
                        <h2 className="mb-2.5 text-product font-bold break-words">{sneakerInfo.name}</h2>
                        {sneakerInfo.colorway && <p className="colorway">{sneakerInfo.colorway}</p>}
                        {sneakerInfo.sku && <p className="sku">SKU: {sneakerInfo.sku}</p>}
                        <div className="price-summary">
                          <div className="lowest-price"><span className="label">Lowest Price</span><span className="value">${results[0].price}</span></div>
                          {sneakerInfo.retail_price && <div className="retail-price"><span className="label">Retail</span><span className="value">${sneakerInfo.retail_price}</span></div>}
                          {sneakerInfo.savings > 0 && <div className="savings-badge">Save ${sneakerInfo.savings}</div>}
                        </div>
                        <div className="mt-6 grid grid-cols-2 gap-3 sm:flex">
                          {(() => {
                            const saved = isFavorite(sneakerInfo.id)
                            return (
                              <button type="button" onClick={() => toggleFavorite(sneakerInfo)} className={`inline-flex min-h-11 items-center justify-center gap-2 whitespace-nowrap rounded-lg border px-3 py-2.5 sm:px-4 desktop:min-h-0 text-sm font-medium transition ${saved ? 'border-orange-500 bg-orange-500 text-[#2a1500]' : 'border-orange-500/50 bg-[#121212] text-white hover:border-orange-500 hover:bg-[#1c1c1c]'}`}>
                                <svg viewBox="0 0 24 24" className={`h-[18px] w-[18px] ${saved ? 'text-[#2a1500]' : 'text-orange-500'}`} fill={saved ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                  <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 1 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z" />
                                </svg>
                                {saved ? 'Saved' : 'Save'}
                              </button>
                            )
                          })()}
                          {(() => {
                            const alertOn = priceAlerts.some(a => a.id === sneakerInfo.id)
                            return (
                              <button type="button" onClick={() => { const currentLowest = results[0].price; const raw = prompt('Enter target price for alert:', Math.floor(currentLowest * 0.9)); if (raw === null) return; const target = Number(raw); if (!Number.isFinite(target) || target <= 0 || target >= currentLowest) { window.alert(`Set a target below the current price ($${currentLowest}). You'll be emailed when it drops below your target.`); return; } addPriceAlert(sneakerInfo, target) }} className={`inline-flex min-h-11 items-center justify-center gap-2 whitespace-nowrap rounded-lg border px-3 py-2.5 sm:px-4 desktop:min-h-0 text-sm font-medium transition ${alertOn ? 'border-orange-500 bg-orange-500 text-[#2a1500]' : 'border-orange-500/50 bg-[#121212] text-white hover:border-orange-500 hover:bg-[#1c1c1c]'}`}>
                                <svg viewBox="0 0 24 24" className={`h-[18px] w-[18px] ${alertOn ? 'text-[#2a1500]' : 'text-orange-500'}`} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                  <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
                                  <path d="M13.73 21a2 2 0 0 1-3.46 0" />
                                </svg>
                                {alertOn ? 'Alert on' : 'Price Alert'}
                              </button>
                            )
                          })()}
                        </div>
                      </div>
                    </div>
                    <div className="results-list p-3 sm:p-5">
                      <h3 className="results-title">{results.length} stores compared</h3>
                      {results.map((item, idx) => (
                        <div key={idx} className={`result-card grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 p-4 pt-5 sm:flex sm:justify-between sm:p-5 ${idx === 0 ? 'best-deal' : ''}`}>
                          {idx === 0 && <div className="best-label text-xs lg:text-[0.7rem]">BEST PRICE</div>}
                          <div className="store-name break-words sm:min-w-[120px]">{item.store}</div>
                          <div className="price-info row-span-2 text-right sm:text-center"><span className="price">${item.price}</span><span className="shipping text-sm lg:text-[0.8rem]">{item.shipping} shipping</span></div>
                          <div className="condition">{item.condition}</div>
                          <a href={item.url || '#'} target="_blank" rel="noopener noreferrer" className="view-btn col-span-2 mt-2 text-center sm:mt-0">View Deal</a>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : (
                  (() => {
                    const { items: similar, fallback } = computeSimilarShoes(searchQuery, catalog, hotDeals)
                    return (
                      <>
                        <div className="no-results">
                          <p>Sorry — we don't have "{searchQuery}" yet.</p>
                          <p className="hint">Try a different name, or browse by brand and category above.</p>
                        </div>
                        {similar.length > 0 && (
                          <div className="mt-2">
                            <h3 className="mb-5 text-sm text-[#8a8a8f]">{fallback ? 'You might like' : 'Similar shoes you might like'}</h3>
                            <div className="product-grid">
                              {similar.map((product) => (
                                <ProductCard
                                  key={product.id}
                                  product={product}
                                  isFav={isFavorite(product.id)}
                                  onToggleFavorite={() => toggleFavorite(product)}
                                  onCompare={() => selectProduct(product.id)}
                                />
                              ))}
                            </div>
                          </div>
                        )}
                      </>
                    )
                  })()
                )}
              </div>
            )}

            {!hasSearched && (
              <div className="homepage">
                <section className="mb-12">
                  <div className="mb-6">
                    <p className="text-xs font-medium uppercase tracking-[0.12em] text-orange-500">Limited time</p>
                    <h2 className="mt-1 text-section font-medium text-[#f4f4f5]">Hot deals</h2>
                    <p className="mt-0.5 text-sm text-[#8a8a8f]">Biggest discounts right now</p>
                  </div>
                  {dealsLoading ? (
                    <div className="deals-loading"><div className="spinner"></div><p>Loading deals...</p></div>
                  ) : hotDeals.length > 0 ? (
                    <div className="product-grid">
                      {hotDeals.map((deal) => (
                        <ProductCard
                          key={deal.id}
                          product={deal}
                          isFav={isFavorite(deal.id)}
                          onToggleFavorite={() => toggleFavorite(deal)}
                          onCompare={() => selectProduct(deal.id)}
                        />
                      ))}
                    </div>
                  ) : (
                    <p className="no-deals">No deals available at the moment.</p>
                  )}
                </section>

                {/* Shop by Category */}
                <section className="mb-12">
                  <h2 className="mb-5 text-section font-medium text-[#f4f4f5]">Shop by Category</h2>
                  <div className="grid grid-cols-2 gap-3 sm:gap-4 md:grid-cols-3 lg:grid-cols-4">
                    {CATEGORY_IMAGES.map((cat) => (
                      <button key={cat.name} type="button" onClick={() => browseByCategory(cat.name)} className="relative aspect-[4/3] cursor-pointer overflow-hidden rounded-[14px] border border-white/[0.08] transition hover:border-white/[0.14]">
                        <img src={cat.image} alt={cat.name} loading="lazy" className="absolute inset-0 h-full w-full object-cover" />
                        <div className="absolute inset-0 bg-gradient-to-t from-black/70 via-black/10 to-transparent" />
                        <span className="absolute bottom-3 left-3 text-[15px] font-medium text-white">{cat.name}</span>
                      </button>
                    ))}
                  </div>
                </section>

                {/* Popular Brands */}
                <section className="mb-12">
                  <h2 className="mb-5 text-section font-medium text-[#f4f4f5]">Popular Brands</h2>
                  <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 sm:gap-4 xl:grid-cols-8">
                    {BRAND_LOGOS.map((brand) => (
                      <button key={brand.name} type="button" onClick={() => browseByBrand(brand.name)} className="flex cursor-pointer flex-col items-center gap-2 rounded-[12px] border border-white/[0.08] bg-[#141416] p-3 transition hover:border-white/[0.14]">
                        <div className="flex h-12 w-full items-center justify-center rounded-[8px] bg-[#f4f4f4]">
                          <img src={brand.logo} alt={brand.name} loading="lazy" className="max-h-[30px] max-w-[72%] object-contain" />
                        </div>
                        <span className="text-sm text-[#8a8a8f] lg:text-[13px]">{brand.name}</span>
                      </button>
                    ))}
                  </div>
                </section>

                {/* How it works */}
                <section className="mb-12">
                  <h2 className="mb-5 text-section font-medium text-[#f4f4f5]">How it works</h2>
                  <div className="mx-auto grid max-w-3xl gap-8 sm:grid-cols-3">
                    <div className="flex flex-col items-center gap-3 text-center">
                      <div className="flex h-[46px] w-[46px] items-center justify-center rounded-[12px] bg-[rgba(249,115,22,0.12)] text-orange-500">
                        <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8" /><path d="m21 21-4.35-4.35" /></svg>
                      </div>
                      <div>
                        <h3 className="text-sm font-medium text-[#eaeaec]">Search</h3>
                        <p className="mt-0.5 text-sm text-[#8a8a8f] lg:text-xs">Search or browse sneakers</p>
                      </div>
                    </div>
                    <div className="flex flex-col items-center gap-3 text-center">
                      <div className="flex h-[46px] w-[46px] items-center justify-center rounded-[12px] bg-[rgba(249,115,22,0.12)] text-orange-500">
                        <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M8 3 4 7l4 4" /><path d="M4 7h16" /><path d="m16 21 4-4-4-4" /><path d="M20 17H4" /></svg>
                      </div>
                      <div>
                        <h3 className="text-sm font-medium text-[#eaeaec]">Compare</h3>
                        <p className="mt-0.5 text-sm text-[#8a8a8f] lg:text-xs">Compare prices from 10+ stores</p>
                      </div>
                    </div>
                    <div className="flex flex-col items-center gap-3 text-center">
                      <div className="flex h-[46px] w-[46px] items-center justify-center rounded-[12px] bg-[rgba(249,115,22,0.12)] text-orange-500">
                        <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4z" /><path d="M3 6h18" /><path d="M16 10a4 4 0 0 1-8 0" /></svg>
                      </div>
                      <div>
                        <h3 className="text-sm font-medium text-[#eaeaec]">Buy</h3>
                        <p className="mt-0.5 text-sm text-[#8a8a8f] lg:text-xs">Click to buy at the lowest price</p>
                      </div>
                    </div>
                  </div>
                </section>
              </div>
            )}
          </>
        )}
      </main>

      <footer className="edge-x border-t border-white/[0.07] pb-[calc(2rem+env(safe-area-inset-bottom))] pt-8 text-center [--edge:1.5rem] sm:[--edge:2.5rem] lg:[--edge:4rem]">
        <p className="text-sm text-[#8a8a8f]">Comparing prices across StockX, GOAT, eBay, Flight Club, Soccer.com and more</p>
        <p className="mt-2 text-sm text-[#6a6a6f] lg:text-xs">© 2026 SneakersForLess. Not affiliated with any retailer.</p>
      </footer>
    </div>
  )
}

export default App