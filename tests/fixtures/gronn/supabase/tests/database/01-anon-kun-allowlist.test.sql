-- GENERERT – ikke rediger. Kilde: framtid-security@8d36dad47a2a (01-anon-kun-allowlist.test.sql, sha256: 1ad3e65330506ba96ad206cf5c5fab50cf4ed6b578e6775b2f9a976587a92016)
-- Endringer gjøres i Framtidmedia-no/framtid-security (sql/tests) og synkes med scripts/sync-sql.mjs.
-- ---- framtid-security:start ----
-- Universell sikkerhetstest: anon har bare EXECUTE på funksjoner i en eksplisitt allowlist.
-- Allowlisten matcher på FULL signatur, f.eks. 'public.er_epost_tilgjengelig(text)', slik at en ny overload
-- ikke arver godkjenningen. Feilmeldingen fra testen skriver signaturen i nøyaktig riktig format.
-- Allowlisten (tests_anon_funksjon_allowlist i _config.sqlinc) skal komme fra en gjennomgang av
-- kallsteder i koden, ikke fra RLS alene, og være godkjent av et menneske.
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
    select format('%s.%s(%s)', n.nspname, p.proname, coalesce((select string_agg(format_type(t, null), ', ' order by o) from unnest(string_to_array(nullif(p.proargtypes::text, ''), ' ')::oid[]) with ordinality as u(t, o)), ''))
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in (select skjema from tests_alle_skjemaer)
      and p.prokind in ('f', 'p')
      and has_function_privilege('anon', p.oid, 'EXECUTE')
      and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
      and format('%s.%s(%s)', n.nspname, p.proname, coalesce((select string_agg(format_type(t, null), ', ' order by o) from unnest(string_to_array(nullif(p.proargtypes::text, ''), ' ')::oid[]) with ordinality as u(t, o)), '')) not in (select funksjon from tests_anon_funksjon_allowlist)
  $$,
  'anon har bare EXECUTE på funksjoner i allowlisten'
);

select * from finish();
rollback;
