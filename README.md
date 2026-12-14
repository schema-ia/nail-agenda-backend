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
