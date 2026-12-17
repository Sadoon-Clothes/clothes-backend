import { createServer } from 'node:http'
import { createHash, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const backendDirectory = dirname(dirname(fileURLToPath(import.meta.url)))
const port = Number(process.env.PORT || 3001)
const adminPassword = process.env.ADMIN_PASSWORD
const storeFile = resolve(backendDirectory, process.env.STORE_DATA_FILE || '../../clothes-data/storeData.json')
const privateReviewFile = resolve(
  backendDirectory,
  process.env.PRIVATE_REVIEW_DATA_FILE || (process.env.VERCEL ? '/tmp/privateReviews.json' : './data/privateReviews.json'),
)
const analyticsFile = resolve(backendDirectory, process.env.ANALYTICS_DATA_FILE || './data/analytics.json')
const githubToken = process.env.GITHUB_TOKEN
const githubRepository = process.env.GITHUB_REPOSITORY || 'Sadoon-Clothes/Sadoon-Data-Content'
const githubBranch = process.env.GITHUB_BRANCH || 'main'
const publicApiBaseUrl = (
  process.env.PUBLIC_API_BASE_URL || 'https://clothes-backend-three.vercel.app/api'
).replace(/\/+$/, '')
const githubFilePath = process.env.GITHUB_FILE_PATH || 'storeData.json'
const allowedOrigins = new Set(
  (process.env.CORS_ORIGINS || (process.env.VERCEL ? '*' : ''))
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
)
const reviewLimitWindowMs = 10 * 60 * 1000
const reviewLimitCount = 5
const maxUploadedImageBytes = 3 * 1024 * 1024
const reviewRequests = new Map()

let writeQueue = Promise.resolve()

function isAdminConfigured() {
  return Boolean(adminPassword && adminPassword.length >= 16 && adminPassword !== 'replace-with-a-long-random-password')
}

function sendJson(response, status, value) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  response.end(JSON.stringify(value))
}

function isAllowedOrigin(origin) {
  if (!origin || allowedOrigins.has('*') || allowedOrigins.has(origin)) return true
  if (process.env.NODE_ENV === 'production') return false

  try {
    const { hostname, protocol } = new URL(origin)
    return protocol === 'http:' && ['localhost', '127.0.0.1'].includes(hostname)
  } catch {
    return false
  }
}

function applyCors(request, response) {
  const origin = request.headers.origin
  if (!isAllowedOrigin(origin)) return false
  if (origin) {
    response.setHeader('Access-Control-Allow-Origin', allowedOrigins.has('*') ? '*' : origin)
    response.setHeader('Vary', 'Origin')
  }
  response.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS')
  response.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  return true
}

async function readJsonBody(request) {
  const chunks = []
  let size = 0

  for await (const chunk of request) {
    size += chunk.length
    if (size > 1024 * 1024) {
      const error = new Error('request_body_too_large')
      error.status = 413
      throw error
    }
    chunks.push(chunk)
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    const error = new Error('invalid_json')
    error.status = 400
    throw error
  }
}

async function readBinaryBody(request, maxBytes) {
  const chunks = []
  let size = 0

  for await (const chunk of request) {
    size += chunk.length
    if (size > maxBytes) {
      const error = new Error('image_too_large')
      error.status = 413
      throw error
    }
    chunks.push(chunk)
  }

  return Buffer.concat(chunks)
}

async function readJsonFile(path) {
  return JSON.parse(await readFile(path, 'utf8'))
}

function githubRepositoryParts() {
  const parts = githubRepository.split('/')
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error('GITHUB_REPOSITORY must use the owner/repository format.')
  }
  return { owner: parts[0], repository: parts[1] }
}

function githubContentsApiUrl(path) {
  const { owner, repository } = githubRepositoryParts()
  const encodedPath = path.split('/').map(encodeURIComponent).join('/')
  return `https://api.github.com/repos/${owner}/${repository}/contents/${encodedPath}`
}

function publicImageUrl(filename) {
  return `${publicApiBaseUrl}/index?route=image&filename=${encodeURIComponent(filename)}`
}

function rewritePrivateImageUrl(value) {
  if (typeof value !== 'string') return value
  const rawPrefix = `https://raw.githubusercontent.com/${githubRepository}/${encodeURIComponent(githubBranch)}/pics/`
  if (!value.startsWith(rawPrefix)) return value

  let filename
  try {
    filename = decodeURIComponent(value.slice(rawPrefix.length).split(/[?#]/, 1)[0])
  } catch {
    return value
  }
  return /^store-image-[0-9]+-[a-z0-9]+\.webp$/.test(filename)
    ? publicImageUrl(filename)
    : value
}

function rewriteCatalogImageUrls(value) {
  if (Array.isArray(value)) return value.map(rewriteCatalogImageUrls)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, rewriteCatalogImageUrls(entry)]),
    )
  }
  return rewritePrivateImageUrl(value)
}

function githubFileUrl() {
  return `${githubContentsApiUrl(githubFilePath)}?ref=${encodeURIComponent(githubBranch)}`
}

function githubRawFileUrl() {
  const { owner, repository } = githubRepositoryParts()
  const path = githubFilePath.split('/').map(encodeURIComponent).join('/')
  return `https://raw.githubusercontent.com/${owner}/${repository}/${encodeURIComponent(githubBranch)}/${path}`
}

function githubHeaders() {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${githubToken}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'sadoon-store-api',
  }
}

async function readCatalog() {
  if (!githubToken && !process.env.VERCEL) {
    return rewriteCatalogImageUrls(await readJsonFile(storeFile))
  }

  if (process.env.VERCEL && !githubToken) {
    const response = await fetch(githubRawFileUrl(), { cache: 'no-store' })
    if (!response.ok) {
      const error = new Error(`github_catalog_read_failed_${response.status}`)
      error.status = 502
      throw error
    }
    return rewriteCatalogImageUrls(await response.json())
  }

  const response = await fetch(githubFileUrl(), { headers: githubHeaders() })
  if (!response.ok) {
    const error = new Error(`github_catalog_read_failed_${response.status}`)
    error.status = 502
    throw error
  }
  const file = await response.json()
  return rewriteCatalogImageUrls(
    JSON.parse(Buffer.from(file.content.replace(/\s/g, ''), 'base64').toString('utf8')),
  )
}

async function writeCatalog(catalog, message) {
  if (!githubToken) {
    if (process.env.VERCEL) {
      const error = new Error('github_write_token_not_configured')
      error.status = 503
      throw error
    }
    await writeJsonFile(storeFile, catalog)
    return
  }

  const fileResponse = await fetch(githubFileUrl(), { headers: githubHeaders() })
  if (!fileResponse.ok) {
    const error = new Error(`github_catalog_read_failed_${fileResponse.status}`)
    error.status = 502
    throw error
  }
  const currentFile = await fileResponse.json()
  const updateResponse = await fetch(githubContentsApiUrl(githubFilePath), {
    method: 'PUT',
    headers: { ...githubHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message,
      content: Buffer.from(`${JSON.stringify(catalog, null, 2)}\n`).toString('base64'),
      sha: currentFile.sha,
      branch: githubBranch,
    }),
  })
  if (!updateResponse.ok) {
    const error = new Error(`github_catalog_write_failed_${updateResponse.status}`)
    error.status = updateResponse.status === 409 ? 409 : 502
    throw error
  }
}

function emptyAnalytics() {
  return { visitors: [], productViews: {} }
}

async function readAnalytics() {
  if (!githubToken && !process.env.VERCEL) {
    try {
      const analytics = await readJsonFile(analyticsFile)
      return analytics && Array.isArray(analytics.visitors) && analytics.productViews
        ? analytics
        : emptyAnalytics()
    } catch (error) {
      if (error.code === 'ENOENT') return emptyAnalytics()
      throw error
    }
  }

  const path = process.env.ANALYTICS_FILE_PATH || 'analytics.json'
  const { owner, repository } = githubRepositoryParts()
  const encodedPath = path.split('/').map(encodeURIComponent).join('/')
  const response = await fetch(`https://api.github.com/repos/${owner}/${repository}/contents/${encodedPath}?ref=${encodeURIComponent(githubBranch)}`, {
    headers: githubHeaders(),
  })
  if (response.status === 404) return emptyAnalytics()
  if (!response.ok) {
    const error = new Error(`github_analytics_read_failed_${response.status}`)
    error.status = 502
    throw error
  }
  const file = await response.json()
  return JSON.parse(Buffer.from(file.content.replace(/\s/g, ''), 'base64').toString('utf8'))
}

async function writeAnalytics(analytics) {
  if (!githubToken) {
    if (process.env.VERCEL) {
      const error = new Error('github_write_token_not_configured')
      error.status = 503
      throw error
    }
    await writeJsonFile(analyticsFile, analytics)
    return
  }
  const path = process.env.ANALYTICS_FILE_PATH || 'analytics.json'
  const { owner, repository } = githubRepositoryParts()
  const encodedPath = path.split('/').map(encodeURIComponent).join('/')
  const url = `https://api.github.com/repos/${owner}/${repository}/contents/${encodedPath}`
  const currentResponse = await fetch(`${url}?ref=${encodeURIComponent(githubBranch)}`, { headers: githubHeaders() })
  let sha
  if (currentResponse.ok) sha = (await currentResponse.json()).sha
  else if (currentResponse.status !== 404) {
    const error = new Error(`github_analytics_read_failed_${currentResponse.status}`)
    error.status = 502
    throw error
  }
  const updateResponse = await fetch(url, {
    method: 'PUT',
    headers: { ...githubHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: 'Update store visit analytics',
      content: Buffer.from(`${JSON.stringify(analytics, null, 2)}\n`).toString('base64'),
      ...(sha ? { sha } : {}),
      branch: githubBranch,
    }),
  })
  if (!updateResponse.ok) {
    const error = new Error(`github_analytics_write_failed_${updateResponse.status}`)
    error.status = updateResponse.status === 409 ? 409 : 502
    throw error
  }
}

async function uploadImageToGithub(image) {
  const filename = `store-image-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.webp`
  const repositoryPath = `pics/${filename}`
  const response = await fetch(githubContentsApiUrl(repositoryPath), {
    method: 'PUT',
    headers: { ...githubHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: `Upload store image ${filename}`,
      content: image.toString('base64'),
      branch: githubBranch,
    }),
  })
  if (!response.ok) {
    const error = new Error(`github_image_upload_failed_${response.status}`)
    error.status = response.status === 409 ? 409 : 502
    throw error
  }

  return {
    filename,
    url: publicImageUrl(filename),
  }
}

async function serveGithubImage(filename, response) {
  if (!/^store-image-[0-9]+-[a-z0-9]+\.webp$/.test(filename) || !githubToken) {
    sendJson(response, 404, { error: 'image_not_found' })
    return
  }

  const imageUrl = `${githubContentsApiUrl(`pics/${filename}`)}?ref=${encodeURIComponent(githubBranch)}`
  const upstream = await fetch(imageUrl, {
    headers: { ...githubHeaders(), Accept: 'application/vnd.github.raw+json' },
  })
  if (upstream.status === 404) {
    sendJson(response, 404, { error: 'image_not_found' })
    return
  }
  if (!upstream.ok) {
    const error = new Error(`github_image_read_failed_${upstream.status}`)
    error.status = 502
    throw error
  }

  const image = Buffer.from(await upstream.arrayBuffer())
  if (image.length < 12 || image.length > maxUploadedImageBytes ||
      image.toString('ascii', 0, 4) !== 'RIFF' || image.toString('ascii', 8, 12) !== 'WEBP') {
    const error = new Error('github_image_invalid')
    error.status = 502
    throw error
  }

  response.writeHead(200, {
    'Content-Type': 'image/webp',
    'Cache-Control': 'public, max-age=31536000, immutable',
    'X-Content-Type-Options': 'nosniff',
  })
  response.end(image)
}

async function writeJsonFile(path, value) {
  await mkdir(dirname(path), { recursive: true })
  const temporaryPath = `${path}.${process.pid}.tmp`
  await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await rename(temporaryPath, path)
}

function serializeWrite(operation) {
  const result = writeQueue.then(operation)
  writeQueue = result.then(() => undefined, () => undefined)
  return result
}

function isValidCatalog(catalog) {
  const collections = ['banners', 'categories', 'subcategories', 'brands', 'products', 'offers', 'reviews']
  return catalog !== null
    && typeof catalog === 'object'
    && catalog.store !== null
    && typeof catalog.store === 'object'
    && collections.every((key) => Array.isArray(catalog[key]))
    && catalog.reviews.every((review) => review && typeof review === 'object' && !Object.hasOwn(review, 'email'))
}

function hasAdminAccess(request) {
  if (!isAdminConfigured()) return false
  const authorization = request.headers.authorization || ''
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : ''
  const actual = Buffer.from(token)
  const expected = Buffer.from(adminPassword || '')
  return expected.length > 0 && actual.length === expected.length && timingSafeEqual(actual, expected)
}

function checkReviewRateLimit(request) {
  const ip = request.socket.remoteAddress || 'unknown'
  const now = Date.now()
  const entry = reviewRequests.get(ip)
  if (!entry || now - entry.startedAt >= reviewLimitWindowMs) {
    reviewRequests.set(ip, { startedAt: now, count: 1 })
    return true
  }
  if (entry.count >= reviewLimitCount) return false
  entry.count += 1
  return true
}

function validateReviewInput(input) {
  if (!input || typeof input !== 'object') return false
  const validEmail = typeof input.email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email.trim())
  return validEmail
    && typeof input.name === 'string' && input.name.trim().length > 0 && input.name.trim().length <= 80
    && Number.isInteger(input.productId)
    && Number.isInteger(input.rating) && input.rating >= 1 && input.rating <= 5
    && typeof input.title === 'string' && input.title.trim().length > 0 && input.title.trim().length <= 120
    && typeof input.comment === 'string' && input.comment.trim().length >= 5 && input.comment.trim().length <= 2000
}

async function savePrivateReview(reviewId, email) {
  let entries = []
  try {
    entries = await readJsonFile(privateReviewFile)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  entries.push({ reviewId, email: email.trim().toLowerCase(), receivedAt: new Date().toISOString() })
  await writeJsonFile(privateReviewFile, entries)
}

async function handleRequest(request, response) {
  if (!applyCors(request, response)) {
    sendJson(response, 403, { error: 'origin_not_allowed' })
    return
  }
  if (request.method === 'OPTIONS') {
    response.writeHead(204)
    response.end()
    return
  }

  const url = new URL(request.url, 'http://localhost')
  const route = url.searchParams.get('route')
  const pathname = route ? `/api/${route}` : url.pathname
  if (request.method === 'GET' && pathname === '/api/health') {
    sendJson(response, 200, {
      ok: true,
      adminConfigured: isAdminConfigured(),
      githubWriteEnabled: Boolean(githubToken),
    })
    return
  }
  if (request.method === 'GET' && pathname === '/api/store') {
    sendJson(response, 200, await readCatalog())
    return
  }
  if (request.method === 'POST' && pathname === '/api/analytics/visit') {
    const input = await readJsonBody(request)
    if (!input || typeof input.visitorId !== 'string' || !/^[a-zA-Z0-9-]{16,80}$/.test(input.visitorId)
      || (input.productId != null && !/^\d{1,20}$/.test(String(input.productId)))) {
      sendJson(response, 400, { error: 'invalid_visit' })
      return
    }
    const productId = input.productId == null ? null : String(input.productId)
    await serializeWrite(async () => {
      const analytics = await readAnalytics()
      const visitorHash = createHash('sha256').update(input.visitorId).digest('hex')
      if (!analytics.visitors.includes(visitorHash)) analytics.visitors.push(visitorHash)
      if (productId !== null) analytics.productViews[productId] = (Number(analytics.productViews[productId]) || 0) + 1
      await writeAnalytics(analytics)
    })
    sendJson(response, 202, { ok: true })
    return
  }
  if (request.method === 'GET' && pathname === '/api/analytics') {
    if (!hasAdminAccess(request)) {
      sendJson(response, isAdminConfigured() ? 401 : 503, { error: isAdminConfigured() ? 'admin_password_invalid' : 'admin_password_not_configured' })
      return
    }
    const analytics = await readAnalytics()
    sendJson(response, 200, {
      visitors: analytics.visitors.length,
      productViews: analytics.productViews,
    })
    return
  }
  if (request.method === 'GET' && pathname === '/api/image') {
    await serveGithubImage(url.searchParams.get('filename') || '', response)
    return
  }
  if (request.method === 'GET' && pathname === '/api/admin/session') {
    if (!isAdminConfigured()) {
      sendJson(response, 503, { error: 'admin_password_not_configured' })
      return
    }
    if (!hasAdminAccess(request)) {
      sendJson(response, 401, { error: 'admin_password_invalid' })
      return
    }
    sendJson(response, 200, { ok: true })
    return
  }
  if (request.method === 'PUT' && pathname === '/api/store') {
    if (!isAdminConfigured()) {
      sendJson(response, 503, { error: 'admin_password_not_configured' })
      return
    }
    if (!hasAdminAccess(request)) {
      sendJson(response, 401, { error: 'admin_password_invalid' })
      return
    }
    const catalog = await readJsonBody(request)
    if (!isValidCatalog(catalog)) {
      sendJson(response, 400, { error: 'invalid_catalog' })
      return
    }
    await serializeWrite(() => writeCatalog(catalog, 'Update store catalog'))
    sendJson(response, 200, { ok: true })
    return
  }
  if (request.method === 'POST' && pathname === '/api/images') {
    if (!isAdminConfigured()) {
      sendJson(response, 503, { error: 'admin_password_not_configured' })
      return
    }
    if (!hasAdminAccess(request)) {
      sendJson(response, 401, { error: 'admin_password_invalid' })
      return
    }
    if (!githubToken) {
      sendJson(response, 503, { error: 'github_write_token_not_configured' })
      return
    }
    const contentType = (request.headers['content-type'] || '').split(';')[0].trim().toLowerCase()
    if (contentType !== 'image/webp') {
      sendJson(response, 415, { error: 'webp_image_required' })
      return
    }
    const image = await readBinaryBody(request, maxUploadedImageBytes)
    if (image.length < 12 || image.toString('ascii', 0, 4) !== 'RIFF' || image.toString('ascii', 8, 12) !== 'WEBP') {
      sendJson(response, 415, { error: 'invalid_webp_image' })
      return
    }
    const uploaded = await uploadImageToGithub(image)
    sendJson(response, 201, uploaded)
    return
  }
  if (request.method === 'POST' && pathname === '/api/reviews') {
    if (!checkReviewRateLimit(request)) {
      sendJson(response, 429, { error: 'review_rate_limit' })
      return
    }
    const input = await readJsonBody(request)
    if (!validateReviewInput(input)) {
      sendJson(response, 400, { error: 'invalid_review' })
      return
    }
    if (process.env.VERCEL && !githubToken) {
      sendJson(response, 503, { error: 'github_write_token_not_configured' })
      return
    }

    const result = await serializeWrite(async () => {
      const catalog = await readCatalog()
      const product = catalog.products.find((item) => item.id === input.productId)
      if (!product) {
        const error = new Error('product_not_found')
        error.status = 404
        throw error
      }

      const review = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        productId: input.productId,
        userName: input.name.trim(),
        rating: input.rating,
        title: input.title.trim(),
        comment: input.comment.trim(),
        date: new Date().toISOString().slice(0, 10),
      }
      const reviewCount = Number(product.reviewCount) || 0
      const currentRating = Number(product.rating) || 0
      product.reviewCount = reviewCount + 1
      product.rating = Number(((currentRating * reviewCount + review.rating) / product.reviewCount).toFixed(1))
      catalog.reviews.push(review)

      await savePrivateReview(review.id, input.email)
      await writeCatalog(catalog, `Add review for ${product.slug}`)
      return { review, product: { id: product.id, rating: product.rating, reviewCount: product.reviewCount } }
    })
    sendJson(response, 201, result)
    return
  }

  sendJson(response, 404, { error: 'not_found' })
}

export { handleRequest }

if (!process.env.VERCEL) {
  if (!isAdminConfigured()) {
    throw new Error('Set ADMIN_PASSWORD to a unique password with at least 16 characters in .env.')
  }

  const server = createServer((request, response) => {
    handleRequest(request, response).catch((error) => {
      console.error('API request failed:', error)
      if (!response.headersSent) {
        sendJson(response, error.status || 500, { error: error.status ? error.message : 'internal_server_error' })
      } else {
        response.destroy(error)
      }
    })
  })

  server.listen(port, () => {
    console.log(`Store API listening on http://localhost:${port}`)
    console.log(`Catalog file: ${storeFile}`)
  })
}
