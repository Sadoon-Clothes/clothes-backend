import { handleRequest } from '../lib/server.js'

export default function handler(request, response) {
  return handleRequest(request, response).catch((error) => {
    console.error('API request failed:', error)
    if (response.headersSent) {
      response.destroy(error)
      return
    }
    response.writeHead(error.status || 500, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    })
    response.end(JSON.stringify({ error: error.status ? error.message : 'internal_server_error' }))
  })
}
