# @econdos/econdos-voip-sdk

SDK do VoIP do eCondos. Define **o contrato** que todo app externo do tipo `voip` precisa implementar,
**o cliente** que o eCondos usa para chamar esse app e **o kit** que o app usa para responder dentro do
contrato.

Ao habilitar um app VoIP num condomínio, o eCondos lê **todas** as configurações por este contrato: não
existe configuração manual de VoIP quando o app está habilitado.

## Como a chamada funciona

- `baseUrl` é informado no cadastro do app (ex.: `https://voip.parceiro.com/api`).
- Todo endpoint é **POST** em `<baseUrl>/<action>`.
- Request e response têm envelope fixo — nada de formato livre.
- Toda chamada é assinada com o segredo do app (HMAC-SHA256 de `{timestamp}.{corpo}`), janela de 300 s.

```
POST https://voip.parceiro.com/api/getConfig
```

### Request

```json
{
  "action": "getConfig",
  "inputs": { "condoId": "6ae52e822894e0644d7b2f0f" },
  "context": {
    "condo": { "id": "6ae52e82...", "name": "Jardim das Flores" },
    "whiteLabel": { "id": "...", "name": "eCondos" },
    "user": { "id": "...", "name": "Ricardo Paiva", "permissions": ["condo:owner"] }
  },
  "meta": {
    "requestId": "4f1c1d0a-2f37-4e5b-9d3b-6a0f0f2a9c11",
    "sentAt": "2026-11-17T12:00:00.000Z",
    "contractVersion": "1.0.0",
    "sdk": "@econdos/econdos-voip-sdk"
  }
}
```

### Response

```json
{
  "ok": true,
  "action": "getConfig",
  "data": {
    "provider": "parceiro-voip",
    "sipDomain": "sip.parceiro.com.br",
    "extensions": [{ "extension": "1001", "kind": "unit", "ref": "unit-1" }],
    "features": { "recording": true, "voicemail": true, "callTransfer": true }
  },
  "meta": { "contractVersion": "1.0.0", "requestId": "4f1c1d0a-...", "answeredAt": "..." }
}
```

Erro:

```json
{ "ok": false, "error": { "code": "ramal_inexistente", "message": "ramal não encontrado" } }
```

## Ações obrigatórias

| Ação | Quando o eCondos chama | Response obrigatória |
|---|---|---|
| `health` | ao habilitar o app | `status` |
| `getConfig` | ao habilitar / abrir a tela de VoIP | `provider`, `sipDomain`, `extensions[]`, `features{}` |
| `upsertUnit` | unidade criada ou alterada | `unitId`, `extension`, `status` |
| `upsertResident` | morador vinculado ou alterado | `userId`, `extension`, `status` |
| `removeResident` | morador desvinculado | `userId`, `status` |
| `removeUnit` | unidade removida | `unitId`, `status` |
| `authorizeCall` | antes de completar chamada | `allowed` (e `reason` quando bloqueia) |
| `listCallRecords` | conciliação do período | `records[]`, `hasMore` |

Campo extra é permitido. **Campo obrigatório ausente é erro de contrato** — o SDK valida dos dois lados,
então a implementação descobre na hora, não no eCondos.

## Usando o kit (lado de quem implementa)

```js
const { createVoipServer } = require('@econdos/econdos-voip-sdk')

const kit = createVoipServer({
  secret: process.env.VOIP_SECRET,
  handlers: {
    health: () => ({ status: 'ok' }),
    getConfig: ({ inputs }) => ({ provider, sipDomain, extensions, features }),
    // ... as oito ações
  }
})

const { ok, missing } = kit.assertCompleteness() // falha no boot se faltar ação

// em qualquer framework HTTP:
const resposta = await kit.handle({ headers: req.headers, rawBody: corpoCru })
res.writeHead(resposta.status, { 'Content-Type': 'application/json' })
res.end(JSON.stringify(resposta.body))
```

O kit faz o que não pode ficar a cargo do parceiro:

- verifica a assinatura (tempo constante, janela de 300 s) sobre o **corpo cru**;
- valida `inputs` contra o contrato antes de chamar o handler;
- valida a **própria resposta** antes de mandar (campo faltando vira 500 com a lista do que faltou, não
  resposta silenciosamente incompleta);
- padroniza o envelope de sucesso e de erro.

## Usando o cliente (lado do eCondos)

```js
const { createVoipClient } = require('@econdos/econdos-voip-sdk')

const client = createVoipClient({ baseUrl: app.voipBaseUrl, secret: app.voipSecret })

const resultado = await client.call('getConfig', { condoId })

if (!resultado.ok) {
  // resultado.error.code: invalid_request | provider_error | provider_unavailable
  //                        | invalid_response | action_not_implemented
}
```

`client.callMany([...])` executa em sequência e para no primeiro erro — é o que a habilitação usa
(`health` → `getConfig` → unidades → moradores).

## Testes

```bash
npm test
```

`test/voip.test.js` sobe um app HTTP real em porta efêmera e cobre: contrato completo, validação de entrada
e de resposta, assinatura (válida, corpo alterado, replay de 400 s), URL sem barra dupla, resposta fora do
contrato, ação não implementada e `callMany`.
