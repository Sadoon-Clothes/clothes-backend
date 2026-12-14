import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, test } from 'node:test'

const backendDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const seedCatalog = resolve(backendDirectory, '../../clothes-data/storeData.json')
const password = 'test-password-for-store-admin'
let testDirectory
let baseUrl
let serverProcess
let stderr = ''

async function unusedPort() {
  const listener = createServer()
  await new Promise((resolveListen) => listener.listen(0, '127.0.0.1', resolveListen))
  const { port } = listener.address()
  await new Promise((resolveClose) => listener.close(resolveClose))
  return port
}

async function waitForServer() {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (serverProcess.exitCode !== null) {
      throw new Error(`API process exited early: ${stderr}`)
    }
    try {
      const response = await fetch(`${baseUrl}/health`)
      if (response.ok) return
    } catch {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 100))
    }
  }
  throw new Error(`API did not start: ${stderr}`)
}

before(async () => {
  testDirectory = await mkdtemp(join(tmpdir(), 'sadoon-store-api-'))
  const catalogPath = join(testDirectory, 'storeData.json')
  await copyFile(seedCatalog, catalogPath)
  const port = await unusedPort()
  baseUrl = `http://127.0.0.1:${port}/api`

  const environment = {
    ...process.env,
    PORT: String(port),
    ADMIN_PASSWORD: password,
    STORE_DATA_FILE: catalogPath,
    PRIVATE_REVIEW_DATA_FILE: join(testDirectory, 'privateReviews.json'),
    CORS_ORIGINS: 'http://localhost:5173',
    GITHUB_TOKEN: '',
  }
  serverProcess = spawn(process.execPath, ['lib/server.js'], {
    cwd: backendDirectory,
    env: environment,
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  serverProcess.stderr.on('data', (chunk) => {
    stderr += chunk.toString()
  })
  await waitForServer()
})

after(async () => {
  if (serverProcess && serverProcess.exitCode === null) {
    serverProcess.kill()
    await once(serverProcess, 'exit')
  }
  if (testDirectory) await rm(testDirectory, { recursive: true, force: true })
})

test('protects catalog changes and publishes reviews without exposing email', async () => {
  const vercelHealth = await fetch(`${baseUrl}/index?route=health`)
  assert.equal(vercelHealth.status, 200)
  assert.deepEqual(await vercelHealth.json(), {
    ok: true,
    adminConfigured: true,
    githubWriteEnabled: false,
  })

  const unauthorized = await fetch(`${baseUrl}/admin/session`)
  assert.equal(unauthorized.status, 401)

  const authorization = { Authorization: `Bearer ${password}` }
  const session = await fetch(`${baseUrl}/admin/session`, { headers: authorization })
  assert.equal(session.status, 200)

  const unauthorizedImageUpload = await fetch(`${baseUrl}/images`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/webp' },
    body: Buffer.from('not-an-image'),
  })
  assert.equal(unauthorizedImageUpload.status, 401)

  const imageUploadWithoutToken = await fetch(`${baseUrl}/images`, {
    method: 'POST',
    headers: { ...authorization, 'Content-Type': 'image/webp' },
    body: Buffer.from('not-an-image'),
  })
  assert.equal(imageUploadWithoutToken.status, 503)

  const currentCatalog = await fetch(`${baseUrl}/store`).then((response) => response.json())
  const update = await fetch(`${baseUrl}/store`, {
    method: 'PUT',
    headers: { ...authorization, 'Content-Type': 'application/json' },
    body: JSON.stringify(currentCatalog),
  })
  assert.equal(update.status, 200)

  const reviewResponse = await fetch(`${baseUrl}/reviews`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      productId: 1,
      name: 'API Test',
      email: 'test@example.com',
      rating: 5,
      title: 'API test review',
      comment: 'Temporary integration test review',
    }),
  })
  assert.equal(reviewResponse.status, 201)
  const result = await reviewResponse.json()
  assert.equal(Object.hasOwn(result.review, 'email'), false)

  const updatedCatalog = JSON.parse(await readFile(join(testDirectory, 'storeData.json'), 'utf8'))
  const savedReview = updatedCatalog.reviews.find((review) => review.id === result.review.id)
  assert.ok(savedReview)
  assert.equal(Object.hasOwn(savedReview, 'email'), false)

  const privateReviews = JSON.parse(await readFile(join(testDirectory, 'privateReviews.json'), 'utf8'))
  assert.ok(privateReviews.some((review) => review.reviewId === result.review.id && review.email === 'test@example.com'))
})
