'use strict'

/**
 * Contrato do SDK de VoIP do eCondos.
 *
 * Toda implementação de app externo do tipo `voip` precisa responder estas ações.
 * O contrato é a única fonte de verdade: o cliente valida a resposta da
 * implementação e o servidor do parceiro valida o que devolve, então contrato
 * divergente falha no primeiro teste, não em produção.
 */

const CONTRACT_VERSION = '1.0.0'

/**
 * Ações obrigatórias.
 *
 * `request` e `response` listam campos obrigatórios (tipo + obrigatoriedade).
 * Campo extra é permitido; campo obrigatório ausente é erro.
 */
const ACTIONS = Object.freeze({
  /* Configuração automática do condomínio ao habilitar o VoIP. */
  getConfig: {
    summary: 'Configuração do VoIP para o condomínio (ramais, features, provedor).',
    idempotent: true,
    request: {
      condoId: { type: 'string', required: true }
    },
    response: {
      provider: { type: 'string', required: true },
      sipDomain: { type: 'string', required: true },
      extensions: { type: 'array', required: true },
      features: { type: 'object', required: true }
    }
  },

  /* Unidade (apartamento/casa) e o ramal associado. */
  upsertUnit: {
    summary: 'Cria ou atualiza a unidade e o ramal principal dela.',
    idempotent: true,
    request: {
      condoId: { type: 'string', required: true },
      unitId: { type: 'string', required: true },
      identification: { type: 'string', required: true }
    },
    response: {
      unitId: { type: 'string', required: true },
      extension: { type: 'string', required: true },
      status: { type: 'string', required: true }
    }
  },

  removeUnit: {
    summary: 'Remove a unidade e libera o ramal.',
    idempotent: true,
    request: {
      condoId: { type: 'string', required: true },
      unitId: { type: 'string', required: true }
    },
    response: {
      unitId: { type: 'string', required: true },
      status: { type: 'string', required: true }
    }
  },

  /* Morador e o ramal/softphone dele. */
  upsertResident: {
    summary: 'Cria ou atualiza o morador e o ramal dele.',
    idempotent: true,
    request: {
      condoId: { type: 'string', required: true },
      userId: { type: 'string', required: true },
      unitId: { type: 'string', required: true },
      name: { type: 'string', required: true },
      email: { type: 'string', required: true }
    },
    response: {
      userId: { type: 'string', required: true },
      extension: { type: 'string', required: true },
      status: { type: 'string', required: true }
    }
  },

  removeResident: {
    summary: 'Remove o morador e o ramal dele.',
    idempotent: true,
    request: {
      condoId: { type: 'string', required: true },
      userId: { type: 'string', required: true }
    },
    response: {
      userId: { type: 'string', required: true },
      status: { type: 'string', required: true }
    }
  },

  /* Autorização de chamada em tempo real (bloqueio, tarifação, DDD). */
  authorizeCall: {
    summary: 'Autoriza ou bloqueia uma chamada antes de completá-la.',
    idempotent: false,
    request: {
      condoId: { type: 'string', required: true },
      from: { type: 'string', required: true },
      to: { type: 'string', required: true }
    },
    response: {
      allowed: { type: 'boolean', required: true },
      reason: { type: 'string', required: false }
    }
  },

  /* Registro de chamadas para conciliação. */
  listCallRecords: {
    summary: 'Lista chamadas do período para conciliação e relatório.',
    idempotent: true,
    request: {
      condoId: { type: 'string', required: true },
      from: { type: 'string', required: true },
      to: { type: 'string', required: true }
    },
    response: {
      records: { type: 'array', required: true },
      hasMore: { type: 'boolean', required: true }
    }
  },

  health: {
    summary: 'Sinal de vida do provedor, usado na habilitação do app.',
    idempotent: true,
    request: {},
    response: {
      status: { type: 'string', required: true }
    }
  }
})

/** Ações obrigatórias na ordem em que o eCondos chama ao habilitar. */
const MANDATORY_ACTIONS = Object.freeze([
  'health',
  'getConfig',
  'upsertUnit',
  'upsertResident',
  'removeResident',
  'removeUnit',
  'authorizeCall',
  'listCallRecords'
])

/**
 * Verifica se a ação existe no contrato.
 * @param {string} action
 * @returns {boolean}
 */
function isKnownAction(action) {
  return Object.prototype.hasOwnProperty.call(ACTIONS, action)
}

/**
 * Erro de contrato — usado nos dois lados.
 * @param {string} code
 * @param {string} message
 * @returns {Error}
 */
function contractError(code, message) {
  const error = new Error(message)
  error.code = code
  error.contract = true
  return error
}

/**
 * Valida um objeto contra a especificação de campos.
 * @param {object} spec
 * @param {object} value
 * @param {{ label: string, requireAll: boolean }} options
 * @returns {string[]} lista de problemas (vazia = ok)
 */
function validateFields(spec, value, { label, requireAll }) {
  const problemas = []
  const dados = value && typeof value === 'object' ? value : null

  if (!dados) {
    return [`${label} precisa ser um objeto`]
  }

  for (const [campo, regra] of Object.entries(spec || {})) {
    const presente = Object.prototype.hasOwnProperty.call(dados, campo) && dados[campo] !== undefined && dados[campo] !== null

    if (!presente) {
      if (requireAll && regra.required) {
        problemas.push(`${label}.${campo} é obrigatório`)
      }
      continue
    }

    const tipo = Array.isArray(dados[campo]) ? 'array' : typeof dados[campo]

    if (tipo !== regra.type) {
      problemas.push(`${label}.${campo} deveria ser ${regra.type}, veio ${tipo}`)
    }
  }

  return problemas
}

/**
 * Valida a requisição de uma ação.
 * @param {string} action
 * @param {object} inputs
 * @returns {string[]}
 */
function validateRequest(action, inputs) {
  if (!isKnownAction(action)) {
    return [`ação desconhecida: ${action}`]
  }

  return validateFields(ACTIONS[action].request, inputs, { label: 'inputs', requireAll: true })
}

/**
 * Valida a resposta de uma ação.
 * @param {string} action
 * @param {object} data
 * @returns {string[]}
 */
function validateResponse(action, data) {
  if (!isKnownAction(action)) {
    return [`ação desconhecida: ${action}`]
  }

  return validateFields(ACTIONS[action].response, data, { label: 'data', requireAll: true })
}

/**
 * Lista de ações obrigatórias que o app não implementou.
 * @param {string[]} implementadas
 * @returns {string[]}
 */
function missingActions(implementadas) {
  const lista = Array.isArray(implementadas) ? implementadas : []

  return MANDATORY_ACTIONS.filter(action => !lista.includes(action))
}

module.exports = {
  CONTRACT_VERSION,
  ACTIONS,
  MANDATORY_ACTIONS,
  isKnownAction,
  contractError,
  validateRequest,
  validateResponse,
  missingActions,
  validateFields
}
