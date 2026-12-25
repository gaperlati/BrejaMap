# Deploy, operação e testes – BrejaMap

Produção: https://brejamap.vercel.app (Vercel, projeto ligado ao GitHub; todo merge em `master` publica). Banco: Supabase (projeto `marksrnjlviagfteprbd`).

---

## 1. Processo de deploy

1. **Migrações primeiro**. O código novo pode depender de funções/tabelas novas; o merge em `master` publica na hora. Ordem:
   1. Abra o PR e espere o CI ficar verde (lint, tipos, `test:scripts`, `test:db` e build, em `.github/workflows/ci.yml`).
   2. Se o PR traz migração nova em `supabase/migrations/`, rode-a no **SQL Editor** do Supabase (ou `supabase db push`) **antes** do merge. Toda migração pode ser rodada de novo, mas refazer uma antiga exige rodar também as seguintes, em ordem: a 004 sozinha depois da 005 recria a versão antiga de `update_venue_and_prices` ao lado da nova, e toda edição passa a responder 500 até a 005 rodar outra vez.
   3. Faça o merge; a Vercel publica.
   4. Faça a verificação pós-deploy (seção 3).
2. **Banco novo do zero**: rode `001` a `006` em ordem e importe os bares do OSM (`npm run import:osm`, ver [osm-import.md](./osm-import.md)). Não há mais seed de bares de exemplo.
3. **Variáveis** (Vercel → Settings → Environment Variables; lista comentada em `.env.example`): obrigatórias `NEXT_PUBLIC_GOOGLE_MAPS_API_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `USER_EDITS_ENABLED=true`. Opcionais: `NEXT_PUBLIC_GOOGLE_CLIENT_ID`, `NEXT_PUBLIC_TURNSTILE_SITE_KEY`, `CONTACT_EMAIL`, `RATE_LIMIT_SALT`, `ADMIN_EMAILS`, `AI_GATEWAY_API_KEY`, `MENU_PHOTO_MODEL`, `MENU_PHOTO_DAILY_LIMIT`. Mudou variável → faça redeploy.
4. **Emergência**: para parar as edições, ver [Desligar escritas](#desligar-escritas); para voltar atrás, [Desfazer edições](#desfazer-edições).

### Pendências do rollout desta versão (migração 005)

- [x] Rodar `supabase/migrations/005_price_freshness_and_venue_tags.sql` em produção **antes** do merge do PR que a introduz (feito em 06/11/2026; ver o próximo item). Sem ela: o mapa carrega (sem datas nem avaliações), mas criar/editar bar, confirmar preço, favoritos e avaliações respondem 500.
- [ ] Rodar **de novo** o arquivo 005 inteiro, na versão final do PR, **antes** do merge: ele mudou depois de 06/11 (acesso da `service_role` às tabelas e regras de quando uma edição conta). É seguro repetir: preços, datas, favoritos e avaliações ficam como estão. Sem o acesso, favoritos e avaliações respondem 500. Para conferir (tudo deve ser `true`):

  ```sql
  select t as tabela, bool_and(has_table_privilege('service_role', 'public.' || t, p)) as api_tem_acesso
  from unnest(array['venues', 'beer_prices', 'write_rate_limits', 'favorites', 'ratings']) as t,
       unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE']) as p
  group by t order by t;
  ```

- [ ] Supabase → Authentication → URL Configuration → **Redirect URLs**: incluir `https://brejamap.vercel.app/**` (o login pelo Google com redirecionamento e o link do e-mail agora podem voltar para `/conta`; sem isso o Supabase volta para a página inicial, e o login funciona do mesmo jeito).
- [ ] Opcional: `AI_GATEWAY_API_KEY` (Vercel → AI Gateway → API Keys) para ligar “Ler cardápio por foto”.
- [ ] Opcional: `ADMIN_EMAILS` com o(s) e-mail(s) de moderação para usar `/admin`.
- [ ] Opcional: ativar **Web Analytics** e **Speed Insights** no painel da Vercel (o código já está pronto).

---

## 2. Monitoramento

- **Erros de API (5xx)**: Vercel → projeto → **Logs**, filtrar por status `5xx` ou pelas mensagens `Supabase rpc ... error`, `AI Gateway answered ...`. Toda rota loga a causa no servidor e devolve só uma mensagem genérica ao cliente. `... not found: run supabase/migrations/...` indica migração faltando.
- **Falhas do mapa**: evento `map_load_error` no Vercel Web Analytics (Events), com `reason` = `script_error` (chave/restrição do Google Maps), `timeout` ou `missing_key`.
- **Desempenho**: Speed Insights (Web Vitals reais).
- **Uso do Supabase**: Supabase → Reports / Usage (banco, egress, Auth). Vale configurar alertas de uso no plano da conta (pendente, dono).
- **Custo da IA**: Vercel → AI Gateway → uso por modelo. O teto do app é `MENU_PHOTO_DAILY_LIMIT` (padrão 200 leituras/dia no site todo; `0` desliga).
- **Moderação**: `/admin` (com `ADMIN_EMAILS`) ou `select id, name, last_edited_at from venues where needs_review order by last_edited_at desc nulls last;`.

### Desligar escritas

O mapa continua no ar, só leitura. Na hora, pelo **SQL Editor** do Supabase:

```sql
revoke execute on function public.consume_write_rate_limits(jsonb) from service_role;
```

Sem essa função a API recusa com erro toda escrita de usuários; só o `/admin` continua funcionando. Para voltar (rodar de novo a 004 ou a 006 também religa):

```sql
grant execute on function public.consume_write_rate_limits(jsonb) to service_role;
```

Para deixar desligado com a mensagem certa no app (“temporariamente desativado”), defina também `USER_EDITS_ENABLED=false` na Vercel e faça redeploy: uma variável alterada só vale para deploys novos.

### Desfazer edições

Desde a migração 006, a versão anterior de preços, happy hour, atributos e horário fica guardada por 180 dias em `venue_history`. No **SQL Editor** do Supabase, troque a data (horário de Brasília = `-03`) e rode:

```sql
-- Um bar, como estava naquele momento (o id aparece na tabela venues):
select public.restore_venue('<id do bar>', timestamptz '2026-12-25 03:00-03');

-- Todos os bares cuja última edição foi anônima e depois daquele momento:
select v.name, public.restore_venue(v.id, timestamptz '2026-12-25 03:00-03')
from public.venues v
where v.last_edited_at > timestamptz '2026-12-25 03:00-03'
  and v.last_edited_by is null
  and v.created_at <= timestamptz '2026-12-25 03:00-03';
```

A segunda consulta desfaz também as edições anônimas corretas do período. Uma restauração também fica no histórico: para desfazê-la, restaure para um momento logo antes dela. O que mudou antes de a 006 rodar não pode ser recuperado.

---

## 3. Verificação pós-deploy (rápida)

1. `https://brejamap.vercel.app` abre o mapa; “Buscar bares” em São Carlos e em São Paulo carrega pins.
2. Abrir um bar com preço: aparecem “Atualizado há X dias” e “Ainda é esse preço?”.
3. `GET /api/venues?bounds=-22.05,-47.95,-21.98,-47.85` responde 200 com `venues` (preços com `id` e `updatedAt`).
4. `/conta` e `/privacidade` abrem; `/admin` mostra “Acesso restrito” para quem não é moderador.
5. Com login: favoritar um bar e dar uma nota; recarregar e conferir que os dois continuam lá.
6. Logs da Vercel sem 5xx novos.

---

## 4. Duplicatas do OpenStreetMap (São Paulo)

O ROADMAP lista 4 pares prováveis (mesmo nome, menos de 25 m). Desde esta versão o `GET /api/venues` já mostra cada par como **um só bar** (`collapseOsmNearDuplicates`), sem apagar nada. Apagar linhas no banco **não** é recomendado: a importação usa `ON CONFLICT (external_id) DO NOTHING`, então um elemento apagado volta na próxima importação.

Evidência coletada em 31/10/2026 (leitura em produção): Bar do Julião (8,1 m, mesma rua), Relica's - Rock & Bar (0 m, mesma rua), Boteco Ouzar (9,9 m, mesmo endereço) e Hocca Bar (23,6 m, sem endereço), nenhum com preço. São duplicatas reais do OSM e todas ficam abaixo dos 25 m da junção.

Para levantar evidências de novo (somente leitura):

```sql
select a.external_id as id_a, b.external_id as id_b, a.name,
       a.lat as lat_a, a.lng as lng_a, b.lat as lat_b, b.lng as lng_b,
       round((6371000 * sqrt(power(radians(b.lat - a.lat), 2)
         + power(radians(b.lng - a.lng) * cos(radians((a.lat + b.lat) / 2)), 2)))::numeric, 1) as metros,
       (select count(*) from beer_prices p where p.venue_id = a.id) as precos_a,
       (select count(*) from beer_prices p where p.venue_id = b.id) as precos_b
from venues a
join venues b on a.source = 'osm' and b.source = 'osm' and a.id < b.id
  and lower(btrim(a.name)) = lower(btrim(b.name))
  and abs(a.lat - b.lat) < 0.0005 and abs(a.lng - b.lng) < 0.0005
order by metros;
```

Se um dia for preciso unir de fato (ex.: um dos dois recebeu preços e o outro aparece separado em outra área), a decisão e a execução ficam com o operador do banco, conferindo cada par no openstreetmap.org.

---

## 5. Roteiro de teste manual (celular e desktop)

Os testes automatizados cobrem a lógica (filtros, horários, frescor, validação, handlers das rotas com dublês) e o SQL (PGlite), mas não a interface no navegador. Antes de anunciar uma versão, percorra:

- [ ] Mapa: abrir, permitir/negar localização, “Onde estou”, pan/zoom carregando pins, aviso de zoom em área densa.
- [ ] Busca de endereço no topo.
- [ ] Filtros: preço máximo, tipo, bairro, happy hour; ordenações (incluindo “Melhor avaliação”); lista vazia com “Adicionar bar”.
- [ ] Detalhe do bar: tags, preços com data, “Sim” (mensagem “Confirmado agora”), “Não, corrigir” abre o editor, horário recolhível, “Como chegar”, “Sinalizar preços incorretos”.
- [ ] Editar preços: mudar um preço e conferir que os outros mantêm a data; ml preservado; Sim/Não/Não sei; horário com virada da meia-noite.
- [ ] Adicionar bar: login (Google e código por e-mail), local no mapa + “Confirmar local”, preços, atributos, salvar.
- [ ] Ler cardápio por foto (com `AI_GATEWAY_API_KEY`): foto boa, foto sem cardápio, foto grande; conferir que nada é salvo sem “Salvar”.
- [ ] Minha conta: login, favoritar/desfavoritar no detalhe, lista em `/conta`, Remover, Sair.
- [ ] Avaliação: dar, trocar e remover nota; média só com 3+ notas.
- [ ] Sinalizar um bar e mudar um preço dele sem login: continua em `/admin`; repetir com login: sai da fila.
- [ ] `/admin` com e sem `ADMIN_EMAILS`; editar os preços de um bar da fila em outra aba e tocar em “Preços conferidos”: a página avisa e recarrega a fila.
- [ ] Com Web Analytics ligado, entrar pelo link do e-mail com a aba Rede aberta: nenhuma requisição para `/_vercel/` contém `access_token`.
- [ ] `/privacidade` atualizada.
