-- ============================================================
-- Cotação salva = resumo do Monte seu Kit (preço cheio do catálogo)
-- ============================================================
-- O Monte seu Kit (e a tabela WEG) somam o preço CHEIO de cada produto
-- (data.preco, ex.: 936,0320…). save_quote_with_items usava a coluna
-- preco numeric(12,2) (936,03) → o subtotal/total salvo em Minhas Cotações
-- saía alguns centavos abaixo do resumo do kit.
--
-- Agora preco_item_catalogo devolve o preço cheio (data.preco) para todos
-- os itens; a estrutura Solo continua com a regra preço/Wp × Wp + R$ 3
-- (ver 20261201120000). Só esta função muda: save_quote_with_items e
-- requote_quote já passam por ela. O subtotal/total da cotação é calculado
-- da soma qtd × preço cheio (igual ao app); o preco_unit de cada linha
-- continua gravado em centavos (coluna numeric(12,2)).

create or replace function public.preco_item_catalogo(p_preco numeric, p_data jsonb, p_kit_data jsonb)
returns numeric
language sql
immutable
as $$
  select case
    when p_preco is null then null
    -- (CASE aninhado: o AND do Postgres não garante a ordem de avaliação;
    -- texto que não for número não pode quebrar o save)
    when coalesce(p_data->>'tipo', '') ilike '%solo%'
         and coalesce(p_kit_data->'panel'->>'potencia', '') ~ '^[0-9]+([.][0-9]+)?$'
      then case
        when (p_kit_data->'panel'->>'potencia')::numeric > 0
          then round(t.cheio * (p_kit_data->'panel'->>'potencia')::numeric + 3, 2)
        else t.cheio
      end
    else t.cheio
  end
  from (
    select case
      when coalesce(p_data->>'preco', '') ~ '^[0-9]+([.][0-9]+)?([eE][-+]?[0-9]+)?$'
        then (p_data->>'preco')::numeric
      else p_preco
    end as cheio
  ) t
$$;
