---
linear: FRA-2250
---

# Doppler-synk-motoren — implementasjonsplan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** En sentral, registerstyrt synk som holder Supabase Vault og Supabase Auth lik Doppler, verifiserer med ekte kall og varsler ved feil — én instans for Framtid, én for Gange-Rolv.

**Architecture:** Rene `.mjs`-moduler uten avhengigheter i `scripts/doppler-synk/` (samme mønster som `scripts/sentry-agent/`), testet med `node --test`. En gjenbrukbar workflow `doppler-synk.yml` (`workflow_call`) kjører motoren; Framtid kaller den fra ci-workflows, GR fra et eget repo i Gange-Rolv-AS, SHA-pinnet. All I/O (Doppler, Supabase Management API, Resend, Cloudflare, Slack, Kuma) går gjennom en injisert `fetch`, så testene kjører uten nett.

**Tech Stack:** Node 22+ (`node:test`, global `fetch`; workflowen bruker den Node-versjonen `actions/setup-node` er pinnet til i `doppler-synk.yml`, i dag `node-version: '24'`), GitHub Actions, Doppler API v3, Supabase Management API v1, Supabase Auth admin API, Resend API, Cloudflare Turnstile `siteverify`.

**Spec:** `docs/superpowers/specs/2026-12-03-doppler-alt-synk-design.md` (godkjent av Frank 03.12.2026). Driftsrapporten og onboarding-bølgen får egne planer etter denne.

## Global Constraints

- Ingen secret-verdi i stdout, stderr, feilmeldinger, Slack, PR, commit eller artefakter. Bare `lik`/`ulik`, sha256-prefiks på 8 tegn, navn og ref.
- Framtid og GR aldri i samme instans, token, register eller Slack-kanal.
- Synken skriver selv til prod, verifiserer med ekte kall og varsler i Slack bare ved feil.
- Doppler er fasit først når et ekte kall har bevist at Doppler-verdien virker. Nye mål starter med `paakoblet: false` (bare verifisering, aldri skriving).
- Auth-mål kjøres sist i hver kjøring. Captcha slås aldri av.
- Supabase-identitet: bot-brukerens PAT (`SUPABASE_BOT_TOKEN`), aldri Franks personlige.
- Actions SHA-pinnet med versjonskommentar, som resten av ci-workflows. `permissions: {}` på toppnivå, minst mulig per jobb.
- Norsk i kode-kommentarer, logglinjer, commit og PR.

## Review Focus

1. Feilmelding fra et API som ekkoer request-body (Supabase SQL-feil inneholder spørringen) → verdien må aldri komme ut. Pinnes i Task 3 (`vaultSkriv kaster uten verdi i meldingen`).
2. Doppler-verdi som inneholder dollar-quote-taggen eller er tom → avbryt det målet, aldri skriv. Pinnes i Task 3.
3. Ett mål feiler midt i kjøringen → resten kjøres likevel, og Kuma får ikke «up». Pinnes i Task 6.
4. Register med GR-ref i Framtid-instansen → validering feiler før noe kjøres. Pinnes i Task 1.
5. Resend svarer «bounced»/«delayed» eller aldri «delivered» innen fristen → verifisering feiler, ikke heng. Pinnes i Task 5.

---

### Task 1: Register og validering

**Files:**
- Create: `scripts/doppler-synk/register.mjs`
- Create: `doppler-synk-framtid.json` (tomt register: `{"instans":"framtid","doppler_prosjekter":[],"mal":[]}`)
- Test: `tests/doppler-synk.test.mjs`

**Interfaces:**
- Produces: `validerRegister(reg: Register, refs: Set<string>) -> { ok: boolean, feil: string[] }` og `parseDopplerRef(s: string) -> { prosjekt, config, navn }` (kaster ved feil format).
- `Register = { instans: 'framtid'|'gr', doppler_prosjekter: string[], mal: Mal[] }`
- `Mal = { id: string, doppler: 'prosjekt/config/NAVN', paakoblet: boolean, mal: { type:'vault', ref, navn } | { type:'auth', ref, felt:'smtp_pass'|'security_captcha_secret' }, verifiser: Verifiser }`
- `Verifiser = { type:'http', url, forvent: number[], bearer_fra_vault?: boolean } | { type:'auth-epost', service_role: 'prosjekt/config/NAVN', resend: 'prosjekt/config/NAVN' } | { type:'captcha' }`

- [ ] **Step 1: Skriv feilende tester**

```js
test('validerRegister godtar gyldig register', ...)            // ok: true, feil: []
test('validerRegister avviser ref utenfor instansens organisasjon', ...) // ref ikke i refs → feil inneholder ref
test('validerRegister avviser Doppler-prosjekt utenfor doppler_prosjekter', ...) // 'gange-rolv-catering/prd/X' i framtid-instans → feil
test('validerRegister avviser ukjent auth-felt', ...)          // felt 'jwt_secret' → feil
test('validerRegister avviser duplikat id', ...)
test('parseDopplerRef kaster ved manglende ledd', ...)         // 'a/b' → throws
```

- [ ] **Step 2:** `node --test tests/doppler-synk.test.mjs` → FAIL (modul finnes ikke)
- [ ] **Step 3:** Implementer `register.mjs`. `refs` er Supabase-refene bot-brukeren ser (hentes i Task 6, sendes inn her).
- [ ] **Step 4:** Kjør på nytt → PASS
- [ ] **Step 5:** Commit `feat(doppler-synk): register og validering`

### Task 2: Doppler-klient

**Files:** Create `scripts/doppler-synk/doppler.mjs`; Test: `tests/doppler-synk.test.mjs`

**Interfaces:**
- Consumes: `parseDopplerRef` (Task 1)
- Produces: `hentVerdi(fetch, token: string, ref: string) -> Promise<string>` (GET `/v3/configs/config/secret?project=&config=&name=`, returnerer `value.computed`); `prefiks(verdi: string) -> string` (sha256 hex, 8 tegn).

- [ ] **Step 1:** Tester: `hentVerdi returnerer computed-verdien` (fake fetch); `hentVerdi kaster uten verdi i meldingen ved 404` (assert `!melding.includes(token)`); `prefiks gir 8 hex-tegn`.
- [ ] **Step 2:** FAIL → **Step 3:** implementer → **Step 4:** PASS
- [ ] **Step 5:** Commit `feat(doppler-synk): Doppler-klient`

### Task 3: Vault-mål

**Files:** Create `scripts/doppler-synk/vault.mjs`; Test: `tests/doppler-synk.test.mjs`

**Interfaces:**
- Produces: `vaultLik(fetch, token, ref, navn, verdi) -> Promise<'lik'|'ulik'|'mangler'>` og `vaultSkriv(fetch, token, ref, navn, verdi) -> Promise<void>` (create når `mangler`, ellers `vault.update_secret`). Begge via `POST /v1/projects/{ref}/database/query`. Sammenligning skjer i SQL: `encode(extensions.digest(decrypted_secret,'sha256'),'hex') = '<sha256 av verdi>'`, så verdien sendes bare ved skriving.
- Skriving bruker en tilfeldig dollar-quote-tag per kall (`$vs<12 hex>$`).

- [ ] **Step 1:** Tester:
  - `vaultLik sender bare hash, aldri verdien` (inspiser fake-fetch-body: `!body.includes(verdi)`).
  - `vaultSkriv kaster uten verdi i meldingen` (fake fetch svarer 400 med body som ekkoer spørringen; assert feilmelding inneholder ikke verdien).
  - `vaultSkriv avviser tom verdi` og `vaultSkriv avviser verdi som inneholder taggen`.
  - `vaultSkriv bruker create_secret når mangler`.
- [ ] **Step 2:** FAIL → **Step 3:** implementer → **Step 4:** PASS
- [ ] **Step 5:** Commit `feat(doppler-synk): Vault-mål`

### Task 4: Auth-mål

**Files:** Create `scripts/doppler-synk/auth.mjs`; Test: `tests/doppler-synk.test.mjs`

**Interfaces:**
- Produces: `authSkriv(fetch, token, ref, felt, verdi) -> Promise<void>` (`PATCH /v1/projects/{ref}/config/auth` med `{[felt]: verdi}`; bare `smtp_pass` og `security_captcha_secret` tillatt).
- Auth kan ikke leses tilbake, så Auth-mål skrives bare ved `utlost_av_endring === true` eller `forste_paakobling === true` (Task 6 bestemmer).

- [ ] **Step 1:** Tester: `authSkriv sender bare valgt felt`; `authSkriv nekter andre felt`; `authSkriv kaster uten verdi i meldingen`.
- [ ] **Step 2:** FAIL → **Step 3:** implementer → **Step 4:** PASS
- [ ] **Step 5:** Commit `feat(doppler-synk): Auth-mål`

### Task 5: Verifiseringer

**Files:** Create `scripts/doppler-synk/verifiser.mjs`; Test: `tests/doppler-synk.test.mjs`

**Interfaces:**
- Consumes: `hentVerdi` (Task 2)
- Produces: `verifiser(fetch, mal: Mal, ctx: { verdi, dopplerToken, venteMs?: number }) -> Promise<{ ok: boolean, detalj: string }>` med tre typer:
  - `http`: kall `url` (Bearer = `verdi` når `bearer_fra_vault`), ok når status i `forvent`. 401 gir alltid `ok:false`.
  - `auth-epost`: `POST https://<ref>.supabase.co/auth/v1/invite` med service role-nøkkelen til `delivered+synk-<id>-<tid>@resend.dev` (admin-kall, går utenom captcha, sender ekte e-post via prosjektets SMTP). Poll Resend `GET /emails` (nøkkel fra `resend`-ref) til e-posten er `delivered`, maks `venteMs` (standard 120 000). Slett testbrukeren etterpå med `DELETE /auth/v1/admin/users/{id}` uansett utfall.
  - `captcha`: `POST https://challenges.cloudflare.com/turnstile/v0/siteverify` med `secret=verdi`, `response=ugyldig`. Ok når `error-codes` inneholder `invalid-input-response` og ikke `invalid-input-secret`.
- `detalj` inneholder aldri verdien.

**Ruling mot spec (Frank informeres):** spec sier «én fast testbruker per prosjekt» og «kontrollert omvei rundt Turnstile». Admin-`invite` krever ingen captcha og tester samme SMTP-vei, så ingen omvei trengs og captcha røres ikke. Prisen er en kortlivet testbruker per kjøring, som slettes straks. Spec sier også «rollback til forrige verdi» for captcha. Auth kan ikke leses og Doppler-historikk er upålitelig, så sikringen er i stedet at captcha-verdien verifiseres mot Cloudflare **før** den skrives.

- [ ] **Step 1:** Tester: `http ok ved 200`; `http feiler ved 401 selv om 401 står i forvent`; `auth-epost ok når Resend sier delivered`; `auth-epost feiler ved bounced`; `auth-epost feiler ved tidsavbrudd` (`venteMs: 50`); `auth-epost sletter testbruker også ved feil`; `captcha ok ved invalid-input-response`; `captcha feiler ved invalid-input-secret`.
- [ ] **Step 2:** FAIL → **Step 3:** implementer → **Step 4:** PASS
- [ ] **Step 5:** Commit `feat(doppler-synk): verifiseringer`

### Task 6: Orkestrering og varsling

**Files:** Create `scripts/doppler-synk/synk.mjs` (CLI-inngang), `scripts/doppler-synk/varsle.mjs`; Test: `tests/doppler-synk.test.mjs`

**Interfaces:**
- Consumes: alt over.
- Produces:
  - `kjorSynk(fetch, reg: Register, opts: { modus: 'synk'|'bare_verifiser', filter?: string, utlostAvEndring: boolean, tokens }) -> Promise<Resultat[]>`
  - `Resultat = { id, ref, mal, steg: 'hent'|'sammenlign'|'skriv'|'verifiser', status: 'lik'|'skrev'|'verifisert'|'FEIL', detalj }`
  - `formaterLinje(r: Resultat) -> string` (f.eks. `zxcrps… vault:edge_service_key: lik Doppler, verifisert 200`)
  - `varsle(fetch, resultater, { slackUrl, kumaPushUrl }) -> Promise<void>`: én Slack-melding per `FEIL`; Kuma push `status=up` bare når ingen `FEIL`, ellers `status=down` med antall.
- Rekkefølge: alle `vault`-mål først, deretter `auth`. For `paakoblet:false` eller `modus:'bare_verifiser'` skrives aldri. Auth skrives bare når `utlostAvEndring`.
- Ett mål som kaster stopper ikke de andre.
- CLI: `node scripts/doppler-synk/synk.mjs --register <fil> --modus synk|bare_verifiser [--filter <id|ref>] [--utlost-av-endring]`. Tokens fra env `DOPPLER_TOKEN`, `SUPABASE_BOT_TOKEN`, `SLACK_WEBHOOK_URL`, `KUMA_PUSH_URL`. Stopper ved ukjent instans før noe Supabase-kall, henter så refs i instansens organisasjon (`GET /v1/organizations/{slug}/projects`, paginert; slug fra `ORGANISASJONER[reg.instans]`, fordi de scopede org-tokenene får 403 på `GET /v1/projects`) og kjører `validerRegister` før noe annet. Exit 1 ved valideringsfeil eller minst én `FEIL`.

- [ ] **Step 1:** Tester:
  - `kjorSynk skriver ikke når paakoblet er false`
  - `kjorSynk skriver ved ulik og verifiserer etterpå`
  - `kjorSynk kjører auth etter vault`
  - `kjorSynk skriver ikke auth uten utlostAvEndring`
  - `kjorSynk fortsetter etter at ett mål kaster`
  - `varsle sender down til Kuma når én feilet`
  - `ingen verdi i noen formatert linje` (kjør hele løpet med en kjent verdi og assert at stdout-opptak ikke inneholder den)
- [ ] **Step 2:** FAIL → **Step 3:** implementer → **Step 4:** PASS
- [ ] **Step 5:** Commit `feat(doppler-synk): orkestrering og varsling`

### Task 7: Workflows og selvtest

**Files:**
- Create: `.github/workflows/doppler-synk.yml` (`workflow_call`, inputs `register`, `modus`, `filter`, `utlost_av_endring`; secrets `DOPPLER_TOKEN`, `SUPABASE_BOT_TOKEN`, `SLACK_WEBHOOK_URL`, `KUMA_PUSH_URL`; jobben bruker `environment: doppler-synk`)
- Create: `.github/workflows/doppler-synk-framtid.yml` (kaller den over med `doppler-synk-framtid.json`; utløsere `schedule` 04:37 UTC, `workflow_dispatch`, `repository_dispatch` `doppler-endret` → `utlost_av_endring: true`; `concurrency` uten avbrudd)
- Modify: `.github/workflows/selvtest.yml` (ny jobb `node --test tests/doppler-synk.test.mjs`)

- [ ] **Step 1:** `actionlint` lokalt på de nye filene → 0 feil.
- [ ] **Step 2:** `node --test tests/doppler-synk.test.mjs` → PASS
- [ ] **Step 3:** Commit `feat(doppler-synk): workflows og selvtest`, PR mot `main`, vent på grønn CI med `~/.claude/scripts/poll-merge-pr.sh`, merge.

### Task 8: Oppsett av identiteter og instanser (drift, ikke kode)

Forutsetning: Frank har opprettet de to bot-brukerne i Supabase og invitert dem til hver sin organisasjon.

- [ ] **Step 1:** Bot-PAT-ene legges i Doppler (`felles/prd` → `SUPABASE_BOT_TOKEN_FRAMTID`, `gange-rolv-felles`/prd → `SUPABASE_BOT_TOKEN_GR`). Bekreft med `GET /v1/organizations/{slug}/projects` at hvert scopede token ser sin organisasjon (og får 403 på `GET /v1/projects`).
- [ ] **Step 2:** Doppler service account per selskap med bare lesetilgang til selskapets prosjekter. Token i Doppler.
- [ ] **Step 3:** GitHub-miljø `doppler-synk` i `Framtidmedia-no/ci-workflows` og i nytt repo `Gange-Rolv-AS/gr-doppler-synk` (privat, delete-on-merge, branch protection). Secrets settes via Doppler-sync til miljøet, aldri for hånd.
- [ ] **Step 4:** GR-repoet får `doppler-synk-gr.json` og en kaller-workflow som bruker `Framtidmedia-no/ci-workflows/.github/workflows/doppler-synk.yml@<SHA>`.
- [ ] **Step 5:** Kuma push-monitorer «Doppler-synk Framtid» og «Doppler-synk GR» (24 t intervall + slingringsmonn), Slack-varsel «Slack uptime» / «Slack GR».
- [ ] **Step 6:** Doppler-webhook i hvert registrert Doppler-prosjekt → `repository_dispatch` `doppler-endret` mot riktig instans-repo. Verifiser at en endring i en dev-config starter en kjøring.

### Task 9: Første mål og påkobling

- [ ] **Step 1:** Registrer GR Catering (`edge_service_key`, `edge_base_url`, `smtp_pass`) og Gaver (`order_webhook_secret`, `smtp_pass`) med `paakoblet: false`. Kjør `bare_verifiser`. Forventet: Vault «lik Doppler» + verifisert. For Auth gjelder Ruling i Task 5: én invite-e-post levert per prosjekt.
- [ ] **Step 2:** Feiler Auth-verifiseringen (Auth har en annen nøkkel enn Doppler), skriv `smtp_pass` én gang med `--utlost-av-endring --filter <id>` og verifiser på nytt. Stopper klassifisereren prod-skrivingen: be Frank om ja, ikke gå rundt.
- [ ] **Step 3:** Sett `paakoblet: true`, kjør `synk` → grønn, Kuma GR «up».
- [ ] **Step 4:** Etter 7 grønne døgn: fjern `vault-synk.yml`/`vault-synk-gjenbruk.yml` i Catering og Gaver (helse-endepunktene blir).
- [ ] **Step 5:** Oppdater skill `doppler-framtidtech` (seksjonen «Supabase Vault — alltid synk fra Doppler») til å peke på registeret i stedet for per-repo-oppskriften.
