-- GENERERT – ikke rediger. Kilde: framtid-security@aa2d4455dcd8 (03-anon-ingen-skriv.test.sql, sha256: e4385af0c93bf147e81b24a508a3aa23a05f502d090dd686d83aeb55ea655bba)
-- Endringer gjøres i Framtidmedia-no/framtid-security (sql/tests) og synkes med scripts/sync-sql.mjs.
-- ---- framtid-security:start ----
-- Universell sikkerhetstest: anon har ikke skrivetilgang (INSERT, UPDATE, DELETE, TRUNCATE)
-- på tabeller og foreign tables i sjekkede skjemaer (standard: public). INSERT og UPDATE sjekkes også på kolonnenivå (grant insert (kolonne) ...). Offentlige skjemaer der anon skal kunne sende inn data (f.eks. et
-- kontaktskjema) legges i tests_anon_skriv_unntak i _config.sqlinc, med RLS-policy som begrenser.
-- Partisjoner av en tabell i et sjekket skjema tas med selv om partisjonen ligger i et annet skjema (hele forelderkjeden, pg_partition_ancestors).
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
    where (n.nspname in (select skjema from tests_alle_skjemaer)
        or (c.relispartition and exists (
          select 1 from pg_partition_ancestors(c.oid) a
          join pg_class r on r.oid = a.relid join pg_namespace rn on rn.oid = r.relnamespace
          where rn.nspname in (select skjema from tests_alle_skjemaer))))
      and c.relkind in ('r', 'p', 'f')
      and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'e')
      and (has_any_column_privilege('anon', c.oid, 'INSERT')
        or has_any_column_privilege('anon', c.oid, 'UPDATE')
        or has_table_privilege('anon', c.oid, 'DELETE')
        or has_table_privilege('anon', c.oid, 'TRUNCATE'))
      and not exists (select 1 from tests_anon_skriv_unntak u where u.tabell = c.relname and u.skjema = n.nspname)
  $$,
  'anon har ikke skrivetilgang på tabeller i sjekkede skjemaer'
);

select * from finish();
rollback;
