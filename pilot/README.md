# Piloto de confirmação por WhatsApp

O piloto usa o projeto Firebase `nail-agenda-d3b0c` em `southamerica-east1`. A primeira etapa termina com a confirmação recebida, o toque em **Confirmar presença** e a atualização na Agenda. Mantenha `remindersEnabled: false` até validar essa etapa.

## Validação local da fila

Com Firestore Emulator iniciado no projeto fictício `demo-nail-whatsapp`, Node 22 e dependências instaladas em `functions/`, rode na raiz do repositório:

```sh
FIRESTORE_EMULATOR_HOST=127.0.0.1:8182 node --test functions/whatsapp-queue.test.js
```

O teste passa pelo callable e pelo cliente HTTP real do SDK do Cloud Tasks, apontado para um servidor local. Ele verifica a ordem entre gravação e enfileiramento, cliente nova, cliente existente, repetição da requisição, indisponibilidade da fila, recuperação e ausência de aceite.

## Preparação após aprovação

1. Compare o código da `reserveAppointment` implantada com o GitHub e com a versão de horários de trabalho no FlutterFlow. Preserve a versão de horários ao integrar uma divergência. Use a CLI autenticada e confira a região, a geração e as contas de execução.
2. Confirme as APIs de Cloud Functions, Cloud Run, Cloud Build, Artifact Registry, Firestore, Secret Manager, Cloud Tasks e Cloud Scheduler. Mantenha as regras de isolamento por empresa e de escrita da reserva pelo backend. Confira que regras efetivas vedam acesso dos clientes a `whatsappConfig/{id}` e `whatsappOutbox/{id}` e impedem o cliente de escrever os campos de confirmação da reserva.
3. Verifique o índice de conflitos existente `appointment(empresaId ASC, profissionalId ASC, end ASC)`. Crie o índice de coleção `whatsappOutbox(state ASC, dueAt ASC)` para recuperação diária, preservando os índices existentes.
4. Configure `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_APP_SECRET` e `WHATSAPP_VERIFY_TOKEN` no Secret Manager. Vincule acesso somente às respectivas funções. Implante `sendWhatsAppNotifications` como fila privada e conceda `roles/cloudtasks.enqueuer` às contas de execução da reserva e da rotina diária. O SDK usa a conta de execução para o OIDC da tarefa. Conceda a essas contas permissão para agir como a respectiva identidade OIDC e `roles/run.invoker` no serviço de envio. Confira o papel do agente de serviço do Cloud Tasks.
5. Implante `whatsappWebhook`, `recoverWhatsAppNotifications` e a atualização de `reserveAppointment`. O webhook é público e valida a assinatura da Meta. Use a URL exibida pelo deploy como callback, o valor do segredo de verificação e o evento `messages`. Confirme a assinatura do app no WABA usado pelo remetente.
6. Configure pelo backend o documento privado `whatsappConfig/pilot` com `active: false`, `empresaId`, `customerId` da ficha fictícia, `recipient` em E.164, `phoneNumberId` do remetente de teste, `graphVersion` suportada e `remindersEnabled: false`. Após a aprovação do envio, confirme o aceite na ficha e habilite `active` imediatamente antes do teste. O primeiro disparo ocupa a autorização de envio único. A confirmação válida desativa o piloto na mesma transação que atualiza a Agenda. Ausência de configuração desativa o recurso.
7. No WABA do remetente, confirme que o modelo [nail_agenda_confirmacao](confirmacao.pt_BR.json) está aprovado em `pt_BR`. O botão precisa chegar à única destinatária verificada. Se a Meta bloquear o modelo de utilidade nesse WABA de teste, a alternativa é um WABA com remetente registrado e autorizado, o mesmo modelo aprovado, o app inscrito em `messages` e permissão `whatsapp_business_messaging`. Só migre ou desvincule o número do salão com aprovação específica.

Após a aprovação do primeiro envio, salve um agendamento com a ficha fictícia pela tela e confira os dados da mensagem. Peça à destinatária que toque em **Confirmar presença** e confira **Confirmado pela cliente** na Agenda. Mantenha o aplicativo sem publicação.
