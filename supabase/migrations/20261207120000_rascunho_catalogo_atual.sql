-- ============================================================
-- Rascunho do catálogo: nunca reaproveitar um rascunho de lista antiga
-- ============================================================
-- get_or_create_draft_catalog_version() devolvia o rascunho não publicado
-- mais recente, mesmo que fosse ANTERIOR à lista publicada hoje (copiado
-- de uma lista passada). Editar um produto (ex.: link do datasheet) salva
-- no rascunho e publica — e publicava esse rascunho velho, com o nome e a
-- lista ativa da lista anterior: a lista importada deixava de valer.
-- Agora rascunho anterior à última publicação é ignorado e um novo é
-- copiado da lista publicada atual. (Os rascunhos velhos ficam no banco,
-- sem uso.)

create or replace function public.get_or_create_draft_catalog_version()
returns uuid
language plpgsql
security definer
as $$
declare
  v_draft_id     uuid;
  v_published_id uuid;
  v_published_at timestamptz;
begin
  if not public.is_admin() then
    raise exception 'not authorized';
  end if;

  select id, published_at into v_published_id, v_published_at
  from public.price_catalog_versions
  where is_published
  limit 1;

  -- Só reaproveita rascunho criado DEPOIS da última publicação. Um rascunho
  -- mais antigo foi copiado de uma lista anterior (nome, lista ativa,
  -- produtos): reaproveitá-lo e publicar (ex.: ao salvar o link de um
  -- datasheet) trazia a lista passada de volta pra todos.
  select id into v_draft_id
  from public.price_catalog_versions
  where not is_published
    and (v_published_at is null or created_at > v_published_at)
  order by created_at desc
  limit 1;

  if v_draft_id is not null then
    return v_draft_id;
  end if;

  if v_published_id is not null then
    insert into public.price_catalog_versions
      (label, vigencia_mes, versao, observacao, condicoes, validity_days, is_published, created_by)
    select label, vigencia_mes, versao, observacao, condicoes, validity_days, false, auth.uid()
    from public.price_catalog_versions where id = v_published_id
    returning id into v_draft_id;

    insert into public.price_catalog_products (version_id, codigo, preco, preco_frete, ipi, data)
    select v_draft_id, codigo, preco, preco_frete, ipi, data
    from public.price_catalog_products where version_id = v_published_id;

    insert into public.price_catalog_active_codes (version_id, codigo)
    select v_draft_id, codigo from public.price_catalog_active_codes where version_id = v_published_id;

    insert into public.freight_options (version_id, nome, acrescimo)
    select v_draft_id, nome, acrescimo from public.freight_options where version_id = v_published_id;

    insert into public.discount_defaults (version_id, desconto)
    select v_draft_id, desconto from public.discount_defaults where version_id = v_published_id;
  else
    insert into public.price_catalog_versions (label, is_published, created_by)
    values ('Nova lista', false, auth.uid())
    returning id into v_draft_id;

    insert into public.discount_defaults (version_id, desconto) values (v_draft_id, 0);
  end if;

  return v_draft_id;
end;
$$;
