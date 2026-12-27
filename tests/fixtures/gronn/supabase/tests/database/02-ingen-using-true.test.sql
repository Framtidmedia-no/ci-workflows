-- GENERERT – ikke rediger. Kilde: framtid-security@aa2d4455dcd8 (02-ingen-using-true.test.sql, sha256: 184fd3f4d94c695a48a90d7bcb2f4fda380af4a9fc742cfe72db799fe3bd2914)
-- Endringer gjøres i Framtidmedia-no/framtid-security (sql/tests) og synkes med scripts/sync-sql.mjs.
-- ---- framtid-security:start ----
-- Universell sikkerhetstest: ingen RLS-policy med using (true) / with check (true) i sjekkede skjemaer (standard: public),
-- unntatt policyer som bare gjelder service_role og (tabell, kommando)-par i tests_using_true_unntak
-- (typisk SELECT på offentlige oppslagstabeller; begrunnelse skrives i _config.sqlinc). Unntaket gjelder
-- bare den kommandoen: en skrivepolicy med true på samme tabell flagges fortsatt.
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
    select format('%I.%I: %I', schemaname, tablename, policyname)
    from pg_policies
    where (schemaname in (select skjema from tests_alle_skjemaer)
        or exists (
          select 1 from pg_partition_ancestors(to_regclass(format('%I.%I', schemaname, tablename))) a
          join pg_class r on r.oid = a.relid join pg_namespace rn on rn.oid = r.relnamespace
          where rn.nspname in (select skjema from tests_alle_skjemaer)))
      and (replace(coalesce(qual, ''), ' ', '') in ('true', '(true)')
        or replace(coalesce(with_check, ''), ' ', '') in ('true', '(true)'))
      and roles <> array['service_role']::name[]
      and not exists (select 1 from tests_using_true_unntak u where u.tabell = tablename and u.skjema = schemaname and u.kommando = cmd)
  $$,
  'ingen policy med using (true) utenfor unntakslisten'
);

select * from finish();
rollback;
