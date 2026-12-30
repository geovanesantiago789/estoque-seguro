# Estoque Seguro — API Transacional de Reserva de Estoque

[![CI](https://github.com/geovanesantiago789/estoque-seguro/actions/workflows/ci.yml/badge.svg)](https://github.com/geovanesantiago789/estoque-seguro/actions/workflows/ci.yml)
![Node.js 24](https://img.shields.io/badge/Node.js-24%20Zero--Dependencies-339933?logo=nodedotjs&logoColor=white)
![SQLite WAL](https://img.shields.io/badge/SQLite-WAL%20%2B%20BEGIN%20IMMEDIATE-003B57?logo=sqlite&logoColor=white)
![Concurrency](https://img.shields.io/badge/Guarantees-Idempotency--Key%20%7C%20Race--Safe-0EA5E9)


API REST para reservar estoque no checkout. Reservas com vários SKUs são aplicadas em uma única transação. Se faltar saldo para um item, o pedido inteiro é revertido. A confirmação baixa o saldo físico e o cancelamento libera a quantidade reservada.

## Arquitetura

Node.js 24.24, servidor HTTP nativo, SQLite em modo WAL e testes de integração com `node:test`. As rotas validam corpo, tipo e tamanho antes de chamar o domínio. O SQLite protege as invariantes com chaves estrangeiras, `CHECK` e transações `BEGIN IMMEDIATE`. A atualização que reserva um item também verifica saldo disponível no próprio SQL.

```mermaid
flowchart LR
    C[Checkout ou operador] -->|HTTP JSON e Bearer| H[Rotas HTTP]
    H --> V[Validação de entrada]
    V --> I[Operações de estoque]
    I --> S[(SQLite WAL)]
    I --> H
```

## Execução local no PowerShell

Execute na pasta do projeto. O runtime está fixado em `.node-version` e o projeto usa somente módulos nativos.

```powershell
node --version
Copy-Item .env.example .env
$token = node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))"
(Get-Content .env) -replace '^API_TOKEN=$', "API_TOKEN=$token" | Set-Content -Encoding utf8 .env
node src/main.js
```

A API inicia em `http://127.0.0.1:3101`, com banco em `data/estoque.sqlite`. Em outro terminal na mesma pasta, execute os exemplos. Reutilize o `.env` nas execuções seguintes. Para rodar os testes, execute `node --test`.

```powershell
$base = 'http://127.0.0.1:3101'
$token = (Get-Content .env -Raw | ConvertFrom-StringData).API_TOKEN
$headers = @{ Authorization = "Bearer $token" }
$reservationHeaders = $headers.Clone()
$reservationHeaders['Idempotency-Key'] = 'checkout-4821'

Invoke-RestMethod "$base/healthz"
Invoke-RestMethod "$base/v1/products" -Method Post -Headers $headers -ContentType 'application/json' -Body '{"sku":"FILTRO-01","name":"Filtro de ar","onHand":8}'
$reservation = Invoke-RestMethod "$base/v1/reservations" -Method Post -Headers $reservationHeaders -ContentType 'application/json' -Body '{"items":[{"sku":"FILTRO-01","quantity":3}]}'
Invoke-RestMethod "$base/v1/products/FILTRO-01" -Headers $headers
Invoke-RestMethod "$base/v1/reservations/$($reservation.id)/status" -Method Put -Headers $headers -ContentType 'application/json' -Body '{"status":"confirmed"}'
```

O saldo após o `POST` da reserva é `onHand: 8`, `reserved: 3`, `available: 5`. Depois da confirmação, é `onHand: 5`, `reserved: 0`, `available: 5`.

| Método e rota | Resultado |
| --- | --- |
| `GET /healthz` | `200`, consulta ao banco sem autenticação |
| `POST /v1/products` | `201`, cadastro com `sku`, `name` e `onHand` |
| `GET /v1/products/:sku` | `200`, saldo físico, reservado e disponível |
| `POST /v1/products/:sku/receipts` | `201`, entrada com `{ "quantity": 5 }` e chave idempotente por SKU |
| `POST /v1/reservations` | `201`, reserva de até 50 SKUs distintos com chave idempotente |
| `GET /v1/reservations/:id` | `200`, itens e estado atual |
| `PUT /v1/reservations/:id/status` | `200`, confirma ou cancela uma reserva ativa |

Nas rotas idempotentes, um reenvio equivalente recebe `200`. Uma entrada reenvia o comprovante original e uma reserva retorna seu estado atual. A mesma chave com conteúdo diferente retorna `409`. Uma reserva `active` permanece alocada até ser confirmada ou cancelada. Repetir o mesmo estado final é seguro e tentar trocar entre estados finais retorna `409`.

Erros usam `error.code`, `error.message` e `error.requestId`, correlacionável pelo cabeçalho `X-Request-Id`. O token compartilhado serve à integração entre serviços. O padrão de escuta é local. Em rede, coloque a API atrás de um proxy HTTPS e mantenha o token no ambiente de execução. Testes cobrem autenticação, limites do corpo, entradas inválidas, rollback, reenvio, disputa por saldo e persistência após reabertura.
