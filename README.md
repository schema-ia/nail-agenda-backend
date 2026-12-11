# Nail Agenda Backend

`reserveAppointment` é a função autenticada que cria ou reagenda um atendimento em uma transação do Firestore. Quando necessário, a transação também cadastra e vincula a cliente.

O projeto Firebase é `nail-agenda-d3b0c`. A função e o banco Firestore `(default)` ficam em `southamerica-east1`. A ação de salvamento do FlutterFlow chama a função na mesma região.

## Implantação

A implantação requer Node.js 22, uma sessão autorizada no Firebase CLI e o plano Blaze ativo. Confirme que o índice `appointment(empresaId, profissionalId, end)` está `READY` antes de executar o comando.

```sh
npm ci --prefix functions
firebase deploy --only functions:reserveAppointment --project nail-agenda-d3b0c
```

Este repositório inclui somente a configuração de implantação da função. As regras e os índices do Firestore são gerenciados separadamente.
