-- GENERERT – ikke rediger. Kilde: framtid-security@8d36dad47a2a (00-rls-paa-alle-tabeller.test.sql, sha256: e67010c51b84d45467a509dacd60af835cbfbf435e8d1dc77bc68d10f00dc2e4)
-- Endringer gjøres i Framtidmedia-no/framtid-security (sql/tests) og synkes med scripts/sync-sql.mjs.
-- ---- framtid-security:start ----
-- Universell sikkerhetstest: RLS er på i alle tabeller i alle skjemaene som er oppgitt (standard: public).
-- Flere skjemaer (f.eks. crm, crm_privat, crm_del) oppgis i _config.sqlinc: tests_skjemaer og tests_private_skjemaer.
-- Et oppgitt skjema som ikke finnes feiler testen (ellers ville en skrivefeil gitt grønn test uten å sjekke noe).
-- Partisjoner sjekkes også: RLS på den partisjonerte tabellen dekker ikke direkte tilgang til partisjonen.
-- Unntak (med begrunnelse) legges i tests_rls_unntak i _config.sqlinc.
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
      and c.relkind in ('r', 'p')
      and not c.relrowsecurity
      and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'e')
      and not exists (select 1 from tests_rls_unntak u where u.tabell = c.relname and u.skjema = n.nspname)
    union all
    select format('skjemaet %I finnes ikke (sjekk tests_skjemaer / tests_private_skjemaer i _config.sqlinc)', a.skjema)
    from tests_alle_skjemaer a
    where not exists (select 1 from pg_namespace n where n.nspname = a.skjema)
  $$,
  'RLS er på i alle tabeller i de oppgitte skjemaene'
);

select * from finish();
rollback;
