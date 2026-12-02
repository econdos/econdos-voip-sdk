'use strict'

const {
  ACTIONS,
  MANDATORY_ACTIONS,
  CONTRACT_VERSION,
  isKnownAction,
  validateRequest,
  validateResponse,
  missingActions
} = require('./contract')
const { verifySignature } = require('./client')

/**
 * Kit para quem implementa o app VoIP.
 *
 * O parceiro monta um mapa de handlers (uma função por ação) e o kit cuida do
 * resto: verifica assinatura, valida entrada, valida a própria resposta antes de
 * mandar e devolve o envelope padrão.
 *
 * @param {{ secret?: string, handlers: Record<string, Function>, requireSignature?: boolean }} options
 * @returns {{ handle: Function, implementedActions: Function, assertCompleteness: Function }}
 */
function createVoipServer({ secret, handlers, requireSignature = true }) {
  const implementadas = Object.keys(handlers || {})

  /**
   * Confere se o app implementa todas as ações obrigatórias.
   * @returns {{ ok: boolean, missing: string[] }}
   */
  function assertCompleteness() {
    const faltando = missingActions(implementadas)

    return { ok: faltando.length === 0, missing: faltando }
  }

  /**
   * Trata uma requisição crua.
   *
   * @param {{ headers: Record<string, string|undefined>, rawBody: string }} request
   * @returns {Promise<{ status: number, body: object }>}
   */
  async function handle({ headers, rawBody }) {
    const assinatura = headers['x-econdos-signature'] || headers['X-Econdos-Signature']

    if (requireSignature) {
      if (!secret) {
        return envelopeErro(500, 'server_misconfigured', 'segredo não configurado no servidor VoIP')
      }

      const verificado = verifySignature({ secret, body: rawBody, header: assinatura })

      if (!verificado.valid) {
        return envelopeErro(401, verificado.reason, 'assinatura inválida')
      }
    }

    let payload

    try {
      payload = JSON.parse(rawBody)
    } catch (error) {
      return envelopeErro(400, 'invalid_json', 'corpo não é JSON')
    }

    const action = payload && payload.action

    if (!isKnownAction(action)) {
      return envelopeErro(404, 'unknown_action', `ação desconhecida: ${action}`)
    }

    const handler = handlers[action]

    if (typeof handler !== 'function') {
      return envelopeErro(404, 'action_not_implemented', `ação não implementada: ${action}`)
    }

    const problemasEntrada = validateRequest(action, payload.inputs)

    if (problemasEntrada.length) {
      return envelopeErro(400, 'invalid_request', problemasEntrada.join('; '))
    }

    let data

    try {
      data = await handler({
        inputs: payload.inputs || {},
        context: payload.context || {},
        meta: payload.meta || {},
        action
      })
    } catch (error) {
      return envelopeErro(502, error.code || 'provider_error', error.message || 'falha ao executar a ação')
    }

    // A validação da própria resposta evita devolver campo faltando e só
    // descobrir no eCondos, com o morador na tela.
    const problemasSaida = validateResponse(action, data)

    if (problemasSaida.length) {
      return envelopeErro(500, 'invalid_response', problemasSaida.join('; '))
    }

    return {
      status: 200,
      body: {
        ok: true,
        action,
        data,
        meta: {
          contractVersion: CONTRACT_VERSION,
          requestId: (payload.meta && payload.meta.requestId) || null,
          answeredAt: new Date().toISOString()
        }
      }
    }
  }

  return { handle, implementedActions: () => implementadas.slice(), assertCompleteness }
}

/**
 * Envelope de erro padrão.
 * @param {number} status
 * @param {string} code
 * @param {string} message
 * @returns {{ status: number, body: object }}
 */
function envelopeErro(status, code, message) {
  return { status, body: { ok: false, error: { code, message } } }
}

/**
 * Lista de ações obrigatórias (para o README e para o teste de completude).
 * @returns {string[]}
 */
function mandatoryActions() {
  return MANDATORY_ACTIONS.slice()
}

module.exports = {
  createVoipServer,
  mandatoryActions,
  ACTIONS
}
