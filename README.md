# Nail Agenda Backend

O projeto Firebase é `nail-agenda-d3b0c`. As duas funções ficam em `southamerica-east1`.

- `reserveAppointment` cria ou reagenda atendimentos com uma transação do Firestore. As travas por profissional, a verificação de conflitos e os horários de trabalho continuam na reserva. Os campos históricos de retorno manual são preservados nas edições.
- `processarRetornosDiarios` é a única função agendada. Executa às 05h em `America/Sao_Paulo`, com 256 MiB, zero instâncias mínimas, uma instância máxima e até nove minutos. Consulta somente projeções com `nextProcessAt` elegível, em páginas de 100. Para cada elegível, confere o serviço específico e, quando ativo, consulta no máximo um agendamento futuro do mesmo par. Retornos já pendentes deixam o índice de processamento. A releitura transacional protege contra alterações concorrentes e permite retomar a execução.

## Retorno Inteligente

O controle `smartReturn/{empresaId}~{customerId}~{servicoId}` preserva o atendimento concluído mais recente. Guarda a data do atendimento, a data prevista, a profissional e as pausas. As regras verificam a identidade do par e a origem do ciclo. Separar os três identificadores no caminho permite validar o acesso sem duplicar registros.

Conclusão e pagamento usam uma transação do Firestore no aplicativo. Quando o serviço está habilitado, as regras exigem que o novo ciclo seja derivado do atendimento que está sendo concluído na mesma gravação. Uma conclusão mais antiga não substitui o ciclo mais recente. Pagamentos só podem ser registrados uma vez e os campos da reserva continuam protegidos. Cancelamento, falta, contato e adiamento usam ações nativas do FlutterFlow. As regras verificam empresa, campos permitidos, transição e ciclo antes de aceitar a gravação.

A data prevista é calculada ao concluir o atendimento. Editar o intervalo vale para conclusões seguintes. Desativá-lo avança a geração do serviço, ocultando ciclos anteriores sem apagar histórico nem percorrer agendamentos. Reativar não restaura ciclos de gerações anteriores. Na tela, a consulta limitada pela data prevista inclui os próximos três dias. A leitura confere a geração atual do serviço e um eventual agendamento futuro daquele par, inclusive com outra profissional. Isso permite exibir ou ocultar a pendência no próximo carregamento sem aguardar o job diário.

## Índices e regras

| Coleção | Índice |
| --- | --- |
| `appointment` | `empresaId ASC, customerId ASC, servicoId ASC, status ASC, start DESC` |
| `smartReturn` | `empresaId ASC, dueAt ASC` |
| `smartReturn` | Campo único automático `nextProcessAt` |

As regras e os índices deste repositório são os manifestos de implantação. Confirme os recursos atuais da produção antes de aplicar os manifestos e aguarde os índices novos ficarem prontos. A implantação exige autorização, Node.js 22, sessão autenticada no Firebase CLI e os recursos gerenciados do Cloud Scheduler e do Cloud Run da segunda geração. O projeto FlutterFlow tem publicação separada.

## Teste local

Inicie um emulador Firestore limpo com o projeto fictício `demo-smart-returns` e as regras deste repositório. Execute com Node.js 22:

```sh
npm ci --prefix functions
FIRESTORE_EMULATOR_HOST=127.0.0.1:8794 node --test functions/test/returns.test.js
```

A suíte executa as regras com usuários de empresas distintas e gravações autenticadas que reproduzem as ações do aplicativo. Também executa os dois pontos de entrada das funções contra o emulador. Os casos cobrem datas, ciclo monotônico, intervalo opcional, desativação e reativação, pagamento, cancelamento, falta, pausas, paginação diária, idempotência e disputa pelo mesmo horário.

## Assinaturas Mercado Pago em teste

A integração é exclusiva da aplicação **Schema Agenda Teste** do vendedor fictício. O Mercado Pago orienta usar as credenciais da própria conta fictícia do vendedor para Assinaturas. O nome do segredo e o prefixo do token não determinam o ambiente. Antes de qualquer criação, o backend confere a identidade retornada por `GET /users/me`, o site brasileiro, o marcador `test_user` e o ID configurado do vendedor.

| Identificação | Mensalidade | Profissionais | Agendamentos por mês |
| --- | ---: | ---: | ---: |
| `gratuito` | R$ 0 | 1 | 30 |
| `pro` | R$ 19,90 | 1 | Ilimitados |
| `equipe` | R$ 39,90 | 5 | Ilimitados |

- `criarAssinatura` exige autenticação Firebase. Recebe `{ "plan": "pro" }` ou outra identificação da tabela. Confirma que a empresa pertence ao usuário e consta na lista administrativa de testes. Para planos pagos, cria uma assinatura pendente sem plano associado e devolve o checkout hospedado. Uma tentativa pendente é reutilizada para o mesmo plano. O plano gratuito não chama o Mercado Pago e também informa o plano e os limites efetivos.
- `webhookMercadoPago` valida o HMAC de `x-signature` em tempo constante, consultando depois o recurso na API. Confere o vínculo com uma tentativa interna, vendedor, aplicação, comprador, recorrência, moeda e preço. A liberação depende de cobrança recorrente vinculada e de pagamento correspondente aprovado e capturado. O redirecionamento e a mera autorização não liberam acesso. Uma cobrança recusada, pausa ou cancelamento preserva a validade já paga. A validade acompanha o mês civil da cobrança, com ajuste para o último dia quando necessário.
- As duas funções usam `southamerica-east1` e `minInstances: 0`. A cobrança é atualizada pelos eventos do Mercado Pago. O acesso efetivo é calculado com `paidFrom` e `paidUntil`, sem Scheduler. Os limites pertencem à simulação de assinatura. As reservas, o cadastro de profissionais e os planos das empresas reais seguem seus fluxos atuais.

### Configuração antes da implantação

1. Use o segredo existente `MERCADOPAGO_TEST_ACCESS_TOKEN`. Crie `MERCADOPAGO_TEST_WEBHOOK_SECRET` com a chave de assinatura do webhook da aplicação fictícia. Os dois segredos são vinculados às funções no Firebase e ficam fora do repositório. O Access Token tem acesso apenas por funções autorizadas. A chave do webhook é usada apenas por `webhookMercadoPago`.
2. Configure `MERCADOPAGO_TEST_SELLER_ID`, `MERCADOPAGO_TEST_APPLICATION_ID` e `MERCADOPAGO_TEST_BACK_URL`. Os IDs precisam ser os da conta vendedora fictícia e da aplicação Schema Agenda Teste. Use a URL HTTPS `https://southamerica-east1-nail-agenda-d3b0c.cloudfunctions.net/webhookMercadoPago/retorno` para o retorno de teste. Essa rota exibe uma confirmação de redirecionamento, sem mudar o acesso.
3. Cadastre somente empresas Firebase fictícias em `mercadoPagoTestTenants/{empresaId}`, pela administração do Firestore. Informe `testOnly: true`, `enabled: true`, `buyerId` e `buyerEmail` do mesmo comprador fictício brasileiro. O e-mail deve ser o endereço `@testuser.com` exibido para o comprador no painel. Essa coleção fica inacessível aos clientes. A titularidade continua vindo de `empresa/{empresaId}.proprietariaUid`.
4. Na aplicação do vendedor fictício, configure a URL **https://southamerica-east1-nail-agenda-d3b0c.cloudfunctions.net/webhookMercadoPago** e selecione **Planos e assinaturas** e **Pagamentos**. Isso cobre `subscription_preapproval`, `subscription_authorized_payment` e `payment`. O tópico de planos avulsos pode chegar pelo grupo e é ignorado, pois esta integração cria assinaturas sem plano associado. Use a configuração da aplicação da conta fictícia que emitiu o token e a chave correspondente à URL cadastrada.
5. Após aprovação, aplique as regras e implante somente `criarAssinatura` e `webhookMercadoPago`. Não há novos índices compostos. As funções existentes não fazem parte dessa implantação.

### Dados de teste

- `mercadoPagoTestTenants/{empresaId}` guarda a lista administrativa e a tentativa atual. `mercadoPagoTestAttempts/{externalReference}` vincula a referência aleatória enviada ao Mercado Pago à empresa, ao plano, ao comprador e à assinatura. As faturas ficam na subcoleção `invoices`.
- `mercadoPagoTestPayments/{paymentId}` impede crédito duplicado. `mercadoPagoTestAccess/{empresaId}` guarda a projeção consultável somente pelo proprietário. Nenhum cliente grava nessas coleções. Nenhum número, token ou identificador de cartão é persistido.
- Se o POST ao Mercado Pago tiver resultado incerto, a tentativa permanece reservada. Um webhook válido pode vinculá-la. Se isso não acontecer, confira a assinatura na conta do vendedor fictício pela referência antes de liberar a tentativa manualmente. O backend não envia um segundo POST para resolver o timeout.

### Testes locais

Com o emulador Firestore limpo e as regras deste repositório, execute em Node.js 22:

```sh
FIRESTORE_EMULATOR_HOST=127.0.0.1:8801 node --test functions/test/*.test.js
```

A suíte usa respostas simuladas do Mercado Pago e gravações reais no emulador. Ela cobre contratação dos planos, autorização sem pagamento, recusa, aprovação, renovação, pausa, cancelamento, eventos fora de ordem, duplicidade, tentativa de alterar valores ou acesso e isolamento entre empresas. Os cenários de reservas e Retorno Inteligente também são executados.

Referências oficiais: [Teste de Assinaturas](https://www.mercadopago.com.br/developers/pt/docs/subscriptions/integration-test/payment-approval), [Checkout com pagamento pendente](https://www.mercadopago.com.br/developers/pt/docs/subscriptions/integration-configuration/subscription-no-associated-plan/pending-payments), [Notificações de Assinaturas](https://www.mercadopago.com.br/developers/pt/docs/subscriptions/subscription-notifications).
