# Cargas e canhotos da Panebras

## Comportamento esperado

A cada intervalo o worker consulta o CIGAM e avalia as cargas. Uma consulta de canhotos ainda em execução não impede o próximo lote de cargas. Há no máximo um envio em lote e uma varredura de canhotos por processo. A fila de reprocessamento aguarda a conclusão da varredura anterior para evitar duas gravações na mesma fila. O modo `SYNC_ONCE=true` aguarda as duas etapas.

Use uma única instância do worker por diretório de dados. O índice de correlações é local ao processo e se recompõe a partir dos logs no primeiro uso, na mudança do dia e após expurgo. Os arquivos de log, o mapa de códigos e a fila de pendências precisam sobreviver à publicação. Um mapa ilegível interrompe a criação de rotas para evitar duplicações.

No ASMX com `CIGAM_REQUIRE_RECEIPT_ATTACHMENT=true` (padrão), o worker grava o código de roteirização e a situação da carga pelos endpoints próprios. Não cria nota INT sem anexo nem envia um acompanhamento de status sem URL. A rota permanece na consulta de canhotos enquanto a foto estiver pendente. Para instalações que aceitam acompanhamento sem anexo, configure `false`. A opção não altera o cliente REST.

## Diagnóstico de 30/12/2026

Na consulta autenticada ao monitor, o dia 30 tinha 16 eventos, todos no sentido WayData → CIGAM. A última varredura informou 8.085 rotas pendentes, 402 capas, 2.054 resultados e 524 canhotos com URL. A consulta de capas do Kaivor limitada ao dia 30 retornou zero. As janelas de datas dessas duas consultas são diferentes.

No dia 29, os três ciclos concluídos duraram aproximadamente 2h34, 2h59 e 3h56. Houve 242 eventos de erro de anexo no sentido CIGAM → WayData. Um erro de acompanhamento pode aparecer depois da criação de uma rota. Antes de qualquer reenvio, concilie o mapa local com os registros da WayData e do CIGAM.

No código anterior, a consulta de canhotos e as buscas repetidas por confirmações no histórico precediam a descoberta de cargas. Isso podia atrasar o envio por várias horas. Os registros publicados não permitem atribuir uma duração exata a cada etapa antiga. A versão corrigida inclui a duração da descoberta, do processamento de cada remessa, da consulta de capas e da conferência de canhotos.

O Kaivor leu as 13 páginas do CIGAM para 30/12. As 100 linhas resultaram em 124 remessas e 316 códigos de cliente distintos em 496 referências. As requisições sequenciais somaram 24,1 s de tempo de API. Em outra execução, a leitura de duas páginas por vez levou 15,1 s incluindo o Kaivor. As medições foram feitas em momentos diferentes. A simulação local com essas respostas gerou 124 vínculos e nenhuma falha. As gravações foram simuladas.

## Configuração e teste de desempenho

- `SYNC_CONCURRENCY` limita o processamento de remessas. O envio de canhotos usa até duas tarefas, respeitando um limite menor. As duas etapas podem se sobrepor em ciclos diferentes.
- `SYNC_READ_CONCURRENCY` permite ajustar a leitura sem aumentar a concorrência de gravação. Aceita de 1 a 4. O CIGAM usa no máximo duas consultas de páginas simultâneas. A WayData usa até quatro consultas de rotas. Se a variável for omitida, vale `SYNC_CONCURRENCY` até o limite de quatro.
- Para testar duas leituras mantendo a escrita sequencial em cada etapa, use `SYNC_CONCURRENCY=1` e `SYNC_READ_CONCURRENCY=2`. Observe a latência e as respostas HTTP 429 antes de ampliar a concorrência. Uma página com falha interrompe a descoberta do lote. Uma remessa inválida é registrada individualmente e as demais continuam.
- A fila histórica avança até 100 códigos por varredura. Com 8.085 pendências e intervalo de 30 minutos, uma volta completa precisa de 81 varreduras, cerca de 40,5 horas se não houver atrasos. As capas da janela recente são consultadas em toda varredura. O indicador de rotas pendentes reflete o último sinal do serviço, independentemente dos filtros de eventos.
- Execute `pnpm exec tsx scripts/benchmark-flow.ts` na raiz para repetir o teste isolado. O script usa APIs simuladas e um diretório temporário. O primeiro cenário cobre 40 remessas, os respectivos comprovantes e um reinício. O segundo simula 123.840 eventos em 180 dias, 8.085 rotas históricas e 402 rotas adicionais, com 2.054 resultados e 524 comprovantes já gravados.

## Publicação e verificação

1. Pare o worker anterior e preserve o arquivo de ambiente, os logs e o diretório de dados completo, incluindo `runtime/route-map.json` e `runtime/pending-receipt-routes.json`. Registre a versão anterior para reversão.
2. Publique worker e monitor da mesma versão conforme [operação no IIS](IIS_WINDOWS.md). Valide o caminho de dados compartilhado e o modo de sincronização antes de iniciar. Não execute um segundo worker local com credenciais de produção.
3. Confira no monitor as etapas de cargas e canhotos. O sinal é atualizado a cada 30 segundos durante trabalho ativo. A métrica de rotas conta correlações distintas de criação e atualização bem-sucedidas no período. O botão Atualizar recarrega os eventos.
4. No Kaivor, use a [coleção de diagnóstico](kaivor-diagnostico.postman_collection.json) com as variáveis dia (AAAA-MM-DD), unidade e pagina. Configure a chave Authorization do CIGAM e o bearer da WayData em autenticação criptografada, cada qual na requisição correspondente. A consulta de saúde sem sessão deve retornar 401 quando o login estiver habilitado.
5. Percorra as páginas declaradas pelo CIGAM. Compare o número de cada remessa com a capa correspondente na WayData e o mapa local. Código de execução da rota e código de roteirização são diferentes. Uma falha de acompanhamento pode ocorrer depois de a WayData aceitar a carga.
6. Para pendências de dias anteriores, confira a janela de CIGAM_LOOKBACK_DAYS e CIGAM_START_DATE. Não amplie a janela nem reenvie em massa sem reconciliar o que já existe no destino.
7. Se houver divergências, interrompa o worker e investigue os vínculos antes de voltar à versão anterior. Preserve os códigos gravados desde o início da publicação. Restaurar um mapa desatualizado pode repetir criações.
