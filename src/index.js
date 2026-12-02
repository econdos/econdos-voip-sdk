'use strict'

/**
 * @econdos/econdos-voip-sdk
 *
 * Contrato das ações obrigatórias do app VoIP (`contract`), cliente usado pelo
 * eCondos para chamar o app (`createVoipClient`) e kit para o app implementar
 * (`createVoipServer`).
 */

const contract = require('./contract')
const client = require('./client')
const server = require('./server')

module.exports = {
  ...contract,
  ...client,
  ...server
}
