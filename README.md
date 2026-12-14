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
FIRESTORE_EMULATOR_HOST=127.0.0.1:8801 node --test --test-concurrency=1 functions/test/*.test.js
```

A suíte usa respostas simuladas do Mercado Pago e gravações reais no emulador. Ela cobre contratação dos planos, autorização sem pagamento, recusa, aprovação, renovação, pausa, cancelamento, eventos fora de ordem, duplicidade, tentativa de alterar valores ou acesso e isolamento entre empresas. Os cenários de reservas e Retorno Inteligente também são executados.

Referências oficiais: [Teste de Assinaturas](https://www.mercadopago.com.br/developers/pt/docs/subscriptions/integration-test/payment-approval), [Checkout com pagamento pendente](https://www.mercadopago.com.br/developers/pt/docs/subscriptions/integration-configuration/subscription-no-associated-plan/pending-payments), [Notificações de Assinaturas](https://www.mercadopago.com.br/developers/pt/docs/subscriptions/subscription-notifications).

## Planos comerciais no FlutterFlow

O catálogo do backend vive em `functions/commercialPlans.js`. A fase atual aceita pagamentos apenas do vendedor fictício e das empresas administrativamente habilitadas no ambiente de testes. O horário do servidor e o período pago determinam o plano no momento de cada autorização. O cancelamento desliga a renovação e mantém o acesso até `paidUntil`. A partir desse instante, a empresa usa o Gratuito, preservando dados e históricos.

- **Agenda.** `reserveAppointment` mantém as travas por profissional e usa uma trava adicional em `empresa/{id}/bookingMonths/{AAAA-MM}` quando uma reserva Gratuito entra no mês. A contagem transacional usa somente o índice `appointment(empresaId, status, start)`, limitado a 30 para autorizar novas vagas. A tela de planos usa a contagem completa do mês por agregação. Cancelamentos nativos mudam o resultado da consulta sem atualizar contadores. Reagendamentos no mesmo mês não consomem outra vaga. A agregação inclui agendamentos antigos com os estados elegíveis e dispensa migração ou rotina de zeragem.
- **Equipe.** A disponibilidade efetiva no Gratuito e no Pro é de uma profissional por empresa. `empresa.bookingProfessionalId` guarda a escolha, com o cadastro do proprietário como padrão. As regras restringem criação e reativação e a reserva valida novamente o vínculo, a escolha e a disponibilidade. O Equipe mantém profissionais ilimitados. Ao perder o direito de equipe, os cadastros são preservados e o proprietário pode escolher qual profissional agenda.
- **Recursos pagos.** O Financeiro valida o plano no servidor na mesma função autenticada que atende as assinaturas. Só o Equipe aceita filtro por profissional. As regras protegem os registros exclusivos do Retorno Inteligente e continuam permitindo as consultas ao histórico e transições de atendimentos já existentes. O proprietário continua podendo registrar um pagamento em um atendimento existente, que é distinto de acessar o painel financeiro.
- **Meu plano.** A página consulta preços, data, situação e consumo pelo backend. A solicitação de cancelamento do checkout de teste usa a função existente e o webhook confirma a situação. Configure `MERCADOPAGO_TEST_APP_PLANS_URL` com o endereço HTTPS completo da rota `/planos` do aplicativo de teste. O retorno de checkout encaminha para essa página, que consulta os dados atuais, e o botão de atualização permite consultar novamente caso o webhook ainda não tenha terminado. Nenhum parâmetro do redirecionamento libera acesso.

### Implantação e custo incremental

A etapa futura exige revisão das regras do Firestore, verificação do índice composto `appointment(empresaId, status, start)` e implantação das mudanças nas funções existentes `reserveAppointment`, `criarAssinatura` e `webhookMercadoPago`. Não há função nova, Scheduler adicional ou cobrança real. Use o backend do GitHub como fonte para implantar as funções.

Por transação bem-sucedida, a validação do plano acrescenta uma leitura de autorização. Para uma nova vaga no Gratuito, ou transferência para outro mês nesse plano, acrescenta também uma leitura e uma gravação da trava mensal, além da unidade de leitura da agregação limitada a 30. Isso dá cerca de **3 leituras e 1 gravação adicionais** no Gratuito com mudança de consumo e **1 leitura e nenhuma gravação adicional** em planos ilimitados ou reagendamento dentro do mesmo mês. Em uma tentativa recusada pela cota não há gravação da trava. A estimativa exclui retentativas e os custos já existentes de disponibilidade e reserva.

Com Firestore e as regras do repositório no emulador, execute `FIRESTORE_EMULATOR_HOST=127.0.0.1:8809 node --test --test-concurrency=1 functions/test/*.test.js`. A suíte de planos inclui o histórico inicial de 29 atendimentos, a disputa pela última vaga, os estados cancelado e falta, mudanças de mês, planos pagos, vencimento, escolha da profissional ao reduzir de plano e negação de gravações diretas.

### Retorno do checkout e confirmação

O endereço HTTPS já usado pelo Mercado Pago continua em `webhookMercadoPago/retorno`. A página apresenta uma orientação para voltar à aba do aplicativo em sessões privadas. O botão aparece quando o navegador permite identificar a aba de origem. Deixe `MERCADOPAGO_TEST_APP_PLANS_URL` vazio durante os testes sem URL privada estável. Para encaminhar diretamente, configure somente um endereço HTTPS verificado da rota `/planos`, inclusive no formato de rota hash. A função usa exclusivamente essa configuração para a navegação e ignora parâmetros do provedor no retorno.

A interface consulta o estado no retorno ou quando retoma o foco e acompanha temporariamente o documento de acesso da empresa durante a confirmação. A cobrança verificada pelo webhook identifica a tentativa que recebeu o período pago. A ação autenticada `confirmCheckout` registra a exibição única da confirmação em transação, sem alterar o plano, a validade ou o estado no provedor. Em caso de demora, a interface encerra a escuta e oferece nova consulta.

### Alterar a assinatura vigente

Em `Meu plano`, a proprietária solicita uma cotação e confirma a troca explicitamente. A cotação consulta a assinatura mensal de teste e as cobranças geradas; o backend confere novamente os termos antes do PUT. Se a cobrança seguinte já tiver sido gerada, seu valor anterior continua válido e aparece separado da nova mensalidade. Uma tentativa em processamento pode ter data de débito indefinida. A consulta de cobranças é paginada, limitada a 75 registros por operação e falha sem alterar a assinatura quando a previsão não puder ser verificada.

O PUT usa o mesmo ID da assinatura e envia apenas `auto_recurring.transaction_amount`. Uma nova leitura confirma o valor. O Pro recebe o Equipe até o fim do período Pro já pago como cortesia, sem alterar o registro do pagamento. Se a empresa já usou a cortesia e ainda não pagou uma mensalidade Equipe, mudar ou recriar a assinatura não renova esse direito. O downgrade preserva o Equipe até o fim da cobertura vigente, inclusive se a cobrança Pro for paga antecipadamente. A mudança de benefícios depende do horário do servidor e de cobrança verificada. Se uma cobrança Equipe já gerada for aprovada pelo valor anterior, ela continua valendo como Equipe.

A tentativa da troca e o histórico de preços ficam na assinatura de teste, com uma trava para operações simultâneas. O webhook usa a data de criação da cobrança e o histórico de preços para validar o valor correto. Uma confirmação repetida recupera o resultado existente. Em caso de falha ambígua, uma nova consulta ao Mercado Pago ou o webhook pode reconciliar a mesma operação; nenhuma rotina periódica foi adicionada.

Antes de disponibilizar a mudança, implante em conjunto as regras e as alterações nas funções existentes `criarAssinatura`, `webhookMercadoPago` e `reserveAppointment`. O uso do documento de acesso e das coleções de teste existentes não introduz índices.
