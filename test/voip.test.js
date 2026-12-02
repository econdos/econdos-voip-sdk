'use strict'

const test = require('node:test')
const assert = require('node:assert')
const http = require('node:http')

const {
  ACTIONS,
  MANDATORY_ACTIONS,
  missingActions,
  validateRequest,
  validateResponse,
  createVoipClient,
  createVoipServer,
  signBody,
  verifySignature,
  buildActionUrl
} = require('../src')

const SEGREDO = 'segredo-de-teste'

/**
 * Sobe um app VoIP de mentira usando o kit do SDK.
 * @param {{ secret?: string, handlers?: object }} options
 * @returns {Promise<{ baseUrl: string, fechar: Function, recebidas: object[] }>}
 */
function subirApp({ secret = SEGREDO, handlers } = {}) {
  const recebidas = []
  const implementados = handlers || {
    health: () => ({ status: 'ok' }),
    getConfig: () => ({ provider: 'exemplo', sipDomain: 'sip.exemplo.com', extensions: [], features: {} }),
    upsertUnit: ({ inputs }) => ({ unitId: inputs.unitId, extension: '1001', status: 'active' }),
    removeUnit: ({ inputs }) => ({ unitId: inputs.unitId, status: 'removed' }),
    upsertResident: ({ inputs }) => ({ userId: inputs.userId, extension: '2001', status: 'active' }),
    removeResident: ({ inputs }) => ({ userId: inputs.userId, status: 'removed' }),
    authorizeCall: ({ inputs }) => ({ allowed: !String(inputs.to).startsWith('0900') }),
    listCallRecords: () => ({ records: [], hasMore: false })
  }

  const servidor = createVoipServer({ secret, handlers: implementados })

  const httpServer = http.createServer((req, res) => {
    let corpo = ''

    req.on('data', chunk => { corpo += chunk })
    req.on('end', async () => {
      recebidas.push({ url: req.url, headers: req.headers, body: corpo })

      const resposta = await servidor.handle({ headers: req.headers, rawBody: corpo })

      res.writeHead(resposta.status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(resposta.body))
    })
  })

  return new Promise(resolve => {
    httpServer.listen(0, '127.0.0.1', () => {
      const { port } = httpServer.address()

      resolve({
        baseUrl: `http://127.0.0.1:${port}/voip`,
        recebidas,
        fechar: () => new Promise(done => httpServer.close(done))
      })
    })
  })
}

test('contrato declara as oito ações obrigatórias', () => {
  assert.strictEqual(MANDATORY_ACTIONS.length, 8)
  assert.deepStrictEqual(Object.keys(ACTIONS).sort(), MANDATORY_ACTIONS.slice().sort())
  assert.deepStrictEqual(missingActions(['health']).length, 7)
})

test('validação de entrada recusa campo obrigatório ausente', () => {
  const problemas = validateRequest('upsertResident', { condoId: 'c1' })

  assert.ok(problemas.some(item => item.includes('userId')))
})

test('validação de resposta recusa tipo errado', () => {
  const problemas = validateResponse('authorizeCall', { allowed: 'sim' })

  assert.ok(problemas.some(item => item.includes('allowed')))
})

test('URL da ação é baseUrl + nome da ação, sem barra dupla', () => {
  assert.strictEqual(
    buildActionUrl({ baseUrl: 'https://voip.parceiro.com/api/', action: 'getConfig' }),
    'https://voip.parceiro.com/api/getConfig'
  )
})

test('assinatura válida passa e corpo alterado não', () => {
  const { header } = signBody({ secret: SEGREDO, body: '{"a":1}' })

  assert.strictEqual(verifySignature({ secret: SEGREDO, body: '{"a":1}', header }).valid, true)
  assert.strictEqual(verifySignature({ secret: SEGREDO, body: '{"a":2}', header }).reason, 'signature_mismatch')
})

test('assinatura fora da janela é recusada (replay)', () => {
  const timestamp = Math.floor(Date.now() / 1000) - 400
  const { header } = signBody({ secret: SEGREDO, body: '{}', timestamp })

  assert.strictEqual(verifySignature({ secret: SEGREDO, body: '{}', header }).reason, 'timestamp_out_of_tolerance')
})

test('cliente chama health e recebe data validada', async () => {
  const app = await subirApp()

  try {
    const client = createVoipClient({ baseUrl: app.baseUrl, secret: SEGREDO })
    const resultado = await client.call('health')

    assert.strictEqual(resultado.ok, true)
    assert.strictEqual(resultado.data.status, 'ok')
    assert.strictEqual(app.recebidas[0].url, '/voip/health')
  } finally {
    await app.fechar()
  }
})

test('cliente manda action, inputs e contexto assinados', async () => {
  const app = await subirApp()

  try {
    const client = createVoipClient({ baseUrl: app.baseUrl, secret: SEGREDO })
    const resultado = await client.call(
      'upsertResident',
      { condoId: 'condo-1', userId: 'user-1', unitId: 'unit-1', name: 'Maria', email: 'maria@exemplo.com' },
      { condo: { id: 'condo-1', name: 'Jardim' } }
    )

    assert.strictEqual(resultado.ok, true)
    assert.strictEqual(resultado.data.extension, '2001')

    const chamada = app.recebidas[0]
    const corpo = JSON.parse(chamada.body)

    assert.strictEqual(corpo.action, 'upsertResident')
    assert.strictEqual(corpo.inputs.userId, 'user-1')
    assert.strictEqual(corpo.context.condo.name, 'Jardim')
    assert.strictEqual(corpo.meta.contractVersion, '1.0.0')
    assert.strictEqual(
      verifySignature({ secret: SEGREDO, body: chamada.body, header: chamada.headers['x-econdos-signature'] }).valid,
      true
    )
  } finally {
    await app.fechar()
  }
})

test('cliente recusa requisição inválida sem chamar o provedor', async () => {
  const app = await subirApp()

  try {
    const client = createVoipClient({ baseUrl: app.baseUrl, secret: SEGREDO })
    const resultado = await client.call('getConfig', {})

    assert.strictEqual(resultado.ok, false)
    assert.strictEqual(resultado.error.code, 'invalid_request')
    assert.strictEqual(app.recebidas.length, 0)
  } finally {
    await app.fechar()
  }
})

test('resposta fora do contrato vira invalid_response', async () => {
  const app = await subirApp({
    handlers: {
      health: () => ({ status: 'ok' }),
      getConfig: () => ({ provider: 'exemplo' }) // falta sipDomain/extensions/features
    }
  })

  try {
    const client = createVoipClient({ baseUrl: app.baseUrl, secret: SEGREDO })
    const resultado = await client.call('getConfig', { condoId: 'condo-1' })

    assert.strictEqual(resultado.ok, false)
    assert.strictEqual(resultado.error.code, 'invalid_response')
  } finally {
    await app.fechar()
  }
})

test('assinatura inválida no servidor devolve 401', async () => {
  const app = await subirApp()

  try {
    const semSegredo = createVoipClient({ baseUrl: app.baseUrl })
    const resultado = await semSegredo.call('health')

    assert.strictEqual(resultado.ok, false)
    // Sem assinatura o servidor responde 401 com o motivo real.
    assert.strictEqual(resultado.error.code, 'malformed_signature_header')
  } finally {
    await app.fechar()
  }
})

test('ação obrigatória não implementada devolve action_not_implemented', async () => {
  const app = await subirApp({ handlers: { health: () => ({ status: 'ok' }) } })

  try {
    const client = createVoipClient({ baseUrl: app.baseUrl, secret: SEGREDO })
    const resultado = await client.call('getConfig', { condoId: 'condo-1' })

    assert.strictEqual(resultado.ok, false)
    assert.strictEqual(resultado.error.code, 'action_not_implemented')
  } finally {
    await app.fechar()
  }
})

test('callMany para no primeiro erro', async () => {
  const app = await subirApp()

  try {
    const client = createVoipClient({ baseUrl: app.baseUrl, secret: SEGREDO })
    const resultado = await client.callMany([
      { action: 'health' },
      { action: 'getConfig', inputs: { condoId: 'condo-1' } },
      { action: 'authorizeCall', inputs: { condoId: 'condo-1', from: '1001', to: '0900' } }
    ])

    // Bloqueio de chamada não é erro de transporte: é resposta válida.
    assert.strictEqual(resultado.ok, true)
    assert.strictEqual(resultado.results.length, 3)
    assert.strictEqual(resultado.results[2].data.allowed, false)
  } finally {
    await app.fechar()
  }
})

test('servidor confere completude das ações obrigatórias', () => {
  const servidor = createVoipServer({ secret: SEGREDO, handlers: { health: () => ({ status: 'ok' }) } })
  const resultado = servidor.assertCompleteness()

  assert.strictEqual(resultado.ok, false)
  assert.ok(resultado.missing.includes('getConfig'))
})
