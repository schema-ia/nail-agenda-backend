# Nail Agenda Backend

`reserveAppointment` é a função autenticada que cria ou reagenda um atendimento em uma transação do Firestore. Quando necessário, a transação também cadastra e vincula a cliente.

O projeto Firebase é `nail-agenda-d3b0c`. A função e o banco Firestore `(default)` ficam em `southamerica-east1`. A ação de salvamento do FlutterFlow chama a função na mesma região.

## Implantação

A implantação requer Node.js 22, uma sessão autorizada no Firebase CLI e o plano Blaze ativo. Confirme que o índice `appointment(empresaId, profissionalId, end)` está `READY` antes de executar o comando.

```sh
npm ci --prefix functions
firebase deploy --only functions:reserveAppointment --project nail-agenda-d3b0c
```

O comando acima afeta somente a função de reserva. A ativação do Retorno Inteligente exige também as regras, os índices e as funções descritos abaixo.

## Retorno Inteligente

O documento `smartReturn/{sha256([empresaId, customerId, servicoId])}` é uma projeção por empresa, cliente e serviço. Guarda o atendimento concluído mais recente, a profissional, datas em dias civis de São Paulo e os estados `pending`, `contacted`, `snoozed`, `booked` e `disabled`. `dueDay` é a previsão original do ciclo. O adiamento mantém essa previsão e só muda a visibilidade. A desativação mantém a projeção e suas datas, sem exibir alertas. A projeção nunca substitui o histórico de atendimentos.

- `reserveAppointment` conserva as travas por profissional e as validações de sobreposição e expediente. Recalcula os pares afetados na mesma transação. Aceita o campo manual legado quando enviado por versões antigas.
- `updateAppointmentOutcome` conclui, cancela ou registra falta e atualiza o retorno na mesma transação. Também registra pagamentos, com validação da situação, valor e duplicidade. `syncReturnAppointment` cobre gravações de versões antigas do app.
- `syncReturnService` reconcilia o serviço quando ele muda. Na primeira ativação ou reativação, pagina os concluídos daquele serviço para incluir clientes existentes. Nas demais edições, usa suas projeções. Cada reconciliação lê a configuração atual e limita as consultas aos candidatos mais recentes do par.
- `updateSmartReturn` verifica a titularidade e o ciclo atual antes de atualizar contato ou adiamento. O WhatsApp permanece manual.
- `processarRetornosDiarios` é a única função agendada. Executa às 05h em `America/Sao_Paulo`, em `southamerica-east1`, com 256 MiB, zero instâncias mínimas, uma instância máxima e até nove minutos. Consulta somente `nextProcessAt` elegível. Pagina de 100 em 100 e agrupa até dez transações concorrentes. Cada transação relê a projeção antes de atualizá-la. Uma repetição recomeça pelos registros ainda elegíveis. Pendências vencidas continuam visíveis sem gravações diárias de troca de categoria.

O campo `returnIntervalDays` usa inteiros positivos para ativar o retorno. A ausência do campo, um valor nulo, vazio ou zero indicam serviço sem lembrete. Nenhum cadastro existente precisa ser atualizado. Os controles podem ser lidos apenas pela empresa autenticada. Gravações diretas são proibidas. Os campos de sincronização são exclusivos do backend.

### Índices

Além dos índices existentes registrados no manifesto, o fluxo usa:

| Coleção | Campos |
| --- | --- |
| `appointment` | `empresaId ASC, customerId ASC, servicoId ASC, status ASC, start DESC` |
| `smartReturn` | `empresaId ASC, listed ASC, displayDay ASC` |
| `smartReturn` | Índice automático de campo único em `nextProcessAt` |

Confira os índices atuais e as regras implantadas imediatamente antes de aplicar o manifesto. Preserve recursos que tenham sido adicionados na produção depois deste commit. Aguarde os novos índices ficarem prontos antes de implantar as funções. O Firebase CLI deve usar uma sessão autorizada. A aprovação abrange as regras e os dois novos índices, a atualização de `reserveAppointment`, as cinco novas funções, e os recursos gerenciados de Cloud Scheduler, Eventarc, Pub/Sub e Cloud Run exigidos pelas funções de segunda geração. Nenhuma etapa publica o aplicativo.

### Validação local

Inicie um emulador Firestore limpo com as regras deste repositório e execute com Node.js 22:

```sh
npm ci --prefix functions
FIRESTORE_EMULATOR_HOST=127.0.0.1:8787 node --test functions/test/returns.test.js
```

O teste usa o projeto fictício `demo-smart-returns`. Nenhum cenário usa dados reais. Inclui regras com dois usuários, disputa simultânea por um horário, expediente, reagendamento entre serviços, histórico manual, vencimentos, conclusão com pagamento e reexecução idempotente.

### Volume diário estimado

Premissa: cinco controles com expiração de contato ou adiamento por empresa por dia. Cada controle expirado custa uma leitura na consulta paginada, uma leitura transacional e até uma gravação. Assim, o processamento custa cerca de **1.000 leituras / 500 gravações** para 100 empresas, **10.000 / 5.000** para 1.000 e **100.000 / 50.000** para 10.000. Consultas vazias podem acrescentar uma leitura mínima por execução. Cada expiração de reserva acrescenta as leituras do serviço e das duas consultas limitadas de atendimentos. Os números excluem visitas às telas, mutações durante o expediente, verificações de índices, retentativas e a carga histórica de um serviço recém-ativado.
