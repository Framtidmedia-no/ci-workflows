-- GENERERT – ikke rediger. Kilde: framtid-security@aa2d4455dcd8 (05-views-security-invoker.test.sql, sha256: ae318515a4b88bb841c53bfe98ae8cd57bbdabbf68fd9693ab7570631cfc8d10)
-- Endringer gjøres i Framtidmedia-no/framtid-security (sql/tests) og synkes med scripts/sync-sql.mjs.
-- ---- framtid-security:start ----
-- Universell sikkerhetstest: views i sjekkede skjemaer (standard: public) har security_invoker = true.
-- En view kjører med eierens rettigheter og går forbi RLS på tabellene den leser, slik at anon/authenticated
-- kan se rader de ikke skulle. Rett med: alter view public.navn set (security_invoker = true);
-- Godkjente unntak (med begrunnelse) legges i tests_view_unntak i _config.sqlinc.
-- Skjemaer som sjekkes: tests_skjemaer i _config.sqlinc (tom = bare public) pluss tests_private_skjemaer (FRA-2445).
-- Unntakslistene matcher på (skjema, navn). Opprettes her, før konfigen, så en eksisterende _config.sqlinc (som bare
-- har kolonnene tabell/kommando) fortsatt virker: skjema er siste kolonne med standard 'public', og en rad uten skjema
-- gjelder dermed bare public. Unntak for andre skjemaer: insert into tests_rls_unntak values ('tabell', 'crm').
create temp table if not exists tests_rls_unntak (tabell text, skjema text not null default 'public', primary key (skjema, tabell));
create temp table if not exists tests_using_true_unntak (tabell text, kommando text, skjema text not null default 'public', primary key (skjema, tabell, kommando));
create temp table if not exists tests_view_unntak (visning text, skjema text not null default 'public', primary key (skjema, visning));
create temp table if not exists tests_anon_skriv_unntak (tabell text, skjema text not null default 'public', primary key (skjema, tabell));
create temp table if not exists tests_skjemaer (skjema text primary key);
create temp table if not exists tests_private_skjemaer (skjema text primary key);
\ir _config.sqlinc
insert into tests_skjemaer select 'public' where not exists (select 1 from tests_skjemaer);
create or replace temp view tests_alle_skjemaer as select skjema from tests_skjemaer union select skjema from tests_private_skjemaer;
begin;
select plan(1);

select is_empty(
  $$
    select format('%I.%I', n.nspname, c.relname)
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname in (select skjema from tests_alle_skjemaer)
      and c.relkind = 'v'
      and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'e')
      and not (coalesce(c.reloptions, '{}') && array['security_invoker=true', 'security_invoker=on'])
      and not exists (select 1 from tests_view_unntak u where u.visning = c.relname and u.skjema = n.nspname)
  $$,
  'alle views i sjekkede skjemaer har security_invoker'
);

select * from finish();
rollback;
