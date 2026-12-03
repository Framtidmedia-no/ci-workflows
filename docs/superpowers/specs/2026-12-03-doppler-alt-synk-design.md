---
created: 2026-12-03
status: utkast
---

# Doppler som eneste kilde — alt synkes, alt verifiseres

## Hvorfor

Doppler skal være eneste kilde for alle nøkler i Framtid Tech AS og Gange-Rolv AS. I dag når Doppler bare
Vercel, GitHub og Supabase edge secrets, og heller ikke de fullt ut. Supabase Vault og Supabase Auth har ingen
sync. Ved rotasjon råtner kopiene stille:

- GR Catering: Vault `edge_service_key` var gammel fra 16.11 til 03.12. All ordre-e-post feilet med 401.
- Gaver: Vault `order_webhook_secret` var ulik edge-secreten. Neste ordre ville ikke gitt varsel.
- Resend-rotasjon krever i dag manuell `smtp_pass` per app i Supabase Auth.

Frank (03.12.2026): «alt vi bruker skal ha sync fra doppler. Også vercel, github etc. Også supabase auth må vi
da ha en plan så den alltid har rett api».

## Mål

1. Hver nøkkel som brukes et sted, har Doppler som kilde og en automatisk vei dit, for alle fem flater:
   Vercel, GitHub Actions, Supabase edge secrets, Supabase Vault og Supabase Auth.
2. Synken skriver selv til prod når Doppler endres (Franks valg 03.12), verifiserer med et ekte kall og
   varsler i Slack bare når noe feiler.
3. En nattlig driftsrapport viser alle avvik i alle fem flater, slik at nye hull oppdages uten at noe må brekke først.
4. Nye prosjekter får dette fra start (skills er oppdatert 03.12: `doppler-framtidtech`, `kickstart`, `framtid-nytt-prosjekt`).

## Ikke-mål

- Bygge egen sync der Doppler har innebygd sync (Vercel, GitHub, edge). Der er jobben å koble til og rydde.
- Helges org (ykbyywrybfvznrduobbr, Hallskjerm, myrvoll-lunde), Framtid-Tech-Helge-repoer og arkiverte repoer.
- Verdier som appen selv skriver ved kjøring (f.eks. framtid-oppgaver sine Supermetrics-tokens i Vault).
- Konfig som ikke er hemmelig (URL-er, flagg) trenger ikke synk med mindre de speiler en Doppler-verdi.

## Anti-mål (feil selv om det «virker»)

- En secret-verdi i logg, PR, kommando eller transkript.
- Framtid og Gange-Rolv i samme workflow, samme token eller samme Slack-kanal.
- En synk som skriver uten å verifisere, eller som «verifiserer» bare med lik verdi.
- Ett sentralt token som kan skrive til alle prod-databaser uten begrensning til et eget GitHub-miljø.
- Oppstått stillhet: en feilet synk som ikke varsler.

## Tilnærminger vurdert

- **A. Per repo** (som GR-2391/GR-2392): nær appen, men 10–15 kopier å vedlikeholde.
- **B. Sentral per selskap** — valgt av Frank 03.12. Én synk for Framtid, én for Gange-Rolv, med et register.
  Ny nøkkel eller nytt prosjekt = én linje i registeret.
- **C. Blanding** (Auth sentralt, Vault per repo): to mønstre å forstå.

## Design (B)

### To instanser, samme kode

| | Framtid Tech AS | Gange-Rolv AS |
|---|---|---|
| Repo | `Framtidmedia-no/ci-workflows` | nytt `Gange-Rolv-AS/gr-drift-synk` (eller eksisterende GR-driftsrepo) |
| GitHub-miljø | `doppler-synk` (bare `main`) | `doppler-synk` (bare `main`) |
| Slack | Framtid-varsling | Slack GR |
| Kuma | push-monitor «Doppler-synk Framtid» | push-monitor «Doppler-synk GR» |

Koden ligger i ci-workflows og hentes SHA-pinnet av GR-instansen. Ingen GR-data eller GR-nøkler i Framtid-repoet.

### Register (`doppler-synk.json` i hver instans)

Per mål: Doppler-prosjekt/config/nøkkel → mål-type (`vault` | `auth`) → Supabase-ref + navn/felt →
verifisering. Eksempel:

```json
{ "doppler": "gange-rolv-catering/prd/SUPABASE_SERVICE_ROLE_KEY",
  "mål": { "type": "vault", "ref": "zxcrpsvvssdjrkwbyefs", "navn": "edge_service_key" },
  "verifiser": { "type": "http", "url": "https://zxcrpsvvssdjrkwbyefs.supabase.co/functions/v1/edge-helse", "forvent": [200] } }
{ "doppler": "gange-rolv-catering/prd/RESEND_API_KEY",
  "mål": { "type": "auth", "ref": "zxcrpsvvssdjrkwbyefs", "felt": "smtp_pass" },
  "verifiser": { "type": "auth-epost" } }
```

En CI-sjekk validerer registeret (skjema, kjente refs fra `prod-prosjekter.json`, ingen GR-ref i Framtid-instansen og omvendt).

### Synk-jobben

- **Utløsere:** Doppler-webhook ved endring i en config som registeret bruker (→ `repository_dispatch`),
  nattlig kjøring, og `workflow_dispatch` med valgfritt filter (prosjekt/ref) og `bare_verifiser`.
- **Vault:** Management API `POST /database/query` med `vault.update_secret`/`create_secret`. Sammenligning skjer
  i databasen (sha256 i SQL, eller RPC `vault_synk_lik` der den finnes). Verdien sendes bare i request-body.
- **Auth:** `smtp_pass` kan ikke leses tilbake (API gir en per-prosjekt-hash). Derfor: skriv ved Doppler-endring
  og ved første onboarding, ikke nattlig. Nattlig kjøres bare verifiseringen.
- **Verifisering:**
  - `http`: kall endepunktet med Vault-verdien eller via helse-endepunkt; forvent ikke-401 (helse 200, eller 400 på ugyldig payload).
  - `auth-epost`: utløs en Auth-e-post (`/auth/v1/otp` eller admin `generate_link` + send) til en dedikert test-innboks per selskap, og bekreft levering via Resend API (`delivered`). Ingen e-post til ekte brukere.
- **Feil:** én Slack-melding per mål som feiler, med prosjekt, mål og hvilket steg. Kuma push-monitoren får bare
  «up» når hele kjøringen er grønn, slik at en synk som ikke kjører også varsler.

### Nattlig driftsrapport (alle fem flater)

Gjenbruker kartleggingen fra 03.12 (`doppler-dekning`): Vercel (alle targets, også preview), GitHub
(repo-, environment- og Dependabot-secrets), edge (digest mot Doppler), Vault og Auth. Avvik → Slack-oppsummering
og en Linear-sak per selskap (FRA/GR) som oppdateres, ikke nye saker hver natt. Døde syncs (arkiverte repoer,
slettede prosjekter) rapporteres egen linje.

### Onboarding og opprydding (bølge etter motoren)

Fra kartleggingen 03.12:
- Edge-sync mangler: GangeRolv-Drift (48 secrets, 4 bare i Supabase), tresfjordidrettslag, sammenforlaget, gangerolv-no, vegsundno.
- Vault uten synk: GangeRolv-Drift (`inspirasjon_modererer_secret`, `linear_synk_secret`, Supabase-nøkler), somify (`blog_cron_secret`), framtidmedia-no (`kontaktskjema_server_nokkel`). Catering og Gaver flyttes inn i registeret; deres per-repo-workflows fjernes når den sentrale har vært grønn i 7 døgn. Helse-endepunktene beholdes.
- Auth: 28 prosjekter med `smtp_pass`/captcha-secret uten synk.
- GitHub: secrets utenfor Doppler i GangeRolvCatering (23), hjemmesentral (33), TeamGoodFella (10), Framtid-CRM (14) m.fl.; 11 syncs mot arkiverte repoer; Dependabot-sync mangler/disabled flere steder.
- Vercel: preview-target uten sync i 12 prosjekter; juleolkameratene, pitch og plakatutskrift uten sync.
- Stale: teamjoker/ake-spill edge-syncer mot Supabase-prosjekter som ikke finnes lenger.

Verdier som bare finnes i målet (ikke i Doppler) flyttes først inn i Doppler (lest via eksisterende vei, aldri
vist), deretter kobles syncen på.

## Beslutninger tatt

Franks:
- Synken skriver selv til prod, verifiserer og varsler ved feil (03.12).
- Sentral per selskap, tilnærming B (03.12).
- Framtid og GR holdes adskilt i repo, miljø, tokens og varsling (eksisterende regel).
- **Supabase-identitet:** én bot-bruker per selskap, medlem bare i sin Supabase-organisasjon («Framtid Tech AS»
  eller «Gange-Rolv AS»), med egen PAT i Doppler (03.12). Frank oppretter kontoene og inviterer dem
  (e-post/innlogging er hans). Personlig PAT brukes ikke av synken. Dette er forutsetningen for alt annet.
- **Auth-verifisering:** ekte magic link til én fast testbruker per prosjekt, levering bekreftet i Resend
  (`delivered`). Der Turnstile er på, trengs en kontrollert omvei for testbrukeren (03.12). Captcha slås aldri av.

Mine valg (Frank kan overstyre):
- **Miljøer:** prd og persistente dev-branches (som Catering). Midlertidige preview-branches er utenfor.
  Refs valideres mot Supabase-organisasjonen til bot-brukeren, ikke bare `prod-prosjekter.json`.
  Tokenene er scopede org-tokens (ett per organisasjon) og får 403 på `GET /v1/projects`, så refs hentes
  fra `GET /v1/organizations/{slug}/projects` (paginert med `limit`/`offset` til `pagination.count`).
  Slugen avledes av instansen (`ORGANISASJONER` i `register.mjs`); branch-prosjekter tas med.
- **Doppler:** ett workspace for begge selskap. Skillet lages med lese-service-tokens per Doppler-prosjekt
  (GR-instansen får bare `gange-rolv-*`-tokens), og webhooks ligger i hvert prosjekt og peker til sin instans.
- **Konflikter ved påkobling:** Doppler er fasit først når et ekte kall har bevist at Doppler-verdien virker.
  Første kjøring per mål er `bare_verifiser`. Virker målverdien og ikke Doppler-verdien, flyttes målverdien
  inn i Doppler før påkobling. Ingen blind overskriving.
- **Instans per repo:** Supabase-organisasjonen avgjør instansen (Hjemmesentral → GR). Private frlund3-repoer
  uten Framtid/GR-tilknytning holdes utenfor.
- **Captcha-secret i Auth:** synkes, men skrives bare ved Doppler-endring og etter verifisering mot Cloudflare
  `siteverify` (dummy-token skal gi `invalid-input-response`, ikke `invalid-input-secret`). Feil her stenger
  innlogging, så Auth-kallet gjøres sist og med rollback til forrige verdi fra Doppler-historikken.

## Overlatt til byggeren

- Nøyaktig Doppler-webhook-oppsett (én webhook per prosjekt vs. workplace-nivå).
- Skjemaformat og validering av registeret.
- Valg av test-innboks for `auth-epost` og hvordan levering bekreftes.
- Rekkefølge i onboarding-bølgen (forslag: GR Catering/Gaver flytt → Drift → Framtid-prosjektene).
