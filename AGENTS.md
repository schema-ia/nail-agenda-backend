# Backend da Schema Agenda

A main de schema-ia/nail-agenda-backend é a fonte oficial de todas as alterações e implantações do backend. Comece na revisão atual dessa main, rode os testes nos emuladores e documente a revisão aprovada. Implante somente a partir da main após autorização específica para produção. Nunca substitua as funções por cópias do FlutterFlow.

As operações de cliente e de reserva compartilham a callable reserveAppointment e a transação por telefone. Não permita gravações diretas de cliente que ignorem essa proteção. Antes de restringir regras em produção, confira que o aplicativo já utiliza o novo contrato e planeje a transição de versões antigas.

O comando `node tools/flutterflow-reservation.js` emite o espelho autocontido da função existente para o Builder. Sincronize o espelho e as versões das dependências após validar a main. Não implante pelo Builder.
