'use strict'

const crypto = require('node:crypto')
const http = require('node:http')
const https = require('node:https')

const {
  CONTRACT_VERSION,
  ACTIONS,
  isKnownAction,
  validateRequest,
  validateResponse,
  contractError
} = require('./contract')

/** Janela de tolerância da assinatura, em segundos. */
const SIGNATURE_TOLERANCE_SECONDS = 300
/** Tempo máximo esperando o provedor. */
const DEFAULT_TIMEOUT_MS = 8000

/**
 * Assina o corpo no formato dos webhooks do eCondos: HMAC-SHA256 de
 * `{timestamp}.{corpo}`.
 * @param {{ secret: string, body: string, timestamp?: number }} params
 * @returns {{ header: string, timestamp: number }}
 */
function signBody({ secret, body, timestamp }) {
  const segundos = Number.isFinite(timestamp) ? Math.floor(timestamp) : Math.floor(Date.now() / 1000)
  const assinatura = crypto.createHmac('sha256', String(secret)).update(`${segundos}.${body}`).digest('hex')

  return { header: `t=${segundos},v1=${assinatura}`, timestamp: segundos }
}

/**
 * Verifica a assinatura recebida.
 *
 * Comparação em tempo constante e janela para os dois lados: timestamp velho é
 * replay, timestamp futuro é relógio adiantado tentando furar a janela.
 *
 * @param {{ secret: string, body: string, header: string, toleranceSeconds?: number, now?: number }} params
 * @returns {{ valid: boolean, reason?: string }}
 */
function verifySignature({ secret, body, header, toleranceSeconds = SIGNATURE_TOLERANCE_SECONDS, now }) {
  const partes = {}

  for (const pedaco of String(header || '').split(',')) {
    const separador = pedaco.indexOf('=')

    if (separador <= 0) {
      return { valid: false, reason: 'malformed_signature_header' }
    }

    partes[pedaco.slice(0, separador).trim()] = pedaco.slice(separador + 1).trim()
  }

  const timestamp = Number(partes.t)

  if (!Number.isFinite(timestamp) || !partes.v1) {
    return { valid: false, reason: 'malformed_signature_header' }
  }

  const agora = Number.isFinite(now) ? Math.floor(now / 1000) : Math.floor(Date.now() / 1000)

  if (Math.abs(agora - timestamp) > toleranceSeconds) {
    return { valid: false, reason: 'timestamp_out_of_tolerance' }
  }

  const esperado = crypto.createHmac('sha256', String(secret)).update(`${timestamp}.${body}`).digest('hex')

  if (esperado.length !== partes.v1.length || !crypto.timingSafeEqual(Buffer.from(esperado), Buffer.from(partes.v1))) {
    return { valid: false, reason: 'signature_mismatch' }
  }

  return { valid: true }
}

/**
 * Monta a URL da ação: baseURL informado no cadastro + nome da ação.
 * @param {{ baseUrl: string, action: string }} params
 * @returns {string}
 */
function buildActionUrl({ baseUrl, action }) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '')

  if (!base) {
    throw contractError('base_url_required', 'baseUrl do app VoIP é obrigatório')
  }

  return `${base}/${action}`
}

/**
 * POST JSON simples, sem dependência externa.
 * @param {{ url: string, body: string, headers: Record<string, string>, timeoutMs: number }} params
 * @returns {Promise<{ status: number, body: string }>}
 */
function postJson({ url, body, headers, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const alvo = new URL(url)
    const transporte = alvo.protocol === 'https:' ? https : http

    const req = transporte.request(
      {
        protocol: alvo.protocol,
        hostname: alvo.hostname,
        port: alvo.port || (alvo.protocol === 'https:' ? 443 : 80),
        path: `${alvo.pathname}${alvo.search}`,
        method: 'POST',
        headers: { ...headers, 'Content-Length': Buffer.byteLength(body) },
        timeout: timeoutMs
      },
      res => {
        let dados = ''

        res.setEncoding('utf8')
        res.on('data', chunk => { dados += chunk })
        res.on('end', () => resolve({ status: res.statusCode || 0, body: dados }))
      }
    )

    req.on('timeout', () => {
      req.destroy(contractError('provider_unavailable', 'provedor VoIP não respondeu no prazo'))
    })
    req.on('error', err => reject(err))
    req.write(body)
    req.end()
  })
}

/**
 * Cliente usado pelo eCondos para falar com o app VoIP.
 *
 * @param {{ baseUrl: string, secret?: string, timeoutMs?: number, fetchImpl?: Function }} options
 * @returns {{ call: Function, callMany: Function }}
 */
function createVoipClient({ baseUrl, secret, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl }) {
  /**
   * Executa uma ação no provedor.
   *
   * @param {string} action
   * @param {object} inputs
   * @param {object} [context]
   * @returns {Promise<{ ok: boolean, data?: object, error?: { code: string, message: string, requestId: string } }>}
   */
  async function call(action, inputs = {}, context = {}) {
    if (!isKnownAction(action)) {
      return { ok: false, error: { code: 'unknown_action', message: `ação desconhecida: ${action}`, requestId: null } }
    }

    const problemas = validateRequest(action, inputs)

    if (problemas.length) {
      return {
        ok: false,
        error: { code: 'invalid_request', message: problemas.join('; '), requestId: null }
      }
    }

    const requestId = crypto.randomUUID()
    const body = JSON.stringify({
      action,
      inputs,
      context,
      meta: {
        requestId,
        sentAt: new Date().toISOString(),
        contractVersion: CONTRACT_VERSION,
        sdk: '@econdos/econdos-voip-sdk'
      }
    })

    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': 'econdos-voip-sdk',
      'X-Econdos-Action': action,
      'X-Econdos-Request-Id': requestId
    }

    if (secret) {
      headers['X-Econdos-Signature'] = signBody({ secret, body }).header
    }

    let resposta

    try {
      const url = buildActionUrl({ baseUrl, action })

      if (fetchImpl) {
        const bruto = await fetchImpl({ url, body, headers })
        resposta = { status: bruto.status, body: bruto.body }
      } else {
        resposta = await postJson({ url, body, headers, timeoutMs })
      }
    } catch (error) {
      return {
        ok: false,
        error: {
          code: error.contract ? error.code : 'provider_unavailable',
          message: error.message || 'falha de transporte',
          requestId
        }
      }
    }

    if (resposta.status === 404) {
      return { ok: false, error: { code: 'action_not_implemented', message: `ação ${action} não implementada`, requestId } }
    }

    if (resposta.status >= 400) {
      // O provedor pode explicar o erro no envelope; usar o código dele é o que
      // permite distinguir "não implementado" de "falhou de verdade".
      let codigo = 'provider_error'
      let mensagem = `HTTP ${resposta.status}`

      try {
        const erro = JSON.parse(resposta.body)

        if (erro && erro.error && erro.error.code) {
          codigo = erro.error.code
          mensagem = erro.error.message || mensagem
        }
      } catch (error) {
        // corpo não-JSON: mantém o código genérico
      }

      return { ok: false, error: { code: codigo, message: mensagem, requestId } }
    }

    let payload

    try {
      payload = JSON.parse(resposta.body)
    } catch (error) {
      return { ok: false, error: { code: 'invalid_response', message: 'resposta não é JSON', requestId } }
    }

    if (payload && payload.ok === false) {
      return {
        ok: false,
        error: {
          code: (payload.error && payload.error.code) || 'provider_error',
          message: (payload.error && payload.error.message) || 'provedor recusou a ação',
          requestId
        }
      }
    }

    const data = payload && payload.data

    const problemasResposta = validateResponse(action, data)

    if (problemasResposta.length) {
      return {
        ok: false,
        error: { code: 'invalid_response', message: problemasResposta.join('; '), requestId }
      }
    }

    return { ok: true, data, requestId }
  }

  /**
   * Executa várias ações em sequência, parando no primeiro erro.
   * @param {Array<{ action: string, inputs?: object }>} passos
   * @param {object} [context]
   * @returns {Promise<{ ok: boolean, results: object[], error?: object }>}
   */
  async function callMany(passos, context = {}) {
    const results = []

    for (const passo of passos || []) {
      const resultado = await call(passo.action, passo.inputs || {}, context)

      results.push({ action: passo.action, ...resultado })

      if (!resultado.ok) {
        return { ok: false, results, error: resultado.error }
      }
    }

    return { ok: true, results }
  }

  return { call, callMany }
}

module.exports = {
  SIGNATURE_TOLERANCE_SECONDS,
  DEFAULT_TIMEOUT_MS,
  ACTIONS,
  createVoipClient,
  buildActionUrl,
  signBody,
  verifySignature
}
